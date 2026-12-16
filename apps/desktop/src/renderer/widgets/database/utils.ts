import type {
  DbAdminChangeAction,
  DbAutomationRunState,
  DbAutomationStepState,
  DbAutomationWebhookType,
  DbBackupFormat,
  DbBiAggregationOp,
  DbBiChartType,
  DbBiFilterOperator,
  DbCellValue,
  DbConnection,
  DbConnectionDraft,
  DbDataFileFormat,
  DbDataGenGenerator,
  DbEngine,
  DbEngineOptions,
  DbEnvTag,
  DbErNotation,
  DbLobRef,
  DbMaintainAction,
  DbModelType,
  DbObjectKind,
  DbPrivilegeScope,
  DbProfileKind,
  DbRedisKeySummary,
  DbSearchHitKind,
  DbSearchMatchMode,
  DbSearchScope,
  MenuActionId,
} from '@relaydock/protocol';
import type { DbEngineMeta, DbEnvMeta, DbRoadmapTool } from './types';

export const DB_ENGINES: readonly DbEngineMeta[] = [
  { id: 'mysql', label: 'MySQL', shortLabel: 'MySQL', defaultPort: 3306, defaultUser: 'root', phase1Ready: true, isRelational: true, hasSchemas: false, hasEvents: true, hasFile: false, hasProcedures: true, hasTriggers: true },
  { id: 'mariadb', label: 'MariaDB', shortLabel: 'MariaDB', defaultPort: 3306, defaultUser: 'root', phase1Ready: true, isRelational: true, hasSchemas: false, hasEvents: true, hasFile: false, hasProcedures: true, hasSequences: true, hasTriggers: true },
  { id: 'postgresql', label: 'PostgreSQL', shortLabel: 'PG', defaultPort: 5432, defaultUser: 'postgres', phase1Ready: true, isRelational: true, hasSchemas: true, hasEvents: false, hasFile: false, hasMaterializedViews: true, hasProcedures: true, hasSequences: true, hasTriggers: true },
  { id: 'sqlite', label: 'SQLite', shortLabel: 'SQLite', defaultPort: 0, defaultUser: '', phase1Ready: true, isRelational: true, hasSchemas: false, hasEvents: false, hasFile: true, hasTriggers: true },
  { id: 'mssql', label: 'SQL Server', shortLabel: 'MSSQL', defaultPort: 1433, defaultUser: 'sa', phase1Ready: true, isRelational: true, hasSchemas: true, hasEvents: false, hasFile: false, hasProcedures: true, hasSequences: true, hasTriggers: true },
  { id: 'oracle', label: 'Oracle', shortLabel: 'Oracle', defaultPort: 1521, defaultUser: 'system', phase1Ready: true, isRelational: true, hasSchemas: true, hasEvents: false, hasFile: false, hasMaterializedViews: true, hasProcedures: true, hasSequences: true, hasTriggers: true },
  { id: 'mongodb', label: 'MongoDB', shortLabel: 'Mongo', defaultPort: 27017, defaultUser: 'admin', phase1Ready: true, isRelational: false, hasSchemas: false, hasEvents: false, hasFile: false, isDocument: true },
  { id: 'redis', label: 'Redis', shortLabel: 'Redis', defaultPort: 6379, defaultUser: '', phase1Ready: true, isRelational: false, hasSchemas: false, hasEvents: false, hasFile: false },
];

export function getEngineMeta(engine: DbEngine): DbEngineMeta {
  return DB_ENGINES.find((item) => item.id === engine) ?? DB_ENGINES[0];
}

export const DB_ENV_META: Record<DbEnvTag, DbEnvMeta> = {
  dev: { id: 'dev', label: '开发', badgeTone: 'good', colorHex: '#2f9e6f' },
  test: { id: 'test', label: '测试', badgeTone: 'info', colorHex: '#3b82f6' },
  staging: { id: 'staging', label: '预发', badgeTone: 'warn', colorHex: '#d97706' },
  prod: { id: 'prod', label: '生产', badgeTone: 'error', colorHex: '#dc2626' },
};

export const DB_OBJECT_KIND_LABELS: Record<DbObjectKind, string> = {
  database: '数据库',
  schema: '模式 (Schema)',
  table: '表',
  view: '视图',
  materialized_view: '物化视图',
  function: '函数',
  procedure: '存储过程',
  trigger: '触发器',
  event: '事件',
  sequence: '序列',
  index: '索引',
  collection: '集合',
  redis_db: 'Redis DB',
  redis_key: 'Redis Key',
};

export const DB_PROFILE_KIND_LABELS: Record<DbProfileKind, string> = {
  import: '导入方案',
  export: '导出方案',
  transfer: '数据传输',
  schema_sync: '结构同步',
  data_sync: '数据同步',
  backup: '备份方案',
  data_gen: '数据生成',
  dump_sql: '转储 SQL',
};

export const DB_MAINTAIN_ACTION_LABELS: Record<DbMaintainAction, string> = {
  analyze: '分析统计 (ANALYZE)',
  optimize: '优化碎片 (OPTIMIZE)',
  vacuum: '回收空间 (VACUUM)',
  reindex: '重建索引 (REINDEX)',
  check: '检查完整性 (CHECK)',
  repair: '修复表 (REPAIR)',
};

export const DB_DATA_FORMAT_META: Record<DbDataFileFormat, { label: string; ext: string; supportsDelimiter?: boolean; supportsSheet?: boolean }> = {
  csv: { label: 'CSV 逗号分隔', ext: '.csv', supportsDelimiter: true },
  tsv: { label: 'TSV 制表符分隔', ext: '.tsv', supportsDelimiter: true },
  txt: { label: 'TXT 纯文本分隔', ext: '.txt', supportsDelimiter: true },
  xlsx: { label: 'Excel 工作簿 (.xlsx)', ext: '.xlsx', supportsSheet: true },
  json: { label: 'JSON 数组', ext: '.json' },
  ndjson: { label: 'NDJSON 逐行 JSON', ext: '.ndjson' },
  xml: { label: 'XML 文档', ext: '.xml' },
  html: { label: 'HTML 表格', ext: '.html' },
  sql: { label: 'SQL 脚本', ext: '.sql' },
};

export const DB_BACKUP_FORMAT_LABELS: Record<DbBackupFormat, string> = {
  sql: 'SQL 逻辑快照 (.sql)',
  sql_gz: '压缩 SQL 快照 (.sql.gz)',
  native: '数据库原生工具格式',
  custom: 'PostgreSQL Custom (.dump)',
  tar: '归档 TAR (.tar)',
  archive: 'MongoDB Archive (.archive)',
  sqlite_file: 'SQLite 文件快照 (.db)',
  json: 'JSON 集合备份 (.json)',
  bson: 'BSON 备份 (.bson)',
};

export const DB_ROADMAP_TOOLS: readonly DbRoadmapTool[] = [
  { id: 'conn_io', actionId: 'import_connections', label: '导入 / 导出连接配置', phase: 'Phase 5', category: 'workspace', description: '导出脱敏连接拓扑或兼容导入外部连接配置文件。' },
  { id: 'workspace_io', actionId: 'export_workspace', label: '加密工作区同步', phase: 'Phase 5', category: 'workspace', description: '本地加密工作区包导入导出及 Git / WebDAV 团队协同。' },
];

export function findRoadmapToolByAction(action: MenuActionId): DbRoadmapTool | undefined {
  if (action === 'export_connections') return DB_ROADMAP_TOOLS.find((t) => t.id === 'conn_io');
  if (action === 'import_workspace') return DB_ROADMAP_TOOLS.find((t) => t.id === 'workspace_io');
  return DB_ROADMAP_TOOLS.find((t) => t.actionId === action);
}

export function isLobRef(value: DbCellValue): value is DbLobRef {
  return Boolean(value && typeof value === 'object' && '__rdLob' in value && value.__rdLob === true);
}

export function cellToPlainText(value: DbCellValue): string {
  if (value === null || value === undefined) return '';
  if (isLobRef(value)) return value.preview;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function cellDisplaySummary(value: DbCellValue): string {
  if (value === null || value === undefined) return 'NULL';
  if (isLobRef(value)) {
    const kind = value.binary ? 'BLOB' : '大文本';
    return `[${kind} · ${value.totalBytes} B] ${value.preview.slice(0, 60)}`;
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function quoteIdent(name: string, engine: DbEngine): string {
  if (engine === 'mysql' || engine === 'mariadb') {
    return `\`${name.replace(/`/g, '``')}\``;
  }
  if (engine === 'mssql') {
    return `[${name.replace(/\]/g, ']]')}]`;
  }
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteSqlLiteral(value: DbCellValue): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (isLobRef(value)) {
    return `'${value.preview.replace(/'/g, "''")}'`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function serializeRowsToTsv(columns: string[], rows: DbCellValue[][]): string {
  const esc = (val: DbCellValue) => (val === null ? 'NULL' : cellToPlainText(val).replace(/\t/g, ' ').replace(/\r?\n/g, ' '));
  return [columns.join('\t'), ...rows.map((row) => row.map(esc).join('\t'))].join('\n');
}

export function serializeRowsToCsv(columns: string[], rows: DbCellValue[][]): string {
  const esc = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const rowText = (row: DbCellValue[]) => row.map((cell) => (cell === null ? '' : esc(cellToPlainText(cell)))).join(',');
  return [columns.map(esc).join(','), ...rows.map(rowText)].join('\n');
}

export function serializeRowsToJson(columns: string[], rows: DbCellValue[][]): string {
  const objects = rows.map((row) => {
    const record: Record<string, unknown> = {};
    columns.forEach((col, index) => {
      const value = row[index];
      record[col] = isLobRef(value) ? value.preview : value;
    });
    return record;
  });
  return JSON.stringify(objects, null, 2);
}

export function serializeRowsToInsertSql(table: string, columns: string[], rows: DbCellValue[][], engine: DbEngine): string {
  const quotedTable = quoteIdent(table, engine);
  const quotedCols = columns.map((col) => quoteIdent(col, engine)).join(', ');
  return rows
    .map((row) => `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${row.map(quoteSqlLiteral).join(', ')});`)
    .join('\n');
}

export function serializeRowsToUpdateSql(
  table: string,
  columns: string[],
  primaryKey: string[],
  rows: DbCellValue[][],
  engine: DbEngine,
): string {
  const quotedTable = quoteIdent(table, engine);
  const pkCols = primaryKey.length > 0 ? primaryKey : columns.slice(0, 1);
  return rows
    .map((row) => {
      const sets: string[] = [];
      const wheres: string[] = [];
      columns.forEach((col, index) => {
        const expr = `${quoteIdent(col, engine)} = ${quoteSqlLiteral(row[index] ?? null)}`;
        if (pkCols.includes(col)) {
          wheres.push(row[index] === null ? `${quoteIdent(col, engine)} IS NULL` : expr);
        } else {
          sets.push(expr);
        }
      });
      const setPart = sets.length > 0 ? sets.join(', ') : `${quoteIdent(columns[0] ?? 'id', engine)} = ${quoteSqlLiteral(row[0] ?? null)}`;
      const wherePart = wheres.length > 0 ? wheres.join(' AND ') : '1 = 0';
      return `UPDATE ${quotedTable} SET ${setPart} WHERE ${wherePart};`;
    })
    .join('\n');
}

export function serializeValuesToWhereIn(column: string, values: DbCellValue[], engine: DbEngine): string {
  const nonNull = values.filter((v) => v !== null && v !== undefined);
  const unique = Array.from(new Set(nonNull.map(quoteSqlLiteral)));
  if (unique.length === 0) return `${quoteIdent(column, engine)} IS NULL`;
  return `${quoteIdent(column, engine)} IN (${unique.join(', ')})`;
}

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']);
const MAX_PREVIEW_IMAGE_BASE64 = 1024 * 1024; // 1 MiB base64 safety cap for inline data: URL

export function buildSafeImageDataUrl(mimeHint: string | undefined, base64Data: string | undefined): string | undefined {
  if (!mimeHint || !base64Data) return undefined;
  const normalizedMime = mimeHint.trim().toLowerCase().split(';')[0];
  if (!ALLOWED_IMAGE_MIMES.has(normalizedMime)) return undefined;
  const cleaned = base64Data.replace(/\s+/g, '');
  if (!cleaned || cleaned.length > MAX_PREVIEW_IMAGE_BASE64) return undefined;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return undefined;
  return `data:${normalizedMime};base64,${cleaned}`;
}

export function toHexDump(textOrHex: string, alreadyHex = false): string {
  const hex = alreadyHex
    ? textOrHex.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    : Array.from(new TextEncoder().encode(textOrHex), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const lines: string[] = [];
  for (let offset = 0; offset < hex.length; offset += 32) {
    const chunk = hex.slice(offset, offset + 32);
    const bytes = chunk.match(/.{1,2}/g) ?? [];
    const addr = (offset / 2).toString(16).padStart(8, '0');
    const ascii = bytes
      .map((pair) => {
        const code = Number.parseInt(pair, 16);
        return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '.';
      })
      .join('');
    lines.push(`${addr}  ${bytes.join(' ').padEnd(47, ' ')}  |${ascii}|`);
  }
  return lines.join('\n') || '(空)';
}

export function extractCurrentStatement(sqlText: string, cursorOffset: number): string {
  const text = sqlText;
  if (!text.trim()) return '';
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  const segments: Array<{ start: number; end: number; text: string }> = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
    }
    if (ch === '\'' && !inDouble) {
      if (inSingle && next === '\'') {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === ';' && !inSingle && !inDouble) {
      const part = text.slice(start, i + 1);
      if (part.trim()) segments.push({ start, end: i + 1, text: part.trim() });
      start = i + 1;
    }
  }
  const tail = text.slice(start);
  if (tail.trim()) segments.push({ start, end: text.length, text: tail.trim() });
  if (segments.length === 0) return text.trim();
  const match = segments.find((seg) => cursorOffset >= seg.start && cursorOffset <= seg.end);
  return (match ?? segments[segments.length - 1]).text;
}

export interface RedisTreeNode {
  id: string;
  label: string;
  fullPath: string;
  isFolder: boolean;
  keySummary?: DbRedisKeySummary;
  children: RedisTreeNode[];
  keyCount: number;
}

export function buildRedisKeyTree(keys: DbRedisKeySummary[], separator = ':'): RedisTreeNode[] {
  const sep = separator || ':';
  const root: RedisTreeNode[] = [];
  const folderMap = new Map<string, RedisTreeNode>();

  for (const item of keys) {
    const parts = item.key.split(sep);
    if (parts.length <= 1) {
      root.push({
        id: `key:${item.key}`,
        label: item.key,
        fullPath: item.key,
        isFolder: false,
        keySummary: item,
        children: [],
        keyCount: 1,
      });
      continue;
    }

    let currentList = root;
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}${sep}${parts[i]}` : parts[i];
      let folder = folderMap.get(prefix);
      if (!folder) {
        folder = {
          id: `ns:${prefix}`,
          label: parts[i] || '(空前缀)',
          fullPath: prefix,
          isFolder: true,
          children: [],
          keyCount: 0,
        };
        folderMap.set(prefix, folder);
        currentList.push(folder);
      }
      folder.keyCount += 1;
      currentList = folder.children;
    }

    currentList.push({
      id: `key:${item.key}`,
      label: parts[parts.length - 1] || item.key,
      fullPath: item.key,
      isFolder: false,
      keySummary: item,
      children: [],
      keyCount: 1,
    });
  }

  const sortNodes = (nodes: RedisTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    for (const node of nodes) {
      if (node.children.length > 0) sortNodes(node.children);
    }
  };
  sortNodes(root);
  return root;
}

export function connectionToDraft(conn: DbConnection): DbConnectionDraft {
  return {
    id: conn.id,
    ...(conn.groupId ? { groupId: conn.groupId } : {}),
    name: conn.name,
    engine: conn.engine,
    ...(conn.dialectVariant ? { dialectVariant: conn.dialectVariant } : {}),
    ...(conn.color ? { color: conn.color } : {}),
    envTag: conn.envTag,
    readOnly: conn.readOnly,
    safeMode: conn.safeMode,
    ...(conn.host ? { host: conn.host } : {}),
    ...(conn.engine === 'sqlite' ? {} : { port: conn.port }),
    ...(conn.databaseName ? { databaseName: conn.databaseName } : {}),
    ...(conn.remoteFilePath ? { remoteFilePath: conn.remoteFilePath } : {}),
    ...(conn.username ? { username: conn.username } : {}),
    authMode: conn.authMode,
    transportMode: conn.transportMode,
    ...(conn.sshHostId ? { sshHostId: conn.sshHostId } : {}),
    ...(conn.sshTunnelId ? { sshTunnelId: conn.sshTunnelId } : {}),
    ...(conn.sshTunnel ? {
      sshTunnel: {
        id: conn.sshTunnel.id,
        name: conn.sshTunnel.name,
        address: conn.sshTunnel.address,
        port: conn.sshTunnel.port,
        username: conn.sshTunnel.username,
        auth: conn.sshTunnel.auth,
      },
    } : {}),
    tlsMode: conn.tlsMode,
    ...(conn.tls ? {
      tls: {
        mode: conn.tls.mode,
        ...(conn.tls.serverName ? { serverName: conn.tls.serverName } : {}),
        ...(conn.tls.minVersion ? { minVersion: conn.tls.minVersion } : {}),
        ...(conn.tls.allowLegacyTls !== undefined ? { allowLegacyTls: conn.tls.allowLegacyTls } : {}),
      },
    } : {}),
    ...(conn.httpTunnel ? {
      httpTunnel: {
        url: conn.httpTunnel.url,
        ...(conn.httpTunnel.authMode ? { authMode: conn.httpTunnel.authMode } : {}),
        ...(conn.httpTunnel.username ? { username: conn.httpTunnel.username } : {}),
        ...(conn.httpTunnel.allowInsecureHttp !== undefined ? { allowInsecureHttp: conn.httpTunnel.allowInsecureHttp } : {}),
      },
    } : {}),
    ...(conn.options ? { options: conn.options } : {}),
    ...(conn.sourceHostId ? { sourceHostId: conn.sourceHostId } : {}),
    ...(conn.sourceAppId ? { sourceAppId: conn.sourceAppId } : {}),
    sortOrder: conn.sortOrder,
  };
}

export function cleanConnectionDraftForRpc(draft: DbConnectionDraft): DbConnectionDraft {
  const out: DbConnectionDraft = {
    name: draft.name.trim(),
    engine: draft.engine,
    transportMode: draft.transportMode,
  };
  if (draft.id) out.id = draft.id;
  if (draft.groupId) out.groupId = draft.groupId;
  if (draft.dialectVariant) out.dialectVariant = draft.dialectVariant;
  if (draft.color) out.color = draft.color;
  if (draft.envTag) out.envTag = draft.envTag;
  if (draft.readOnly !== undefined) out.readOnly = draft.readOnly;
  if (draft.safeMode !== undefined) out.safeMode = draft.safeMode;
  if (draft.engine === 'sqlite') {
    if (draft.fileToken) out.fileToken = draft.fileToken;
    if (draft.remoteFilePath?.trim()) out.remoteFilePath = draft.remoteFilePath.trim();
  } else {
    if (draft.host?.trim()) out.host = draft.host.trim();
    if (typeof draft.port === 'number' && Number.isInteger(draft.port) && draft.port >= 1 && draft.port <= 65535) {
      out.port = draft.port;
    }
  }
  if (draft.databaseName?.trim()) out.databaseName = draft.databaseName.trim();
  if (draft.username?.trim()) out.username = draft.username.trim();
  if (draft.authMode) out.authMode = draft.authMode;
  if (draft.password !== undefined && draft.password !== '') {
    out.password = draft.password;
    out.rememberPassword = Boolean(draft.rememberPassword);
  } else if (draft.clearPassword) {
    out.clearPassword = true;
  }
  if (draft.transportMode === 'relaydock_host' && draft.sshHostId) {
    out.sshHostId = draft.sshHostId;
  }
  if (draft.transportMode === 'standalone_ssh') {
    if (draft.sshTunnelId) out.sshTunnelId = draft.sshTunnelId;
    if (draft.sshTunnel && draft.sshTunnel.address.trim() && draft.sshTunnel.username.trim()) {
      out.sshTunnel = {
        ...(draft.sshTunnel.id ? { id: draft.sshTunnel.id } : {}),
        ...(draft.sshTunnel.name?.trim() ? { name: draft.sshTunnel.name.trim() } : {}),
        address: draft.sshTunnel.address.trim(),
        port: Number.isInteger(draft.sshTunnel.port) ? draft.sshTunnel.port : 22,
        username: draft.sshTunnel.username.trim(),
        auth: draft.sshTunnel.auth,
        ...(draft.sshTunnel.secret ? { secret: draft.sshTunnel.secret } : {}),
        ...(draft.sshTunnel.auth === 'key' && draft.sshTunnel.keyToken ? { keyToken: draft.sshTunnel.keyToken } : {}),
        ...(draft.sshTunnel.remember !== undefined ? { remember: draft.sshTunnel.remember } : {}),
      };
    }
  }
  if (draft.tlsMode) out.tlsMode = draft.tlsMode;
  if (draft.tls) {
    out.tls = {
      mode: draft.tls.mode,
      ...(draft.tls.serverName?.trim() ? { serverName: draft.tls.serverName.trim() } : {}),
      ...(draft.tls.minVersion ? { minVersion: draft.tls.minVersion } : {}),
      ...(draft.tls.allowLegacyTls !== undefined ? { allowLegacyTls: draft.tls.allowLegacyTls } : {}),
      ...(draft.tls.caToken ? { caToken: draft.tls.caToken } : {}),
      ...(draft.tls.certToken ? { certToken: draft.tls.certToken } : {}),
      ...(draft.tls.keyToken ? { keyToken: draft.tls.keyToken } : {}),
      ...(draft.tls.keyPassphrase ? { keyPassphrase: draft.tls.keyPassphrase } : {}),
      ...(draft.tls.clearCa ? { clearCa: true } : {}),
      ...(draft.tls.clearCert ? { clearCert: true } : {}),
      ...(draft.tls.clearKey ? { clearKey: true } : {}),
      ...(draft.tls.clearKeyPassphrase ? { clearKeyPassphrase: true } : {}),
    };
  }
  if (draft.transportMode === 'http_tunnel' && draft.httpTunnel?.url.trim()) {
    out.httpTunnel = {
      url: draft.httpTunnel.url.trim(),
      ...(draft.httpTunnel.authMode ? { authMode: draft.httpTunnel.authMode } : {}),
      ...(draft.httpTunnel.username?.trim() ? { username: draft.httpTunnel.username.trim() } : {}),
      ...(draft.httpTunnel.secret ? { secret: draft.httpTunnel.secret } : {}),
      ...(draft.httpTunnel.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      ...(draft.httpTunnel.clearSecret ? { clearSecret: true } : {}),
    };
  }
  const cleanedOptions = cleanEngineOptionsForRpc(draft.options);
  if (cleanedOptions) out.options = cleanedOptions;
  if (draft.sourceHostId) out.sourceHostId = draft.sourceHostId;
  if (draft.sourceAppId) out.sourceAppId = draft.sourceAppId;
  if (typeof draft.sortOrder === 'number') out.sortOrder = draft.sortOrder;
  return out;
}

function stripEmptyFields<T extends object>(obj: T | undefined): T | undefined {
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === '') continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? (out as T) : undefined;
}

export function cleanEngineOptionsForRpc(options: DbEngineOptions | undefined): DbEngineOptions | undefined {
  if (!options) return undefined;
  const out: DbEngineOptions = {};
  const mysql = stripEmptyFields(options.mysql);
  const mariadb = stripEmptyFields(options.mariadb);
  const postgresql = stripEmptyFields(options.postgresql);
  const sqlite = stripEmptyFields(options.sqlite);
  const redis = stripEmptyFields(options.redis);
  const mssql = stripEmptyFields(options.mssql);
  const oracle = stripEmptyFields(options.oracle);
  const mongodb = stripEmptyFields(options.mongodb);
  if (mysql) out.mysql = mysql;
  if (mariadb) out.mariadb = mariadb;
  if (postgresql) out.postgresql = postgresql;
  if (sqlite) out.sqlite = sqlite;
  if (redis) out.redis = redis;
  if (mssql) out.mssql = mssql;
  if (oracle) out.oracle = oracle;
  if (mongodb) out.mongodb = mongodb;
  if (options.useGlobalProxy !== undefined) out.useGlobalProxy = options.useGlobalProxy;
  if (typeof options.keepAliveSeconds === 'number' && Number.isFinite(options.keepAliveSeconds)) {
    out.keepAliveSeconds = options.keepAliveSeconds;
  }
  if (options.databaseWhitelist?.length) out.databaseWhitelist = options.databaseWhitelist;
  if (options.databaseBlacklist?.length) out.databaseBlacklist = options.databaseBlacklist;
  return Object.keys(out).length > 0 ? out : undefined;
}

const SAFE_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function sanitizeDefaultFileName(stem: string | undefined, ext: string, fallback = 'export'): string {
  const cleanExtRaw = ext.trim().replace(/[^A-Za-z0-9.]/g, '').replace(/\.{2,}/g, '.');
  const cleanExt = cleanExtRaw ? (cleanExtRaw.startsWith('.') ? cleanExtRaw : `.${cleanExtRaw}`) : '';
  const safeFallback = fallback.replace(/[^A-Za-z0-9_-]/g, '') || 'export';
  const maxStemLen = Math.max(1, 128 - cleanExt.length);

  const rawStem = (stem ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[._-]+$/, '');

  let normalizedStem = rawStem;
  if (cleanExt) {
    const extLower = cleanExt.toLowerCase();
    while (normalizedStem.length > extLower.length && normalizedStem.toLowerCase().endsWith(extLower)) {
      normalizedStem = normalizedStem.slice(0, -cleanExt.length).replace(/[._-]+$/, '');
    }
    if (normalizedStem.toLowerCase() === extLower) {
      normalizedStem = '';
    }
  }

  const chosenStem = (normalizedStem || safeFallback).slice(0, maxStemLen).replace(/[._-]+$/, '') || safeFallback.slice(0, maxStemLen);
  const candidate = `${chosenStem}${cleanExt}`;
  if (SAFE_FILE_NAME_RE.test(candidate) && !candidate.includes('..')) {
    return candidate;
  }
  return `${safeFallback.slice(0, maxStemLen)}${cleanExt}`;
}

export function lobPreviewByteLength(preview: string, encoding: 'utf8' | 'hex' | 'base64'): number {
  if (!preview) return 0;
  if (encoding === 'hex') {
    const clean = preview.replace(/\s+/g, '');
    return Math.floor(clean.length / 2);
  }
  if (encoding === 'base64') {
    const clean = preview.replace(/\s+/g, '');
    if (!clean) return 0;
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  }
  return new TextEncoder().encode(preview).byteLength;
}

export function isDangerousConfirmationError(code: string | undefined): boolean {
  return code === 'DB_CONFIRMATION_REQUIRED' || code === 'DB_CONFIRM_REQUIRED' || code === 'DB_DANGEROUS_SQL';
}

export function isRedisDangerousCommand(command: string): boolean {
  const head = command.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
  return head === 'FLUSHALL' || head === 'FLUSHDB';
}

export function suggestConfigPathForEngine(engine: DbEngine, os?: string): string | undefined {
  const isWin = (os ?? '').toLowerCase().includes('windows');
  if (isWin) return undefined;
  switch (engine) {
    case 'mysql': return '/etc/mysql/my.cnf';
    case 'mariadb': return '/etc/mysql/mariadb.conf.d/50-server.cnf';
    case 'redis': return '/etc/redis/redis.conf';
    case 'postgresql': return '/etc/postgresql/16/main/postgresql.conf';
    case 'mongodb': return '/etc/mongod.conf';
    case 'mssql': return '/var/opt/mssql/mssql.conf';
    default: return undefined;
  }
}

export function makeNodeKey(connectionId: string, database?: string, schema?: string, kind?: string): string {
  return [connectionId, database ?? '', schema ?? '', kind ?? ''].join('::');
}

export interface NamedParamToken {
  name: string;
  start: number;
  end: number;
}

function scanNamedSqlParamTokens(sql: string): NamedParamToken[] {
  const tokens: NamedParamToken[] = [];
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i++; continue; }
      if (ch === '\'') {
        if (next === '\'') { i++; continue; }
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === '`' && next === '`') { i++; continue; }
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === '-' && next === '-') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === '\'') { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inBacktick = true; continue; }

    // {{param_name}}
    if (ch === '{' && next === '{') {
      const m = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/.exec(sql.slice(i));
      if (m) {
        tokens.push({ name: m[1], start: i, end: i + m[0].length });
        i += m[0].length - 1;
        continue;
      }
    }

    // :param_name (skip PostgreSQL ::type cast and := assignment)
    if (ch === ':') {
      const prev = i > 0 ? sql[i - 1] : '';
      if (prev === ':' || next === ':' || next === '=') continue;
      if (prev && /[A-Za-z0-9_]/.test(prev)) continue;
      const m = /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(i));
      if (m) {
        tokens.push({ name: m[1], start: i, end: i + m[0].length });
        i += m[0].length - 1;
      }
    }
  }
  return tokens;
}

export function extractNamedSqlParams(sql: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const tok of scanNamedSqlParamTokens(sql)) {
    if (!seen.has(tok.name)) {
      seen.add(tok.name);
      names.push(tok.name);
    }
  }
  return names;
}

export interface BoundSqlParamValue {
  value: string;
  isNull?: boolean;
  type?: 'auto' | 'string' | 'number' | 'boolean';
}

export function bindNamedSqlParams(sql: string, values: Record<string, BoundSqlParamValue>): string {
  const tokens = scanNamedSqlParamTokens(sql);
  if (tokens.length === 0) return sql;
  let out = '';
  let cursor = 0;
  for (const tok of tokens) {
    out += sql.slice(cursor, tok.start);
    const entry = values[tok.name];
    let replacement = 'NULL';
    if (entry && !entry.isNull) {
      const mode = entry.type ?? 'auto';
      const trimmed = entry.value.trim();
      if (mode === 'number') {
        const n = Number(trimmed);
        replacement = Number.isFinite(n) && trimmed !== '' ? String(n) : quoteSqlLiteral(entry.value);
      } else if (mode === 'boolean') {
        replacement = /^(true|1|yes)$/i.test(trimmed) ? 'TRUE' : 'FALSE';
      } else if (mode === 'string') {
        replacement = quoteSqlLiteral(entry.value);
      } else {
        if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
          replacement = trimmed;
        } else if (/^(true|false)$/i.test(trimmed)) {
          replacement = trimmed.toUpperCase();
        } else {
          replacement = quoteSqlLiteral(entry.value);
        }
      }
    }
    out += replacement;
    cursor = tok.end;
  }
  out += sql.slice(cursor);
  return out;
}

export interface ColumnLocalStats {
  count: number;
  nonNull: number;
  numericCount: number;
  sum?: number;
  avg?: number;
  min?: number;
  max?: number;
}

export function computeColumnStats(values: DbCellValue[]): ColumnLocalStats {
  let nonNull = 0;
  let numericCount = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  for (const v of values) {
    if (v === null || v === undefined) continue;
    nonNull++;
    if (isLobRef(v) || typeof v === 'boolean') continue;
    const numVal = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : Number.NaN);
    if (Number.isFinite(numVal)) {
      numericCount++;
      sum += numVal;
      if (numVal < min) min = numVal;
      if (numVal > max) max = numVal;
    }
  }
  if (numericCount === 0) {
    return { count: values.length, nonNull, numericCount: 0 };
  }
  return {
    count: values.length,
    nonNull,
    numericCount,
    sum,
    avg: sum / numericCount,
    min,
    max,
  };
}

export function isMongoEmptyFilter(filterJson: string | undefined): boolean {
  const trimmed = (filterJson ?? '').trim();
  if (!trimmed) return true;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed as Record<string, unknown>).length === 0);
  } catch {
    return false;
  }
}

export function splitFileNameExt(fileName: string): { stem: string; ext: string } {
  const trimmed = fileName.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return { stem: trimmed, ext: '' };
  return { stem: trimmed.slice(0, dot), ext: trimmed.slice(dot) };
}

export function parseRemoteBackupPath(storagePath: string | undefined): { hostId: string; remotePath: string } | undefined {
  const trimmed = (storagePath ?? '').trim();
  if (!trimmed.startsWith('remote://')) return undefined;
  const rest = trimmed.slice('remote://'.length);
  if (!rest) return undefined;
  const slashIdx = rest.indexOf('/');
  const colonIdx = rest.indexOf(':');
  let hostId = '';
  let remotePath = '';
  if (colonIdx > 0 && (slashIdx < 0 || colonIdx < slashIdx)) {
    hostId = rest.slice(0, colonIdx).trim();
    remotePath = rest.slice(colonIdx + 1).trim();
  } else if (slashIdx > 0) {
    hostId = rest.slice(0, slashIdx).trim();
    remotePath = rest.slice(slashIdx).trim();
  } else {
    return undefined;
  }
  if (!hostId || !remotePath) return undefined;
  return { hostId, remotePath };
}

export interface DbDataGenGeneratorMeta {
  id: DbDataGenGenerator;
  label: string;
  category: 'numeric' | 'date' | 'faker' | 'pattern' | 'relation' | 'fixed';
  hint: string;
}

export const DB_DATAGEN_GENERATOR_META: readonly DbDataGenGeneratorMeta[] = [
  { id: 'sequence', label: '递增序列 (sequence)', category: 'numeric', hint: '按起始值、步长和可选前缀递增' },
  { id: 'int_range', label: '随机整数 (int_range)', category: 'numeric', hint: '在 [min, max] 区间均匀生成整数' },
  { id: 'float_range', label: '随机小数 (float_range)', category: 'numeric', hint: '在 [min, max] 区间生成浮点数' },
  { id: 'normal', label: '正态分布 (normal)', category: 'numeric', hint: '按均值 mean 与标准差 stdDev 生成' },
  { id: 'date_range', label: '日期范围 (date_range)', category: 'date', hint: '在 startDate 与 endDate 之间随机日期时间' },
  { id: 'faker_cn_name', label: '中文姓名 (faker_cn_name)', category: 'faker', hint: '内置中文常见姓氏与姓名库' },
  { id: 'faker_name', label: '英文姓名 (faker_name)', category: 'faker', hint: '随机生成英文人名' },
  { id: 'faker_phone', label: '中国手机号 (faker_phone)', category: 'faker', hint: '11 位仿真手机号码' },
  { id: 'faker_email', label: '电子邮箱 (faker_email)', category: 'faker', hint: '随机邮箱地址' },
  { id: 'faker_address', label: '中文地址 (faker_address)', category: 'faker', hint: '内置省市区街道仿真地址' },
  { id: 'faker_company', label: '中文公司名 (faker_company)', category: 'faker', hint: '随机企业机构名称' },
  { id: 'faker_uuid', label: 'UUID (faker_uuid)', category: 'faker', hint: '标准 UUID v4 字符串' },
  { id: 'faker_ip', label: 'IP 地址 (faker_ip)', category: 'faker', hint: '随机 IPv4 地址' },
  { id: 'faker_url', label: 'URL 链接 (faker_url)', category: 'faker', hint: '随机 HTTP/HTTPS 网址' },
  { id: 'faker_text', label: '随机文本 (faker_text)', category: 'faker', hint: '生成描述/备注短文本' },
  { id: 'regex', label: '正则表达式 (regex)', category: 'pattern', hint: '按受控正则模式生成匹配字符串' },
  { id: 'enum', label: '枚举权重 (enum)', category: 'pattern', hint: '从候选值列表按可选权重抽样' },
  { id: 'fk_sample', label: '外键采样 (fk_sample)', category: 'relation', hint: '从父表已有或刚生成的键集合采样' },
  { id: 'const', label: '固定常量 (const)', category: 'fixed', hint: '每行填入相同固定值' },
  { id: 'expr', label: '表达式模板 (expr)', category: 'pattern', hint: '按模板表达式生成字段值' },
];

export const DB_ADMIN_ACTION_LABELS: Record<DbAdminChangeAction, string> = {
  create_user: '新建用户',
  alter_user: '修改用户属性',
  drop_user: '删除用户',
  set_password: '修改密码',
  create_role: '新建角色',
  drop_role: '删除角色',
  grant: '授予权限 / 角色',
  revoke: '撤销权限 / 角色',
  redis_acl_set: '更新 Redis ACL 规则',
  redis_acl_del: '删除 Redis ACL 用户',
};

export const DB_PRIVILEGE_SCOPE_LABELS: Record<DbPrivilegeScope, string> = {
  global: '全局 (Global)',
  database: '数据库 (Database)',
  schema: '模式 (Schema)',
  table: '表 / 视图 (Table)',
  column: '列级 (Column)',
  routine: '函数 / 过程 (Routine)',
  collection: '集合 (Collection)',
  redis_acl: 'Redis ACL',
};

export const DB_SEARCH_SCOPE_LABELS: Record<DbSearchScope, string> = {
  objects: '对象与源码',
  data: '表数据内容',
  both: '全部（对象 + 数据）',
};

export const DB_SEARCH_MATCH_MODE_LABELS: Record<DbSearchMatchMode, string> = {
  contains: '包含',
  exact: '精确',
  regex: '正则',
};

export const DB_SEARCH_HIT_KIND_LABELS: Record<DbSearchHitKind, string> = {
  object: '对象',
  column: '列',
  source: '源码',
  data: '数据行',
  redis_key: 'Redis Key',
};

export function computeFkTopoOrder(
  tables: string[],
  parentDepsByTable: Record<string, string[]>,
): { order: string[]; hasCycle: boolean; cycleTables: string[] } {
  const tableSet = new Set(tables);
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of tables) {
    inDegree.set(t, 0);
    children.set(t, []);
  }
  for (const t of tables) {
    const parents = Array.from(new Set(parentDepsByTable[t] ?? [])).filter((p) => p !== t && tableSet.has(p));
    inDegree.set(t, parents.length);
    for (const p of parents) {
      children.get(p)!.push(t);
    }
  }
  const queue = tables.filter((t) => (inDegree.get(t) ?? 0) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const child of children.get(cur) ?? []) {
      const next = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  const remaining = tables.filter((t) => !order.includes(t));
  return {
    order: [...order, ...remaining],
    hasCycle: remaining.length > 0,
    cycleTables: remaining,
  };
}

export function formatUptimeSeconds(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return '—';
  const total = Math.floor(sec);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${mins}分`;
  return `${mins}分 ${total % 60}秒`;
}

export function parseRedisDbFromLabel(label: string | undefined, fallback = 0): number {
  if (!label) return fallback;
  const match = /(\d+)/.exec(label.trim());
  if (!match) return fallback;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 1024 ? parsed : fallback;
}

export const DB_MODEL_TYPE_LABELS: Record<DbModelType, string> = {
  conceptual: '概念模型',
  logical: '逻辑模型',
  physical: '物理模型',
};

export const DB_ER_NOTATION_LABELS: Record<DbErNotation, string> = {
  crows_foot: "Crow's Foot",
  idef1x: 'IDEF1X',
  uml: 'UML',
};

export const DB_BI_CHART_TYPE_LABELS: Record<DbBiChartType, string> = {
  bar: '柱状图',
  stacked_bar: '堆叠柱状图',
  line: '折线图',
  area: '面积图',
  pie: '饼图',
  donut: '环形图',
  scatter: '散点图',
  heatmap: '热力图',
  funnel: '漏斗图',
  radar: '雷达图',
  kpi: 'KPI 指标卡',
  pivot: '透视表',
  table: '明细表',
};

export const DB_BI_AGGREGATION_LABELS: Record<DbBiAggregationOp, string> = {
  count: '计数 (COUNT)',
  count_distinct: '去重计数 (COUNT DISTINCT)',
  sum: '求和 (SUM)',
  avg: '平均值 (AVG)',
  min: '最小值 (MIN)',
  max: '最大值 (MAX)',
};

export const DB_BI_FILTER_OPERATOR_LABELS: Record<DbBiFilterOperator, string> = {
  eq: '等于 (=)',
  neq: '不等于 (!=)',
  gt: '大于 (>)',
  gte: '大于等于 (>=)',
  lt: '小于 (<)',
  lte: '小于等于 (<=)',
  contains: '包含',
  in: '在列表中 (IN)',
  not_in: '不在列表中 (NOT IN)',
  between: '区间 (BETWEEN)',
  is_null: '为空 (IS NULL)',
  is_not_null: '非空 (IS NOT NULL)',
};

export const DB_AUTOMATION_WEBHOOK_LABELS: Record<DbAutomationWebhookType, string> = {
  generic: '通用 Webhook (JSON)',
  wecom: '企业微信机器人',
  dingtalk: '钉钉群机器人',
  feishu: '飞书群机器人',
};

export const DB_AUTOMATION_RUN_STATE_LABELS: Record<DbAutomationRunState, { label: string; tone: 'neutral' | 'info' | 'good' | 'warn' | 'error' }> = {
  running: { label: '运行中', tone: 'info' },
  succeeded: { label: '成功', tone: 'good' },
  failed: { label: '失败', tone: 'error' },
  cancelled: { label: '已取消', tone: 'neutral' },
  interrupted: { label: '已中断', tone: 'warn' },
};

export const DB_AUTOMATION_STEP_STATE_LABELS: Record<DbAutomationStepState, { label: string; tone: 'neutral' | 'info' | 'good' | 'warn' | 'error' }> = {
  pending: { label: '等待中', tone: 'neutral' },
  running: { label: '执行中', tone: 'info' },
  succeeded: { label: '成功', tone: 'good' },
  failed: { label: '失败', tone: 'error' },
  skipped: { label: '已跳过', tone: 'warn' },
  cancelled: { label: '已取消', tone: 'neutral' },
};

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Valid 1x1 transparent PNG fallback when headless/test Canvas 2D context is unavailable.
export const FALLBACK_1X1_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function validateCronExpr5(expr: string): string | undefined {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return '标准 Cron 表达式需包含 5 个字段（分 时 日 月 周）。';
  const fieldRe = /^[0-9*,/-]+$/;
  for (const part of parts) {
    if (!fieldRe.test(part)) return `Cron 字段「${part}」包含不支持的字符。`;
  }
  return undefined;
}

export function describeCronExpr(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return '无效的 5 段 Cron 表达式';
  const [min, hour, dom, mon, dow] = parts;
  if (hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    if (min.startsWith('*/')) return `每隔 ${min.slice(2)} 分钟执行一次`;
    return `每小时第 ${min} 分执行`;
  }
  if (dom === '*' && mon === '*' && dow === '*') {
    return `每天 ${hour.padStart(2, '0')}:${min.padStart(2, '0')} 执行`;
  }
  if (dom === '*' && mon === '*' && dow !== '*') {
    const dowNames: Record<string, string> = {
      '0': '周日', '1': '周一', '2': '周二', '3': '周三', '4': '周四', '5': '周五', '6': '周六', '7': '周日',
    };
    return `每周 ${dowNames[dow] ?? `星期(${dow})`} ${hour.padStart(2, '0')}:${min.padStart(2, '0')} 执行`;
  }
  if (mon === '*' && dow === '*') {
    return `每月 ${dom} 日 ${hour.padStart(2, '0')}:${min.padStart(2, '0')} 执行`;
  }
  return `计划：分(${min}) 时(${hour}) 日(${dom}) 月(${mon}) 周(${dow})`;
}

