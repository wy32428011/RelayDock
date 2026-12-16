import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, session } from 'electron';
import type { IpcMainInvokeEvent, Session, WebContents, WebPreferences } from 'electron';
import { lstatSync, mkdirSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FRAME, VERSION } from '@relaydock/protocol';
import type {
  CoreEvent,
  CoreMethods,
  DbObjectKind,
  DesktopWindowSummary,
  DetachedTabPayload,
  DialogBinaryFormat,
  DialogPdfPageSize,
  MenuActionId,
  Result,
  WindowDetachedInitEventData,
} from '@relaydock/protocol';
import { CALL_CHANNEL, EVENT_CHANNEL } from '../preload/channels';
import { readClipboardFilePaths } from './clipboard-files';
import { CoreProcess } from './core';
import { buildPrintHtmlDocument, isPrintRequestAllowed } from './diagram-export';
import { buildOpenDialogOptions, buildSaveDialogOptions, isWritePurpose } from './dialogs';
import { BridgeError, publicFault } from './faults';
import { FileGrants, PRINT_PDF_PURPOSES } from './file-grants';
import type { GrantScope } from './file-grants';
import {
  DbWindowActivityTracker,
  cleanupOrphanDbActivities,
  closeOrphanDbSessions,
  computeQuitWarning,
  hasOrphanDbActivities,
  listActiveTerminals,
} from './lifecycle';
import { buildMenuTemplate, isMenuActionId } from './menu';
import { isRecord } from './protocol';
import { isMethod, isSessionPermissionAllowed, validate } from './validation';
import type { Purpose, SessionPermissionContext } from './validation';
import { APP_ID, PRODUCT_NAME, corePaths, localPath, rendererPath, rendererRequestAllowed, userDataPath } from './paths';
import { AppUpdater } from './updater';

const rendererRoot = join(__dirname, 'renderer');
const rendererEntry = join(rendererRoot, 'index.html');
const preload = join(__dirname, 'preload.cjs');
const fileGrants = new FileGrants();
const PRINT_PDF_TIMEOUT_MS = 60_000;
const MAX_CONCURRENT_PRINTS = 2;
const MAX_DETACHED_WINDOWS = 8;
const activePrintFiles = new Set<string>();
const activePrintWindows = new Set<BrowserWindow>();
let printSession: Session | undefined;
let uiSession: Session | undefined;

interface WindowContext {
  windowId: number;
  senderId: number;
  isMain: boolean;
  window: BrowserWindow;
  scope: GrantScope;
  picking: boolean;
  loaded: boolean;
  dbSessions: Set<string>;
  dbActivities: DbWindowActivityTracker;
  detachedPayload?: DetachedTabPayload;
}

class WindowManager {
  readonly windows = new Map<number, WindowContext>();
  private readonly windowsBySender = new Map<number, WindowContext>();
  mainWindowId: number | null = null;

  register(context: WindowContext): void {
    this.windows.set(context.windowId, context);
    this.windowsBySender.set(context.senderId, context);
    if (context.isMain) this.mainWindowId = context.windowId;
  }

  unregister(context: WindowContext): void {
    if (this.windows.get(context.windowId) === context) {
      this.windows.delete(context.windowId);
    }
    if (this.windowsBySender.get(context.senderId) === context) {
      this.windowsBySender.delete(context.senderId);
    }
    if (this.mainWindowId === context.windowId) {
      this.mainWindowId = null;
    }
  }

  getMain(): WindowContext | undefined {
    if (this.mainWindowId === null) return undefined;
    const context = this.windows.get(this.mainWindowId);
    if (!context || context.window.isDestroyed()) return undefined;
    return context;
  }

  getByWindowId(windowId: number): WindowContext | undefined {
    const context = this.windows.get(windowId);
    if (!context || context.window.isDestroyed()) return undefined;
    return context;
  }

  getBySenderId(senderId: number): WindowContext | undefined {
    const context = this.windowsBySender.get(senderId);
    if (!context || context.window.isDestroyed()) return undefined;
    return context;
  }

  allLive(): WindowContext[] {
    const live: WindowContext[] = [];
    for (const context of this.windows.values()) {
      if (!context.window.isDestroyed()) live.push(context);
    }
    return live;
  }

  countDetached(): number {
    let count = 0;
    for (const context of this.windows.values()) {
      if (!context.isMain && !context.window.isDestroyed()) count += 1;
    }
    return count;
  }

  list(): DesktopWindowSummary[] {
    return this.allLive()
      .sort((a, b) => (a.isMain === b.isMain ? a.windowId - b.windowId : a.isMain ? -1 : 1))
      .map(context => ({
        windowId: context.windowId,
        title: context.window.getTitle() || PRODUCT_NAME,
        isMain: context.isMain,
        focused: context.window.isFocused(),
      }));
  }

  focus(windowId: number): boolean {
    if (quitting) return false;
    const context = this.getByWindowId(windowId);
    if (!context) return false;
    if (context.window.isMinimized()) context.window.restore();
    context.window.show();
    context.window.focus();
    return true;
  }
}

const windowManager = new WindowManager();
let updater: AppUpdater | undefined;
let startupUpdateTimer: ReturnType<typeof setTimeout> | undefined;
let quitting = false;
let allowQuit = false;
let coreWasReady = false;

function sendEventToWindow(context: WindowContext, event: CoreEvent): void {
  if (context.window.isDestroyed()) return;
  const contents = context.window.webContents;
  try {
    if (!contents.isDestroyed() && rendererPath(contents.mainFrame.url) === rendererEntry) {
      contents.send(EVENT_CHANNEL, event);
    }
  } catch {
    // Rendering may have stopped while the core was emitting an event.
  }
}

function publish(event: CoreEvent): void {
  if (event.topic === 'core.status' && isRecord(event.data) && event.data.ready === true) coreWasReady = true;
  if (event.topic === 'db.session.state' && isRecord(event.data) && event.data.state === 'closed') {
    const sessionId = typeof event.data.sessionId === 'string' ? event.data.sessionId : event.sessionId;
    if (sessionId) {
      for (const context of windowManager.allLive()) {
        context.dbSessions.delete(sessionId);
      }
    }
  }
  for (const context of windowManager.allLive()) {
    context.dbActivities.onCoreEvent(event);
    if (context.loaded) {
      sendEventToWindow(context, event);
    }
  }
}

function publishMenuAction(action: MenuActionId): void {
  if (!isMenuActionId(action) || quitting) return;
  const live = windowManager.allLive();
  const target = live.find(context => context.loaded && context.window.isFocused()) ?? windowManager.getMain();
  if (!target || !target.loaded) return;
  sendEventToWindow(target, { v: VERSION, type: 'event', topic: 'menu.action', data: { action } });
}

const core = new CoreProcess(publish);

function trustedPermissionContext(
  contents: WebContents | null | undefined,
  details?: { isMainFrame?: boolean; requestingUrl?: string },
): SessionPermissionContext {
  const context = contents && !contents.isDestroyed() ? windowManager.getBySenderId(contents.id) : undefined;
  const trustedWindow = Boolean(
    context && !context.window.isDestroyed() && contents && !contents.isDestroyed() && contents === context.window.webContents,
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

function buildSafeWebPreferences(ui: Session): WebPreferences {
  return {
    session: ui,
    preload,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    devTools: !app.isPackaged,
  };
}

function resetGrants(context: WindowContext): void {
  fileGrants.revoke(context.scope);
  context.scope = {};
}

function takeTrackedDbSessions(context: WindowContext): string[] {
  if (context.dbSessions.size === 0) return [];
  const ids = Array.from(context.dbSessions);
  context.dbSessions.clear();
  return ids;
}

async function closeTrackedDbSessionsOnly(sessionIds: readonly string[]): Promise<void> {
  if (quitting || !core.status.ready || sessionIds.length === 0) return;
  try {
    const unique = Array.from(new Set(sessionIds.filter(sessionId => typeof sessionId === 'string' && sessionId.length > 0)));
    if (unique.length === 0) return;
    const concurrency = 4;
    for (let i = 0; i < unique.length; i += concurrency) {
      if (quitting || !core.status.ready) return;
      const batch = unique.slice(i, i + concurrency);
      await Promise.allSettled(
        batch.map(sessionId =>
          core.call('db.session.close', { sessionId, forceRollback: true }, 2000).catch(() => undefined)),
      );
    }
  } catch {
    // Best-effort per-window DB session cleanup must never block navigation or window close.
  }
}

function cleanupWindowResources(context: WindowContext, options: { closeTerminals: boolean; includeListedDbSessions: boolean }): void {
  resetGrants(context);
  const trackedDbSessions = takeTrackedDbSessions(context);
  const trackedDbActivities = context.dbActivities.drain();
  if (quitting) return;
  if (options.closeTerminals) {
    void closeOrphanTerminals();
  }
  if (options.includeListedDbSessions) {
    void closeOrphanDbSessions(core, trackedDbSessions, () => quitting);
  } else if (trackedDbSessions.length > 0) {
    void closeTrackedDbSessionsOnly(trackedDbSessions);
  }
  if (hasOrphanDbActivities(trackedDbActivities)) {
    void cleanupOrphanDbActivities(core, trackedDbActivities, () => quitting);
  }
}

function cloneDetachedPayload(input: DetachedTabPayload): DetachedTabPayload {
  return {
    title: input.title.trim(),
    tabKind: input.tabKind,
    connectionId: input.connectionId,
    ...(typeof input.database === 'string' ? { database: input.database } : {}),
    ...(typeof input.schema === 'string' ? { schema: input.schema } : {}),
    ...(typeof input.objectName === 'string' ? { objectName: input.objectName } : {}),
    ...(typeof input.objectKind === 'string' ? { objectKind: input.objectKind as DbObjectKind } : {}),
    ...(typeof input.sql === 'string' ? { sql: input.sql } : {}),
    ...(typeof input.redisDb === 'number' ? { redisDb: input.redisDb } : {}),
    ...(typeof input.collection === 'string' ? { collection: input.collection } : {}),
    ...(typeof input.modelId === 'string' ? { modelId: input.modelId } : {}),
    ...(typeof input.workspaceId === 'string' ? { workspaceId: input.workspaceId } : {}),
    ...(typeof input.dashboardId === 'string' ? { dashboardId: input.dashboardId } : {}),
  };
}

function createManagedWindow(
  ui: Session,
  options: { isMain: boolean; detachedPayload?: DetachedTabPayload },
): WindowContext {
  const { isMain, detachedPayload } = options;
  const window = new BrowserWindow({
    title: isMain ? PRODUCT_NAME : `${detachedPayload?.title ?? '独立标签'} · ${PRODUCT_NAME}`,
    width: isMain ? 1420 : 1240,
    height: isMain ? 920 : 820,
    minWidth: isMain ? 900 : 800,
    minHeight: isMain ? 620 : 540,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#101622',
    webPreferences: buildSafeWebPreferences(ui),
  });
  const contents = window.webContents;
  const context: WindowContext = {
    windowId: window.id,
    senderId: contents.id,
    isMain,
    window,
    scope: {},
    picking: false,
    loaded: false,
    dbSessions: new Set(),
    dbActivities: new DbWindowActivityTracker(),
    ...(detachedPayload ? { detachedPayload } : {}),
  };
  windowManager.register(context);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('did-navigate', (_event, url) => {
    if (rendererPath(url) === rendererEntry) context.loaded = true;
  });
  if (!isMain && detachedPayload) {
    contents.on('did-finish-load', () => {
      if (window.isDestroyed() || contents.isDestroyed() || quitting) return;
      if (rendererPath(contents.mainFrame.url) !== rendererEntry) return;
      context.loaded = true;
      const initData: WindowDetachedInitEventData = {
        ...detachedPayload,
        windowId: context.windowId,
      };
      sendEventToWindow(context, {
        v: VERSION,
        type: 'event',
        topic: 'window.detachedInit',
        data: initData,
      });
    });
  }
  contents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return;
    const wasLoaded = context.loaded;
    context.loaded = false;
    cleanupWindowResources(context, {
      closeTerminals: isMain && wasLoaded,
      includeListedDbSessions: isMain && wasLoaded && windowManager.countDetached() === 0,
    });
  });
  contents.on('render-process-gone', () => {
    context.loaded = false;
    cleanupWindowResources(context, {
      closeTerminals: isMain,
      includeListedDbSessions: isMain && windowManager.countDetached() === 0,
    });
  });
  window.once('ready-to-show', () => {
    if (!window.isDestroyed() && !allowQuit && !quitting) {
      window.show();
      if (!isMain) window.focus();
    }
  });
  if (isMain) {
    window.on('close', event => {
      if (allowQuit) return;
      event.preventDefault();
      void requestQuit();
    });
    window.on('session-end', () => core.forceKill());
  }
  window.once('closed', () => {
    windowManager.unregister(context);
    cleanupWindowResources(context, {
      closeTerminals: false,
      includeListedDbSessions: isMain && windowManager.countDetached() === 0,
    });
  });
  void window.loadFile(rendererEntry).catch(() => {
    if (!window.isDestroyed() && !quitting) {
      if (isMain) window.show();
      dialog.showErrorBox(PRODUCT_NAME, '无法加载本地界面，请检查安装文件或重新安装应用。');
      if (!isMain && !window.isDestroyed()) window.destroy();
    }
  });
  return context;
}

function createWindow(ui: Session): void {
  createManagedWindow(ui, { isMain: true });
}

function openDetachedWindow(payload: DetachedTabPayload): { windowId: number; opened: boolean } {
  if (!uiSession) {
    throw new BridgeError('INTERNAL', '桌面界面会话尚未就绪，请稍后重试。', true);
  }
  if (windowManager.countDetached() >= MAX_DETACHED_WINDOWS) {
    throw new BridgeError('BAD_PARAMS', `已达到同时打开的独立窗口数量上限（最多 ${MAX_DETACHED_WINDOWS} 个），请关闭部分独立窗口后再试。`);
  }
  const safePayload = cloneDetachedPayload(payload);
  const context = createManagedWindow(uiSession, { isMain: false, detachedPayload: safePayload });
  return { windowId: context.windowId, opened: true };
}

function trustedContext(event: IpcMainInvokeEvent): WindowContext | undefined {
  const context = windowManager.getBySenderId(event.sender.id);
  if (!context || context.window.isDestroyed()) return undefined;
  const contents = context.window.webContents;
  const frame = event.senderFrame;
  if (frame && !contents.isDestroyed() && event.sender === contents && frame === contents.mainFrame &&
      rendererPath(frame.url) === rendererEntry) return context;
  return undefined;
}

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
    if (isWritePurpose(purpose)) {
      const result = await dialog.showSaveDialog(context.window, buildSaveDialogOptions(purpose, defaultName));
      if (!result.canceled) path = result.filePath;
    } else {
      const result = await dialog.showOpenDialog(context.window, buildOpenDialogOptions(purpose, defaultName));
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

function getPrintSession(): Session {
  if (printSession) return printSession;
  const isolated = session.fromPartition('relaydock-print', { cache: false });
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.setDevicePermissionHandler(() => false);
  isolated.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  isolated.on('will-download', event => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !isPrintRequestAllowed(activePrintFiles, request.url, request.resourceType) });
  });
  printSession = isolated;
  return isolated;
}

async function renderHtmlToPdf(
  documentHtml: string,
  options: { landscape: boolean; pageSize: DialogPdfPageSize },
): Promise<Buffer> {
  if (activePrintWindows.size >= MAX_CONCURRENT_PRINTS) {
    throw new BridgeError('BUSY', '正在导出其他 PDF 文档，请稍候重试。', true);
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'relaydock-print-'));
  let allowedPath: string | undefined;
  let printWindow: BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resolvedDir = await realpath(tempDir);
    const htmlFile = join(resolvedDir, 'document.html');
    await writeFile(htmlFile, documentHtml, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    allowedPath = localPath(htmlFile);
    if (!allowedPath) throw new BridgeError('PDF_EXPORT_FAILED', '无法创建受控 PDF 导出临时文档。');
    activePrintFiles.add(allowedPath);

    const isolatedSession = getPrintSession();
    printWindow = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      backgroundColor: '#ffffff',
      webPreferences: {
        session: isolatedSession,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        javascript: false,
        plugins: false,
        devTools: false,
      },
    });
    activePrintWindows.add(printWindow);
    const contents = printWindow.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-frame-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.on('will-attach-webview', event => event.preventDefault());

    const activeWindow = printWindow;
    const renderPromise = (async () => {
      await activeWindow.loadFile(htmlFile);
      return contents.printToPDF({
        printBackground: true,
        landscape: options.landscape,
        pageSize: options.pageSize,
      });
    })();
    renderPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (!activeWindow.isDestroyed()) activeWindow.destroy();
        reject(new BridgeError('TIMEOUT', 'PDF 渲染超时，请缩小导出内容后重试。', true));
      }, PRINT_PDF_TIMEOUT_MS);
    });

    const pdfBytes = await Promise.race([renderPromise, timeoutPromise]);
    if (!Buffer.isBuffer(pdfBytes) || pdfBytes.length === 0) {
      throw new BridgeError('PDF_EXPORT_FAILED', 'PDF 导出未生成有效数据，请重试。');
    }
    return pdfBytes;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('PDF_EXPORT_FAILED', 'PDF 导出失败，请检查导出内容或目标路径后重试。');
  } finally {
    if (timer) clearTimeout(timer);
    if (printWindow) {
      activePrintWindows.delete(printWindow);
      if (!printWindow.isDestroyed()) printWindow.destroy();
    }
    if (allowedPath) activePrintFiles.delete(allowedPath);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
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
      if (method === 'dialog.exportBinary') {
        return {
          ok: true,
          result: await fileGrants.exportBinary(
            input.token,
            scope,
            input.format as DialogBinaryFormat,
            input.data as string,
            stillAllowed,
          ),
        };
      }
      if (method === 'dialog.printPdf') {
        const documentHtml = buildPrintHtmlDocument(input.html as string, input.title as string);
        const release = await fileGrants.reserve(input.token, scope, PRINT_PDF_PURPOSES);
        try {
          if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
          const pdfBytes = await renderHtmlToPdf(documentHtml, {
            landscape: input.landscape === true,
            pageSize: (input.pageSize as DialogPdfPageSize | undefined) ?? 'A4',
          });
          if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
          return {
            ok: true,
            result: await fileGrants.writeAuthorizedBytes(
              input.token,
              scope,
              PRINT_PDF_PURPOSES,
              pdfBytes,
              stillAllowed,
              { fromReserved: true },
            ),
          };
        } finally {
          release();
        }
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
      if (method === 'notify.show') {
        if (!Notification.isSupported()) {
          return { ok: true, result: { shown: false } };
        }
        try {
          const notification = new Notification({
            title: (input.title as string).trim(),
            body: (input.body as string).trim(),
          });
          notification.on('click', () => {
            const current = !context.window.isDestroyed() ? context.window : windowManager.getMain()?.window;
            if (!current || current.isDestroyed() || quitting) return;
            if (current.isMinimized()) current.restore();
            current.show();
            current.focus();
          });
          notification.show();
          return { ok: true, result: { shown: true } };
        } catch {
          return { ok: true, result: { shown: false } };
        }
      }
      if (method === 'window.openDetached') {
        return { ok: true, result: openDetachedWindow(input as unknown as DetachedTabPayload) };
      }
      if (method === 'window.list') {
        return { ok: true, result: windowManager.list() };
      }
      if (method === 'window.focus') {
        return { ok: true, result: { ok: windowManager.focus(input.windowId as number) } };
      }
      if (!core.status.ready) throw new BridgeError('CORE_UNAVAILABLE', core.status.detail ?? '本地核心尚未就绪。');
      const params = await fileGrants.translate(method, input, scope);
      if (!stillAllowed()) throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
      const result = await core.call(method, params as CoreMethods[typeof method][0]);
      const rawResult: unknown = result;
      if (method === 'db.session.open' && isRecord(rawResult) && typeof rawResult.sessionId === 'string' && rawResult.sessionId.length > 0) {
        const openedSessionId = rawResult.sessionId;
        if (!stillAllowed()) {
          void core.call('db.session.close', { sessionId: openedSessionId, forceRollback: true }, 2000).catch(() => undefined);
          throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
        }
        context.dbSessions.add(openedSessionId);
      } else if (method === 'db.session.close' && typeof input.sessionId === 'string') {
        context.dbSessions.delete(input.sessionId);
      } else if (
        method === 'db.monitor.subscribe' &&
        isRecord(rawResult) &&
        typeof rawResult.subscriptionId === 'string' &&
        rawResult.subscriptionId.length > 0
      ) {
        const subscriptionId = rawResult.subscriptionId;
        const monitorSessionId = typeof rawResult.sessionId === 'string' ? rawResult.sessionId : undefined;
        if (!stillAllowed()) {
          void core.call('db.monitor.unsubscribe', { subscriptionId }, 2000).catch(() => undefined);
          throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
        }
        context.dbActivities.trackMonitorSubscription(subscriptionId, monitorSessionId);
      } else if (method === 'db.monitor.unsubscribe') {
        context.dbActivities.untrackMonitorSubscription({
          subscriptionId: typeof input.subscriptionId === 'string' ? input.subscriptionId : undefined,
          sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
        });
      } else if (
        (method === 'db.diff.schemaPlan' || method === 'db.diff.dataPlan') &&
        isRecord(rawResult) &&
        typeof rawResult.planId === 'string' &&
        rawResult.planId.length > 0
      ) {
        const planId = rawResult.planId;
        if (!stillAllowed()) {
          void core.call('db.diff.cancel', { planId }, 2000).catch(() => undefined);
          throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
        }
        context.dbActivities.trackDiffPlan(planId);
      } else if (method === 'db.diff.cancel' && typeof input.planId === 'string') {
        context.dbActivities.untrackDiffPlan(input.planId);
      } else if (
        method === 'db.search.start' &&
        isRecord(rawResult) &&
        typeof rawResult.searchId === 'string' &&
        rawResult.searchId.length > 0
      ) {
        const searchId = rawResult.searchId;
        if (!stillAllowed()) {
          void core.call('db.search.cancel', { searchId }, 2000).catch(() => undefined);
          throw new BridgeError('BAD_SENDER', '当前窗口授权已失效，请重新操作。');
        }
        context.dbActivities.trackSearch(searchId);
      } else if (method === 'db.search.cancel' && typeof input.searchId === 'string') {
        context.dbActivities.untrackSearch(input.searchId);
      }
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: publicFault(error) };
    }
  });
}

async function closeOrphanTerminals(): Promise<void> {
  if (quitting || !core.status.ready) return;
  try {
    const sessions = await listActiveTerminals(core, 2000);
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

async function quitWarning(): Promise<string | undefined> {
  return computeQuitWarning(core, coreWasReady);
}

async function requestQuit(installerPath?: string): Promise<boolean> {
  if (quitting) return false;
  quitting = true;
  if (startupUpdateTimer) {
    clearTimeout(startupUpdateTimer);
    startupUpdateTimer = undefined;
  }
  try {
    const dialogWindow = windowManager.getMain()?.window ?? windowManager.allLive()[0]?.window;
    if (dialogWindow && !dialogWindow.isDestroyed()) {
      const warning = await quitWarning();
      if (warning && !dialogWindow.isDestroyed()) {
        const { response } = await dialog.showMessageBox(dialogWindow, {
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
    }
    for (const ctx of windowManager.allLive()) {
      resetGrants(ctx);
    }
    for (const printWindow of activePrintWindows) {
      if (!printWindow.isDestroyed()) printWindow.destroy();
    }
    activePrintWindows.clear();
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
    const current = windowManager.getMain()?.window ?? windowManager.allLive()[0]?.window;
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
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(buildMenuTemplate(process.platform, publishMenuAction, () => { void requestQuit(); })),
    );
    const ui = session.fromPartition('relaydock-ui');
    secureSession(ui);
    uiSession = ui;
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
    app.on('activate', () => { if (!windowManager.getMain() && !quitting) createWindow(ui); });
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
