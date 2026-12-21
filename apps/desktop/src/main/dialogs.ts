import type { FileFilter, OpenDialogOptions, SaveDialogOptions } from 'electron';
import { dialogWritePurposes } from '@relaydock/protocol';
import type { DialogDirectoryPurpose, DialogPurpose, DialogReadPurpose, DialogWritePurpose } from '@relaydock/protocol';

const writePurposeSet = new Set<string>(dialogWritePurposes);

export function isWritePurpose(purpose: DialogPurpose): purpose is DialogWritePurpose {
  return writePurposeSet.has(purpose);
}

export const openDialogOptions: Record<DialogReadPurpose | DialogDirectoryPurpose, OpenDialogOptions> = {
  key: { title: '选择 SSH 私钥', buttonLabel: '选择私钥', properties: ['openFile', 'showHiddenFiles'] },
  upload: { title: '选择上传文件', buttonLabel: '选择文件', properties: ['openFile'] },
  uploadDirectory: { title: '选择上传文件夹', buttonLabel: '选择文件夹', properties: ['openDirectory'] },
  downloadDirectory: { title: '选择下载保存目录', buttonLabel: '选择目录', properties: ['openDirectory', 'createDirectory'] },
  resource: { title: '选择离线资源目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
  resourceArchive: {
    title: '选择离线资源压缩包（.zip / .tar.gz）',
    buttonLabel: '选择压缩包',
    properties: ['openFile'],
    filters: [
      { name: '离线资源压缩包', extensions: ['zip', 'gz', 'tgz'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  migration: {
    title: '选择旧版数据库的只读快照',
    buttonLabel: '选择快照',
    properties: ['openFile'],
    filters: [
      { name: 'SQLite 快照', extensions: ['db', 'sqlite', 'sqlite3', 'bak'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  imageSourceFile: {
    title: '选择本地应用文件（.jar / .war / .go / .py / .js / .html / 二进制）',
    buttonLabel: '选择文件',
    properties: ['openFile'],
    filters: [
      { name: '应用文件', extensions: ['jar', 'war', 'go', 'py', 'js', 'mjs', 'cjs', 'html', 'htm'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  imageSourceDirectory: { title: '选择本地项目或产物目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
  imageArchive: {
    title: '选择本地 Docker 镜像包',
    buttonLabel: '选择镜像包',
    properties: ['openFile'],
    filters: [
      { name: 'Docker 镜像归档', extensions: ['gz', 'tar', 'tgz'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbSqliteOpen: {
    title: '选择 SQLite 数据库文件',
    buttonLabel: '打开数据库',
    properties: ['openFile'],
    filters: [
      { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 's3db'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbTlsCa: {
    title: '选择 TLS/SSL CA 根证书',
    buttonLabel: '选择证书',
    properties: ['openFile', 'showHiddenFiles'],
    filters: [
      { name: '证书文件', extensions: ['pem', 'crt', 'cer', 'ca'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbTlsCert: {
    title: '选择 TLS/SSL 客户端证书',
    buttonLabel: '选择证书',
    properties: ['openFile', 'showHiddenFiles'],
    filters: [
      { name: '证书文件', extensions: ['pem', 'crt', 'cer', 'p12', 'pfx'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbTlsKey: {
    title: '选择 TLS/SSL 客户端私钥',
    buttonLabel: '选择私钥',
    properties: ['openFile', 'showHiddenFiles'],
    filters: [
      { name: '私钥文件', extensions: ['pem', 'key'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbSqlOpen: {
    title: '选择 SQL 脚本或 Navicat 备份文件',
    buttonLabel: '打开文件',
    properties: ['openFile'],
    filters: [
      { name: 'SQL 脚本与 Navicat 备份', extensions: ['sql', 'nb3', 'gz', 'ddl', 'dml', 'txt'] },
      { name: 'Navicat 备份文件 (*.nb3)', extensions: ['nb3'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbDataImport: {
    title: '选择待导入的数据文件',
    buttonLabel: '选择数据文件',
    properties: ['openFile'],
    filters: [
      { name: '数据文件', extensions: ['csv', 'tsv', 'txt', 'xlsx', 'xls', 'json', 'jsonl', 'ndjson', 'xml', 'md', 'yaml', 'yml', 'bson', 'resp', 'sql'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbBlobImport: {
    title: '选择导入单元格的二进制文件',
    buttonLabel: '选择文件',
    properties: ['openFile'],
    filters: [{ name: '所有文件', extensions: ['*'] }],
  },
  dbRestoreFile: {
    title: '选择数据库备份或 Navicat 备份文件',
    buttonLabel: '选择备份文件',
    properties: ['openFile'],
    filters: [
      { name: '数据库备份与 Navicat 归档', extensions: ['nb3', 'sql', 'gz', 'db', 'sqlite', 'sqlite3', 'zip', 'tar', 'bak', 'dump', 'dmp', 'rdbak'] },
      { name: 'Navicat 备份文件 (*.nb3)', extensions: ['nb3'] },
      { name: 'SQL / Gzip 备份 (*.sql, *.sql.gz)', extensions: ['sql', 'gz'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbModelImport: {
    title: '选择 ER 模型文件',
    buttonLabel: '导入模型',
    properties: ['openFile'],
    filters: [
      { name: 'ER 模型文件', extensions: ['rdmodel', 'json', 'sql'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbConnImport: {
    title: '选择数据库连接配置文件',
    buttonLabel: '导入连接',
    properties: ['openFile'],
    filters: [
      { name: '连接配置文件', extensions: ['json', 'ncx', 'xml'] },
      { name: 'Navicat 连接文件 (.ncx)', extensions: ['ncx'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbWorkspaceImport: {
    title: '选择加密数据库工作区文件',
    buttonLabel: '导入工作区',
    properties: ['openFile'],
    filters: [
      { name: 'RelayDock 工作区', extensions: ['rdws', 'json'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbBackupDir: { title: '选择数据库备份目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
  dbExportDir: { title: '选择数据库导出目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
  dbGitSyncDir: { title: '选择工作区同步目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
};

export interface SaveDialogPreset {
  title: string;
  buttonLabel: string;
  defaultName: string;
  filters?: FileFilter[];
}

export const saveDialogPresets: Record<DialogWritePurpose, SaveDialogPreset> = {
  download: {
    title: '保存远端文件',
    buttonLabel: '保存',
    defaultName: '远端文件',
  },
  export: {
    title: '选择导出位置',
    buttonLabel: '导出',
    defaultName: 'RelayDock.log',
    filters: [
      { name: '日志和文本', extensions: ['log', 'txt', 'yml', 'yaml'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  imageExport: {
    title: '选择 Docker 镜像包导出位置',
    buttonLabel: '导出镜像包',
    defaultName: 'app-image.tar.gz',
    filters: [
      { name: 'Docker 镜像包 (.tar.gz / .tar)', extensions: ['tar.gz', 'gz', 'tar'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbSqliteCreate: {
    title: '新建 SQLite 数据库文件',
    buttonLabel: '创建数据库',
    defaultName: 'database.sqlite',
    filters: [
      { name: 'SQLite 数据库', extensions: ['sqlite', 'db', 'sqlite3'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbSqlSave: {
    title: '保存 SQL 脚本文件',
    buttonLabel: '保存 SQL',
    defaultName: 'query.sql',
    filters: [
      { name: 'SQL 脚本', extensions: ['sql', 'txt'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbDataExport: {
    title: '选择数据导出位置',
    buttonLabel: '导出数据',
    defaultName: 'export.csv',
    filters: [
      { name: 'CSV / TSV', extensions: ['csv', 'tsv'] },
      { name: '固定宽度与纯文本', extensions: ['txt'] },
      { name: 'Excel 工作簿', extensions: ['xlsx'] },
      { name: 'JSON / XML / HTML', extensions: ['json', 'jsonl', 'xml', 'html'] },
      { name: 'Markdown 表格', extensions: ['md'] },
      { name: 'YAML 文档', extensions: ['yaml', 'yml'] },
      { name: 'BSON 文档流', extensions: ['bson'] },
      { name: 'Redis RESP 快照', extensions: ['resp'] },
      { name: 'SQL 脚本', extensions: ['sql'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbBlobExport: {
    title: '保存单元格二进制内容',
    buttonLabel: '保存文件',
    defaultName: 'blob.bin',
    filters: [{ name: '所有文件', extensions: ['*'] }],
  },
  dbBackupSave: {
    title: '选择数据库备份保存位置',
    buttonLabel: '保存备份',
    defaultName: 'backup.sql',
    filters: [
      { name: '数据库备份', extensions: ['sql', 'gz', 'zip', 'bak', 'rdbak'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbModelExport: {
    title: '导出 ER 模型文件',
    buttonLabel: '导出模型',
    defaultName: 'model.rdmodel',
    filters: [
      { name: 'ER 模型文件', extensions: ['rdmodel', 'json'] },
      { name: 'Word 文档', extensions: ['docx'] },
      { name: 'PDF 文档', extensions: ['pdf'] },
      { name: 'Markdown 文档', extensions: ['md'] },
      { name: 'HTML 文档', extensions: ['html'] },
      { name: 'Excel 工作簿', extensions: ['xlsx'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbDiagramExport: {
    title: '导出图表或模型图像',
    buttonLabel: '导出图像',
    defaultName: 'diagram.png',
    filters: [
      { name: 'PNG 图像', extensions: ['png'] },
      { name: 'SVG 矢量图', extensions: ['svg'] },
      { name: 'PDF 文档', extensions: ['pdf'] },
      { name: 'HTML 离线报告', extensions: ['html'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbConnExport: {
    title: '导出数据库连接配置',
    buttonLabel: '导出配置',
    defaultName: 'connections.json',
    filters: [
      { name: '连接配置文件', extensions: ['json'] },
      { name: 'Navicat 连接文件 (*.ncx)', extensions: ['ncx'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
  dbWorkspaceExport: {
    title: '导出加密数据库工作区',
    buttonLabel: '导出工作区',
    defaultName: 'workspace.rdws',
    filters: [
      { name: 'RelayDock 工作区', extensions: ['rdws'] },
      { name: 'Navicat 连接文件 (*.ncx)', extensions: ['ncx'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  },
};

function normalizeFilterExtension(extension: string): string {
  return extension.trim().replace(/^\.+/u, '').toLowerCase();
}

function matchFilterExtension(fileName: string, extensions: readonly string[]): string | undefined {
  const baseName = fileName.split(/[\\/]/u).pop()?.trim().toLowerCase() ?? '';
  if (!baseName) return undefined;
  let bestMatch: string | undefined;
  let bestLength = 0;
  for (const rawExtension of extensions) {
    const extension = normalizeFilterExtension(rawExtension);
    if (!extension || extension === '*') continue;
    const suffix = `.${extension}`;
    if (baseName.length > suffix.length && baseName.endsWith(suffix) && extension.length > bestLength) {
      bestMatch = rawExtension;
      bestLength = extension.length;
    }
  }
  return bestMatch;
}

function prioritizeFiltersForDefaultName(filters: readonly FileFilter[], defaultName?: string): FileFilter[] {
  const cloned = filters.map(filter => ({ ...filter, extensions: [...filter.extensions] }));
  if (!defaultName || cloned.length === 0) return cloned;
  let matchedIndex = -1;
  let matchedExtension: string | undefined;
  let bestLength = 0;

  for (let i = 0; i < cloned.length; i++) {
    const match = matchFilterExtension(defaultName, cloned[i].extensions);
    if (!match) continue;
    const matchLength = normalizeFilterExtension(match).length;
    const isBetter = matchLength > bestLength ||
      (matchLength === bestLength && matchedIndex >= 0 && cloned[i].extensions.length < cloned[matchedIndex].extensions.length);
    if (isBetter) {
      matchedIndex = i;
      matchedExtension = match;
      bestLength = matchLength;
    }
  }

  if (matchedIndex < 0 || !matchedExtension) return cloned;
  const matchedFilter = cloned[matchedIndex];
  if (matchedFilter.extensions[0] !== matchedExtension) {
    matchedFilter.extensions = [
      matchedExtension,
      ...matchedFilter.extensions.filter(extension => extension !== matchedExtension),
    ];
  }
  return [
    matchedFilter,
    ...cloned.slice(0, matchedIndex),
    ...cloned.slice(matchedIndex + 1),
  ];
}

export function buildOpenDialogOptions(
  purpose: DialogReadPurpose | DialogDirectoryPurpose,
  defaultName?: string,
): OpenDialogOptions {
  const preset = openDialogOptions[purpose];
  return {
    ...preset,
    ...(preset.properties ? { properties: [...preset.properties] } : {}),
    ...(preset.filters ? { filters: prioritizeFiltersForDefaultName(preset.filters, defaultName) } : {}),
  };
}

export function buildSaveDialogOptions(purpose: DialogWritePurpose, defaultName?: string): SaveDialogOptions {
  const preset = saveDialogPresets[purpose];
  return {
    title: preset.title,
    buttonLabel: preset.buttonLabel,
    defaultPath: defaultName || preset.defaultName,
    ...(preset.filters ? { filters: prioritizeFiltersForDefaultName(preset.filters, defaultName) } : {}),
  };
}
