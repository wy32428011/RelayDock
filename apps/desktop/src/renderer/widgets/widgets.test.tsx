import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bridge, CoreEvent, CustomApp, Host, Methods, MigrationPreview, OfflineResource, Settings, Task } from '@relaydock/protocol';
import { WorkspacePane } from './index';
import type { WorkspacePaneProps } from './index';
import { classifyTerminalShortcut } from './terminal';
import { parentRemotePath, redactExport, restoreNewlines } from './text';

const termMock = vi.hoisted(() => ({
  write: vi.fn(),
  focus: vi.fn(),
  paste: vi.fn(),
  clear: vi.fn(),
  clearSelection: vi.fn(),
  selectAll: vi.fn(),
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
    loadAddon() { /* No browser canvas in these bridge tests. */ }
    open() { /* No browser canvas in these bridge tests. */ }
    onData(listener: (value: string) => void) {
      termMock.typed = listener;
      return { dispose() { if (termMock.typed === listener) termMock.typed = undefined; } };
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
      if (!this.options.disableStdin) termMock.typed?.(text.replace(/\r?\n/g, '\r'));
    }
    write(...args: unknown[]) { termMock.write(...args); }
    focus() { termMock.focus(); }
    reset() { termMock.selectionText = ''; }
    dispose() { /* No browser canvas in these bridge tests. */ }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() { /* Dimensions fixed for these bridge tests. */ } } }));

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
    const view = render(<StrictMode>{pane(api, 'terminal')}</StrictMode>);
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
    view.rerender(<StrictMode>{pane(api, 'terminal', { host: { ...host, id: 'host-other', address: 'second.invalid' } })}</StrictMode>);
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
    const view = render(pane(api, 'terminal'));
    fireEvent.click(await screen.findByRole('button', { name: '建立会话' }));
    view.rerender(pane(api, 'terminal', { host: { ...host, id: 'new' } }));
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
    const view = render(pane(api, 'terminal', { host, hosts: [host, hostB] }));
    expect(await screen.findByText('app.jar')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '新建终端标签' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.open', { hostId: host.id, rows: 24, cols: 80 }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);

    view.rerender(pane(api, 'terminal', { host: hostB, hosts: [host, hostB], terminalOpenRequest: { hostId: hostB.id, nonce: 1, forceNew: false } }));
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
    const view = render(pane(api, 'terminal', { host, hosts: [host, hostB] }));
    const folderCell = await screen.findByText('app-dir');

    // Right-click folder on host A and copy it.
    fireEvent.contextMenu(folderCell);
    const menu = screen.getByRole('menu', { name: '文件操作菜单' });
    expect(within(menu).getByRole('menuitem', { name: /打开/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /SCP/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /压缩/ })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('button', { name: '复制' }));

    // Switch to host B, right-click, and paste across servers.
    view.rerender(pane(api, 'terminal', { host: hostB, hosts: [host, hostB], terminalOpenRequest: { hostId: hostB.id, nonce: 2, forceNew: false } }));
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
    render(pane(api, 'terminal', { host, hosts: [host] }));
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
    render(pane(api, 'terminal', { host, hosts: [host] }));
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
    render(pane(api, 'terminal', { host, hosts: [host] }));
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

  it('终端快捷键支持 Ctrl+C 选区复制与无选区中断、Ctrl+Shift+C / Ctrl+Insert / Cmd+C 复制及 Alt 透传', async () => {
    const { api, call } = fixture({
      'terminal.open': () => ({ sessionId: 'pty-copy' }),
      'terminal.close': () => ({ ok: true }),
      'terminal.input': () => ({ ok: true }),
      'files.list': () => ({ path: '/opt', entries: [] }),
      'clipboard.writeText': () => ({ ok: true }),
    });
    render(pane(api, 'terminal', { host, hosts: [host] }));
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
    const { container } = render(pane(api, 'terminal', { host, hosts: [host] }));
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
    const { container } = render(pane(api, 'terminal', { host, hosts: [host] }));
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
    render(pane(api, 'terminal', { host, hosts: [host] }));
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
    render(pane(api, 'terminal', { host, hosts: [host] }));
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
