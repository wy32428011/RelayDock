import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session } from 'electron';
import type { IpcMainInvokeEvent, OpenDialogOptions, Session, WebContents } from 'electron';
import { lstatSync, mkdirSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { activeDownloadStates, activeStates, MAX_FRAME } from '@relaydock/protocol';
import type { CoreEvent, CoreMethods, Result, TerminalSession } from '@relaydock/protocol';
import { CALL_CHANNEL, EVENT_CHANNEL } from '../preload/channels';
import { readClipboardFilePaths } from './clipboard-files';
import { CoreProcess } from './core';
import { BridgeError, publicFault } from './faults';
import { FileGrants } from './file-grants';
import type { GrantScope } from './file-grants';
import { isRecord } from './protocol';
import { isMethod, isSessionPermissionAllowed, validate } from './validation';
import type { Purpose, SessionPermissionContext } from './validation';
import { APP_ID, PRODUCT_NAME, corePaths, rendererPath, rendererRequestAllowed, userDataPath } from './paths';
import { AppUpdater } from './updater';

const rendererRoot = join(__dirname, 'renderer');
const rendererEntry = join(rendererRoot, 'index.html');
const preload = join(__dirname, 'preload.cjs');
const fileGrants = new FileGrants();

interface WindowContext {
  window: BrowserWindow;
  scope: GrantScope;
  picking: boolean;
  loaded: boolean;
}
let workspace: WindowContext | undefined;
let updater: AppUpdater | undefined;
let startupUpdateTimer: ReturnType<typeof setTimeout> | undefined;
let quitting = false;
let allowQuit = false;
let coreWasReady = false;

function publish(event: CoreEvent): void {
  if (event.topic === 'core.status' && isRecord(event.data) && event.data.ready === true) coreWasReady = true;
  const current = workspace;
  if (!current || current.window.isDestroyed()) return;
  const contents = current.window.webContents;
  try {
    if (!contents.isDestroyed() && rendererPath(contents.mainFrame.url) === rendererEntry) {
      contents.send(EVENT_CHANNEL, event);
    }
  } catch {
    // Rendering may have stopped while the core was emitting an event.
  }
}
const core = new CoreProcess(publish);

function trustedPermissionContext(
  contents: WebContents | null | undefined,
  details?: { isMainFrame?: boolean; requestingUrl?: string },
): SessionPermissionContext {
  const current = workspace;
  const trustedWindow = Boolean(
    current && !current.window.isDestroyed() && contents && !contents.isDestroyed() && contents === current.window.webContents,
  );
  let mainFrameUrl: string | undefined;
  if (trustedWindow && contents) {
    try {
      mainFrameUrl = contents.mainFrame.url;
    } catch {
      mainFrameUrl = undefined;
    }
  }
  return {
    trustedWindow,
    mainFrameUrl,
    expectedEntry: rendererEntry,
    isMainFrame: details?.isMainFrame,
    requestingUrl: details?.requestingUrl,
  };
}

function secureSession(ui: Session): void {
  ui.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(isSessionPermissionAllowed(permission, trustedPermissionContext(contents, details)));
  });
  ui.setPermissionCheckHandler((contents, permission, _origin, details) => (
    isSessionPermissionAllowed(permission, trustedPermissionContext(contents, details))
  ));
  ui.setDevicePermissionHandler(() => false);
  ui.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ui.on('will-download', event => event.preventDefault());
  ui.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !rendererRequestAllowed(rendererEntry, rendererRoot, request.url, request.resourceType) });
  });
}

function resetGrants(context: WindowContext): void {
  fileGrants.revoke(context.scope);
  context.scope = {};
}

function createWindow(ui: Session): void {
  const window = new BrowserWindow({
    title: PRODUCT_NAME,
    width: 1420, height: 920,
    minWidth: 900, minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#101622',
    webPreferences: {
      session: ui, preload,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      contextIsolation: true, sandbox: true, webviewTag: false, webSecurity: true,
      allowRunningInsecureContent: false, devTools: !app.isPackaged,
    },
  });
  const context: WindowContext = { window, scope: {}, picking: false, loaded: false };
  workspace = context;
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('did-navigate', (_event, url) => {
    if (rendererPath(url) === rendererEntry) context.loaded = true;
  });
  contents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return;
    resetGrants(context);
    if (context.loaded) {
      context.loaded = false;
      void closeOrphanTerminals();
    }
  });
  contents.on('render-process-gone', () => {
    context.loaded = false;
    resetGrants(context);
    void closeOrphanTerminals();
  });
  window.once('ready-to-show', () => {
    if (!window.isDestroyed() && !allowQuit) window.show();
  });
  window.on('close', event => {
    if (allowQuit) return;
    event.preventDefault();
    void requestQuit();
  });
  window.on('session-end', () => core.forceKill());
  window.once('closed', () => {
    resetGrants(context);
    if (workspace === context) workspace = undefined;
  });
  void window.loadFile(rendererEntry).catch(() => {
    if (!window.isDestroyed() && !quitting) {
      window.show();
      dialog.showErrorBox(PRODUCT_NAME, '无法加载本地界面，请检查安装文件或重新安装应用。');
    }
  });
}

function trustedContext(event: IpcMainInvokeEvent): WindowContext | undefined {
  const context = workspace;
  if (!context || context.window.isDestroyed()) return undefined;
  const contents = context.window.webContents;
  const frame = event.senderFrame;
  if (frame && !contents.isDestroyed() && event.sender === contents && frame === contents.mainFrame &&
      rendererPath(frame.url) === rendererEntry) return context;
  return undefined;
}

const openOptions: Record<Exclude<Purpose, 'download' | 'export' | 'imageExport'>, OpenDialogOptions> = {
  key: { title: '选择 SSH 私钥', buttonLabel: '选择私钥', properties: ['openFile', 'showHiddenFiles'] },
  upload: { title: '选择上传文件', buttonLabel: '选择文件', properties: ['openFile'] },
  uploadDirectory: { title: '选择上传文件夹', buttonLabel: '选择文件夹', properties: ['openDirectory'] },
  resource: { title: '选择离线资源目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
  resourceArchive: { title: '选择离线资源压缩包（.zip / .tar.gz）', buttonLabel: '选择压缩包', properties: ['openFile'], filters: [
    { name: '离线资源压缩包', extensions: ['zip', 'gz', 'tgz'] }, { name: '所有文件', extensions: ['*'] },
  ] },
  migration: { title: '选择旧版数据库的只读快照', buttonLabel: '选择快照', properties: ['openFile'], filters: [
    { name: 'SQLite 快照', extensions: ['db', 'sqlite', 'sqlite3', 'bak'] }, { name: '所有文件', extensions: ['*'] },
  ] },
  imageSourceFile: { title: '选择本地应用文件（.jar / .war / .go / 二进制）', buttonLabel: '选择文件', properties: ['openFile'], filters: [
    { name: '应用文件', extensions: ['jar', 'war', 'go', 'py'] }, { name: '所有文件', extensions: ['*'] },
  ] },
  imageSourceDirectory: { title: '选择本地项目或产物目录', buttonLabel: '选择目录', properties: ['openDirectory'] },
  imageArchive: { title: '选择本地 Docker 镜像包', buttonLabel: '选择镜像包', properties: ['openFile'], filters: [
    { name: 'Docker 镜像归档', extensions: ['gz', 'tar', 'tgz'] }, { name: '所有文件', extensions: ['*'] },
  ] },
};

async function pick(
  context: WindowContext,
  purpose: Purpose,
  stillAllowed: () => boolean,
  defaultName?: string,
): Promise<{ token: string; name: string } | null> {
  if (context.picking) throw new BridgeError('DIALOG_BUSY', '请先关闭其他文件选择窗口。', true);
  context.picking = true;
  const scope = context.scope;
  try {
    let path: string | undefined;
    if (purpose === 'download' || purpose === 'export' || purpose === 'imageExport') {
      const exporting = purpose === 'export';
      const imageExporting = purpose === 'imageExport';
      const result = await dialog.showSaveDialog(context.window, {
        title: imageExporting ? '选择 Docker 镜像包导出位置' : exporting ? '选择导出位置' : '保存远端文件',
        buttonLabel: imageExporting ? '导出镜像包' : exporting ? '导出' : '保存',
        defaultPath: imageExporting ? (defaultName || 'app-image.tar.gz') : exporting ? (defaultName || 'RelayDock.log') : (defaultName || '远端文件'),
        ...(imageExporting
          ? { filters: [{ name: 'Docker 镜像包 (.tar.gz / .tar)', extensions: ['tar.gz', 'gz', 'tar'] }, { name: '所有文件', extensions: ['*'] }] }
          : exporting
            ? { filters: [{ name: '日志和文本', extensions: ['log', 'txt', 'yml', 'yaml'] }, { name: '所有文件', extensions: ['*'] }] }
            : {}),
      });
      if (!result.canceled) path = result.filePath;
    } else {
      const result = await dialog.showOpenDialog(context.window, openOptions[purpose]);
      if (!result.canceled && result.filePaths.length === 1) path = result.filePaths[0];
    }
    if (!path) return null;
    if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '文件选择窗口已失效，请重新选择。');
    const granted = await fileGrants.issue(scope, purpose, path);
    if (!stillAllowed()) {
      fileGrants.revoke(scope);
      throw new BridgeError('BAD_SENDER', '文件选择窗口已失效，请重新选择。');
    }
    return granted;
  } finally {
    context.picking = false;
  }
}

async function readClipboardFiles(
  scope: GrantScope,
  stillAllowed: () => boolean,
): Promise<{ token: string; name: string; directory: boolean }[]> {
  const paths = await readClipboardFilePaths(clipboard);
  if (paths.length === 0) return [];
  if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
  const results: { token: string; name: string; directory: boolean }[] = [];
  for (const filePath of paths) {
    try {
      const info = await lstat(filePath);
      if (info.isSymbolicLink()) continue;
      const directory = info.isDirectory();
      if (!directory && !info.isFile()) continue;
      const granted = await fileGrants.issue(scope, directory ? 'uploadDirectory' : 'upload', filePath);
      results.push({ ...granted, directory });
    } catch {
      // Skip vanished or unreadable entries from the OS clipboard.
    }
  }
  if (!stillAllowed()) {
    fileGrants.revoke(scope);
    throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
  }
  return results;
}

function registerCalls(): void {
  ipcMain.handle(CALL_CHANNEL, async (event, ...args: unknown[]): Promise<Result> => {
    try {
      const context = trustedContext(event);
      if (!context) throw new BridgeError('BAD_SENDER', '只能从当前 RelayDock 窗口执行此操作。');
      const [method, input] = args;
      if (!isMethod(method)) throw new BridgeError('UNKNOWN_METHOD', '不支持此操作。');
      if (args.length !== 2 || !isRecord(input)) {
        throw new BridgeError('BAD_PARAMS', '参数格式无效，请检查后重试。');
      }
      validate(method, input);
      if (method === 'core.status') return { ok: true, result: core.status };
      if (method === 'update.status') {
        if (!updater) throw new BridgeError('UPDATE_UNAVAILABLE', '更新服务尚未初始化。', true);
        return { ok: true, result: updater.getState() };
      }
      if (quitting) throw new BridgeError('APP_CLOSING', '应用正在准备退出，不能开始新操作。', true);
      if (method === 'update.check') {
        if (!updater) throw new BridgeError('UPDATE_UNAVAILABLE', '更新服务尚未初始化。', true);
        return { ok: true, result: await updater.check({ silent: false }) };
      }
      if (method === 'update.download') {
        if (!updater) throw new BridgeError('UPDATE_UNAVAILABLE', '更新服务尚未初始化。', true);
        return { ok: true, result: await updater.download() };
      }
      if (method === 'update.cancel') {
        if (!updater) throw new BridgeError('UPDATE_UNAVAILABLE', '更新服务尚未初始化。', true);
        return { ok: true, result: updater.cancel() };
      }
      if (method === 'update.install') {
        if (!updater) throw new BridgeError('UPDATE_UNAVAILABLE', '更新服务尚未初始化。', true);
        const installerPath = await updater.prepareInstall();
        const started = await requestQuit(installerPath);
        return { ok: true, result: { ok: started } };
      }
      const scope = context.scope;
      const stillAllowed = () => !quitting && context.scope === scope && trustedContext(event) === context;
      if (method === 'dialog.pick') {
        const defaultName = typeof input.defaultName === 'string' ? input.defaultName : undefined;
        return { ok: true, result: await pick(context, input.purpose as Purpose, stillAllowed, defaultName) };
      }
      if (method === 'dialog.export') {
        const text = input.text as string;
        if (Buffer.byteLength(text, 'utf8') >= MAX_FRAME) throw new BridgeError('FRAME_LIMIT', '导出文本过大，请缩小日志范围。');
        await fileGrants.export(scope, input.token, text, stillAllowed);
        return { ok: true, result: { ok: true } };
      }
      if (method === 'clipboard.readFiles') {
        return { ok: true, result: await readClipboardFiles(scope, stillAllowed) };
      }
      if (method === 'clipboard.readText') {
        try {
          const text = await clipboard.readText();
          if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
          return { ok: true, result: { text: typeof text === 'string' ? text : '' } };
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          throw new BridgeError('CLIPBOARD_UNAVAILABLE', '无法读取系统剪贴板，请重试或使用系统粘贴快捷键。', true);
        }
      }
      if (method === 'clipboard.writeText') {
        try {
          await clipboard.writeText(input.text as string);
          return { ok: true, result: { ok: true } };
        } catch {
          throw new BridgeError('CLIPBOARD_UNAVAILABLE', '无法写入系统剪贴板，请稍后重试。', true);
        }
      }
      if (!core.status.ready) throw new BridgeError('CORE_UNAVAILABLE', core.status.detail ?? '本地核心尚未就绪。');
      const params = await fileGrants.translate(method, input, scope);
      if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
      const result = await core.call(method, params as CoreMethods[typeof method][0]);
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: publicFault(error) };
    }
  });
}

async function listActiveTerminals(timeout = 1500): Promise<TerminalSession[]> {
  if (!core.status.ready) return [];
  try {
    const sessions = await core.call('terminal.list', {}, timeout);
    return Array.isArray(sessions) ? sessions : [];
  } catch {
    return [];
  }
}

async function closeOrphanTerminals(): Promise<void> {
  if (quitting || !core.status.ready) return;
  try {
    const sessions = await listActiveTerminals(2000);
    const sessionIds = sessions
      .map(session => session?.sessionId)
      .filter((sessionId): sessionId is string => typeof sessionId === 'string' && sessionId.length > 0);
    if (sessionIds.length === 0) return;
    const concurrency = 4;
    for (let i = 0; i < sessionIds.length; i += concurrency) {
      if (quitting || !core.status.ready) return;
      const batch = sessionIds.slice(i, i + concurrency);
      await Promise.allSettled(
        batch.map(sessionId => core.call('terminal.close', { sessionId }, 2000).catch(() => undefined)),
      );
    }
  } catch {
    // Best-effort orphan terminal cleanup must never block navigation or shutdown.
  }
}

function countUniqueTasks<T extends { id: string }>(lists: T[][]): number {
  const ids = new Set<string>();
  let anonymous = 0;
  for (const list of lists) {
    for (const item of list) {
      if (typeof item?.id === 'string' && item.id) ids.add(item.id);
      else anonymous += 1;
    }
  }
  return ids.size + anonymous;
}

async function quitWarning(): Promise<string | undefined> {
  if (!core.status.ready) return coreWasReady ? '无法确认是否仍有任务。' : undefined;
  if (core.hasPendingRequests) return '本地核心仍在处理请求。';
  const terminalsPromise = listActiveTerminals(1500);
  try {
    const [opLists, imgLists, dlList, terminals] = await Promise.all([
      Promise.all(activeStates.map(state => core.call('operation.list', { state, limit: 200 }, 1500))),
      Promise.all(activeStates.map(state => core.call('image.task.list', { state, limit: 200 }, 1500))),
      core.call('resource.download.list', {}, 1500),
      terminalsPromise,
    ]);
    const terminalCount = terminals.length;
    if (opLists.some(list => !Array.isArray(list)) || imgLists.some(list => !Array.isArray(list)) || !Array.isArray(dlList)) {
      return terminalCount > 0
        ? `当前有 ${terminalCount} 个已连接的终端会话，且无法确认是否仍有活动任务。`
        : '无法确认是否仍有任务。';
    }
    const opCount = countUniqueTasks(opLists);
    const imgCount = countUniqueTasks(imgLists);
    const dlCount = dlList.filter(item => activeDownloadStates.includes(item.state)).length;
    const activeTaskCount = opCount + imgCount + dlCount;
    const activeLabels = [
      ...(opCount > 0 ? ['部署'] : []),
      ...(imgCount > 0 ? ['镜像打包/分发'] : []),
      ...(dlCount > 0 ? ['离线资源下载/校验'] : []),
    ];
    if (activeTaskCount > 0 && terminalCount > 0) {
      return `当前有 ${activeTaskCount} 项活动任务和 ${terminalCount} 个已连接的终端会话，现在退出将中断终端连接并取消尚未完成的本地任务。`;
    }
    if (terminalCount > 0) {
      return `当前有 ${terminalCount} 个已连接的终端会话，现在退出将断开所有远端终端连接。`;
    }
    if (activeLabels.length > 0) return `仍有${activeLabels.join('与')}任务在等待或运行。`;
    return undefined;
  } catch {
    const terminals = await terminalsPromise;
    if (terminals.length > 0) {
      return `当前有 ${terminals.length} 个已连接的终端会话，且无法确认是否仍有活动任务。`;
    }
    return '无法确认是否仍有任务。';
  }
}

async function requestQuit(installerPath?: string): Promise<boolean> {
  if (quitting) return false;
  quitting = true;
  if (startupUpdateTimer) {
    clearTimeout(startupUpdateTimer);
    startupUpdateTimer = undefined;
  }
  try {
    const context = workspace;
    if (context && !context.window.isDestroyed()) {
      const warning = await quitWarning();
      if (warning && !context.window.isDestroyed()) {
        const { response } = await dialog.showMessageBox(context.window, {
          type: 'warning',
          title: installerPath ? '安装更新并退出 RelayDock' : '退出 RelayDock',
          message: warning,
          detail: installerPath
            ? '继续安装会先关闭本地连接并启动新版安装程序，但未必会停止远端操作。升级重开后请复查任务状态。'
            : '退出会关闭本地连接，但未必会停止远端操作。重开应用后请复查任务状态。',
          buttons: ['继续工作', installerPath ? '仍然退出并安装' : '仍然退出'],
          defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1) return false;
      }
      resetGrants(context);
    }
    updater?.cancel();
    await core.stop();
    if (installerPath && updater) {
      updater.launchInstaller(installerPath);
    }
    allowQuit = true;
    app.quit();
    return true;
  } catch {
    // Do not dismiss an active-task warning due to a desktop dialog error.
    return false;
  } finally {
    if (!allowQuit) quitting = false;
  }
}

export function runDesktop(): void {
  app.setName(PRODUCT_NAME);
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
  let data: string;
  try {
    data = userDataPath(app.getPath('appData'), process.env.RELAYDOCK_DATA_DIR);
    const chromeData = join(data, 'chromium');
    mkdirSync(chromeData, { recursive: true, mode: 0o700 });
    if (!lstatSync(chromeData).isDirectory()) {
      throw new BridgeError('INVALID_PROFILE', '新版界面数据目录不能是文件或链接。');
    }
    app.setPath('userData', data);
    app.setPath('sessionData', chromeData);
  } catch (error) {
    dialog.showErrorBox(PRODUCT_NAME, error instanceof BridgeError ? error.message : '无法初始化新版数据目录，请检查本机目录权限。');
    app.exit(1);
    return;
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    const current = workspace?.window;
    if (!current || current.isDestroyed() || quitting) return;
    if (current.isMinimized()) current.restore();
    current.show();
    current.focus();
  });
  app.on('before-quit', event => {
    if (allowQuit) return;
    event.preventDefault();
    void requestQuit();
  });
  app.on('window-all-closed', () => { if (!allowQuit) void requestQuit(); });
  app.on('will-quit', () => core.forceKill());
  process.once('exit', () => core.forceKill());
  void app.whenReady().then(() => {
    if (quitting) return;
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
      { label: PRODUCT_NAME, submenu: [
        { role: 'about', label: `关于 ${PRODUCT_NAME}` },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${PRODUCT_NAME}` },
        { role: 'hideOthers', label: '隐藏其他应用' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${PRODUCT_NAME}` },
      ] },
      { label: '编辑', submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
        { role: 'delete', label: '删除' },
        { role: 'selectAll', label: '全选' },
        { type: 'separator' },
        { label: '朗读', submenu: [
          { role: 'startSpeaking', label: '开始朗读' },
          { role: 'stopSpeaking', label: '停止朗读' },
        ] },
      ] },
    ]) : null);
    const ui = session.fromPartition('relaydock-ui');
    secureSession(ui);
    const customApiUrl = !app.isPackaged ? process.env.RELAYDOCK_UPDATE_API_URL : undefined;
    updater = new AppUpdater({
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      updatesDir: join(data, 'updates'),
      publish,
      apiUrl: customApiUrl,
      allowLoopbackHttp: !app.isPackaged && Boolean(customApiUrl),
    });
    registerCalls();
    createWindow(ui);
    app.on('activate', () => { if (!workspace && !quitting) createWindow(ui); });
    let paths = null;
    try {
      paths = { ...corePaths(app.isPackaged, process.resourcesPath, process.env), data };
    } catch {
      // Let CoreProcess publish an actionable unavailable status to the window.
    }
    void core.start(paths);
    if (app.isPackaged || customApiUrl) {
      startupUpdateTimer = setTimeout(() => {
        startupUpdateTimer = undefined;
        if (!quitting) void updater?.check({ silent: true });
      }, 3_000);
    }
  }).catch(() => {
    dialog.showErrorBox(PRODUCT_NAME, '无法初始化桌面窗口，请重新打开应用。');
    core.forceKill();
    app.exit(1);
  });
}
