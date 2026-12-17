import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bridge, CoreEvent, CustomApp, Host, Methods, MigrationPreview, OfflineResource, Settings, Task } from '@relaydock/protocol';
import { WorkspacePane } from './index';
import type { WorkspacePaneProps } from './index';
import { TerminalPane, classifyTerminalShortcut, computePickerPosition } from './terminal';
import type { TerminalPaneProps, TerminalWorkspaceSummary } from './terminal';
import {
  assignTabToSlot,
  createLayoutState,
  focusSlot,
  getFocusedTabId,
  maximizeSlot,
  openBatchTabsInLayout,
  placeTabInLayout,
  removeTabsFromLayout,
  setLayoutMode,
} from './terminal-layout';
import { parentRemotePath, redactExport, restoreNewlines } from './text';

interface MockTerminalInstance {
  writes: unknown[][];
  typed?: (value: string) => void;
  disposed: boolean;
  element?: HTMLElement;
}

const termMock = vi.hoisted(() => ({
  write: vi.fn(),
  focus: vi.fn(),
  paste: vi.fn(),
  clear: vi.fn(),
  clearSelection: vi.fn(),
  selectAll: vi.fn(),
  dispose: vi.fn(),
  fit: vi.fn(),
  instances: [] as MockTerminalInstance[],
  typed: undefined as ((value: string) => void) | undefined,
  keyHandler: undefined as ((event: KeyboardEvent) => boolean) | undefined,
  selectionText: '',
  allText: 'line-1\nline-2',
  selectionListener: undefined as (() => void) | undefined,
  setSelection(text: string) {
    this.selectionText = text;
    this.selectionListener?.();
  },
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    static strings = { promptLabel: '', tooMuchOutput: '' };
    rows = 24;
    cols = 80;
    options = { disableStdin: true };
    private record: MockTerminalInstance;
    constructor() {
      this.record = { writes: [], disposed: false };
      termMock.instances.push(this.record);
    }
    loadAddon() { /* No browser canvas in these bridge tests. */ }
    open(el?: HTMLElement) { this.record.element = el; }
    onData(listener: (value: string) => void) {
      this.record.typed = listener;
      termMock.typed = listener;
      return {
        dispose: () => {
          if (this.record.typed === listener) this.record.typed = undefined;
          if (termMock.typed === listener) termMock.typed = undefined;
        },
      };
    }
    onBinary() { return { dispose() { /* Not exercised here. */ } }; }
    onSelectionChange(listener: () => void) {
      termMock.selectionListener = listener;
      return { dispose() { if (termMock.selectionListener === listener) termMock.selectionListener = undefined; } };
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { termMock.keyHandler = handler; }
    hasSelection() { return termMock.selectionText.length > 0; }
    getSelection() { return termMock.selectionText; }
    clearSelection() {
      termMock.clearSelection();
      termMock.selectionText = '';
      termMock.selectionListener?.();
    }
    selectAll() {
      termMock.selectAll();
      termMock.selectionText = termMock.allText;
      termMock.selectionListener?.();
    }
    clear() { termMock.clear(); }
    paste(text: string) {
      termMock.paste(text);
      if (!this.options.disableStdin) this.record.typed?.(text.replace(/\r?\n/g, '\r'));
    }
    write(...args: unknown[]) {
      this.record.writes.push(args);
      termMock.write(...args);
    }
    focus() { termMock.focus(); }
    reset() { termMock.selectionText = ''; }
    dispose() {
      this.record.disposed = true;
      termMock.dispose();
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() { termMock.fit(); } } }));

const host: Host = { id: 'host-test', name: '合成主机', address: 'fixture.invalid', port: 22, username: 'operator', group: '', auth: 'password', os: 'ubuntu', osVersion: '24.04', arch: 'arm64', fingerprint: 'SHA256:synthetic', credentialReady: true };
const oldDigest = 'a'.repeat(64);
const app: CustomApp = { id: 'test-app', name: '合成应用定义', kind: 'CUSTOM', description: '', directory: '/opt/demo', frontendDirectory: '', configPath: '', startCommand: 'synthetic-start', stopCommand: '', statusCommand: '', logsPath: '', enabled: true };
const settings: Settings = { theme: 'dark', connectionTimeoutSeconds: 60, retryCount: 3, retryIntervalSeconds: 5, maxConcurrentHosts: 3, cacheLimitMiB: 100, repositoryUrl: '', updateCheckUrl: '', proxyUrl: '' };
const task: Task = { id: 'task-test', hostId: host.id, appId: 'sample', version: '1.2', kind: 'detect', state: 'succeeded', stage: 'succeeded', percent: 100, message: 'token=SYNTHETIC_VALUE', createdAt: '2026-08-01T09:20:50Z', updatedAt: '2026-08-01T09:20:55Z', seq: 5 };
const unit = new TextEncoder();
const bytes64 = (text: string) => btoa(String.fromCharCode(...unit.encode(text)));

function fixture(handlers: Partial<Record<keyof Methods, (params: unknown) => unknown>>) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: keyof Methods, params: unknown) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected test method ${method}`);
    return handler(params);
  });
  const api: Bridge = {
    call: call as Bridge['call'],
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { api, call, emit: (event: CoreEvent) => { for (const listener of listeners) listener(event); } };
}

function pane(api: Bridge, current: WorkspacePaneProps['pane'], props: Partial<WorkspacePaneProps> = {}) {
  return <WorkspacePane api={api} pane={current} host={host} catalog={[]} tasks={[]} onTheme={() => undefined} {...props} />;
}
function terminalPane(api: Bridge, props: Partial<TerminalPaneProps> = {}) {
  const targetHost = 'host' in props ? props.host : host;
  const hostList = props.hosts ?? (targetHost ? [targetHost] : []);
  const openRequest = 'openRequest' in props
    ? props.openRequest
    : (targetHost ? { hostId: targetHost.id, nonce: 1, forceNew: false, autoConnect: false } : undefined);
  return <TerminalPane api={api} {...props} host={targetHost} hosts={hostList} openRequest={openRequest} />;
}
function button(name: string) { return screen.getByRole('button', { name }); }
function modal() { return screen.getByRole('dialog'); }
function accept(label: string) { fireEvent.click(within(modal()).getByRole('button', { name: label })); }

beforeEach(() => {
  termMock.write.mockClear();
  termMock.focus.mockClear();
  termMock.paste.mockClear();
  termMock.clear.mockClear();
  termMock.clearSelection.mockClear();
  termMock.selectAll.mockClear();
  termMock.dispose.mockClear();
  termMock.fit.mockClear();
  termMock.instances = [];
  termMock.typed = undefined;
  termMock.keyHandler = undefined;
  termMock.selectionText = '';
  termMock.allText = 'line-1\nline-2';
  termMock.selectionListener = undefined;
  vi.stubGlobal('ResizeObserver', class { observe() { /* Fixed synthetic size. */ } disconnect() { /* Nothing registered. */ } });
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.setAttribute('open', ''); } });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute('open'); } });
  }
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
});

describe('RelayDock 工作区 · 合成桥接', () => {
  it('只向匹配的 PTY 发送字节，主机移除后关闭旧会话', async () => {
    let resolve!: (value: Methods['terminal.open'][1]) => void;
    const openResult = new Promise<Methods['terminal.open'][1]>(done => { resolve = done; });
    const { api, call, emit } = fixture({
      'terminal.open': () => openResult,
      'terminal.close': () => ({ ok: true }),
      'terminal.input': () => ({ ok: true }),
      'files.list': () => ({ path: '/root', entries: [] }),
    });
    const view = render(<StrictMode>{terminalPane(api)}</StrictMode>);
    expect(call.mock.calls.some(([method]) => method === 'terminal.open')).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    expect(call).toHaveBeenCalledWith('terminal.open', { hostId: host.id, rows: 24, cols: 80 });
    function output(sessionId: string, seq: number, text: string) {
      emit({ v: 1, type: 'event', topic: 'terminal.output', sessionId, seq, data: { bytesB64: bytes64(text) } });
    }
    await act(async () => { output('other', 1, 'wrong'); output('pty-1', 1, '好'); resolve({ sessionId: 'pty-1' }); });
    expect(termMock.write).toHaveBeenCalledTimes(1);
    expect(Array.from(termMock.write.mock.calls[0]?.[0] as Uint8Array)).toEqual(Array.from(unit.encode('好')));
    act(() => { output('other', 2, 'never'); output('pty-1', 1, 'duplicate'); termMock.typed?.('中'); termMock.typed?.('\u0003'); });
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.input', { sessionId: 'pty-1', bytesB64: bytes64('中\u0003') }));
    expect(termMock.write).toHaveBeenCalledTimes(1);
    const otherHost: Host = { ...host, id: 'host-other', address: 'second.invalid' };
    view.rerender(<StrictMode>{terminalPane(api, { host: otherHost, hosts: [otherHost], openRequest: { hostId: otherHost.id, nonce: 2, autoConnect: false } })}</StrictMode>);
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.close', { sessionId: 'pty-1' }));
    act(() => output('pty-1', 3, 'old session'));
    expect(termMock.write).toHaveBeenCalledTimes(1);
  });

  it('关闭在切换主机后才返回的会话', async () => {
    let resolve!: (value: Methods['terminal.open'][1]) => void;
    const { api, call } = fixture({
      'terminal.open': () => new Promise(done => { resolve = done; }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/root', entries: [] }),
    });
    const view = render(terminalPane(api));
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    const nextHost: Host = { ...host, id: 'new' };
    view.rerender(terminalPane(api, { host: nextHost, hosts: [nextHost], openRequest: { hostId: nextHost.id, nonce: 2, autoConnect: false } }));
    await act(async () => resolve({ sessionId: 'late' }));
    expect(call).toHaveBeenCalledWith('terminal.close', { sessionId: 'late' });
    expect(screen.getByText('未连接')).toBeTruthy();
  });

  it('支持多开终端标签，并在切换标签时同步右侧服务器文件列表', async () => {
    const hostB: Host = { ...host, id: 'host-b', name: '应用节点 B', address: 'node-b.invalid' };
    let seq = 0;
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: `pty-${++seq}` }),
      'terminal.close': () => ({ ok: true }),
      'files.list': params => {
        const { hostId } = params as { hostId: string; path: string };
        return hostId === hostB.id
          ? { path: '/mnt/disk02', entries: [{ name: 'jdk-25', path: '/mnt/disk02/jdk-25', size: 0, directory: true }] }
          : { path: '/opt', entries: [{ name: 'app.jar', path: '/opt/app.jar', size: 1024, directory: false }] };
      },
    });
    const view = render(terminalPane(api, { host, hosts: [host, hostB] }));
    expect(await screen.findByText('app.jar')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '新建终端标签' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', { hostId: host.id, rows: 24, cols: 80 }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);

    view.rerender(terminalPane(api, { host: hostB, hosts: [host, hostB], openRequest: { hostId: hostB.id, nonce: 2, forceNew: false } }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', { hostId: hostB.id, rows: 24, cols: 80 }));
    expect(await screen.findByText('jdk-25')).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(call.mock.calls.some(([method]) => method === 'terminal.close')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '关闭终端 应用节点 B' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.close', { sessionId: 'pty-2' }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(await screen.findByText('app.jar')).toBeTruthy();
  });

  it('右侧文件列表右键菜单支持跨服务器复制粘贴与压缩归档', async () => {
    const hostB: Host = { ...host, id: 'host-b', name: '应用节点 B', address: 'node-b.invalid' };
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-x' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': params => {
        const { hostId } = params as { hostId: string; path: string };
        return hostId === hostB.id
          ? { path: '/mnt/disk02', entries: [{ name: 'jdk-25', path: '/mnt/disk02/jdk-25', size: 0, directory: true }] }
          : { path: '/opt', entries: [{ name: 'app-dir', path: '/opt/app-dir', size: 0, directory: true }] };
      },
      'files.transfer': () => ({ ok: true, files: 3, dirs: 1, bytes: 2048 }),
      'files.archive': () => ({ ok: true, path: '/opt/app-dir.tar.gz', files: 3, bytes: 1024 }),
    });
    const view = render(terminalPane(api, { host, hosts: [host, hostB] }));
    const folderCell = await screen.findByText('app-dir');

    // Right-click folder on host A and copy it.
    fireEvent.contextMenu(folderCell);
    const menu = screen.getByRole('menu', { name: '文件操作菜单' });
    expect(within(menu).getByRole('menuitem', { name: /打开/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /SCP/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /压缩/ })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('button', { name: '复制' }));

    // Switch to host B, right-click, and paste across servers.
    view.rerender(terminalPane(api, { host: hostB, hosts: [host, hostB], openRequest: { hostId: hostB.id, nonce: 2, forceNew: false } }));
    const targetCell = await screen.findByText('jdk-25');
    fireEvent.contextMenu(targetCell);
    const menuB = screen.getByRole('menu', { name: '文件操作菜单' });
    fireEvent.click(within(menuB).getByRole('button', { name: '粘贴' }));
    accept('确认跨服务器复制');
    await waitFor(() => expect(call).toHaveBeenCalledWith('files.transfer', {
      sourceHostId: host.id,
      sourcePath: '/opt/app-dir',
      targetHostId: hostB.id,
      targetPath: '/mnt/disk02/app-dir',
      mode: 'copy',
      overwrite: false,
      confirmed: true,
    }));

    // Switch back to host A and archive app-dir.
    fireEvent.click(screen.getAllByRole('tab')[0]!);
    const folderBack = await within(screen.getByRole('table', { name: '远端目录条目' })).findByText('app-dir');
    fireEvent.contextMenu(folderBack);
    fireEvent.click(within(screen.getByRole('menu', { name: '文件操作菜单' })).getByRole('menuitem', { name: '压缩' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '压缩远程条目' })).getByRole('button', { name: '确认压缩' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('files.archive', {
      hostId: host.id,
      path: '/opt/app-dir',
      destination: '/opt/app-dir.tar.gz',
      overwrite: false,
      confirmed: true,
    }));
  });

  it('右侧文件列表右键菜单支持打开权限弹窗并提交修改权限', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-perm' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({
        path: '/opt',
        entries: [{ name: 'app-dir', path: '/opt/app-dir', size: 0, directory: true, mode: 0o755 }],
      }),
      'files.chmod': () => ({ ok: true, updated: 1 }),
    });
    render(terminalPane(api, { host, hosts: [host] }));
    const folderCell = await screen.findByText('app-dir');

    fireEvent.contextMenu(folderCell);
    const menu = screen.getByRole('menu', { name: '文件操作菜单' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: '修改权限' }));

    const permDialog = screen.getByRole('dialog', { name: '权限' });
    expect(within(permDialog).getByText('权限:755，文本:drwxr-xr-x')).toBeTruthy();

    // Toggle group-write (+20), other-write (+2), other-exec (-1) => 776 (drwxrwxrw-)
    fireEvent.click(within(permDialog).getByRole('checkbox', { name: '组-写' }));
    fireEvent.click(within(permDialog).getByRole('checkbox', { name: '任何人-写' }));
    fireEvent.click(within(permDialog).getByRole('checkbox', { name: '任何人-执行' }));
    expect(within(permDialog).getByText('权限:776，文本:drwxrwxrw-')).toBeTruthy();

    fireEvent.click(within(permDialog).getByLabelText('sudo 提权'));
    fireEvent.click(within(permDialog).getByLabelText('递归修改子目录及文件'));
    fireEvent.click(within(permDialog).getByRole('button', { name: '确定' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('files.chmod', {
      hostId: host.id,
      path: '/opt/app-dir',
      mode: '776',
      recursive: true,
      sudo: true,
      fast: true,
      confirmed: true,
    }));
  });

  it('右侧文件列表右键菜单支持「终端切到当前目录」并安全转义路径', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-cd' }),
      'terminal.input': () => ({ ok: true }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({
        path: '/mnt/disk02/my app',
        entries: [{ name: 'start.sh', path: '/mnt/disk02/my app/start.sh', size: 128, directory: false }],
      }),
    });
    render(terminalPane(api, { host, hosts: [host] }));
    const fileCell = await screen.findByText('start.sh');

    // Before connecting terminal, clicking "终端切到当前目录" prompts user to connect first.
    fireEvent.contextMenu(fileCell);
    const menuIdle = screen.getByRole('menu', { name: '文件操作菜单' });
    fireEvent.click(within(menuIdle).getByRole('button', { name: '终端切到当前目录' }));
    expect(await screen.findByText(/当前终端尚未连接/)).toBeTruthy();
    expect(call.mock.calls.some(([method]) => method === 'terminal.input')).toBe(false);

    // Connect terminal, then click "终端切到当前目录" to send quoted cd command.
    fireEvent.click(button('建立会话'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', expect.objectContaining({ hostId: host.id })));

    fireEvent.contextMenu(fileCell);
    const menuOpen = screen.getByRole('menu', { name: '文件操作菜单' });
    fireEvent.click(within(menuOpen).getByRole('button', { name: '终端切到当前目录' }));

    const expectedBytes = btoa("cd -- '/mnt/disk02/my app'\r");
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.input', {
      sessionId: 'pty-cd',
      bytesB64: expectedBytes,
    }));
    expect(await screen.findByText('已切换终端到 /mnt/disk02/my app')).toBeTruthy();
  });

  it('右侧文件列表支持 Ctrl+A 全选、方向键导航、Delete 批量删除与 Ctrl+V 粘贴本机文件/文件夹', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-kb' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({
        path: '/mnt/disk02/webapp',
        entries: [
          { name: 'assets', path: '/mnt/disk02/webapp/assets', size: 0, directory: true },
          { name: 'a.js', path: '/mnt/disk02/webapp/a.js', size: 1024, directory: false },
          { name: 'b.css', path: '/mnt/disk02/webapp/b.css', size: 512, directory: false },
        ],
      }),
      'files.delete': () => ({ ok: true }),
      'files.upload': () => ({ ok: true }),
      'clipboard.readFiles': () => ([
        { token: 'clip-file-token', name: 'index.html', directory: false },
        { token: 'clip-dir-token', name: 'static', directory: true },
      ]),
    });
    render(terminalPane(api, { host, hosts: [host] }));
    const panel = screen.getByLabelText('服务器文件列表');
    const fileCell = await screen.findByText('a.js');

    // Click row, then ArrowDown moves to b.css.
    fireEvent.click(fileCell);
    expect(screen.getByText('已选 1 项')).toBeTruthy();
    fireEvent.keyDown(panel, { key: 'ArrowDown' });
    expect(screen.getByText('b.css').closest('tr')?.getAttribute('aria-selected')).toBe('true');

    // Ctrl+A selects all 3 visible entries, then Delete triggers batch deletion.
    fireEvent.keyDown(panel, { key: 'a', ctrlKey: true });
    expect(screen.getByText('已选 3 项')).toBeTruthy();
    fireEvent.keyDown(panel, { key: 'Delete' });
    accept('确认删除 (3)');
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'files.delete')).toEqual([
      ['files.delete', { hostId: host.id, path: '/mnt/disk02/webapp/assets', recursive: true, confirmed: true }],
      ['files.delete', { hostId: host.id, path: '/mnt/disk02/webapp/a.js', recursive: false, confirmed: true }],
      ['files.delete', { hostId: host.id, path: '/mnt/disk02/webapp/b.css', recursive: false, confirmed: true }],
    ]));

    // Ctrl+V reads local OS clipboard files/folders and uploads them after confirmation.
    fireEvent.keyDown(panel, { key: 'v', ctrlKey: true });
    await screen.findByText('粘贴 2 个本地条目到远端？');
    accept('确认粘贴上传');
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'files.upload')).toEqual([
      ['files.upload', { hostId: host.id, path: '/mnt/disk02/webapp/index.html', token: 'clip-file-token', overwrite: true, confirmed: true }],
      ['files.upload', { hostId: host.id, path: '/mnt/disk02/webapp/static', token: 'clip-dir-token', overwrite: true, confirmed: true }],
    ]));
  });

  it('右侧文件列表右键菜单与行内按钮支持文件夹下载确认流程、进度提示、覆盖开关与符号链接/空白区拦截', async () => {
    let pickSeq = 0;
    let resolveFirstDownload!: (result: Methods['files.download'][1]) => void;
    let downloadCallCount = 0;
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-dl' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({
        path: '/opt',
        entries: [
          { name: 'app-dir', path: '/opt/app-dir', size: 0, directory: true },
          { name: 'app.jar', path: '/opt/app.jar', size: 512, directory: false },
          { name: 'current-link', path: '/opt/current-link', size: 0, directory: true, link: true },
        ],
      }),
      'dialog.pick': () => ({ token: `dir-token-${++pickSeq}`, name: 'Downloads' }),
      'files.download': () => {
        downloadCallCount += 1;
        if (downloadCallCount === 1) {
          return new Promise<Methods['files.download'][1]>(done => { resolveFirstDownload = done; });
        }
        return { ok: true, files: 4, dirs: 2, bytes: 2048 };
      },
    });
    const { container } = render(terminalPane(api, { host, hosts: [host] }));
    const folderCell = await screen.findByText('app-dir');

    // Row quick-action download button is present for folder & file, hidden for symlink.
    expect(screen.getByRole('button', { name: '下载文件夹 app-dir' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '下载 app.jar' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /下载.*current-link/ })).toBeNull();

    // Right-click empty list area -> "下载到..." is disabled.
    fireEvent.contextMenu(container.querySelector('.rd-tf-list-wrap')!);
    const blankMenu = screen.getByRole('menu', { name: '文件操作菜单' });
    expect((within(blankMenu).getByRole('menuitem', { name: '下载到...' }) as HTMLButtonElement).disabled).toBe(true);

    // Right-click symlink -> "下载到..." is disabled.
    fireEvent.contextMenu(screen.getByText('current-link'));
    const linkMenu = screen.getByRole('menu', { name: '文件操作菜单' });
    expect((within(linkMenu).getByRole('menuitem', { name: '下载到...' }) as HTMLButtonElement).disabled).toBe(true);

    // Right-click folder -> "下载到..." is enabled and launches directory picker + confirm dialog.
    fireEvent.contextMenu(folderCell);
    const folderMenu = screen.getByRole('menu', { name: '文件操作菜单' });
    const downloadItem = within(folderMenu).getByRole('menuitem', { name: '下载到...' }) as HTMLButtonElement;
    expect(downloadItem.disabled).toBe(false);
    fireEvent.click(downloadItem);

    const confirmDialog = await screen.findByRole('dialog', { name: '确认下载文件夹' });
    expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'downloadDirectory' });
    expect(within(confirmDialog).getByText('/opt/app-dir')).toBeTruthy();
    expect(within(confirmDialog).getByText('Downloads/app-dir')).toBeTruthy();
    const overwriteBox = within(confirmDialog).getByLabelText('覆盖目标目录中已存在的同名文件') as HTMLInputElement;
    expect(overwriteBox.checked).toBe(false);
    expect(call.mock.calls.some(([m]) => m === 'files.download')).toBe(false);

    // Default confirmation shows pending info notice while in flight, sends overwrite: false, then displays summary.
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '开始下载' }));
    expect(await screen.findByText('正在下载文件夹 app-dir 到 Downloads/app-dir…')).toBeTruthy();
    expect(call).toHaveBeenCalledWith('files.download', {
      hostId: host.id,
      path: '/opt/app-dir',
      token: 'dir-token-1',
      overwrite: false,
    });
    await act(async () => resolveFirstDownload({ ok: true, files: 4, dirs: 2, bytes: 2048 }));
    expect(await screen.findByText('已下载文件夹 app-dir 到 Downloads/app-dir（4 个文件，2 个目录，2 KiB）。')).toBeTruthy();

    // Row quick-action button with overwrite checked sends overwrite: true.
    fireEvent.click(screen.getByRole('button', { name: '下载文件夹 app-dir' }));
    const confirmDialog2 = await screen.findByRole('dialog', { name: '确认下载文件夹' });
    fireEvent.click(within(confirmDialog2).getByLabelText('覆盖目标目录中已存在的同名文件'));
    fireEvent.click(within(confirmDialog2).getByRole('button', { name: '开始下载' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('files.download', {
      hostId: host.id,
      path: '/opt/app-dir',
      token: 'dir-token-2',
      overwrite: true,
    }));
  });

  it('右侧文件列表文件夹下载取消选择、按钮/Escape 取消确认与切换主机清理状态', async () => {
    const hostB: Host = { ...host, id: 'host-b', name: '应用节点 B', address: 'node-b.invalid' };
    let pickCount = 0;
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-dl-cancel' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': params => {
        const { hostId } = params as { hostId: string };
        return hostId === hostB.id
          ? { path: '/srv', entries: [] }
          : { path: '/opt', entries: [{ name: 'app-dir', path: '/opt/app-dir', size: 0, directory: true }] };
      },
      'dialog.pick': () => {
        pickCount += 1;
        return pickCount === 1 ? null : { token: `dir-cancel-${pickCount}`, name: 'Downloads' };
      },
      'files.download': () => ({ ok: true, files: 1, dirs: 1, bytes: 128 }),
    });
    const view = render(terminalPane(api, { host, hosts: [host, hostB] }));
    await screen.findByText('app-dir');

    // Cancelling directory picker does not open dialog or invoke files.download.
    fireEvent.click(screen.getByRole('button', { name: '下载文件夹 app-dir' }));
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'dialog.pick')).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: '确认下载文件夹' })).toBeNull();
    expect(call.mock.calls.some(([m]) => m === 'files.download')).toBe(false);

    // Cancelling confirmation dialog via button closes cleanly without calling files.download.
    fireEvent.click(screen.getByRole('button', { name: '下载文件夹 app-dir' }));
    const confirmDialog = await screen.findByRole('dialog', { name: '确认下载文件夹' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '确认下载文件夹' })).toBeNull();
    expect(call.mock.calls.some(([m]) => m === 'files.download')).toBe(false);

    // Pressing Escape dismisses the confirmation dialog without calling files.download.
    fireEvent.click(screen.getByRole('button', { name: '下载文件夹 app-dir' }));
    await screen.findByRole('dialog', { name: '确认下载文件夹' });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认下载文件夹' })).toBeNull());
    expect(call.mock.calls.some(([m]) => m === 'files.download')).toBe(false);

    // Switching host clears an open folder download confirmation dialog.
    fireEvent.click(screen.getByRole('button', { name: '下载文件夹 app-dir' }));
    await screen.findByRole('dialog', { name: '确认下载文件夹' });
    view.rerender(terminalPane(api, { host: hostB, hosts: [host, hostB], openRequest: { hostId: hostB.id, nonce: 2, forceNew: false } }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认下载文件夹' })).toBeNull());
    expect(call.mock.calls.some(([m]) => m === 'files.download')).toBe(false);
  });

  it('右侧文件列表单文件下载回归与错误反馈展示正常', async () => {
    let failDownload = false;
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-dl-file' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({
        path: '/opt',
        entries: [
          { name: 'app.jar', path: '/opt/app.jar', size: 1024, directory: false },
          { name: '配置说明.txt', path: '/opt/配置说明.txt', size: 64, directory: false },
          { name: 'conflict-dir', path: '/opt/conflict-dir', size: 0, directory: true },
        ],
      }),
      'dialog.pick': params => {
        const { purpose } = params as Methods['dialog.pick'][0];
        return purpose === 'downloadDirectory'
          ? { token: 'dir-err-token', name: 'Downloads' }
          : { token: 'file-dl-token', name: 'saved.jar' };
      },
      'files.download': () => {
        if (failDownload) throw { code: 'FILE_EXISTS', message: '目标位置已存在同名文件或文件夹；如需覆盖，请勾选覆盖选项后重试。' };
        return { ok: true, files: 1, dirs: 0, bytes: 1024 };
      },
    });
    render(terminalPane(api, { host, hosts: [host] }));

    // Single ASCII file passes safe defaultName and completes without extra confirm dialog.
    fireEvent.contextMenu(await screen.findByText('app.jar'));
    fireEvent.click(within(screen.getByRole('menu', { name: '文件操作菜单' })).getByRole('menuitem', { name: '下载到...' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'download', defaultName: 'app.jar' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('files.download', {
      hostId: host.id,
      path: '/opt/app.jar',
      token: 'file-dl-token',
    }));
    expect(await screen.findByText('已下载 app.jar 到 saved.jar。')).toBeTruthy();

    // Non-ASCII filename omits defaultName so validation.ts safeFileName never rejects it.
    fireEvent.click(screen.getByRole('button', { name: '下载 配置说明.txt' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'download' }));
    expect(await screen.findByText('已下载 配置说明.txt 到 saved.jar。')).toBeTruthy();

    // Folder download error surfaces fault message & code cleanly in panel alert notice.
    failDownload = true;
    fireEvent.click(screen.getByRole('button', { name: '下载文件夹 conflict-dir' }));
    const dialog = await screen.findByRole('dialog', { name: '确认下载文件夹' });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始下载' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('目标位置已存在同名文件或文件夹');
    expect(alert.textContent).toContain('FILE_EXISTS');
  });

  it('终端快捷键支持 Ctrl+C 选区复制与无选区中断、Ctrl+Shift+C / Ctrl+Insert / Cmd+C 复制及 Alt 透传', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-copy' }),
      'terminal.close': () => ({ ok: true }),
      'terminal.input': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
      'clipboard.writeText': () => ({ ok: true }),
    });
    render(terminalPane(api, { host, hosts: [host] }));
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', expect.objectContaining({ hostId: host.id })));

    const dispatchKey = (init: KeyboardEventInit, type = 'keydown') => {
      const event = new KeyboardEvent(type, { cancelable: true, ...init });
      const handled = termMock.keyHandler?.(event);
      return { event, handled };
    };

    // Ctrl+C without selection passes through to xterm (SIGINT).
    expect(dispatchKey({ key: 'c', ctrlKey: true }).handled).toBe(true);
    expect(call.mock.calls.some(([m]) => m === 'clipboard.writeText')).toBe(false);

    // Ctrl+C with selection copies via IPC, clears selection, and shows non-layout-shifting button feedback.
    act(() => termMock.setSelection('selected output'));
    const ctrlC = dispatchKey({ key: 'c', ctrlKey: true });
    expect(ctrlC.handled).toBe(false);
    expect(ctrlC.event.defaultPrevented).toBe(true);
    await waitFor(() => expect(call).toHaveBeenCalledWith('clipboard.writeText', { text: 'selected output' }));
    await waitFor(() => expect(termMock.clearSelection).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy();
    expect(screen.queryByText('已复制终端选区。')).toBeNull();

    // Key-repeat while holding Ctrl+C stays suppressed; releasing C or Control resets suppression so next Ctrl+C passes through.
    expect(dispatchKey({ key: 'c', ctrlKey: true, repeat: true }).handled).toBe(false);
    expect(dispatchKey({ key: 'c', ctrlKey: true }, 'keyup').handled).toBe(false);
    expect(dispatchKey({ key: 'c', ctrlKey: true }).handled).toBe(true);

    // Releasing Control before C also clears suppressCtrlC (ctrlKey is false on keyup).
    act(() => termMock.setSelection('release ctrl first'));
    expect(dispatchKey({ key: 'c', ctrlKey: true }).handled).toBe(false);
    await waitFor(() => expect(termMock.clearSelection).toHaveBeenCalledTimes(2));
    expect(dispatchKey({ key: 'Control', ctrlKey: false }, 'keyup').handled).toBe(true);
    expect(dispatchKey({ key: 'c', ctrlKey: false }, 'keyup').handled).toBe(true);
    expect(dispatchKey({ key: 'c', ctrlKey: true, repeat: true }).handled).toBe(true);

    // Ctrl+Shift+C, Ctrl+Insert, Cmd+C, and IME Process+KeyC copy without clearing selection.
    act(() => termMock.setSelection('keep highlighted'));
    for (const init of [
      { key: 'C', ctrlKey: true, shiftKey: true },
      { key: 'Insert', code: 'Insert', ctrlKey: true },
      { key: 'c', metaKey: true },
      { key: 'Process', code: 'KeyC', ctrlKey: true, shiftKey: true },
    ]) {
      const res = dispatchKey(init);
      expect(res.handled).toBe(false);
      expect(res.event.defaultPrevented).toBe(true);
    }
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'clipboard.writeText')).toHaveLength(6));
    expect(termMock.clearSelection).toHaveBeenCalledTimes(2);
    expect(termMock.selectionText).toBe('keep highlighted');

    // Ctrl+Shift+C / Ctrl+Insert / Cmd+C with empty selection still return false (never send ^C or escape sequences).
    act(() => termMock.setSelection(''));
    expect(dispatchKey({ key: 'C', ctrlKey: true, shiftKey: true }).handled).toBe(false);
    expect(dispatchKey({ key: 'Insert', code: 'Insert', ctrlKey: true }).handled).toBe(false);
    expect(dispatchKey({ key: 'c', metaKey: true }).handled).toBe(false);

    // Alt combinations pass through to xterm.
    expect(dispatchKey({ key: 'c', altKey: true }).handled).toBe(true);
    expect(dispatchKey({ key: 'c', ctrlKey: true, altKey: true }).handled).toBe(true);
  });

  it('终端粘贴快捷键支持 Ctrl+V / Ctrl+Shift+V / Shift+Insert / Cmd+V、防重复粘贴与空剪贴板处理', async () => {
    let clipboardValue = 'echo hello\n';
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-paste' }),
      'terminal.close': () => ({ ok: true }),
      'terminal.input': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
      'clipboard.readText': () => ({ text: clipboardValue }),
    });
    const { container } = render(terminalPane(api, { host, hosts: [host] }));
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', expect.objectContaining({ hostId: host.id })));

    const dispatchKey = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { cancelable: true, ...init });
      const handled = termMock.keyHandler?.(event);
      return { event, handled };
    };

    for (const init of [
      { key: 'v', ctrlKey: true },
      { key: 'V', ctrlKey: true, shiftKey: true },
      { key: 'Insert', code: 'Insert', shiftKey: true },
      { key: 'v', metaKey: true },
    ]) {
      const res = dispatchKey(init);
      expect(res.handled).toBe(false);
      expect(res.event.defaultPrevented).toBe(true);
    }

    await waitFor(() => expect(termMock.paste).toHaveBeenCalledTimes(4));
    expect(termMock.paste).toHaveBeenCalledWith('echo hello\n');
    await waitFor(() => expect(call.mock.calls.some(([m]) => m === 'terminal.input')).toBe(true));

    // A native DOM paste event arriving right after shortcut keydown is suppressed (no double paste).
    const xtermContainer = container.querySelector('.rd-w-xterm')!;
    const dupPaste = new Event('paste', { bubbles: true, cancelable: true });
    xtermContainer.dispatchEvent(dupPaste);
    expect(dupPaste.defaultPrevented).toBe(true);

    // Empty clipboard string from IPC does not show an error notice or paste empty string.
    clipboardValue = '';
    termMock.paste.mockClear();
    dispatchKey({ key: 'v', ctrlKey: true });
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'clipboard.readText')).toHaveLength(5));
    expect(termMock.paste).not.toHaveBeenCalled();
    expect(screen.queryByText(/系统未允许主动读取剪贴板/)).toBeNull();
  });

  it('终端工具栏按钮、断开状态复制、右键菜单（复制/粘贴/全选/清屏）与文件面板路径复制正常工作', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-ctx' }),
      'terminal.close': () => ({ ok: true }),
      'terminal.input': () => ({ ok: true }),
      'files.list': () => ({
        path: '/opt',
        entries: [{ name: 'nginx.conf', path: '/opt/nginx.conf', size: 128, directory: false }],
      }),
      'clipboard.writeText': () => ({ ok: true }),
      'clipboard.readText': () => ({ text: 'pwd\n' }),
    });
    const { container } = render(terminalPane(api, { host, hosts: [host] }));
    const fileCell = await screen.findByText('nginx.conf');

    const copyBtn = screen.getByRole<HTMLButtonElement>('button', { name: '复制选区' });
    const pasteBtn = screen.getByRole<HTMLButtonElement>('button', { name: '粘贴' });
    expect(copyBtn.disabled).toBe(true);
    expect(pasteBtn.disabled).toBe(true);

    // Disconnected terminal still allows copying selected output via toolbar, keyboard, and context menu.
    act(() => termMock.setSelection('offline log line'));
    expect(copyBtn.disabled).toBe(false);

    // Toolbar buttons preventDefault on mousedown so xterm focus/selection is preserved.
    const copyMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    copyBtn.dispatchEvent(copyMouseDown);
    expect(copyMouseDown.defaultPrevented).toBe(true);

    termMock.focus.mockClear();
    fireEvent.click(copyBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('clipboard.writeText', { text: 'offline log line' }));
    expect(termMock.focus).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy();
    expect(screen.queryByText('已复制终端选区。')).toBeNull();

    // Right-click context menu on disconnected terminal: copy enabled, paste disabled.
    const termView = container.querySelector('.rd-w-terminal-view')!;
    fireEvent.contextMenu(termView, { clientX: 120, clientY: 140 });
    const disconnectedMenu = screen.getByRole('menu', { name: '终端操作菜单' });
    expect(within(disconnectedMenu).getByRole<HTMLButtonElement>('menuitem', { name: /复制/ }).disabled).toBe(false);
    expect(within(disconnectedMenu).getByRole<HTMLButtonElement>('menuitem', { name: /粘贴/ }).disabled).toBe(true);

    // Escape closes context menu.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '终端操作菜单' })).toBeNull();

    // Connect terminal, then test context menu 复制 / 粘贴 / 全选 / 清屏.
    fireEvent.click(button('建立会话'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', expect.objectContaining({ hostId: host.id })));
    expect(pasteBtn.disabled).toBe(false);

    const pasteMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    pasteBtn.dispatchEvent(pasteMouseDown);
    expect(pasteMouseDown.defaultPrevented).toBe(true);

    fireEvent.contextMenu(termView, { clientX: 100, clientY: 120 });
    const menu1 = screen.getByRole('menu', { name: '终端操作菜单' });
    fireEvent.click(within(menu1).getByRole('menuitem', { name: '全选' }));
    expect(termMock.selectAll).toHaveBeenCalledTimes(1);
    expect(termMock.selectionText).toBe('line-1\nline-2');

    fireEvent.contextMenu(termView, { clientX: 100, clientY: 120 });
    const menu2 = screen.getByRole('menu', { name: '终端操作菜单' });
    const copyMenuItem = within(menu2).getByRole('menuitem', { name: /复制/ });
    const itemMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    copyMenuItem.dispatchEvent(itemMouseDown);
    expect(itemMouseDown.defaultPrevented).toBe(true);
    fireEvent.click(copyMenuItem);
    await waitFor(() => expect(call).toHaveBeenCalledWith('clipboard.writeText', { text: 'line-1\nline-2' }));

    fireEvent.contextMenu(termView, { clientX: 100, clientY: 120 });
    const menu3 = screen.getByRole('menu', { name: '终端操作菜单' });
    fireEvent.click(within(menu3).getByRole('menuitem', { name: /粘贴/ }));
    await waitFor(() => expect(termMock.paste).toHaveBeenCalledWith('pwd\n'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.input', {
      sessionId: 'pty-ctx',
      bytesB64: bytes64('pwd\r'),
    }));

    fireEvent.contextMenu(termView, { clientX: 100, clientY: 120 });
    const menu4 = screen.getByRole('menu', { name: '终端操作菜单' });
    fireEvent.click(within(menu4).getByRole('menuitem', { name: '清屏' }));
    expect(termMock.clear).toHaveBeenCalledTimes(1);
    expect(termMock.selectionText).toBe('');

    // Outside click also closes context menu.
    fireEvent.contextMenu(termView, { clientX: 100, clientY: 120 });
    expect(screen.getByRole('menu', { name: '终端操作菜单' })).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu', { name: '终端操作菜单' })).toBeNull();

    // File panel copy full path uses shared clipboard.writeText IPC.
    fireEvent.contextMenu(fileCell);
    const fileMenu = screen.getByRole('menu', { name: '文件操作菜单' });
    fireEvent.click(within(fileMenu).getByRole('menuitem', { name: '更多' }));
    const moreMenu = screen.getByRole('menu', { name: '更多文件操作' });
    fireEvent.click(within(moreMenu).getByRole('menuitem', { name: '复制完整路径' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('clipboard.writeText', { text: '/opt/nginx.conf' }));
  });

  it('剪贴板写入或读取彻底受拒时显示提示并保留终端选区', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-denied' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
      'clipboard.writeText': () => { throw new Error('denied'); },
      'clipboard.readText': () => { throw new Error('denied'); },
    });
    render(terminalPane(api, { host, hosts: [host] }));
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', expect.objectContaining({ hostId: host.id })));

    act(() => termMock.setSelection('keep on copy error'));
    const ctrlC = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
    expect(termMock.keyHandler?.(ctrlC)).toBe(false);
    expect(await screen.findByText('系统未允许写入剪贴板。')).toBeTruthy();
    expect(termMock.clearSelection).not.toHaveBeenCalled();
    expect(termMock.selectionText).toBe('keep on copy error');

    fireEvent.click(screen.getByRole('button', { name: '粘贴' }));
    expect(await screen.findByText('系统未允许主动读取剪贴板。请使用系统粘贴快捷键。')).toBeTruthy();
  });

  it('macOS 与 Windows/Linux 快捷键分类一致，终端容器支持重复键防抖与焦点在工具栏时的原生 copy 事件回退', async () => {
    const keyEv = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

    // macOS: plain Ctrl+C and plain Ctrl+V pass through to PTY (^C / ^V); Cmd+C/V and Ctrl+Shift+C/V copy/paste.
    expect(classifyTerminalShortcut(keyEv({ key: 'c', ctrlKey: true }), true)).toBe('none');
    expect(classifyTerminalShortcut(keyEv({ key: 'v', ctrlKey: true }), true)).toBe('none');
    expect(classifyTerminalShortcut(keyEv({ key: 'c', metaKey: true }), true)).toBe('copy');
    expect(classifyTerminalShortcut(keyEv({ key: 'C', ctrlKey: true, shiftKey: true }), true)).toBe('copy');
    expect(classifyTerminalShortcut(keyEv({ key: 'Insert', code: 'Insert', ctrlKey: true }), true)).toBe('copy');
    expect(classifyTerminalShortcut(keyEv({ key: 'v', metaKey: true }), true)).toBe('paste');
    expect(classifyTerminalShortcut(keyEv({ key: 'V', ctrlKey: true, shiftKey: true }), true)).toBe('paste');
    expect(classifyTerminalShortcut(keyEv({ key: 'Insert', code: 'Insert', shiftKey: true }), true)).toBe('paste');

    // Non-macOS (Windows/Linux): plain Ctrl+C copies when selected, plain Ctrl+V pastes.
    expect(classifyTerminalShortcut(keyEv({ key: 'c', ctrlKey: true }), false)).toBe('copy-if-selected');
    expect(classifyTerminalShortcut(keyEv({ key: 'v', ctrlKey: true }), false)).toBe('paste');
    expect(classifyTerminalShortcut(keyEv({ key: 'C', ctrlKey: true, shiftKey: true }), false)).toBe('copy');
    expect(classifyTerminalShortcut(keyEv({ key: 'V', ctrlKey: true, shiftKey: true }), false)).toBe('paste');

    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-sec' }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
      'clipboard.writeText': () => ({ ok: true }),
    });
    render(terminalPane(api, { host, hosts: [host] }));
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', expect.objectContaining({ hostId: host.id })));

    const disconnectBtn = screen.getByRole('button', { name: '断开会话' });
    disconnectBtn.focus();
    act(() => termMock.setSelection('toolbar focus text'));

    // Section keydown copies once on initial press and ignores repeat events (no duplicate IPC calls).
    fireEvent.keyDown(disconnectBtn, { key: 'C', ctrlKey: true, shiftKey: true, repeat: false });
    fireEvent.keyDown(disconnectBtn, { key: 'C', ctrlKey: true, shiftKey: true, repeat: true });
    fireEvent.keyDown(disconnectBtn, { key: 'C', ctrlKey: true, shiftKey: true, repeat: true });
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'clipboard.writeText')).toHaveLength(1));
    expect(call).toHaveBeenCalledWith('clipboard.writeText', { text: 'toolbar focus text' });

    // Native DOM copy event fired while focus is on a toolbar button writes xterm selection into clipboardData.
    act(() => termMock.setSelection('mac menu copy'));
    const setData = vi.fn();
    const copyEvent = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copyEvent, 'clipboardData', { value: { setData } });
    fireEvent(disconnectBtn, copyEvent);
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith('text/plain', 'mac menu copy');
    expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy();

    // Native DOM copy is NOT hijacked when browser DOM selection is active.
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'notice dom text' } as Selection);
    const setDataDom = vi.fn();
    const domCopyEvent = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(domCopyEvent, 'clipboardData', { value: { setData: setDataDom } });
    fireEvent(disconnectBtn, domCopyEvent);
    expect(domCopyEvent.defaultPrevented).toBe(false);
    expect(setDataDom).not.toHaveBeenCalled();
    getSelectionSpy.mockRestore();
  });

  it('文本写入提交原摘要并保留 CRLF；远端冲突后保留草稿', async () => {
    const { api, call } = fixture({ 'files.read': () => ({ content: '# 注释\r\nport=1\r\n', digest: oldDigest }),
      'files.write': () => { throw { code: 'FILE_CHANGED', message: '远端文件已经变化' }; } });
    const view = render(pane(api, 'scripts'));
    fireEvent.change(screen.getByLabelText('远程文件路径'), { target: { value: '/opt/demo.conf' } });
    fireEvent.click(button('读取文本'));
    const editor = await screen.findByLabelText<HTMLTextAreaElement>('远程文本草稿');
    fireEvent.change(editor, { target: { value: '# 注释\nport=2\n' } });
    fireEvent.click(button('检查并保存'));
    expect(call.mock.calls.some(([method]) => method === 'files.write')).toBe(false);
    expect(within(modal()).getByText('− port=1')).toBeTruthy();
    expect(document.activeElement).toBe(within(modal()).getByRole('button', { name: '取消' }));
    accept('确认写入');
    await screen.findByText(/远端文件已经变化/);
    expect(call).toHaveBeenCalledWith('files.write', { hostId: host.id, path: '/opt/demo.conf', content: '# 注释\r\nport=2\r\n', expectedDigest: oldDigest, confirmed: true });
    expect(editor.value).toBe('# 注释\nport=2\n');
    view.rerender(pane(api, 'scripts', { host: { ...host, id: 'other' } }));
    expect(screen.queryByLabelText('远程文本草稿')).toBeNull();
  });

  it('在用户确认完整目标后依次上传所选文件与目录', async () => {
    const { api, call } = fixture({
      'files.list': () => ({ path: '/home/demo', entries: [] }),
      'dialog.pick': params => (params as Methods['dialog.pick'][0]).purpose === 'upload' ? { token: 'fixture-file', name: 'a.txt' } : { token: 'fixture-directory', name: 'scripts' },
      'files.upload': () => ({ ok: true }),
    });
    render(pane(api, 'files'));
    fireEvent.click(button('打开路径'));
    await screen.findByText('目录为空');
    fireEvent.click(button('选择文件'));
    await screen.findByText('a.txt （文件）');
    fireEvent.click(button('选择文件夹'));
    await screen.findByText('scripts （目录）');
    fireEvent.click(button('核对并上传'));
    expect(within(modal()).getByText('/home/demo/scripts')).toBeTruthy();
    expect(call.mock.calls.some(([method]) => method === 'files.upload')).toBe(false);
    accept('确认上传');
    await screen.findByText('已上传 2 项。');
    expect(call.mock.calls.filter(([method]) => method === 'files.upload')).toEqual([
      ['files.upload', { hostId: host.id, path: '/home/demo/a.txt', token: 'fixture-file', overwrite: false, confirmed: true }],
      ['files.upload', { hostId: host.id, path: '/home/demo/scripts', token: 'fixture-directory', overwrite: false, confirmed: true }],
    ]);
  });

  it('切换目标后不继续发送旧目标队列尚未提交的文件', async () => {
    let resolve!: (data: { ok: boolean }) => void;
    const { api, call } = fixture({
      'files.list': () => ({ path: '/home/demo', entries: [] }),
      'dialog.pick': params => (params as Methods['dialog.pick'][0]).purpose === 'upload' ? { token: 'a', name: 'first.txt' } : { token: 'b', name: 'second' },
      'files.upload': () => new Promise(done => { resolve = done; }),
    });
    const view = render(pane(api, 'files'));
    fireEvent.click(button('打开路径'));
    await screen.findByText('目录为空');
    fireEvent.click(button('选择文件'));
    await screen.findByText('first.txt （文件）');
    fireEvent.click(button('选择文件夹'));
    await screen.findByText('second （目录）');
    fireEvent.click(button('核对并上传'));
    accept('确认上传');
    expect(call.mock.calls.filter(([method]) => method === 'files.upload')).toHaveLength(1);
    view.rerender(pane(api, 'files', { host: { ...host, id: 'other' } }));
    await act(async () => resolve({ ok: true }));
    expect(call.mock.calls.filter(([method]) => method === 'files.upload')).toHaveLength(1);
    expect(screen.getByText('尚未打开目录')).toBeTruthy();
  });

  it('离线资源预检后仅提交已核对的摘要与选择授权', async () => {
    const entry: OfflineResource = { id: oldDigest, appId: 'sample', version: '1.0', os: 'ubuntu', osVersion: '24.04', arch: 'amd64', source: 'synthetic', bytes: 128, fileCount: 1, digest: oldDigest, trust: 'reviewed' };
    const { api, call } = fixture({ 'resource.list': () => [], 'dialog.pick': () => ({ token: 'picked-resource', name: 'fixture' }), 'resource.inspect': () => entry, 'resource.import': () => entry });
    render(pane(api, 'resources'));
    fireEvent.click(button('选择资源目录'));
    await screen.findByText('此资源的平台与所选主机不符，仍可导入供其他目标使用。');
    expect(call).toHaveBeenCalledWith('resource.inspect', { token: 'picked-resource' });
    expect(call.mock.calls.some(([method]) => method === 'resource.import')).toBe(false);
    fireEvent.click(button('核对并导入'));
    accept('确认导入');
    await screen.findByText(/资源已写入本地库/);
    expect(call).toHaveBeenCalledWith('resource.import', { token: 'picked-resource', digest: oldDigest });
  });

  it('分页查询历史并防御性移除导出文本中的敏感哨兵', async () => {
    const { api, call } = fixture({
      'operation.list': params => (params as Methods['operation.list'][0]).offset === 0 ? Array.from({ length: 21 }, (_, i) => ({ ...task, id: `t${i}` })) : [task],
      'dialog.pick': () => ({ token: 'target', name: 'test.txt' }), 'dialog.export': () => ({ ok: true }),
    });
    render(pane(api, 'history'));
    await screen.findByRole('table', { name: '任务历史' });
    fireEvent.click(button('下一页'));
    await screen.findByRole('button', { name: '查看 sample 任务 task-test' });
    expect(call).toHaveBeenCalledWith('operation.list', { limit: 21, offset: 20, hostId: host.id });
    fireEvent.click(button('导出本页'));
    await screen.findByText('已导出本页任务摘要。');
    const exportCall = call.mock.calls.find(([method]) => method === 'dialog.export')?.[1] as Methods['dialog.export'][0];
    expect(exportCall.text).toContain('token=[已脱敏]');
    expect(exportCall.text).not.toContain('SYNTHETIC_VALUE');
  });

  it('自定义上传并启动必须显式确认选定主机、来源和命令', async () => {
    const { api, call } = fixture({ 'custom.list': () => [app], 'dialog.pick': () => ({ token: 'upload-grant', name: 'demo.bin' }), 'custom.run': () => ({ output: '合成部署输出' }) });
    render(pane(api, 'deploy'));
    fireEvent.click(await screen.findByRole('button', { name: /合成应用定义/ }));
    fireEvent.click(button('上传文件并启动'));
    await screen.findByRole('dialog');
    expect(within(modal()).getByText('synthetic-start')).toBeTruthy();
    expect(within(modal()).getByText('demo.bin（文件）')).toBeTruthy();
    expect(call.mock.calls.some(([method]) => method === 'custom.run')).toBe(false);
    accept('确认上传并启动');
    await screen.findByText('合成部署输出');
    expect(call).toHaveBeenCalledWith('custom.run', { hostId: host.id, appId: app.id, action: 'uploadAndStart', confirmed: true, token: 'upload-grant' });
  });

  it('设置保存后才通知主题，旧库按默认仅主机范围预览和导入', async () => {
    const preview: MigrationPreview = { previewId: 'preview-test', totals: { hosts: 1 }, needsCredentials: 1, warnings: [], changes: [{ table: 'hosts', key: 'old-1', kind: 'add', label: '旧测试主机' }] };
    const onTheme = vi.fn();
    const onImport = vi.fn();
    const { api, call } = fixture({ 'settings.get': () => settings, 'settings.save': () => ({ ...settings, theme: 'light' }), 'dialog.pick': () => ({ token: 'fixture-db', name: 'sample.db' }),
      'migration.preview': () => preview, 'migration.apply': () => ({ imported: { hosts: 1 }, skipped: {}, message: '合成导入报告' }) });
    render(pane(api, 'settings', { onTheme, onImport }));
    fireEvent.change(await screen.findByLabelText('工作台主题'), { target: { value: 'light' } });
    expect(onTheme).not.toHaveBeenCalled();
    fireEvent.click(button('保存设置'));
    await screen.findByText('工作台设置已保存。');
    expect(onTheme).toHaveBeenCalledExactlyOnceWith('light');
    await waitFor(() => expect((button('旧版数据') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button('旧版数据'));
    fireEvent.click(button('选择快照并预览'));
    await screen.findByText('旧测试主机');
    expect(call).toHaveBeenCalledWith('migration.preview', { token: 'fixture-db' });
    expect(call.mock.calls.some(([method]) => method === 'migration.apply')).toBe(false);
    fireEvent.click(button('核对范围并导入'));
    accept('确认导入');
    await screen.findByText('合成导入报告');
    expect(call).toHaveBeenCalledWith('migration.apply', { previewId: preview.previewId, hostsOnly: true, acceptUpdates: false });
    expect(onImport).toHaveBeenCalledTimes(1);
  });

  it('更新检查在手动触发后执行，取不到版本不误报无更新', async () => {
    const { api, call } = fixture({ 'settings.get': () => settings,
      'settings.updateCheck': () => ({ current: '0.1.0', available: false, message: '未配置合成更新端点' }) });
    render(pane(api, 'settings'));
    await screen.findByLabelText('工作台主题');
    expect(call.mock.calls.some(([method]) => method === 'settings.updateCheck')).toBe(false);
    fireEvent.click(button('检查更新'));
    await screen.findByText('未配置合成更新端点');
    expect(screen.getByText('未确认')).toBeTruthy();
    expect(screen.queryByText('无可用更新')).toBeNull();
  });

  it('桌面客户端更新支持检查、下载并在确认后触发安装重启', async () => {
    const base = { currentVersion: '0.1.1', platform: 'win32', arch: 'x64', repo: 'wy32428011/RelayDock' };
    const { api, call } = fixture({
      'settings.get': () => settings,
      'update.status': () => ({ ...base, status: 'idle', canInstall: false, message: '尚未检查 GitHub 新版本。' }),
      'update.check': () => ({
        ...base, status: 'available', latestVersion: '0.1.2', releaseName: 'RelayDock v0.1.2',
        releaseNotes: '新增自动更新能力。', assetName: 'RelayDock-0.1.2-win-x64.exe', assetSize: 10 * 1024 * 1024,
        canInstall: false, message: '发现新版本 v0.1.2。',
      }),
      'update.download': () => ({
        ...base, status: 'downloaded', latestVersion: '0.1.2', assetName: 'RelayDock-0.1.2-win-x64.exe',
        assetSize: 10 * 1024 * 1024, downloadedBytes: 10 * 1024 * 1024, percent: 100, verified: true,
        canInstall: true, message: '新版本 v0.1.2 已下载并通过 SHA-256 校验。',
      }),
      'update.install': () => ({ ok: true }),
    });
    render(pane(api, 'settings'));
    await screen.findByText('尚未检查 GitHub 新版本。');
    fireEvent.click(button('检查桌面更新'));
    await screen.findByText('新增自动更新能力。');
    fireEvent.click(button('下载安装包'));
    await screen.findByText('新版本 v0.1.2 已下载并通过 SHA-256 校验。');
    fireEvent.click(button('立即安装并重启'));
    expect(call.mock.calls.some(([method]) => method === 'update.install')).toBe(false);
    accept('立即安装并重启');
    await waitFor(() => expect(call).toHaveBeenCalledWith('update.install', {}));
  });

  it('在线离线资源支持获取目录、按主机筛选、批量下载、进度更新、压缩包导入与删除本地缓存', async () => {
    const newDigest = 'c'.repeat(64);
    const localEntry: OfflineResource = {
      id: oldDigest, appId: 'sample', version: '1.0', os: 'ubuntu', osVersion: '24.04', arch: 'arm64',
      source: 'local-old', bytes: 2048, fileCount: 2, digest: oldDigest, trust: 'reviewed',
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    let currentLocal: OfflineResource[] = [localEntry];
    const { api, call, emit } = fixture({
      'settings.get': () => settings,
      'resource.list': () => currentLocal,
      'resource.download.list': () => [],
      'resource.remote.list': () => ({
        sourceUrl: 'https://github.com/wy32428011/RelayDock/releases/download/resources-v1/resources-index.json',
        sourceName: 'RelayDock 官方离线资源库',
        releaseTag: 'resources-v1',
        fetchedAt: '2026-12-10T06:00:00Z',
        bundles: [
          {
            key: 'sample-1.0-ubuntu24.04-arm64', appId: 'sample', version: '1.0', os: 'ubuntu', osVersion: '24.04', arch: 'arm64',
            source: 'official-v2', fileCount: 2, unpackedBytes: 4096, manifestDigest: newDigest,
            archiveName: 'sample-1.0-ubuntu24.04-arm64.zip', archiveBytes: 4200, archiveSha256: 'd'.repeat(64),
            downloadUrl: 'https://github.com/wy32428011/RelayDock/releases/download/resources-v1/sample-1.0-ubuntu24.04-arm64.zip',
            status: 'update_available', installedDigests: [oldDigest],
          },
          {
            key: 'sample-1.0-centos7-amd64', appId: 'sample', version: '1.0', os: 'centos', osVersion: '7', arch: 'amd64',
            source: 'official', fileCount: 1, unpackedBytes: 1024, manifestDigest: 'e'.repeat(64),
            archiveName: 'sample-1.0-centos7-amd64.zip', archiveBytes: 1200, archiveSha256: 'f'.repeat(64),
            downloadUrl: 'https://github.com/wy32428011/RelayDock/releases/download/resources-v1/sample-1.0-centos7-amd64.zip',
            status: 'not_downloaded', installedDigests: [],
          },
        ],
      }),
      'resource.download.start': () => ({
        tasks: [{
          id: 'dl-1', key: 'sample-1.0-ubuntu24.04-arm64', appId: 'sample', version: '1.0', os: 'ubuntu', osVersion: '24.04', arch: 'arm64',
          manifestDigest: newDigest, archiveName: 'sample-1.0-ubuntu24.04-arm64.zip', state: 'queued', stage: 'queued',
          downloadedBytes: 0, totalBytes: 4200, percent: 0, message: '已加入下载队列', replaceOld: true,
          createdAt: '2026-12-10T06:00:00Z', updatedAt: '2026-12-10T06:00:00Z', seq: 1,
        }],
      }),
      'resource.delete': () => {
        currentLocal = [];
        return { ok: true, freedBytes: 2048 };
      },
      'dialog.pick': params => (params as Methods['dialog.pick'][0]).purpose === 'resourceArchive'
        ? { token: 'picked-archive', name: 'sample.zip' }
        : null,
      'resource.inspect': () => ({ ...localEntry, id: newDigest, digest: newDigest }),
    });

    render(pane(api, 'resources'));
    await screen.findByText(/本机离线缓存/);

    fireEvent.click(button('获取在线资源目录'));
    await screen.findByText(/已获取 2 个在线离线资源/);
    expect(call).toHaveBeenCalledWith('resource.remote.list', { forceRefresh: true });
    const remoteTable = screen.getByRole('table', { name: '在线可下载离线资源目录' });
    expect(within(remoteTable).getByText('有更新可用')).toBeTruthy();

    const copyButtons = screen.getAllByRole('button', { name: '复制链接' });
    fireEvent.click(copyButtons[0]);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://github.com/wy32428011/RelayDock/releases/download/resources-v1/sample-1.0-ubuntu24.04-arm64.zip'));

    fireEvent.click(button('选中当前主机所需（1）'));
    fireEvent.click(button('下载 / 更新所选（1）'));
    await screen.findByText('下载与校验队列');
    expect(call).toHaveBeenCalledWith('resource.download.start', { keys: ['sample-1.0-ubuntu24.04-arm64'], replaceOld: true });

    currentLocal = [{ ...localEntry, id: newDigest, digest: newDigest }];
    act(() => {
      emit({
        v: 1, type: 'event', topic: 'resource.download.state', taskId: 'dl-1', seq: 2,
        data: {
          id: 'dl-1', key: 'sample-1.0-ubuntu24.04-arm64', appId: 'sample', version: '1.0', os: 'ubuntu', osVersion: '24.04', arch: 'arm64',
          manifestDigest: newDigest, archiveName: 'sample-1.0-ubuntu24.04-arm64.zip', state: 'succeeded', stage: 'succeeded',
          downloadedBytes: 4200, totalBytes: 4200, percent: 100, message: '已完成更新入库', replaceOld: true,
          createdAt: '2026-12-10T06:00:00Z', updatedAt: '2026-12-10T06:00:05Z', seq: 2,
        },
      });
    });
    await screen.findByText('已完成更新入库');

    fireEvent.click(button('导入资源压缩包'));
    await screen.findByText('sample.zip');
    expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'resourceArchive' });

    fireEvent.click(button('删除'));
    expect(call.mock.calls.some(([method]) => method === 'resource.delete')).toBe(false);
    accept('确认删除');
    await screen.findByText(/已删除本地缓存资源/);
    expect(call).toHaveBeenCalledWith('resource.delete', { id: newDigest, confirmed: true });
  });

  it('设置页支持保存自定义离线资源索引地址', async () => {
    const { api, call } = fixture({
      'settings.get': () => ({ ...settings, resourceIndexUrl: '' }),
      'settings.save': params => params as Settings,
    });
    render(pane(api, 'settings'));
    const input = await screen.findByLabelText(/^离线资源索引地址/);
    fireEvent.change(input, { target: { value: 'https://mirror.corp.invalid/relaydock-resources' } });
    fireEvent.click(button('保存设置'));
    await screen.findByText('工作台设置已保存。');
    expect(call).toHaveBeenCalledWith('settings.save', expect.objectContaining({
      resourceIndexUrl: 'https://mirror.corp.invalid/relaydock-resources',
    }));
  });

  it('保留远端卷根与文本换行，并处理已知脱敏格式', () => {
    expect(parentRemotePath('/C:/Users')).toBe('/C:/');
    expect(parentRemotePath('/C:/')).toBe('/C:/');
    expect(restoreNewlines('a\r\nb\nc\r\n', 'a\ninsert\nb\nc\n')).toBe('a\r\ninsert\r\nb\nc\r\n');
    expect(redactExport('Authorization: Bearer sample\n"proxyPassword": "placeholder two"')).toBe('Authorization: Bearer [已脱敏]\n"proxyPassword": [已脱敏]');
  });
});

describe('终端分屏与多机槽位纯逻辑 (terminal-layout)', () => {
  const tabs = [
    { id: 't1', hostId: 'host-a' },
    { id: 't2', hostId: 'host-a' },
    { id: 't3', hostId: 'host-b' },
    { id: 't4', hostId: 'host-c' },
  ];

  it('单屏/左右/上下/四分屏切换保留焦点，并优先以不同服务器自动填槽且无重复 tabId', () => {
    const single = createLayoutState('t1', 'single');
    expect(single).toEqual({ layout: 'single', slots: ['t1'], focusedSlot: 0 });

    // Switching single -> split-h keeps t1 (host-a) and prioritizes t3 (host-b) over t2 (same host-a).
    const splitH = setLayoutMode(single, 'split-h', tabs);
    expect(splitH).toEqual({ layout: 'split-h', slots: ['t1', 't3'], focusedSlot: 0 });

    // Switching split-h -> grid keeps t1/t3 and prioritizes t4 (host-c) before same-host t2.
    const grid = setLayoutMode(splitH, 'grid', tabs);
    expect(grid).toEqual({ layout: 'grid', slots: ['t1', 't3', 't4', 't2'], focusedSlot: 0 });
    expect(new Set(grid.slots).size).toBe(4);

    // Focusing slot 2 (t4) then shrinking grid -> split-v preserves focused t4 without duplicates.
    const gridFocused = focusSlot(grid, 2);
    const splitV = setLayoutMode(gridFocused, 'split-v', tabs);
    expect(splitV.layout).toBe('split-v');
    expect(splitV.slots).toHaveLength(2);
    expect(getFocusedTabId(splitV)).toBe('t4');
    expect(new Set(splitV.slots).size).toBe(2);

    // Maximize slot 0 returns to single pane focusing that slot's tab.
    const maxed = maximizeSlot(splitV, 0);
    expect(maxed).toEqual({ layout: 'single', slots: [splitV.slots[0]], focusedSlot: 0 });
  });

  it('分屏模式下新机自动填入首个空闲槽位，跨窗格切换已有标签平滑交换', () => {
    const split = setLayoutMode(createLayoutState('t1', 'single'), 'split-h', [{ id: 't1', hostId: 'host-a' }]);
    expect(split).toEqual({ layout: 'split-h', slots: ['t1', null], focusedSlot: 0 });

    // Opening a new server tab fills empty slot 1 and focuses it so both servers are visible side-by-side.
    const placed = placeTabInLayout(split, 't3', { preferEmptySlot: true });
    expect(placed).toEqual({ layout: 'split-h', slots: ['t1', 't3'], focusedSlot: 1 });

    // Assigning t1 (currently in slot 0) into slot 1 smoothly swaps slots 0 and 1.
    const swapped = assignTabToSlot(placed, 1, 't1');
    expect(swapped).toEqual({ layout: 'split-h', slots: ['t3', 't1'], focusedSlot: 1 });

    // Selecting an already-visible tab in tabbar only focuses its existing slot without duplicating.
    const refocused = placeTabInLayout(swapped, 't3', { preferEmptySlot: false });
    expect(refocused).toEqual({ layout: 'split-h', slots: ['t3', 't1'], focusedSlot: 0 });
  });

  it('批量打开自动切入左右分屏/四分屏，关闭标签自动补位或清空并维护合法焦点', () => {
    const batch2 = openBatchTabsInLayout(createLayoutState(), ['t1', 't3'], [tabs[0]!, tabs[2]!]);
    expect(batch2).toEqual({ layout: 'split-h', slots: ['t1', 't3'], focusedSlot: 0 });

    const batch3 = openBatchTabsInLayout(createLayoutState(), ['t1', 't3', 't4'], [tabs[0]!, tabs[2]!, tabs[3]!]);
    expect(batch3).toEqual({ layout: 'grid', slots: ['t1', 't3', 't4', null], focusedSlot: 0 });

    // Closing t3 while hidden tab t4 exists backfills slot 1 with t4.
    const withHidden = { layout: 'split-h' as const, slots: ['t1', 't3'], focusedSlot: 1 };
    const backfilled = removeTabsFromLayout(withHidden, ['t3'], [tabs[0]!, tabs[3]!]);
    expect(backfilled).toEqual({ layout: 'split-h', slots: ['t1', 't4'], focusedSlot: 1 });

    // Closing t4 with no remaining hidden tabs clears slot 1 and moves focusedSlot to valid slot 0.
    const emptied = removeTabsFromLayout(backfilled, ['t4'], [tabs[0]!]);
    expect(emptied).toEqual({ layout: 'split-h', slots: ['t1', null], focusedSlot: 0 });

    // Closing the last tab resets to clean single empty layout.
    const cleared = removeTabsFromLayout(emptied, ['t1'], []);
    expect(cleared).toEqual({ layout: 'single', slots: [null], focusedSlot: 0 });
  });
});

describe('独立多服务器终端工作台 · 启动器/分屏/并发/保活', () => {
  const hostA: Host = {
    ...host, id: 'host-a', name: '前端网关 A', address: 'web-a.invalid', group: '华东集群',
  };
  const hostB: Host = {
    ...host, id: 'host-b', name: '订单节点 B', address: 'order-b.invalid', group: '华北集群',
  };
  const hostC: Host = {
    ...host, id: 'host-c', name: '缓存节点 C', address: 'cache-c.invalid', group: '华东集群',
  };

  it('空态启动器支持多选不同服务器一键同时打开并自动左右分屏，双机收发互不串扰', async () => {
    const decoder = new TextDecoder();
    const { api, call, emit } = fixture({
      'terminal.open': params => {
        const { hostId } = params as { hostId: string };
        return { sessionId: hostId === hostA.id ? 'pty-a' : 'pty-b' };
      },
      'terminal.input': () => ({ ok: true }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
    });

    const { container } = render(<TerminalPane api={api} hosts={[hostA, hostB, hostC]} />);

    // Accessible heading is always visible.
    expect(screen.getByRole('heading', { level: 2, name: '远程终端' })).toBeTruthy();
    expect(screen.getByText('独立多服务器终端启动器')).toBeTruthy();

    // Multi-select hostA and hostB, then batch-open into split-h.
    fireEvent.click(screen.getByRole('checkbox', { name: '选择服务器 前端网关 A' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择服务器 订单节点 B' }));
    fireEvent.click(screen.getByRole('button', { name: /同时打开所选终端（2 台 · 左右分屏）/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('terminal.open', { hostId: hostA.id, rows: 24, cols: 80 });
      expect(call).toHaveBeenCalledWith('terminal.open', { hostId: hostB.id, rows: 24, cols: 80 });
    });

    const stage = container.querySelector('.rd-tw-stage')!;
    expect(stage.getAttribute('data-layout')).toBe('split-h');

    const paneA = screen.getByRole('region', { name: 'SSH 远程终端 · 前端网关 A' });
    const paneB = screen.getByRole('region', { name: 'SSH 远程终端 · 订单节点 B' });
    expect(paneA.hidden).toBe(false);
    expect(paneB.hidden).toBe(false);
    expect(paneA.style.gridArea).toBe('pane-0');
    expect(paneB.style.gridArea).toBe('pane-1');

    // Emit separate outputs and send separate inputs to verify zero cross-talk.
    act(() => {
      emit({ v: 1, type: 'event', topic: 'terminal.output', sessionId: 'pty-a', seq: 1, data: { bytesB64: bytes64('from-A') } });
      emit({ v: 1, type: 'event', topic: 'terminal.output', sessionId: 'pty-b', seq: 1, data: { bytesB64: bytes64('from-B') } });
    });

    expect(termMock.instances).toHaveLength(2);
    expect(termMock.instances[0]!.writes).toHaveLength(1);
    expect(decoder.decode(termMock.instances[0]!.writes[0]![0] as Uint8Array)).toBe('from-A');
    expect(termMock.instances[1]!.writes).toHaveLength(1);
    expect(decoder.decode(termMock.instances[1]!.writes[0]![0] as Uint8Array)).toBe('from-B');

    act(() => {
      termMock.instances[0]!.typed?.('cmdA\r');
      termMock.instances[1]!.typed?.('cmdB\r');
    });
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('terminal.input', { sessionId: 'pty-a', bytesB64: bytes64('cmdA\r') });
      expect(call).toHaveBeenCalledWith('terminal.input', { sessionId: 'pty-b', bytesB64: bytes64('cmdB\r') });
    });
  });

  it('内置「+ 连接服务器」选择器支持不同服务器与同机多开，点击分屏窗格切换焦点并同步右侧 SFTP 文件列表', async () => {
    let seq = 0;
    const onSelectHost = vi.fn();
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: `pty-multi-${++seq}` }),
      'terminal.close': () => ({ ok: true }),
      'files.list': params => {
        const { hostId } = params as { hostId: string };
        return hostId === hostB.id
          ? { path: '/srv/order', entries: [{ name: 'order.yml', path: '/srv/order/order.yml', size: 64, directory: false }] }
          : { path: '/srv/web', entries: [{ name: 'gateway.conf', path: '/srv/web/gateway.conf', size: 128, directory: false }] };
      },
    });

    render(<TerminalPane api={api} hosts={[hostA, hostB]} onSelectHost={onSelectHost} />);

    // Open popover and verify Escape closes it.
    fireEvent.click(screen.getByRole('button', { name: '连接服务器' }));
    expect(screen.getByRole('dialog', { name: '选择要连接的服务器' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '选择要连接的服务器' })).toBeNull();

    // Open hostA via built-in server picker.
    fireEvent.click(screen.getByRole('button', { name: '连接服务器' }));
    const picker1 = screen.getByRole('dialog', { name: '选择要连接的服务器' });
    fireEvent.click(within(picker1).getByRole('button', { name: /前端网关 A/ }));
    expect(await screen.findByText('gateway.conf')).toBeTruthy();

    // Switch to split-h, then open hostB from picker -> fills empty pane-1 automatically!
    fireEvent.click(screen.getByRole('button', { name: '左右分屏' }));
    fireEvent.click(screen.getByRole('button', { name: '连接服务器' }));
    const picker2 = screen.getByRole('dialog', { name: '选择要连接的服务器' });
    expect(within(picker2).getByText('已开 1')).toBeTruthy();
    fireEvent.click(within(picker2).getByRole('button', { name: /订单节点 B/ }));
    expect(await screen.findByText('order.yml')).toBeTruthy();

    const paneA = screen.getByRole('region', { name: 'SSH 远程终端 · 前端网关 A' });
    const paneB = screen.getByRole('region', { name: 'SSH 远程终端 · 订单节点 B' });
    expect(paneA.style.gridArea).toBe('pane-0');
    expect(paneB.style.gridArea).toBe('pane-1');
    expect(paneB.getAttribute('data-focused')).toBe('true');

    // Click paneA -> focus switches to paneA and right SFTP list syncs back to hostA.
    fireEvent.mouseDown(paneA);
    expect(paneA.getAttribute('data-focused')).toBe('true');
    expect(await screen.findByText('gateway.conf')).toBeTruthy();
    expect(onSelectHost).toHaveBeenCalledWith(hostA.id);

    // Click paneB -> right SFTP list syncs to hostB.
    fireEvent.mouseDown(paneB);
    expect(paneB.getAttribute('data-focused')).toBe('true');
    expect(await screen.findByText('order.yml')).toBeTruthy();
    expect(onSelectHost).toHaveBeenCalledWith(hostB.id);

    // Open a second same-host session on hostA via picker (同机多开) and verify 3 tabs total.
    fireEvent.click(screen.getByRole('button', { name: '连接服务器' }));
    const picker3 = screen.getByRole('dialog', { name: '选择要连接的服务器' });
    fireEvent.change(within(picker3).getByLabelText('筛选服务器'), { target: { value: '华东' } });
    fireEvent.click(within(picker3).getByRole('button', { name: /前端网关 A/ }));
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(screen.getByRole('tab', { name: /前端网关 A #2/ })).toBeTruthy();

    // One-click close all terminals cleans up all sessions and returns to launcher.
    fireEvent.click(screen.getByRole('button', { name: '关闭所有终端' }));
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'terminal.close')).toHaveLength(3));
    expect(screen.getByText('独立多服务器终端启动器')).toBeTruthy();
  });

  it('并发 opening 时，已连接高吞吐服务器 A 的刷屏输出不会污染新开服务器 B 的 early 缓冲', async () => {
    const decoder = new TextDecoder();
    let resolveB!: (value: Methods['terminal.open'][1]) => void;
    const { api, emit } = fixture({
      'terminal.open': params => {
        const { hostId } = params as { hostId: string };
        if (hostId === hostA.id) return { sessionId: 'pty-flood-a' };
        return new Promise<Methods['terminal.open'][1]>(done => { resolveB = done; });
      },
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
    });

    render(<TerminalPane api={api} hosts={[hostA, hostB]} />);

    // Connect Server A first and wait until it is open.
    fireEvent.click(screen.getByRole('button', { name: '连接 前端网关 A 终端' }));
    await waitFor(() => expect(screen.getByText('已连接')).toBeTruthy());

    // Start opening Server B (terminal.open stays pending).
    fireEvent.click(screen.getByRole('button', { name: '连接服务器' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '选择要连接的服务器' })).getByRole('button', { name: /订单节点 B/ }));
    expect(await screen.findByText('正在连接')).toBeTruthy();

    // Flood 250 large chunks (2 KiB each = 500 KiB > 256 KiB cap and 250 > 192 items) on Server A while Server B is still opening!
    const floodChunkB64 = bytes64('A'.repeat(2048));
    act(() => {
      for (let i = 1; i <= 250; i++) {
        emit({ v: 1, type: 'event', topic: 'terminal.output', sessionId: 'pty-flood-a', seq: i, data: { bytesB64: floodChunkB64 } });
      }
      // Server B emits its real early prompt before terminal.open resolves.
      emit({ v: 1, type: 'event', topic: 'terminal.output', sessionId: 'pty-clean-b', seq: 1, data: { bytesB64: bytes64('B-PROMPT$ ') } });
    });

    // Resolve Server B's terminal.open.
    await act(async () => resolveB({ sessionId: 'pty-clean-b' }));

    // Server B must receive its full early prompt with ZERO false truncation notice.
    expect(screen.queryByText(/连接时终端输出过快，起始输出可能不完整/)).toBeNull();
    expect(termMock.instances).toHaveLength(2);
    expect(termMock.instances[0]!.writes).toHaveLength(250);
    expect(termMock.instances[1]!.writes).toHaveLength(1);
    expect(decoder.decode(termMock.instances[1]!.writes[0]![0] as Uint8Array)).toBe('B-PROMPT$ ');
  });

  it('切换分屏布局与切换 visible 跨页保活均不卸载任何终端实例、不触发 terminal.close', async () => {
    let seq = 0;
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: `pty-keep-${++seq}` }),
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
    });

    const view = render(<TerminalPane api={api} hosts={[hostA, hostB]} visible={true} />);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择服务器 前端网关 A' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择服务器 订单节点 B' }));
    fireEvent.click(screen.getByRole('button', { name: /同时打开所选终端（2 台 · 左右分屏）/ }));
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'terminal.open')).toHaveLength(2));

    expect(termMock.instances).toHaveLength(2);
    expect(termMock.dispose).not.toHaveBeenCalled();

    // Stub non-zero dimensions on xterm containers so fit() runs on layout/visibility transitions.
    for (const inst of termMock.instances) {
      if (inst.element) {
        Object.defineProperty(inst.element, 'clientWidth', { configurable: true, value: 640 });
        Object.defineProperty(inst.element, 'clientHeight', { configurable: true, value: 360 });
      }
    }

    // Cycle layouts: split-h -> single -> split-v -> grid -> split-h.
    fireEvent.click(screen.getByRole('button', { name: '单屏布局' }));
    fireEvent.click(screen.getByRole('button', { name: '上下分屏' }));
    fireEvent.click(screen.getByRole('button', { name: '四分屏' }));
    fireEvent.click(screen.getByRole('button', { name: '左右分屏' }));

    // Hide and restore visible (simulating switching to another top-level page and back).
    termMock.fit.mockClear();
    view.rerender(<TerminalPane api={api} hosts={[hostA, hostB]} visible={false} />);
    view.rerender(<TerminalPane api={api} hosts={[hostA, hostB]} visible={true} />);

    await waitFor(() => expect(termMock.fit).toHaveBeenCalled());
    expect(termMock.instances).toHaveLength(2);
    expect(termMock.dispose).not.toHaveBeenCalled();
    expect(call.mock.calls.some(([m]) => m === 'terminal.close')).toBe(false);
  });

  it('不可连主机与指纹变更报错支持「核对指纹 / 编辑主机」回调，并实时通过 onSummaryChange 回报会话数与 closed cause', async () => {
    const unverifiedHost: Host = {
      ...hostC, id: 'host-unverified', name: '未核对节点', fingerprint: '', credentialReady: true,
    };
    const summaries: TerminalWorkspaceSummary[] = [];
    const onEditHost = vi.fn();
    let failFirstOpen = true;
    const { api, call, emit } = fixture({
      'terminal.open': () => {
        if (failFirstOpen) {
          failFirstOpen = false;
          throw { code: 'HOST_KEY_CHANGED', message: '远端主机指纹与本地记录不一致' };
        }
        return { sessionId: 'pty-recovered' };
      },
      'terminal.close': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
    });

    const view = render(
      <TerminalPane
        api={api}
        hosts={[hostA, unverifiedHost]}
        onEditHost={onEditHost}
        onSummaryChange={summary => summaries.push(summary)}
      />,
    );

    await waitFor(() => expect(summaries.at(-1)).toEqual({ total: 0, connected: 0, connecting: 0 }));

    // Unverified host checkbox is disabled in launcher and offers direct edit/verify action.
    expect((screen.getByRole('checkbox', { name: '选择服务器 未核对节点' }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '核对指纹 / 编辑主机 未核对节点' }));
    expect(onEditHost).toHaveBeenCalledWith(unverifiedHost);

    // Connecting hostA triggers HOST_KEY_CHANGED -> shows inline "核对指纹 / 编辑主机" button.
    fireEvent.click(screen.getByRole('button', { name: '连接 前端网关 A 终端' }));
    expect(await screen.findByText(/远端主机指纹与本地记录不一致/)).toBeTruthy();
    await waitFor(() => expect(summaries.at(-1)).toEqual({ total: 1, connected: 0, connecting: 0 }));

    fireEvent.click(screen.getByRole('button', { name: '核对指纹 / 编辑主机' }));
    expect(onEditHost).toHaveBeenLastCalledWith(hostA);

    // Simulate user saving new fingerprint in HostDialog: host stays in terminal ready to reconnect.
    const updatedHostA: Host = { ...hostA, fingerprint: 'SHA256:updated-key' };
    view.rerender(
      <TerminalPane
        api={api}
        hosts={[updatedHostA, unverifiedHost]}
        onEditHost={onEditHost}
        onSummaryChange={summary => summaries.push(summary)}
      />,
    );
    expect(await screen.findByText(/主机配置已更新/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'terminal.open')).toHaveLength(2));
    await waitFor(() => expect(summaries.at(-1)).toEqual({ total: 1, connected: 1, connecting: 0 }));

    // Remote unexpected disconnect with cause='disconnected' presents Chinese recovery guidance & updates summary.
    act(() => {
      emit({
        v: 1, type: 'event', topic: 'terminal.closed', sessionId: 'pty-recovered', seq: 2,
        data: { reason: '远端连接异常断开。', cause: 'disconnected' },
      });
    });
    expect(await screen.findByText(/远端连接异常断开。.*请检查网络或远端 SSH 服务后点击「重新连接」/)).toBeTruthy();
    await waitFor(() => expect(summaries.at(-1)).toEqual({ total: 1, connected: 0, connecting: 0 }));
  });

  it('内置服务器选择器脱离 .rd-tw-center 裁切并在 1120×800 / 1040×760 / 900×620 视口内自适应定位与防溢出', async () => {
    // 1. Pure viewport clamping assertions across real desktop breakpoints and edge anchors.
    const pos1120 = computePickerPosition({ left: 465, right: 565, top: 64, bottom: 92 }, { width: 1120, height: 800 });
    expect(pos1120.left).toBe(215);
    expect(pos1120.left + pos1120.width).toBeLessThanOrEqual(1120 - 8);
    expect(pos1120.top).toBe(98);
    expect(pos1120.maxHeight).toBe(420);

    const pos1040 = computePickerPosition({ left: 385, right: 485, top: 64, bottom: 92 }, { width: 1040, height: 760 });
    expect(pos1040.left).toBe(135);
    expect(pos1040.left).toBeGreaterThanOrEqual(8);
    expect(pos1040.top! + pos1040.maxHeight).toBeLessThanOrEqual(760 - 8);

    const pos900 = computePickerPosition({ left: 525, right: 625, top: 64, bottom: 92 }, { width: 900, height: 620 });
    expect(pos900.left).toBeGreaterThanOrEqual(8);
    expect(pos900.left + pos900.width).toBeLessThanOrEqual(900 - 8);
    expect(pos900.top! + pos900.maxHeight).toBeLessThanOrEqual(620 - 8);
    expect(pos900.maxHeight).toBe(420);

    // Near left edge: never goes negative (clamped to 8px margin).
    const posLeftEdge = computePickerPosition({ left: 10, right: 105, top: 64, bottom: 92 }, { width: 900, height: 620 });
    expect(posLeftEdge.left).toBe(8);

    // Near bottom edge: flips upward so footer stays inside viewport.
    const posBottom = computePickerPosition({ left: 500, right: 600, top: 560, bottom: 588 }, { width: 900, height: 620 });
    expect(posBottom.top).toBeUndefined();
    expect(posBottom.bottom).toBe(66);
    expect(posBottom.maxHeight).toBe(420);

    // 2. Rendered picker is mounted outside .rd-tw-center (never clipped by overflow: hidden) and updates on resize.
    const onAddHost = vi.fn();
    const { api } = fixture({ 'files.list': () => ({ path: '/opt', entries: [] }) });
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1040 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 });
    try {
      const { container } = render(<TerminalPane api={api} hosts={[hostA, hostB, hostC]} onAddHost={onAddHost} />);
      const trigger = screen.getByRole('button', { name: '连接服务器' });
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        left: 385, right: 485, top: 64, bottom: 92, width: 100, height: 28, x: 385, y: 64, toJSON: () => ({}),
      });

      fireEvent.click(trigger);
      const picker = screen.getByRole('dialog', { name: '选择要连接的服务器' });
      const center = container.querySelector('.rd-tw-center')!;
      expect(center.contains(picker)).toBe(false);
      expect(picker.style.left).toBe('135px');
      expect(picker.style.top).toBe('98px');
      expect(picker.style.width).toBe('350px');
      expect(picker.style.maxHeight).toBe('420px');
      expect(within(picker).getByRole('button', { name: '添加主机' })).toBeTruthy();

      // Resizing down to 900×620 recomputes viewport-safe bounds.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 620 });
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        left: 12, right: 112, top: 64, bottom: 92, width: 100, height: 28, x: 12, y: 64, toJSON: () => ({}),
      });
      fireEvent(window, new Event('resize'));
      expect(picker.style.left).toBe('8px');
      expect(picker.style.maxHeight).toBe('420px');

      // Outside click still closes detached picker.
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole('dialog', { name: '选择要连接的服务器' })).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origW });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origH });
    }
  });
});


