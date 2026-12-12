#!/usr/bin/env node
// Packages verified offline-resources/* directories into standalone .zip archives,
// builds resources-index.json / SHA256SUMS.txt / DOWNLOADS.md, and optionally
// publishes them to a dedicated GitHub Release (resources-v1, --latest=false).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { deflateRawSync } from 'node:zlib';

const DEFAULT_REPO = 'wy32428011/RelayDock';
const DEFAULT_RELEASE_TAG = 'resources-v1';
const DEFAULT_SOURCE_NAME = 'RelayDock 官方离线资源库';
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';

const MAX_FILES = 4096;
const MAX_FILE_BYTES = 2 * 1024 ** 3;
const MAX_BUNDLE_BYTES = 8 * 1024 ** 3;
const MAX_MANIFEST_BYTES = 2 * 1024 ** 2;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PATH_PART = /^[A-Za-z0-9._+@%~-]{1,120}$/;
const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const OS_VERSION_PATTERN = /^[0-9]+(?:\.[0-9]+){0,3}$/;
const PRECOMPRESSED_EXT = /\.(?:deb|rpm|tar\.gz|tgz|tar\.xz|tar\.bz2|zip|7z|gz|xz|bz2|exe|msi)$/i;
const SYSTEM_PACKAGE_APPS = new Set(['mysql', 'mariadb', 'redis', 'nginx', 'rabbitmq', 'mosquitto', 'docker']);
const LEGACY_BLOCKED_CENTOS7_ARM64 = new Set(['mysql', 'mariadb', 'redis', 'nginx', 'rabbitmq', 'mosquitto']);

const USAGE = [
  '用法：node scripts/publish-offline-resources.mjs [选项]',
  '',
  '选项：',
  '  --source-dir <路径>       离线资源源目录（默认 ./offline-resources）',
  '  --out-dir <路径>          打包输出目录（默认 ./artifacts/offline-resources-dist）',
  '  --filter <前缀列表>       逗号分隔的目录名前缀，用于增量重打包（如 docker-,mosquitto-）',
  '  --base-index <路径>       增量合并时作为基线的既有 resources-index.json 路径',
  '  --repo <owner/repo>       GitHub 仓库（默认 wy32428011/RelayDock）',
  '  --release-tag <tag>       独立离线资源 Release 标签（默认 resources-v1，绝不设为 Latest）',
  '  --source-name <名称>      写入索引的来源显示名称',
  '  --base-url <URL>          DOWNLOADS.md 链接前缀（默认按 GitHub Release 推算）',
  '  --publish-github          打包完成后通过 gh CLI 上传到独立 GitHub Release（强制 --latest=false）',
  '  --force-upload            发布时忽略远端摘要比对，强制重传所有选中的 .zip 资产',
  '  --help                    显示本帮助信息',
].join('\n');

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc, chunk) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    c = crcTable[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function safePath(name) {
  const parts = name.split('/');
  return name.length > 0 && name.length <= 240 && parts.length <= 16 &&
    parts.every(p => PATH_PART.test(p) && !p.endsWith('.') && !RESERVED_NAME.test(p));
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function hashAndCrcFile(absPath, expectedSize) {
  const fd = await open(absPath, 'r');
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw new Error(`不是普通文件：${absPath}`);
    const head = Buffer.alloc(Math.min(128, info.size));
    if (head.length > 0) {
      await fd.read(head, 0, head.length, 0);
      if (head.toString('utf8').startsWith(LFS_POINTER_PREFIX)) {
        throw new Error(`检测到 Git LFS 指针而非实体文件：${absPath}。请先在本机执行 git lfs pull 或通过 --source-dir 指定含真实离线包的目录。`);
      }
    }
    if (expectedSize !== undefined && info.size !== expectedSize) {
      throw new Error(`文件大小与 manifest.json 不一致（期望 ${expectedSize}，实际 ${info.size}）：${absPath}`);
    }
    const sha = createHash('sha256');
    let crc = 0;
    const buf = Buffer.alloc(256 * 1024);
    let pos = 0;
    while (pos < info.size) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      const slice = buf.subarray(0, bytesRead);
      sha.update(slice);
      crc = updateCrc32(crc, slice);
      pos += bytesRead;
    }
    return { size: info.size, sha256: sha.digest('hex'), crc32: crc >>> 0 };
  } finally {
    await fd.close();
  }
}

async function collectDirectoryFiles(dirRoot) {
  const files = new Set();
  async function walk(current, prefix) {
    let count = 0;
    for await (const entry of await opendir(current)) {
      count++;
      const rel = prefix + entry.name;
      const abs = join(current, entry.name);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) throw new Error(`目录不能包含符号链接：${rel}`);
      if (info.isDirectory()) {
        await walk(abs, `${rel}/`);
      } else if (info.isFile()) {
        files.add(rel);
      } else {
        throw new Error(`目录包含非普通文件：${rel}`);
      }
    }
    if (count === 0) throw new Error(`目录不能包含空子目录：${prefix || dirRoot}`);
  }
  await walk(dirRoot, '');
  return files;
}

async function writeChunk(stream, buf) {
  if (!stream.write(buf)) {
    await new Promise((resolvePromise, reject) => {
      const onDrain = () => {
        stream.off('error', onError);
        resolvePromise();
      };
      const onError = error => {
        stream.off('drain', onDrain);
        reject(error);
      };
      stream.once('drain', onDrain);
      stream.once('error', onError);
    });
  }
}

/**
 * Streams a deterministic standard ZIP archive directly to outPath without
 * holding large binary payloads in RAM. Pre-compressed binaries use STORE (0);
 * metadata/index text files use DEFLATE (8).
 */
async function buildZipArchive(outPath, entries) {
  const tmpPath = `${outPath}.part`;
  await rm(tmpPath, { force: true });
  const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o644 });
  const archiveHash = createHash('sha256');
  let offset = 0n;
  const central = [];

  async function emit(buf) {
    archiveHash.update(buf);
    await writeChunk(out, buf);
    offset += BigInt(buf.length);
  }

  try {
    // Fixed deterministic DOS date/time: 2026-01-01 00:00:00
    const dosTime = 0x0000;
    const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const useDeflate = entry.buffer !== undefined && !PRECOMPRESSED_EXT.test(entry.name);
      let method = 0;
      let payloadBuf = entry.buffer;
      let crc = entry.crc32;
      let uncompressedSize = entry.size;
      let compressedSize = entry.size;

      if (useDeflate) {
        const deflated = deflateRawSync(entry.buffer, { level: 6 });
        if (deflated.length < entry.buffer.length) {
          method = 8;
          payloadBuf = deflated;
          compressedSize = deflated.length;
        }
      }

      if (offset > 0xffffffffn || compressedSize > 0xffffffff || uncompressedSize > 0xffffffff) {
        throw new Error(`单文件或归档体积超出标准 ZIP 4 GiB 限制：${entry.name}`);
      }

      const localOffset = Number(offset);
      const localHeader = Buffer.alloc(30 + nameBuf.length);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);        // version needed 2.0
      localHeader.writeUInt16LE(0x0800, 6);    // UTF-8 filename flag
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc >>> 0, 14);
      localHeader.writeUInt32LE(compressedSize >>> 0, 18);
      localHeader.writeUInt32LE(uncompressedSize >>> 0, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);
      nameBuf.copy(localHeader, 30);
      await emit(localHeader);

      if (payloadBuf !== undefined) {
        await emit(payloadBuf);
      } else {
        for await (const chunk of createReadStream(entry.absPath, { highWaterMark: 256 * 1024 })) {
          await emit(chunk);
        }
      }

      central.push({ nameBuf, method, crc, compressedSize, uncompressedSize, localOffset });
    }

    const centralStart = Number(offset);
    for (const item of central) {
      const header = Buffer.alloc(46 + item.nameBuf.length);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE((3 << 8) | 20, 4);    // Unix + ZIP 2.0
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(item.method, 10);
      header.writeUInt16LE(dosTime, 12);
      header.writeUInt16LE(dosDate, 14);
      header.writeUInt32LE(item.crc >>> 0, 16);
      header.writeUInt32LE(item.compressedSize >>> 0, 20);
      header.writeUInt32LE(item.uncompressedSize >>> 0, 24);
      header.writeUInt16LE(item.nameBuf.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE((0o100644 << 16) >>> 0, 38);  // regular file -rw-r--r--
      header.writeUInt32LE(item.localOffset >>> 0, 42);
      item.nameBuf.copy(header, 46);
      await emit(header);
    }
    const centralSize = Number(offset) - centralStart;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(centralSize >>> 0, 12);
    eocd.writeUInt32LE(centralStart >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    await emit(eocd);

    await new Promise((resolvePromise, reject) => {
      out.once('error', reject);
      out.end(() => resolvePromise());
    });
    await rm(outPath, { force: true });
    await rename(tmpPath, outPath);
    return { archiveBytes: Number(offset), archiveSha256: archiveHash.digest('hex') };
  } catch (error) {
    out.destroy();
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function verifyAndPackageBundle(dirName, dirAbs, outDir, catalogMap, updatedAt) {
  if (!KEY_PATTERN.test(dirName)) {
    throw new Error(`资源目录名不符合键名规范：${dirName}`);
  }
  const actualFiles = await collectDirectoryFiles(dirAbs);
  if (!actualFiles.has('manifest.json')) {
    throw new Error(`${dirName} 缺少 manifest.json`);
  }
  const manifestAbs = join(dirAbs, 'manifest.json');
  const manifestBytes = await readFile(manifestAbs);
  if (manifestBytes.length === 0 || manifestBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error(`${dirName}/manifest.json 大小超出限制`);
  }
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.schema !== 1 || !Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > MAX_FILES) {
    throw new Error(`${dirName}/manifest.json schema 或 files 字段无效`);
  }
  const appEntry = catalogMap.get(manifest.appId);
  if (!appEntry || !appEntry.versions.includes(manifest.version) || !appEntry.platforms.includes(manifest.os) ||
      !OS_VERSION_PATTERN.test(String(manifest.osVersion ?? '')) || !['amd64', 'arm64'].includes(manifest.arch)) {
    throw new Error(`${dirName}/manifest.json 包含不在 catalog.json 中的应用/版本/系统/架构`);
  }
  if (manifest.os === 'centos' && /^7(?:\.|$)/.test(manifest.osVersion) && manifest.arch === 'arm64' &&
      LEGACY_BLOCKED_CENTOS7_ARM64.has(manifest.appId)) {
    throw new Error(`${dirName} 触发 CentOS 7 ARM64 禁止规则`);
  }

  const declared = new Set(['manifest.json']);
  const zipEntries = [{
    name: 'manifest.json',
    buffer: manifestBytes,
    size: manifestBytes.length,
    crc32: updateCrc32(0, manifestBytes),
  }];

  let unpackedBytes = 0;
  let hasPackagesIndex = false;
  const sortedFiles = [...manifest.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  for (const record of sortedFiles) {
    if (!safePath(record.path) || declared.has(record.path) || !HASH_PATTERN.test(record.sha256) ||
        typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0 || record.size > MAX_FILE_BYTES) {
      throw new Error(`${dirName}/manifest.json 文件项无效：${record.path}`);
    }
    declared.add(record.path);
    if (!actualFiles.has(record.path)) {
      throw new Error(`${dirName} 缺少清单声明文件：${record.path}`);
    }
    const fileAbs = join(dirAbs, ...record.path.split('/'));
    const checked = await hashAndCrcFile(fileAbs, record.size);
    if (checked.sha256 !== record.sha256) {
      throw new Error(`${dirName}/${record.path} SHA-256 与 manifest.json 不符`);
    }
    unpackedBytes += checked.size;
    if (unpackedBytes > MAX_BUNDLE_BYTES) {
      throw new Error(`${dirName} 总大小超过 8 GiB 限制`);
    }
    if (record.path === 'Packages' || record.path.endsWith('/Packages')) {
      hasPackagesIndex = true;
    }
    if (!PRECOMPRESSED_EXT.test(record.path) && checked.size <= 16 * 1024 * 1024) {
      const content = await readFile(fileAbs);
      zipEntries.push({ name: record.path, buffer: content, size: content.length, crc32: checked.crc32 });
    } else {
      zipEntries.push({ name: record.path, absPath: fileAbs, size: checked.size, crc32: checked.crc32 });
    }
  }

  for (const actual of actualFiles) {
    if (!declared.has(actual)) {
      throw new Error(`${dirName} 含有未列入 manifest.json 的多余文件：${actual}`);
    }
  }
  if (manifest.os === 'ubuntu' && manifest.arch === 'arm64' && SYSTEM_PACKAGE_APPS.has(manifest.appId) && !hasPackagesIndex) {
    throw new Error(`${dirName} 缺少 Ubuntu ARM64 必需的 Packages 索引`);
  }

  const archiveName = `${dirName}.zip`;
  const archiveOut = join(outDir, archiveName);
  const { archiveBytes, archiveSha256 } = await buildZipArchive(archiveOut, zipEntries);

  return {
    key: dirName,
    appId: manifest.appId,
    version: manifest.version,
    os: manifest.os,
    osVersion: manifest.osVersion,
    arch: manifest.arch,
    source: String(manifest.source).trim(),
    fileCount: manifest.files.length,
    unpackedBytes,
    manifestDigest: sha256Buffer(manifestBytes),
    archiveName,
    archiveBytes,
    archiveSha256,
    url: archiveName,
    updatedAt,
  };
}

function formatMiB(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function renderDownloadsMarkdown(index, baseUrl, catalogMap) {
  const grouped = new Map();
  for (const item of index.bundles) {
    const list = grouped.get(item.appId) ?? [];
    list.push(item);
    grouped.set(item.appId, list);
  }
  const lines = [
    `# ${index.sourceName}（${index.releaseTag}）`,
    '',
    `- **资源包总数**：${index.bundles.length} 个`,
    `- **索引地址**：\`${baseUrl}/resources-index.json\``,
    `- **校验清单**：\`${baseUrl}/SHA256SUMS.txt\``,
    `- **生成时间**：${index.generatedAt}`,
    '',
    '## 使用方式',
    '',
    '1. **有网环境一键下载/更新**：打开 RelayDock →「离线资源」→ 点击「获取在线资源目录」，按需或按当前主机平台筛选后一键下载或更新到本地缓存，断网后直接用于离线安装。',
    '2. **纯内网/U 盘搬运**：在有网电脑点击下方对应组件的独立下载链接获取 `.zip` 文件，拷入内网工作站后，在 RelayDock「离线资源」点击「导入资源压缩包」即可验签入库。',
    '3. **自建内网镜像源**：将全部 `.zip` 与 `resources-index.json` 放入任意 HTTP(S)/OSS/Nginx 静态目录，在 RelayDock「设置 → 离线资源索引地址」填入该目录或 `resources-index.json` 地址即可。',
    '',
  ];

  for (const appId of Array.from(grouped.keys()).sort()) {
    const label = catalogMap.get(appId)?.label ?? appId;
    lines.push(`## ${label} (\`${appId}\`)`, '');
    lines.push('| 版本 | 目标系统 | 架构 | 文件数 | 压缩包大小 | 下载链接 | 归档 SHA-256（前 16 位） |');
    lines.push('|---|---|---|---:|---:|---|---|');
    for (const item of grouped.get(appId)) {
      const link = `${baseUrl}/${item.archiveName}`;
      lines.push(`| \`${item.version}\` | ${item.os} ${item.osVersion} | \`${item.arch}\` | ${item.fileCount} | ${formatMiB(item.archiveBytes)} | [${item.archiveName}](${link}) | \`${item.archiveSha256.slice(0, 16)}\` |`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function runCmd(cmd, args, { allowFail = false, env } = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (res.error) throw new Error(`无法执行 ${cmd} 命令：${res.error.message}`);
  if (res.status !== 0 && !allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} 失败（退出码 ${res.status}）：${(res.stderr || res.stdout || '').trim()}`);
  }
  return res;
}

function runGh(args, options = {}) {
  return runCmd('gh', args, options);
}

async function uploadWithRetry(tag, repo, filePath, label) {
  let lastErr = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = runGh(['release', 'upload', tag, filePath, '--repo', repo, '--clobber'], { allowFail: true });
    if (res.status === 0) return;
    lastErr = (res.stderr || res.stdout || '').trim();
    process.stderr.write(`[重试 ${attempt}/4] 上传 ${label} 失败：${lastErr}\n`);
    if (attempt < 4) await new Promise(r => setTimeout(r, attempt * 3000));
  }
  throw new Error(`上传 ${label} 连续失败：${lastErr}`);
}

function prepareGitHubRelease({ repo, tag, sourceName, outDir, forceUpload }) {
  runGh(['auth', 'status']);
  const view = runGh(['release', 'view', tag, '--repo', repo, '--json', 'assets'], { allowFail: true });
  const existingSizes = new Map();
  const remoteShaByArchive = new Map();
  let remoteIndex = null;

  if (view.status !== 0) {
    process.stdout.write(`正在创建独立离线资源 Release ${tag}（强制 --latest=false，不影响客户端最新版）...\n`);
    runGh([
      'release', 'create', tag,
      '--repo', repo,
      '--title', `${sourceName} (${tag})`,
      '--notes', `${sourceName}（${tag}）正在上传离线资源包，请稍候刷新。`,
      '--latest=false',
    ]);
  } else {
    try {
      const parsed = JSON.parse(view.stdout);
      for (const a of parsed.assets ?? []) {
        if (a.name && typeof a.size === 'number') existingSizes.set(a.name, a.size);
      }
    } catch {
      // Ignore malformed JSON.
    }
    const tmpIndex = join(outDir, '.remote-index.json');
    const dl = runGh(['release', 'download', tag, '--repo', repo, '--pattern', 'resources-index.json', '--output', tmpIndex, '--clobber'], { allowFail: true });
    if (dl.status === 0 && existsSync(tmpIndex)) {
      try {
        remoteIndex = JSON.parse(readFileSync(tmpIndex, 'utf8'));
        if (!forceUpload) {
          for (const b of remoteIndex.bundles ?? []) {
            if (b.archiveName && b.archiveSha256) remoteShaByArchive.set(b.archiveName, b.archiveSha256);
          }
        }
      } catch {
        remoteIndex = null;
      }
    }
  }
  return { existingSizes, remoteShaByArchive, remoteIndex };
}

async function finalizeGitHubRelease({ repo, tag, sourceName, outDir, uploaded, skipped }) {
  const notesFile = join(outDir, 'DOWNLOADS.md');
  process.stdout.write(`正在上传 resources-index.json 与 SHA256SUMS.txt 并更新 Release 说明...\n`);
  await uploadWithRetry(tag, repo, join(outDir, 'resources-index.json'), 'resources-index.json');
  await uploadWithRetry(tag, repo, join(outDir, 'SHA256SUMS.txt'), 'SHA256SUMS.txt');
  runGh([
    'release', 'edit', tag,
    '--repo', repo,
    '--title', `${sourceName} (${tag})`,
    '--notes-file', notesFile,
    '--latest=false',
  ]);
  process.stdout.write(`发布完成：上传 ${uploaded} 个资源包，跳过未变化 ${skipped} 个资源包，索引已更新。\n`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      'source-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      filter: { type: 'string' },
      'base-index': { type: 'string' },
      repo: { type: 'string' },
      'release-tag': { type: 'string' },
      'source-name': { type: 'string' },
      'base-url': { type: 'string' },
      'publish-github': { type: 'boolean', default: false },
      'pull-lfs': { type: 'boolean', default: false },
      'clean-after-upload': { type: 'boolean', default: false },
      'force-upload': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const sourceDir = resolve(values['source-dir'] ?? join(repoRoot, 'offline-resources'));
  const outDir = resolve(values['out-dir'] ?? join(repoRoot, 'artifacts', 'offline-resources-dist'));
  const repo = (values.repo ?? DEFAULT_REPO).trim();
  const releaseTag = (values['release-tag'] ?? DEFAULT_RELEASE_TAG).trim();
  const sourceName = (values['source-name'] ?? DEFAULT_SOURCE_NAME).trim();
  const baseUrl = (values['base-url'] ?? `https://github.com/${repo}/releases/download/${releaseTag}`).replace(/\/+$/u, '');
  const filters = (values.filter ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const publish = Boolean(values['publish-github']);
  const pullLfs = Boolean(values['pull-lfs']);
  const cleanAfterUpload = Boolean(values['clean-after-upload']);
  const forceUpload = Boolean(values['force-upload']);

  if (!/^[A-Za-z0-9._-]+$/u.test(releaseTag) || /^v\d+\.\d+\.\d+/i.test(releaseTag)) {
    throw new Error(`release-tag "${releaseTag}" 无效：离线资源标签禁止使用客户端版本号格式 vX.Y.Z`);
  }

  const catalog = JSON.parse(await readFile(join(repoRoot, 'resources', 'catalog.json'), 'utf8'));
  const catalogMap = new Map(catalog.applications.map(app => [app.id, app]));

  const srcStat = await stat(sourceDir);
  if (!srcStat.isDirectory()) throw new Error(`源目录无效：${sourceDir}`);
  const canonicalSource = await realpath(sourceDir);
  await mkdir(outDir, { recursive: true });

  const entries = [];
  for await (const entry of await opendir(canonicalSource)) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    if (filters.length > 0 && !filters.some(prefix => entry.name.startsWith(prefix))) continue;
    entries.push(entry.name);
  }
  entries.sort();
  if (entries.length === 0) {
    throw new Error(`在 ${canonicalSource} 中未找到匹配的离线资源目录`);
  }

  let ghState = null;
  if (publish) {
    ghState = prepareGitHubRelease({ repo, tag: releaseTag, sourceName, outDir, forceUpload });
  }

  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
  const merged = new Map();
  if (values['base-index']) {
    const baseDoc = JSON.parse(await readFile(resolve(values['base-index']), 'utf8'));
    for (const item of baseDoc.bundles ?? []) {
      if (item && typeof item.key === 'string') merged.set(item.key, item);
    }
  } else if (filters.length > 0 && ghState?.remoteIndex?.bundles) {
    for (const item of ghState.remoteIndex.bundles) {
      if (item && typeof item.key === 'string') merged.set(item.key, item);
    }
  }

  let uploaded = 0;
  let skipped = 0;
  for (const dirName of entries) {
    if (pullLfs) {
      process.stdout.write(`正在拉取 LFS 实体：offline-resources/${dirName}/* ...\n`);
      runCmd('git', ['lfs', 'pull', `--include=offline-resources/${dirName}/*`]);
    }
    const dirAbs = join(canonicalSource, dirName);
    const bundle = await verifyAndPackageBundle(dirName, dirAbs, outDir, catalogMap, generatedAt);
    merged.set(bundle.key, bundle);
    process.stdout.write(`已打包 ${bundle.archiveName}（${bundle.fileCount} 文件，${formatMiB(bundle.archiveBytes)}，sha256=${bundle.archiveSha256.slice(0, 12)}）\n`);

    if (publish && ghState) {
      const archivePath = join(outDir, bundle.archiveName);
      const alreadyVerifiedSha = ghState.remoteShaByArchive.get(bundle.archiveName) === bundle.archiveSha256;
      const alreadySameSizeNoIndex = !ghState.remoteIndex && ghState.existingSizes.get(bundle.archiveName) === bundle.archiveBytes;
      if (!forceUpload && (alreadyVerifiedSha || alreadySameSizeNoIndex)) {
        skipped++;
        process.stdout.write(`跳过未变化资源包 ${bundle.archiveName}\n`);
      } else {
        process.stdout.write(`正在上传 ${bundle.archiveName}（${formatMiB(bundle.archiveBytes)}）到 ${repo}@${releaseTag}...\n`);
        await uploadWithRetry(releaseTag, repo, archivePath, bundle.archiveName);
        uploaded++;
      }
      if (cleanAfterUpload) {
        await rm(archivePath, { force: true });
      }
    }
    if (pullLfs && cleanAfterUpload) {
      // Restore working tree files back to lightweight LFS pointers while keeping deduplicated .git/lfs/objects.
      runCmd('git', ['checkout', '--', `offline-resources/${dirName}`], {
        allowFail: true,
        env: { GIT_LFS_SKIP_SMUDGE: '1' },
      });
    }
  }

  const bundles = Array.from(merged.values()).sort((a, b) => a.key.localeCompare(b.key));
  const index = {
    schema: 1,
    generatedAt,
    releaseTag,
    sourceName,
    bundles,
  };

  const indexJson = `${JSON.stringify(index, null, 2)}\n`;
  const indexPath = join(outDir, 'resources-index.json');
  await writeFile(indexPath, indexJson, 'utf8');

  const checksumLines = [
    `${sha256Buffer(Buffer.from(indexJson, 'utf8'))}  resources-index.json`,
    ...bundles.map(b => `${b.archiveSha256}  ${b.archiveName}`),
  ];
  await writeFile(join(outDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');

  const downloadsMd = renderDownloadsMarkdown(index, baseUrl, catalogMap);
  await writeFile(join(outDir, 'DOWNLOADS.md'), downloadsMd, 'utf8');

  process.stdout.write(`\n已生成 ${bundles.length} 个离线资源包索引至：${outDir}\n`);
  process.stdout.write(`- resources-index.json\n- SHA256SUMS.txt\n- DOWNLOADS.md\n`);

  if (publish) {
    await finalizeGitHubRelease({ repo, tag: releaseTag, sourceName, outDir, uploaded, skipped });
  }
}

main().catch(error => {
  process.stderr.write(`离线资源打包/发布失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
