import { randomBytes, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { dialogDirectoryPurposes, dialogWritePurposes } from '@relaydock/protocol';
import type { CoreMethods, DbJobKind, DialogBinaryFormat } from '@relaydock/protocol';
import { decodeAndValidatePng, validateAndEncodeSvg } from './diagram-export';
import { BridgeError, redactSensitive } from './faults';
import { isRecord } from './protocol';
import { isFileToken, isUploadAction } from './validation';
import type { Purpose } from './validation';
import { localPath } from './paths';

const TOKEN_TTL = 10 * 60_000;
const MAX_GRANTS = 256;
/** A distinct scope for the window's current document, not a renderer-supplied ID. */
export type GrantScope = object;
interface Selection {
  file: string;
  parent: BigIntStats;
  target?: BigIntStats;
}
interface Grant extends Selection {
  purpose: Purpose;
  scope: GrantScope;
  expiresAt: number;
  reserved?: boolean;
}

const writePurposeSet = new Set<string>(dialogWritePurposes);
const directoryPurposeSet = new Set<string>(dialogDirectoryPurposes);
const writes = (purpose: Purpose) => writePurposeSet.has(purpose);
const directory = (purpose: Purpose) => directoryPurposeSet.has(purpose);
const tokenFault = () => new BridgeError('DIALOG_TOKEN_INVALID', '文件授权已失效或不适用于此操作，请重新选择。');
const fileChanged = () => new BridgeError('LOCAL_PATH_CHANGED', '所选文件或目录已变化，请重新选择。');

export const PRINT_PDF_PURPOSES: readonly Purpose[] = ['dbDiagramExport', 'dbModelExport'];

const dbJobSourcePurposes: Readonly<Partial<Record<DbJobKind, readonly Purpose[]>>> = {
  import: ['dbDataImport'],
  run_sql_file: ['dbSqlOpen'],
  restore: ['dbRestoreFile', 'dbBackupDir'],
  data_gen: ['dbDataImport'],
  batch_run: ['dbDataImport', 'dbSqlOpen', 'dbRestoreFile', 'dbBackupDir'],
};

const dbJobOutputPurposes: Readonly<Partial<Record<DbJobKind, readonly Purpose[]>>> = {
  export: ['dbDataExport', 'dbExportDir'],
  dump_sql: ['dbSqlSave', 'dbExportDir'],
  backup: ['dbBackupSave', 'dbBackupDir'],
  restore: ['dbSqlSave', 'dbExportDir'],
  transfer: ['dbSqlSave'],
  schema_sync: ['dbSqlSave'],
  data_sync: ['dbSqlSave'],
  data_gen: ['dbSqlSave'],
  batch_run: ['dbDataExport', 'dbExportDir', 'dbSqlSave', 'dbBackupSave', 'dbBackupDir'],
};

const dbJobToSqlOptionKey: Readonly<
  Partial<Record<DbJobKind, 'transferOptions' | 'schemaSyncOptions' | 'dataSyncOptions' | 'dataGenOptions'>>
> = {
  transfer: 'transferOptions',
  schema_sync: 'schemaSyncOptions',
  data_sync: 'dataSyncOptions',
  data_gen: 'dataGenOptions',
};

function sameObject(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}
function unchanged(a?: BigIntStats, b?: BigIntStats): boolean {
  return a && b ? sameObject(a, b) && a.mtimeNs === b.mtimeNs && a.size === b.size : a === b;
}
async function statIfPresent(file: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}
async function selection(input: string, purpose: Purpose): Promise<Selection> {
  const source = localPath(input);
  const name = source && basename(source);
  if (!source || !name) throw fileChanged();
  try {
    if (!writes(purpose) && (await lstat(source)).isSymbolicLink()) throw fileChanged();
    // For a save dialog the file may not yet exist. Resolve the parent only,
    // and never grant a write through an existing symlink or special file.
    const selected = localPath(writes(purpose) ? join(await realpath(dirname(source)), name) : await realpath(source));
    if (!selected) throw fileChanged();
    const parent = await lstat(dirname(selected), { bigint: true });
    const target = await statIfPresent(selected);
    if (!parent.isDirectory() || (directory(purpose) ? !target?.isDirectory() :
      target ? !target.isFile() : !writes(purpose))) throw fileChanged();
    return { file: selected, parent, target };
  } catch {
    throw fileChanged();
  }
}
async function checkSelection(grant: Grant): Promise<void> {
  const current = await selection(grant.file, grant.purpose);
  // A Git sync directory's mtime/size changes when syncRun writes workspace snapshots into it;
  // verify it remains the exact same real directory object (dev/ino/mode, non-symlink, same parent).
  const targetMatches = grant.purpose === 'dbGitSyncDir'
    ? Boolean(current.target && grant.target && sameObject(current.target, grant.target))
    : unchanged(current.target, grant.target);
  if (current.file !== grant.file || !sameObject(current.parent, grant.parent) || !targetMatches) {
    throw fileChanged();
  }
}

export class FileGrants {
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly now = () => performance.now()) {}

  private prune() {
    const now = this.now();
    for (const [token, grant] of this.grants) if (now >= grant.expiresAt) this.grants.delete(token);
  }

  async issue(scope: GrantScope, purpose: Purpose, path: string): Promise<{ token: string; name: string }> {
    const selected = await selection(path, purpose);
    this.prune();
    if (this.grants.size >= MAX_GRANTS) this.grants.delete(this.grants.keys().next().value!);
    const token = randomBytes(32).toString('base64url');
    this.grants.set(token, { ...selected, purpose, scope, expiresAt: this.now() + TOKEN_TTL });
    return { token, name: basename(path) };
  }

  revoke(scope: GrantScope): void {
    for (const [token, grant] of this.grants) if (grant.scope === scope) this.grants.delete(token);
  }

  private async take(
    token: unknown,
    scope: GrantScope,
    purposes: readonly Purpose[],
    consume: boolean,
    options?: { reserve?: boolean; requireReserved?: boolean },
  ): Promise<Grant> {
    if (!isFileToken(token)) throw tokenFault();
    this.prune();
    const grant = this.grants.get(token);
    if (!grant || grant.scope !== scope || !purposes.includes(grant.purpose)) throw tokenFault();
    const requireReserved = options?.requireReserved === true;
    if (requireReserved ? !grant.reserved : grant.reserved) throw tokenFault();
    await checkSelection(grant);
    if (this.grants.get(token) !== grant || this.now() >= grant.expiresAt) throw tokenFault();
    if (requireReserved ? !grant.reserved : grant.reserved) throw tokenFault();
    if (consume) {
      grant.reserved = false;
      this.grants.delete(token);
    } else if (options?.reserve === true) {
      grant.reserved = true;
    }
    return grant;
  }

  private async translateDbConnection(
    connection: Record<string, unknown>,
    scope: GrantScope,
    consume: boolean,
  ): Promise<Record<string, unknown>> {
    const toConsume = new Set<string>();
    const next: Record<string, unknown> = { ...connection };
    let changed = false;

    if (connection.fileToken !== undefined) {
      if (connection.engine !== 'sqlite') throw tokenFault();
      const sqliteFile = await this.take(connection.fileToken, scope, ['dbSqliteOpen', 'dbSqliteCreate'], false);
      next.fileToken = sqliteFile.file;
      toConsume.add(connection.fileToken as string);
      changed = true;
    }

    const sshTunnel = connection.sshTunnel;
    if (isRecord(sshTunnel) && sshTunnel.keyToken !== undefined) {
      if (sshTunnel.auth !== 'key') throw tokenFault();
      const sshKey = await this.take(sshTunnel.keyToken, scope, ['key'], false);
      next.sshTunnel = { ...sshTunnel, keyToken: sshKey.file };
      toConsume.add(sshTunnel.keyToken as string);
      changed = true;
    }

    const tls = connection.tls;
    if (isRecord(tls)) {
      const nextTls: Record<string, unknown> = { ...tls };
      let tlsChanged = false;
      if (tls.caToken !== undefined) {
        const ca = await this.take(tls.caToken, scope, ['dbTlsCa'], false);
        nextTls.caToken = ca.file;
        toConsume.add(tls.caToken as string);
        tlsChanged = true;
      }
      if (tls.certToken !== undefined) {
        const cert = await this.take(tls.certToken, scope, ['dbTlsCert'], false);
        nextTls.certToken = cert.file;
        toConsume.add(tls.certToken as string);
        tlsChanged = true;
      }
      if (tls.keyToken !== undefined) {
        const tlsKey = await this.take(tls.keyToken, scope, ['dbTlsKey'], false);
        nextTls.keyToken = tlsKey.file;
        toConsume.add(tls.keyToken as string);
        tlsChanged = true;
      }
      if (tlsChanged) {
        next.tls = nextTls;
        changed = true;
      }
    }

    if (consume) {
      for (const token of toConsume) this.grants.delete(token);
    }
    return changed ? next : connection;
  }

  private async translateDbDataApplyChanges(
    params: Record<string, unknown>,
    scope: GrantScope,
  ): Promise<Record<string, unknown>> {
    const changes = params.changes;
    if (!Array.isArray(changes)) return params;
    const consume = params.previewOnly !== true;
    const toConsume = new Set<string>();
    const nextChanges: unknown[] = [];
    let changed = false;

    for (const entry of changes) {
      if (!isRecord(entry) || entry.blobTokens === undefined) {
        nextChanges.push(entry);
        continue;
      }
      if (!isRecord(entry.blobTokens)) throw tokenFault();
      const entries = Object.entries(entry.blobTokens);
      if (entry.op === 'delete' && entries.length > 0) throw tokenFault();
      if (entries.length === 0) {
        nextChanges.push(entry);
        continue;
      }
      const nextBlobs: Record<string, string> = {};
      for (const [column, rawToken] of entries) {
        const blob = await this.take(rawToken, scope, ['dbBlobImport'], false);
        nextBlobs[column] = blob.file;
        toConsume.add(rawToken as string);
      }
      nextChanges.push({ ...entry, blobTokens: nextBlobs });
      changed = true;
    }

    if (consume) {
      for (const token of toConsume) this.grants.delete(token);
    }
    return changed ? { ...params, changes: nextChanges } : params;
  }

  private async translateDbJob(
    params: Record<string, unknown>,
    scope: GrantScope,
    consume: boolean,
  ): Promise<Record<string, unknown>> {
    const kind = params.kind as DbJobKind;
    const toConsume = new Set<string>();
    const next: Record<string, unknown> = { ...params };
    let changed = false;

    if (params.sourceToken !== undefined) {
      const allowedPurposes = dbJobSourcePurposes[kind];
      if (!allowedPurposes) throw tokenFault();
      const source = await this.take(params.sourceToken, scope, allowedPurposes, false);
      next.sourceToken = source.file;
      toConsume.add(params.sourceToken as string);
      changed = true;
    }

    if (params.outputToken !== undefined) {
      if (kind === 'restore') {
        const restoreOpts = isRecord(params.restoreOptions) ? params.restoreOptions : undefined;
        const topMode = params.mode;
        const optMode = restoreOpts?.mode;
        if (topMode !== undefined && optMode !== undefined && topMode !== optMode) throw tokenFault();
        const effectiveMode = topMode ?? optMode;
        if (effectiveMode !== 'extract_sql') throw tokenFault();
      }
      const toSqlKey = dbJobToSqlOptionKey[kind];
      if (toSqlKey) {
        const typedOpts = isRecord(params[toSqlKey]) ? params[toSqlKey] : undefined;
        const genericOpts = isRecord(params.options) ? params.options : undefined;
        const typedToSql = typedOpts?.toSqlFile;
        const genericToSql = genericOpts?.toSqlFile;
        if (typedToSql !== undefined && genericToSql !== undefined && typedToSql !== genericToSql) throw tokenFault();
        if ((typedToSql ?? genericToSql) !== true) throw tokenFault();
      }
      const allowedPurposes = dbJobOutputPurposes[kind];
      if (!allowedPurposes) throw tokenFault();
      const output = await this.take(params.outputToken, scope, allowedPurposes, false);
      next.outputToken = output.file;
      toConsume.add(params.outputToken as string);
      changed = true;
    }

    const importOpts = isRecord(params.importOptions) ? params.importOptions : undefined;
    const topErrorToken = params.errorOutputToken;
    const nestedErrorToken = importOpts?.errorOutputToken;
    if (topErrorToken !== undefined || nestedErrorToken !== undefined) {
      if (topErrorToken !== undefined && nestedErrorToken !== undefined && topErrorToken !== nestedErrorToken) {
        throw tokenFault();
      }
      const rawErrorToken = topErrorToken ?? nestedErrorToken;
      const errorOutput = await this.take(rawErrorToken, scope, ['dbDataExport', 'export'], false);
      if (topErrorToken !== undefined) {
        next.errorOutputToken = errorOutput.file;
      }
      if (importOpts && nestedErrorToken !== undefined) {
        next.importOptions = { ...importOpts, errorOutputToken: errorOutput.file };
      }
      toConsume.add(rawErrorToken as string);
      changed = true;
    }

    if (consume) {
      for (const token of toConsume) this.grants.delete(token);
    }
    return changed ? next : params;
  }

  /** Resolve local authorities only where the protocol calls for them. */
  async translate(method: keyof CoreMethods, params: Record<string, unknown>, scope: GrantScope): Promise<Record<string, unknown>> {
    const local = async (purposes: readonly Purpose[], consume = true) => ({
      ...params, token: (await this.take(params.token, scope, purposes, consume)).file,
    });
    switch (method) {
      case 'host.probe': {
        const host = params.host;
        if (isRecord(host) && host.keyToken !== undefined) {
          if (host.auth !== 'key') throw tokenFault();
          // Trust confirmation can require a second probe with the same key.
          const key = await this.take(host.keyToken, scope, ['key'], false);
          return { ...params, host: { ...host, keyToken: key.file } };
        }
        break;
      }
      case 'resource.inspect': return local(['resource', 'resourceArchive'], false);
      case 'resource.import': return local(['resource', 'resourceArchive']);
      case 'migration.preview': return local(['migration'], false);
      case 'files.upload': return local(['upload', 'uploadDirectory']);
      case 'files.download': return local(['download', 'downloadDirectory']);
      case 'custom.run':
        if (isUploadAction(params.action)) {
          return local(['upload', 'uploadDirectory']);
        }
        if (params.token !== undefined) throw tokenFault();
        break;
      case 'image.inspect': {
        const source = await this.take(params.sourceToken, scope, ['imageSourceFile', 'imageSourceDirectory'], false);
        return { ...params, sourceToken: source.file };
      }
      case 'image.preview': {
        if (params.sourceToken !== undefined) {
          const source = await this.take(params.sourceToken, scope, ['imageSourceFile', 'imageSourceDirectory'], false);
          return { ...params, sourceToken: source.file };
        }
        break;
      }
      case 'image.build': {
        const source = await this.take(params.sourceToken, scope, ['imageSourceFile', 'imageSourceDirectory'], false);
        const output = await this.take(params.outputToken, scope, ['imageExport'], false);
        // Consume both grants only after both validations succeed.
        this.grants.delete(params.sourceToken as string);
        this.grants.delete(params.outputToken as string);
        return { ...params, sourceToken: source.file, outputToken: output.file };
      }
      case 'image.deploy': {
        if (params.archiveToken !== undefined) {
          const archive = await this.take(params.archiveToken, scope, ['imageArchive'], true);
          return { ...params, archiveToken: archive.file };
        }
        break;
      }
      case 'db.connection.probe': {
        if (isRecord(params.connection)) {
          // Trust confirmation or subsequent save may reuse the same connection tokens.
          const connection = await this.translateDbConnection(params.connection, scope, false);
          return connection === params.connection ? params : { ...params, connection };
        }
        break;
      }
      case 'db.connection.save': {
        if (isRecord(params.connection)) {
          const connection = await this.translateDbConnection(params.connection, scope, true);
          return connection === params.connection ? params : { ...params, connection };
        }
        break;
      }
      case 'db.query.readCell': {
        if (params.exportToken !== undefined) {
          const destination = await this.take(params.exportToken, scope, ['dbBlobExport'], true);
          return { ...params, exportToken: destination.file };
        }
        break;
      }
      case 'db.data.applyChanges': {
        return this.translateDbDataApplyChanges(params, scope);
      }
      case 'db.import.inspectFile': {
        // Keep grant alive so the import wizard can immediately follow up with db.job.validate/start(import).
        const source = await this.take(params.fileToken, scope, ['dbDataImport'], false);
        return { ...params, fileToken: source.file };
      }
      case 'db.backup.inspectFile': {
        // Keep grant alive so BackupRestoreModal / SqlJobModal can follow up with db.job.validate/start.
        const source = await this.take(params.fileToken, scope, ['dbRestoreFile', 'dbSqlOpen'], false);
        return { ...params, fileToken: source.file };
      }
      case 'db.mongo.gridfs.upload': {
        const source = await this.take(params.fileToken, scope, ['dbBlobImport', 'dbDataImport'], true);
        return { ...params, fileToken: source.file };
      }
      case 'db.mongo.gridfs.download': {
        const destination = await this.take(params.outputToken, scope, ['dbBlobExport', 'dbDataExport'], true);
        return { ...params, outputToken: destination.file };
      }
      case 'db.mongo.backup': {
        const destination = await this.take(params.outputToken, scope, ['dbBackupSave', 'dbDataExport', 'export'], true);
        return { ...params, outputToken: destination.file };
      }
      case 'db.mongo.restore': {
        const source = await this.take(params.fileToken, scope, ['dbRestoreFile', 'dbDataImport'], true);
        return { ...params, fileToken: source.file };
      }
      case 'db.redis.snapshot': {
        if (params.action === 'export_resp') {
          if (params.fileToken !== undefined) throw tokenFault();
          const destination = await this.take(params.outputToken, scope, ['dbBackupSave', 'dbDataExport', 'export'], true);
          return { ...params, outputToken: destination.file };
        }
        if (params.action === 'import_resp') {
          if (params.outputToken !== undefined) throw tokenFault();
          const source = await this.take(params.fileToken, scope, ['dbRestoreFile', 'dbDataImport'], true);
          return { ...params, fileToken: source.file };
        }
        if (params.outputToken !== undefined || params.fileToken !== undefined) throw tokenFault();
        break;
      }
      case 'db.job.validate': {
        return this.translateDbJob(params, scope, false);
      }
      case 'db.job.start': {
        return this.translateDbJob(params, scope, true);
      }
      case 'db.model.reverseFromSql': {
        if (params.fileToken !== undefined) {
          const source = await this.take(params.fileToken, scope, ['dbModelImport', 'dbSqlOpen'], true);
          return { ...params, fileToken: source.file };
        }
        break;
      }
      case 'db.model.forwardDDL': {
        if (params.outputToken !== undefined) {
          const destination = await this.take(params.outputToken, scope, ['dbSqlSave'], true);
          return { ...params, outputToken: destination.file };
        }
        break;
      }
      case 'db.model.exportDictionary': {
        const destination = await this.take(
          params.outputToken,
          scope,
          ['dbModelExport', 'dbDataExport', 'dbDiagramExport'],
          true,
        );
        return { ...params, outputToken: destination.file };
      }
      case 'db.doc.generate': {
        if (params.format !== 'pdf' || params.outputToken !== undefined) {
          const destination = await this.take(
            params.outputToken,
            scope,
            ['dbModelExport', 'dbDataExport', 'export'],
            true,
          );
          return { ...params, outputToken: destination.file };
        }
        break;
      }
      case 'db.bi.datasource.query': {
        if (params.fileToken !== undefined) {
          if (params.sourceType !== 'local_file') throw tokenFault();
          // Keep grant alive so BI charts can refresh queries against the same local data file.
          const source = await this.take(params.fileToken, scope, ['dbDataImport'], false);
          return { ...params, fileToken: source.file };
        }
        break;
      }
      case 'db.bi.exportReport': {
        const destination = await this.take(params.outputToken, scope, ['dbDiagramExport', 'dbDataExport'], true);
        return { ...params, outputToken: destination.file };
      }
      case 'db.workspace.exportEncrypted': {
        const destination = await this.take(params.outputToken, scope, ['dbWorkspaceExport'], true);
        return { ...params, outputToken: destination.file };
      }
      case 'db.workspace.importPreview': {
        // Keep grant alive so db.workspace.importApply can immediately reuse the previewed .rdws file.
        const source = await this.take(params.fileToken, scope, ['dbWorkspaceImport'], false);
        return { ...params, fileToken: source.file };
      }
      case 'db.workspace.importApply': {
        const source = await this.take(params.fileToken, scope, ['dbWorkspaceImport'], true);
        return { ...params, fileToken: source.file };
      }
      case 'db.workspace.importNcxPreview': {
        // Keep grant alive so db.workspace.importNcxApply can immediately reuse the previewed .ncx file.
        const source = await this.take(params.fileToken, scope, ['dbConnImport'], false);
        return { ...params, fileToken: source.file };
      }
      case 'db.workspace.importNcxApply': {
        const source = await this.take(params.fileToken, scope, ['dbConnImport'], true);
        return { ...params, fileToken: source.file };
      }
      case 'db.workspace.exportNcx': {
        const destination = await this.take(
          params.outputToken,
          scope,
          ['dbConnExport', 'dbWorkspaceExport', 'export'],
          true,
        );
        return { ...params, outputToken: destination.file };
      }
      case 'db.workspace.syncConfig.save': {
        if (params.dirToken !== undefined) {
          const config = isRecord(params.config) ? params.config : undefined;
          if (config?.mode !== 'git_dir') throw tokenFault();
          const syncDir = await this.take(params.dirToken, scope, ['dbGitSyncDir'], true);
          return { ...params, dirToken: syncDir.file };
        }
        break;
      }
      case 'db.workspace.syncRun': {
        if (params.dirToken !== undefined) {
          // Keep grant alive so repeated status/pull/push runs can reuse the selected Git sync directory.
          const syncDir = await this.take(params.dirToken, scope, ['dbGitSyncDir'], false);
          return { ...params, dirToken: syncDir.file };
        }
        break;
      }
    }
    return params;
  }

  async reserve(token: unknown, scope: GrantScope, purposes: readonly Purpose[]): Promise<() => void> {
    const grant = await this.take(token, scope, purposes, false, { reserve: true });
    return () => {
      grant.reserved = false;
    };
  }

  private async writeGrantBytes(
    grant: Grant,
    bytes: Buffer,
    stillAllowed: () => boolean,
  ): Promise<{ bytesWritten: number }> {
    if (!stillAllowed()) throw tokenFault();
    if (!grant.target) {
      // Exclusive creation protects a name that did not exist when picked.
      try {
        await writeFile(grant.file, bytes, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw fileChanged();
        throw error;
      }
      return { bytesWritten: bytes.length };
    }
    const temporary = join(dirname(grant.file), `.relaydock-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      await checkSelection(grant);
      if (!stillAllowed()) throw tokenFault();
      await rename(temporary, grant.file);
      return { bytesWritten: bytes.length };
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async writeAuthorizedBytes(
    token: unknown,
    scope: GrantScope,
    purposes: readonly Purpose[],
    bytes: Buffer,
    stillAllowed: () => boolean = () => true,
    options?: { fromReserved?: boolean },
  ): Promise<{ bytesWritten: number }> {
    if (!Buffer.isBuffer(bytes)) throw new BridgeError('BAD_PARAMS', '导出内容必须是有效的二进制数据。');
    if (!stillAllowed()) throw tokenFault();
    const grant = await this.take(
      token,
      scope,
      purposes,
      true,
      options?.fromReserved === true ? { requireReserved: true } : undefined,
    );
    return this.writeGrantBytes(grant, bytes, stillAllowed);
  }

  async exportBinary(
    token: unknown,
    scope: GrantScope,
    format: DialogBinaryFormat,
    data: string,
    stillAllowed: () => boolean = () => true,
  ): Promise<{ bytesWritten: number }> {
    let bytes: Buffer;
    if (format === 'png') {
      bytes = decodeAndValidatePng(data);
    } else if (format === 'svg') {
      bytes = validateAndEncodeSvg(data);
    } else {
      throw new BridgeError('BAD_PARAMS', '不支持的图像导出格式，仅支持 png 或 svg。');
    }
    return this.writeAuthorizedBytes(token, scope, ['dbDiagramExport'], bytes, stillAllowed);
  }

  async export(scope: GrantScope, token: unknown, text: string, stillAllowed: () => boolean): Promise<void> {
    const grant = await this.take(token, scope, ['export', 'dbSqlSave'], true);
    if (!stillAllowed()) throw tokenFault();
    // Preserve user-authored SQL verbatim when saving via dbSqlSave; keep log redaction for 'export'.
    const content = grant.purpose === 'dbSqlSave' ? text : redactExport(text);
    await this.writeGrantBytes(grant, Buffer.from(content, 'utf8'), stillAllowed);
  }
}

// Core logs are already redacted. Filter common credential formats as a
// fallback for text assembled by the renderer, without logging its contents.
export function redactExport(text: string): string {
  return redactSensitive(text);
}
