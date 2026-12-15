import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ClipboardEvent as ReactClipboardEvent,
  JSX,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  MutableRefObject,
  PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check, ChevronLeft, ChevronRight, ClipboardPaste, Columns2, Copy, Eraser, FolderOpen, LayoutGrid,
  Maximize2, Plug, PlugZap, Plus, Rows2, Search, Server, ShieldAlert, Square, SquareTerminal, TextSelect, Trash2, X,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { Bridge, CoreEvent, Host, TerminalClosedCause } from '@relaydock/protocol';
import { readClipboardText, writeClipboardText } from '../lib/clipboard';
import { Button, Empty, Notice, canConnect, faultText, remoteTarget, requireOk } from './ui';
import type { NoticeValue } from './ui';
import { TerminalFilePanel, type FileClipboard } from './terminal-files';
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
  type TerminalLayoutMode,
  type TerminalLayoutState,
} from './terminal-layout';
import './widgets.css';

const INPUT_CHUNK = 4096;
const MAX_INPUT_QUEUE = 256 * 1024;
const MAX_EARLY_OUTPUT = 256 * 1024;
const MAX_OUTPUT_BLOCK = 64 * 1024;
const COPY_FEEDBACK_MS = 1500;
const PASTE_DEDUPE_MS = 120;
const COPY_ERROR_TEXT = '系统未允许写入剪贴板。';
const PASTE_ERROR_TEXT = '系统未允许主动读取剪贴板。请使用系统粘贴快捷键。';
const isMacPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const encoder = new TextEncoder();

Terminal.strings.promptLabel = '远程终端输入，Shift+Tab 返回操作区';
Terminal.strings.tooMuchOutput = '终端输出过多，已暂停逐行朗读。';

type Dimensions = { rows: number; cols: number };
type Status = 'idle' | 'opening' | 'open' | 'inputFailed' | 'closing' | 'closeFailed' | 'closed';
const statusLabel: Record<Status, string> = {
  idle: '未连接',
  opening: '正在连接',
  open: '已连接',
  inputFailed: '输入已暂停',
  closing: '正在断开',
  closeFailed: '断开未确认',
  closed: '已断开',
};

const layoutChoices: ReadonlyArray<{ mode: TerminalLayoutMode; label: string; shortLabel: string }> = [
  { mode: 'single', label: '单屏布局', shortLabel: '单屏' },
  { mode: 'split-h', label: '左右分屏', shortLabel: '左右' },
  { mode: 'split-v', label: '上下分屏', shortLabel: '上下' },
  { mode: 'grid', label: '四分屏', shortLabel: '四分屏' },
];

interface Session {
  id: string;
  sequence: number;
  ending: boolean;
  inputFailed: boolean;
  inputSending: boolean;
  inputTimer: number | undefined;
  input: Uint8Array[];
  inputBytes: number;
  resizeSending: boolean;
  resizeTimer: number | undefined;
  sentSize: Dimensions;
}

interface Runtime {
  open: () => void;
  close: () => void;
  copy: (options?: { clearSelection?: boolean }) => boolean;
  getSelection: () => string;
  markCopied: () => void;
  paste: () => void;
  selectAll: () => void;
  clear: () => void;
  focus: () => void;
  focusIfActive: () => void;
  fit: () => void;
  fitAndFocus: () => void;
  sendInput: (text: string) => boolean;
}

export type TerminalShortcut = 'copy-if-selected' | 'copy' | 'paste' | 'none';

function matchesKey(event: KeyboardEvent, letter: string, code: string): boolean {
  const key = event.key.toLowerCase();
  return key === letter || (event.key === 'Process' && event.code === code);
}

export function classifyTerminalShortcut(event: KeyboardEvent, isMac = isMacPlatform): TerminalShortcut {
  if (event.altKey) return 'none';
  const keyC = matchesKey(event, 'c', 'KeyC');
  const keyV = matchesKey(event, 'v', 'KeyV');
  const keyInsert = event.key === 'Insert' || event.code === 'Insert';

  if ((event.ctrlKey && event.shiftKey && !event.metaKey && keyC) ||
      (event.metaKey && !event.ctrlKey && !event.shiftKey && keyC) ||
      (event.ctrlKey && !event.shiftKey && !event.metaKey && keyInsert)) {
    return 'copy';
  }
  if (!isMac && event.ctrlKey && !event.shiftKey && !event.metaKey && keyC) {
    return 'copy-if-selected';
  }
  if (((!isMac || event.shiftKey) && event.ctrlKey && !event.metaKey && keyV) ||
      (event.metaKey && !event.ctrlKey && !event.shiftKey && keyV) ||
      (!event.ctrlKey && event.shiftKey && !event.metaKey && keyInsert)) {
    return 'paste';
  }
  return 'none';
}

function buildCdCommand(targetPath: string, os?: string): string | undefined {
  const trimmed = targetPath.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
  const isWindows = (os ?? '').toLowerCase().includes('windows') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (isWindows) {
    if (trimmed.includes('"')) return undefined;
    return `cd "${trimmed}"\r`;
  }
  if (/^[a-zA-Z0-9_./~-]+$/.test(trimmed) && !trimmed.startsWith('-')) {
    return `cd ${trimmed}\r`;
  }
  return `cd -- '${trimmed.replace(/'/g, `'\\''`)}'\r`;
}

export interface TerminalOpenRequest {
  hostId: string;
  nonce: number;
  forceNew?: boolean;
  autoConnect?: boolean;
}

export interface TerminalWorkspaceSummary {
  total: number;
  connected: number;
  connecting: number;
}

export interface TerminalPaneProps {
  api: Bridge;
  host?: Host;
  hosts: Host[];
  visible?: boolean;
  openRequest?: TerminalOpenRequest;
  onSelectHost?: (hostId: string) => void;
  onEditHost?: (host: Host) => void;
  onAddHost?: () => void;
  onSummaryChange?: (summary: TerminalWorkspaceSummary) => void;
}

export interface PickerPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

export function computePickerPosition(
  anchorRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  viewport: { width: number; height: number },
): PickerPosition {
  const margin = 8;
  const gap = 6;
  const preferredWidth = 350;
  const maxAllowedHeight = 420;
  const minUsableHeight = 140;

  const width = Math.round(Math.min(preferredWidth, Math.max(220, viewport.width - margin * 2)));
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const left = Math.round(Math.max(margin, Math.min(anchorRect.right - width, maxLeft)));

  const spaceBelow = viewport.height - anchorRect.bottom - gap - margin;
  const spaceAbove = anchorRect.top - gap - margin;

  if (spaceBelow >= 220 || spaceBelow >= spaceAbove) {
    const top = Math.round(Math.max(margin, Math.min(anchorRect.bottom + gap, viewport.height - minUsableHeight - margin)));
    const maxHeight = Math.round(Math.max(minUsableHeight, Math.min(maxAllowedHeight, viewport.height - top - margin)));
    return { left, top, width, maxHeight };
  }

  const bottom = Math.round(Math.max(margin, viewport.height - anchorRect.top + gap));
  const maxHeight = Math.round(Math.max(minUsableHeight, Math.min(maxAllowedHeight, viewport.height - bottom - margin)));
  return { left, bottom, width, maxHeight };
}

interface TerminalTab {
  id: string;
  hostId: string;
  sequence: number;
  status: Status;
  autoConnect: boolean;
}

interface WorkspaceState {
  nextTabSeq: number;
  tabs: TerminalTab[];
  layout: TerminalLayoutState;
}

function hostKey(host: Host) {
  return JSON.stringify([host.id, host.address, host.port, host.username, host.auth, host.fingerprint, host.credentialReady]);
}

function hostEndpoint(host: Host): string {
  const address = host.address.includes(':') && !host.address.startsWith('[') ? `[${host.address}]` : host.address;
  return `${host.username}@${address}:${host.port}`;
}

function hostDisplayName(host: Host): string {
  return host.name || host.address;
}

function hostRestrictionShort(host: Host): string | undefined {
  if (!host.fingerprint) return '待核对指纹';
  if (!host.credentialReady) return '缺少凭据';
  return undefined;
}

function hostRestrictionDetail(host: Host): string | undefined {
  if (!host.fingerprint) return '该主机尚未核对 SSH 指纹，请先核对指纹并保存后再建立终端会话。';
  if (!host.credentialReady) return '该主机缺少登录凭据，请先补录凭据并测试连接后再建立终端会话。';
  return undefined;
}

function matchesHostQuery(host: Host, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [host.name, host.address, host.username, host.group, host.os, `${host.port}`]
    .some(value => value.toLowerCase().includes(needle));
}

function outputBlock(data: unknown) {
  return data && typeof data === 'object' && 'bytesB64' in data && typeof data.bytesB64 === 'string' ? data.bytesB64 : undefined;
}

function faultCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

function parseClosedData(data: unknown): { reason?: string; cause?: TerminalClosedCause } {
  if (!data || typeof data !== 'object') return {};
  const obj = data as Record<string, unknown>;
  const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 300) : undefined;
  const cause: TerminalClosedCause | undefined =
    obj.cause === 'closed' || obj.cause === 'exited' || obj.cause === 'disconnected' ? obj.cause : undefined;
  return { reason, cause };
}

function closedNoticeFromData(data: unknown): NoticeValue | undefined {
  const parsed = parseClosedData(data);
  if (parsed.cause === 'disconnected') {
    return {
      tone: 'error',
      text: parsed.reason
        ? `${parsed.reason} 请检查网络或远端 SSH 服务后点击「重新连接」。`
        : '与远端主机的 SSH 连接已意外中断，请检查网络后点击「重新连接」。',
    };
  }
  if (parsed.cause === 'exited') {
    return {
      tone: 'info',
      text: parsed.reason
        ? `${parsed.reason} 可点击「重新连接」再次打开会话。`
        : '远程 Shell 已退出，可点击「重新连接」再次打开会话。',
    };
  }
  if (parsed.reason) {
    return { tone: 'info', text: parsed.reason };
  }
  return undefined;
}

function layoutIcon(mode: TerminalLayoutMode) {
  switch (mode) {
    case 'single':
      return <Square size={14} aria-hidden="true" />;
    case 'split-h':
      return <Columns2 size={14} aria-hidden="true" />;
    case 'split-v':
      return <Rows2 size={14} aria-hidden="true" />;
    case 'grid':
      return <LayoutGrid size={14} aria-hidden="true" />;
  }
}

interface TerminalSessionViewProps {
  api: Bridge;
  host: Host;
  title: string;
  paneVisible: boolean;
  inStage: boolean;
  focused: boolean;
  splitMode: boolean;
  slotIndex: number;
  gridArea?: string;
  layoutKey: string;
  autoConnect: boolean;
  activeSessionIdsRef: MutableRefObject<Set<string>>;
  tabOptions: ReadonlyArray<{ id: string; label: string }>;
  currentTabId: string;
  onFocusPane: () => void;
  onSwitchPaneTab: (tabId: string) => void;
  onMaximizePane: () => void;
  onClosePane: () => void;
  onEditHost?: (host: Host) => void;
  onStatusChange: (status: Status) => void;
  onRuntimeChange?: (handle: Runtime | null) => void;
}

function TerminalSessionView({
  api,
  host,
  title,
  paneVisible,
  inStage,
  focused,
  splitMode,
  slotIndex,
  gridArea,
  layoutKey,
  autoConnect,
  activeSessionIdsRef,
  tabOptions,
  currentTabId,
  onFocusPane,
  onSwitchPaneTab,
  onMaximizePane,
  onClosePane,
  onEditHost,
  onStatusChange,
  onRuntimeChange,
}: TerminalSessionViewProps) {
  const { id: hostId } = host;
  const hostReady: boolean = canConnect(host);
  const scope = hostKey(host);
  const sectionRef = useRef<HTMLElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const runtime = useRef<Runtime>(null);
  const onStatusRef = useRef(onStatusChange);
  onStatusRef.current = onStatusChange;
  const onRuntimeRef = useRef(onRuntimeChange);
  onRuntimeRef.current = onRuntimeChange;
  const hostReadyRef = useRef(hostReady);
  hostReadyRef.current = hostReady;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const lastScopeRef = useRef(scope);
  const hadAttemptRef = useRef(false);
  const [status, setStatus] = useState<Status>('idle');
  const [notice, setNotice] = useState<NoticeValue>();
  const [needsHostEdit, setNeedsHostEdit] = useState(false);
  const [dimensions, setDimensions] = useState<Dimensions>();
  const [hasSelection, setHasSelection] = useState(false);
  const [copied, setCopied] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const copiedTimer = useRef<number | undefined>(undefined);

  const updateStatus = useCallback((next: Status) => {
    setStatus(next);
    onStatusRef.current(next);
  }, []);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const scopeChanged = lastScopeRef.current !== scope;
    lastScopeRef.current = scope;
    const terminal = new Terminal({
      theme: {
        background: '#0B1422',
        foreground: '#E7EDF6',
        cursor: '#91CAFA',
        selectionBackground: '#35577F',
        selectionInactiveBackground: '#2A4566',
      },
      fontFamily: 'Cascadia Mono, Consolas, "Microsoft YaHei UI", monospace', fontSize: 14, lineHeight: 1.2,
      scrollback: 3000, cursorBlink: true, disableStdin: true,
      // Remote output can contain OSC links. Never navigate outside the workbench from a PTY.
      linkHandler: { activate: () => undefined },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    let disposed = false;
    let session: Session | undefined;
    let opening = false;
    let closing = false;
    let generation = 0;
    let desired: Dimensions = { rows: terminal.rows, cols: terminal.cols };
    let early: CoreEvent[] = [];
    let earlySize = 0;
    let earlyTruncated = false;
    let suppressCtrlC = false;
    let lastShortcutPasteAt = 0;
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = undefined;
    setNeedsHostEdit(false);
    setHasSelection(false);
    setCopied(false);
    setMenu(undefined);
    if (scopeChanged && hadAttemptRef.current && hostReadyRef.current) {
      updateStatus('closed');
      setNotice({ tone: 'info', text: '主机配置已更新，可点击「重新连接」建立会话。' });
    } else {
      updateStatus('idle');
      setNotice(undefined);
    }

    function dropQueue(target: Session) {
      window.clearTimeout(target.inputTimer);
      window.clearTimeout(target.resizeTimer);
      target.inputTimer = undefined;
      target.resizeTimer = undefined;
      target.input = [];
      target.inputBytes = 0;
    }

    async function closeDetached(id: string) {
      try { await api.call('terminal.close', { sessionId: id }); } catch { /* Core or remote may already be gone. */ }
    }

    function ended(target: Session, data: unknown) {
      if (disposed || session !== target) return;
      activeSessionIdsRef.current.delete(target.id);
      dropQueue(target);
      terminal.options.disableStdin = true;
      session = undefined;
      closing = false;
      updateStatus('closed');
      const nextNotice = closedNoticeFromData(data);
      if (nextNotice) setNotice(nextNotice);
    }

    function deliver(event: CoreEvent, target: Session) {
      if (disposed || session !== target || event.sessionId !== target.id || (event.seq !== undefined && event.seq <= target.sequence)) return;
      if (event.seq !== undefined) target.sequence = event.seq;
      if (event.topic === 'terminal.closed') {
        ended(target, event.data);
      } else if (event.topic === 'terminal.output') {
        const block = outputBlock(event.data);
        if (!block || block.length > MAX_OUTPUT_BLOCK) return;
        try {
          terminal.write(Uint8Array.from(atob(block), char => char.charCodeAt(0)));
        } catch {
          setNotice({ tone: 'error', text: '终端收到无法解码的输出块。' });
        }
      }
    }

    const unsubscribe = api.subscribe(event => {
      if (disposed) return;
      if (event.topic === 'core.status' && event.data && typeof event.data === 'object' && 'ready' in event.data && event.data.ready === false) {
        if (opening || session) {
          generation++;
          opening = false;
          early = [];
          earlySize = 0;
          if (session) ended(session, undefined);
          else updateStatus('closed');
          setNotice({ tone: 'info', text: '本地核心已断开。恢复后请手动连接，未确认的输入不会重发。' });
        }
        return;
      }
      if (!event.sessionId || (event.topic !== 'terminal.output' && event.topic !== 'terminal.closed')) return;
      if (session) {
        deliver(event, session);
        return;
      }
      // A PTY can send its prompt before the open response. Never write that data until the ID is known.
      // Ignore events from other already-active terminal sessions so high-throughput peers cannot pollute `early`.
      if (!opening || activeSessionIdsRef.current.has(event.sessionId)) return;
      const size = event.topic === 'terminal.output' ? (outputBlock(event.data)?.length ?? 0) : 64;
      if (event.topic === 'terminal.closed') {
        if (early.length >= 192) {
          const drop = early.findIndex(item => item.topic === 'terminal.output');
          const [removed] = early.splice(drop < 0 ? 0 : drop, 1);
          earlySize -= outputBlock(removed?.data)?.length ?? 64;
          earlyTruncated = true;
        }
      } else if (early.length >= 192 || earlySize + size > MAX_EARLY_OUTPUT) {
        earlyTruncated = true;
        return;
      }
      early.push(event);
      earlySize += size;
    });

    function scheduleInput(target: Session) {
      if (disposed || session !== target || target.ending || target.inputFailed || target.inputSending || target.inputTimer !== undefined || !target.inputBytes) return;
      target.inputTimer = window.setTimeout(() => {
        target.inputTimer = undefined;
        void flushInput(target);
      }, 16);
    }

    async function flushInput(target: Session) {
      if (disposed || session !== target || target.ending || target.inputFailed || target.inputSending || !target.inputBytes) return;
      const chunk = new Uint8Array(Math.min(target.inputBytes, INPUT_CHUNK));
      for (let used = 0; used < chunk.length;) {
        const next = target.input[0]!;
        const count = Math.min(chunk.length - used, next.length);
        chunk.set(next.subarray(0, count), used);
        used += count;
        if (count === next.length) target.input.shift();
        else target.input[0] = next.subarray(count);
      }
      target.inputBytes -= chunk.length;
      target.inputSending = true;
      try {
        requireOk(await api.call('terminal.input', { sessionId: target.id, bytesB64: btoa(String.fromCharCode(...chunk)) }), '核心未确认终端输入。');
      } catch (error) {
        if (!disposed && session === target && !target.ending) {
          target.inputFailed = true;
          target.input = [];
          target.inputBytes = 0;
          terminal.options.disableStdin = true;
          updateStatus('inputFailed');
          setNotice({ tone: 'error', text: `终端输入中止，未确认的字节不会重发。请断开后重新连接。${faultText(error)}` });
        }
      } finally {
        target.inputSending = false;
        scheduleInput(target);
      }
    }

    function enqueue(bytes: Uint8Array) {
      if (!session || session.ending || session.inputFailed || !bytes.length) return;
      if (session.inputBytes + bytes.length > MAX_INPUT_QUEUE) {
        setNotice({ tone: 'info', text: '这次输入超过终端待发送上限，未加入队列。若是粘贴，请分段后再试。' });
        return;
      }
      session.input.push(bytes);
      session.inputBytes += bytes.length;
      scheduleInput(session);
    }

    function scheduleResize(target: Session) {
      if (disposed || session !== target || target.ending || target.resizeSending || target.resizeTimer !== undefined) return;
      if (target.sentSize.cols === desired.cols && target.sentSize.rows === desired.rows) return;
      target.resizeTimer = window.setTimeout(() => {
        target.resizeTimer = undefined;
        void flushResize(target);
      }, 70);
    }

    async function flushResize(target: Session) {
      if (disposed || session !== target || target.ending) return;
      const next = desired;
      if (target.sentSize.cols === next.cols && target.sentSize.rows === next.rows) return;
      target.resizeSending = true;
      target.sentSize = next;
      try {
        requireOk(await api.call('terminal.resize', { sessionId: target.id, ...next }), '核心未确认终端尺寸。');
      } catch (error) {
        if (!disposed && session === target && !target.ending) setNotice({ tone: 'info', text: `无法更新远端终端尺寸。${faultText(error)}` });
      } finally {
        target.resizeSending = false;
        scheduleResize(target);
      }
    }

    function measure() {
      if (disposed || !element?.clientWidth || !element.clientHeight) return;
      fit.fit();
      const next = { rows: Math.min(terminal.rows, 1000), cols: Math.min(terminal.cols, 1000) };
      if (desired.cols !== next.cols || desired.rows !== next.rows) {
        desired = next;
        if (session) scheduleResize(session);
      }
      setDimensions(old => old?.rows === next.rows && old.cols === next.cols ? old : next);
    }

    function syncSelection() {
      if (disposed) return;
      const next = terminal.getSelection().length > 0;
      setHasSelection(next);
      if (next) {
        window.clearTimeout(copiedTimer.current);
        copiedTimer.current = undefined;
        setCopied(false);
      }
    }

    function markCopied() {
      if (disposed) return;
      setNotice(prev => (prev?.text === COPY_ERROR_TEXT ? undefined : prev));
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => {
        copiedTimer.current = undefined;
        if (!disposed) setCopied(false);
      }, COPY_FEEDBACK_MS);
    }

    async function writeSelection(selected: string, options?: { clearSelection?: boolean }) {
      if (disposed || !selected) return;
      try {
        await writeClipboardText(api, selected);
        if (disposed) return;
        if (options?.clearSelection && terminal.getSelection() === selected) {
          terminal.clearSelection();
          setHasSelection(false);
        }
        markCopied();
        terminal.focus();
      } catch {
        if (!disposed) {
          setNotice({ tone: 'info', text: COPY_ERROR_TEXT });
          terminal.focus();
        }
      }
    }

    function copy(options?: { clearSelection?: boolean }): boolean {
      if (disposed) return false;
      const selected = terminal.getSelection();
      if (!selected) return false;
      void writeSelection(selected, options);
      return true;
    }

    async function paste() {
      const target = session;
      if (disposed || !target || target.ending || target.inputFailed) return;
      try {
        const text = await readClipboardText(api);
        if (!disposed && session === target && !target.ending && !target.inputFailed) {
          setNotice(prev => (prev?.text === PASTE_ERROR_TEXT ? undefined : prev));
          terminal.focus();
          if (text) terminal.paste(text);
        }
      } catch {
        if (!disposed && session === target) {
          terminal.focus();
          setNotice({ tone: 'info', text: PASTE_ERROR_TEXT });
        }
      }
    }

    function onNativePasteCapture(event: ClipboardEvent) {
      if (Date.now() - lastShortcutPasteAt < PASTE_DEDUPE_MS) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
    element.addEventListener('paste', onNativePasteCapture, true);

    function warnLargeInput() { setNotice({ tone: 'info', text: '输入内容太长，未加入队列。请分段操作。' }); }
    const data = terminal.onData(value => { if (value.length > MAX_INPUT_QUEUE) warnLargeInput(); else enqueue(encoder.encode(value)); });
    const binary = terminal.onBinary(value => { if (value.length > MAX_INPUT_QUEUE) warnLargeInput(); else enqueue(Uint8Array.from(value, char => char.charCodeAt(0) & 255)); });
    const selection = terminal.onSelectionChange(syncSelection);
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type === 'keyup' && suppressCtrlC && (event.key === 'Control' || matchesKey(event, 'c', 'KeyC'))) {
        suppressCtrlC = false;
        if (matchesKey(event, 'c', 'KeyC')) return false;
      }
      if (event.key === 'Tab' && event.shiftKey) return false;
      const shortcut = classifyTerminalShortcut(event);
      if (shortcut === 'copy-if-selected') {
        if (event.type === 'keydown') {
          if (event.repeat && suppressCtrlC) {
            event.preventDefault();
            return false;
          }
          const selected = terminal.getSelection();
          if (selected) {
            suppressCtrlC = true;
            event.preventDefault();
            void writeSelection(selected, { clearSelection: true });
            return false;
          }
          suppressCtrlC = false;
          return true;
        }
        if (suppressCtrlC) {
          return false;
        }
        return true;
      }
      if (shortcut === 'copy') {
        if (event.type === 'keydown') {
          event.preventDefault();
          if (!event.repeat) {
            const selected = terminal.getSelection();
            if (selected) void writeSelection(selected, { clearSelection: false });
          }
        }
        return false;
      }
      if (shortcut === 'paste') {
        if (event.type === 'keydown') {
          event.preventDefault();
          lastShortcutPasteAt = Date.now();
          void paste();
        }
        return false;
      }
      return true;
    });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const initialFrame = window.requestAnimationFrame(measure);

    async function open() {
      if (disposed || opening || session || !hostReadyRef.current) return;
      hadAttemptRef.current = true;
      const attempt = ++generation;
      opening = true;
      early = [];
      earlySize = 0;
      earlyTruncated = false;
      setNeedsHostEdit(false);
      setNotice(undefined);
      updateStatus('opening');
      terminal.reset();
      setHasSelection(false);
      measure();
      const firstSize = desired;
      try {
        const result = await api.call('terminal.open', { hostId, ...firstSize });
        if (!result.sessionId) throw new Error('远端连接未返回终端会话标识。');
        if (disposed || attempt !== generation) { void closeDetached(result.sessionId); return; }
        activeSessionIdsRef.current.add(result.sessionId);
        const target: Session = {
          id: result.sessionId, sequence: -1, ending: false, inputFailed: false, inputSending: false, inputTimer: undefined,
          input: [], inputBytes: 0, resizeSending: false, resizeTimer: undefined, sentSize: firstSize,
        };
        session = target;
        updateStatus('open');
        terminal.options.disableStdin = false;
        if (earlyTruncated) setNotice({ tone: 'info', text: '连接时终端输出过快，起始输出可能不完整。' });
        for (const event of early) deliver(event, target);
        if (session === target) {
          scheduleResize(target);
          if (focusedRef.current) terminal.focus();
        }
      } catch (error) {
        if (!disposed && attempt === generation) {
          const code = faultCode(error);
          if (code === 'HOST_KEY_CHANGED' || code === 'TRUST_REQUIRED') {
            setNeedsHostEdit(true);
          }
          setNotice({ tone: 'error', text: faultText(error) });
          updateStatus('closed');
        }
      } finally {
        if (attempt === generation) { opening = false; early = []; earlySize = 0; }
      }
    }

    async function close() {
      if (disposed || closing || !session) return;
      const target = session;
      target.ending = true;
      closing = true;
      dropQueue(target);
      terminal.options.disableStdin = true;
      setNotice(undefined);
      updateStatus('closing');
      try {
        requireOk(await api.call('terminal.close', { sessionId: target.id }), '核心未确认终端断开。');
        ended(target, undefined);
      } catch (error) {
        if (!disposed && session === target) {
          updateStatus('closeFailed');
          setNotice({ tone: 'error', text: `无法确认会话已关闭。${faultText(error)}` });
        }
      } finally {
        if (session === target) closing = false;
      }
    }

    runtime.current = {
      open: () => void open(),
      close: () => void close(),
      copy: (options) => copy(options),
      getSelection: () => (disposed ? '' : terminal.getSelection()),
      markCopied: () => markCopied(),
      paste: () => void paste(),
      selectAll: () => {
        if (disposed) return;
        terminal.selectAll();
        syncSelection();
        terminal.focus();
      },
      clear: () => {
        if (disposed) return;
        terminal.clear();
        terminal.clearSelection();
        setHasSelection(false);
        terminal.focus();
      },
      focus: () => {
        if (!disposed) terminal.focus();
      },
      focusIfActive: () => {
        if (!disposed && session && !session.ending && !session.inputFailed) terminal.focus();
      },
      fit: () => {
        measure();
      },
      fitAndFocus: () => {
        measure();
        if (session && !session.ending && !session.inputFailed) terminal.focus();
      },
      sendInput: (text: string) => {
        if (disposed || !session || session.ending || session.inputFailed || !text) return false;
        const bytes = encoder.encode(text);
        if (bytes.length > MAX_INPUT_QUEUE) {
          warnLargeInput();
          return false;
        }
        enqueue(bytes);
        terminal.focus();
        return true;
      },
    };
    onRuntimeRef.current?.(runtime.current);
    if (!scopeChanged && autoConnect && hostReadyRef.current) void open();

    return () => {
      disposed = true;
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = undefined;
      runtime.current = null;
      onRuntimeRef.current?.(null);
      element.removeEventListener('paste', onNativePasteCapture, true);
      unsubscribe();
      observer.disconnect();
      window.cancelAnimationFrame(initialFrame);
      data.dispose(); binary.dispose(); selection.dispose();
      if (session) {
        activeSessionIdsRef.current.delete(session.id);
        dropQueue(session);
        if (!closing) void closeDetached(session.id);
      }
      early = [];
      terminal.dispose();
    };
  }, [api, hostId, scope, autoConnect, updateStatus, activeSessionIdsRef]);

  useEffect(() => {
    if (!paneVisible) {
      setMenu(undefined);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      runtime.current?.fit();
      if (focusedRef.current) {
        const activeEl = document.activeElement;
        const inControls = Boolean(
          activeEl && sectionRef.current?.contains(activeEl) &&
          activeEl.closest('button, select, input, textarea, a'),
        );
        if (!inControls) runtime.current?.focusIfActive();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [paneVisible, layoutKey]);

  useEffect(() => {
    if (!paneVisible || !focused) return;
    const frame = window.requestAnimationFrame(() => {
      const activeEl = document.activeElement;
      const inControls = Boolean(
        activeEl && sectionRef.current?.contains(activeEl) &&
        activeEl.closest('button, select, input, textarea, a'),
      );
      if (!inControls) runtime.current?.focusIfActive();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [paneVisible, focused]);

  useEffect(() => {
    if (!menu) return;
    function onOutside(event: Event) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenu(undefined);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        setMenu(undefined);
        runtime.current?.focus();
      }
    }
    function onBlur() {
      setMenu(undefined);
    }
    window.addEventListener('pointerdown', onOutside);
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [menu]);

  function openContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
    if (!focused) onFocusPane();
    const menuWidth = 196;
    const menuHeight = 164;
    const maxX = Math.max(8, window.innerWidth - menuWidth - 8);
    const maxY = Math.max(8, window.innerHeight - menuHeight - 8);
    const x = Math.max(8, Math.min(event.clientX, maxX));
    const y = Math.max(8, Math.min(event.clientY, maxY));
    setMenu({ x, y });
  }

  function handleSectionKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented) return;
    const domSelected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (domSelected) return;
    const shortcut = classifyTerminalShortcut(event.nativeEvent);
    if (shortcut === 'copy' || shortcut === 'copy-if-selected') {
      if (event.repeat) {
        if (hasSelection) event.preventDefault();
        return;
      }
      if (runtime.current?.copy({ clearSelection: shortcut === 'copy-if-selected' })) {
        event.preventDefault();
      }
    }
  }

  function handleSectionCopy(event: ReactClipboardEvent<HTMLElement>) {
    if (event.defaultPrevented) return;
    const domSelected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (domSelected) return;
    const selected = runtime.current?.getSelection() ?? '';
    if (!selected) return;
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', selected);
      event.preventDefault();
      runtime.current?.markCopied();
    } else {
      event.preventDefault();
      runtime.current?.copy({ clearSelection: false });
    }
  }

  const restrictionText = !hostReady ? hostRestrictionDetail(host) : undefined;
  const activeNotice: NoticeValue | undefined = restrictionText
    ? { tone: 'error', text: restrictionText }
    : notice;
  const showEditHostAction = Boolean(onEditHost && (!hostReady || needsHostEdit));
  const isConnectedState = status === 'open' || status === 'inputFailed' || status === 'closing' || status === 'closeFailed';

  return <section
    ref={sectionRef}
    className={`rd-w-terminal rd-tw-session${splitMode ? ' rd-tw-session--split' : ''}${splitMode && focused ? ' is-focused' : ''}`}
    aria-label={`SSH 远程终端 · ${title}`}
    data-tab-id={currentTabId}
    data-host-id={host.id}
    data-focused={focused ? 'true' : 'false'}
    style={gridArea ? { gridArea } : undefined}
    hidden={!inStage}
    onMouseDown={() => { if (!focused) onFocusPane(); }}
    onKeyDown={handleSectionKeyDown}
    onCopy={handleSectionCopy}
  >
    <header className={`rd-w-terminal-bar${splitMode ? ' rd-tw-pane-bar' : ''}`}>
      <div className="rd-tw-session-meta">
        <div className="rd-w-terminal-status" role="status">
          <span className={`rd-w-led${status === 'open' ? ' rd-w-led--active' : status === 'opening' ? ' rd-w-led--busy' : ''}`} aria-hidden="true" />
          <span>{statusLabel[status]}</span>
        </div>
        {splitMode ? (
          <>
            <strong className="rd-tw-pane-name" title={remoteTarget(host)}>{title}</strong>
            <span className="rd-tw-session-target rd-tw-pane-endpoint" title={hostEndpoint(host)}>{hostEndpoint(host)}</span>
            {tabOptions.length > 1 && (
              <select
                className="rd-tw-pane-select"
                aria-label={`切换窗格 ${slotIndex + 1} 显示的终端`}
                value={currentTabId}
                onMouseDown={event => event.stopPropagation()}
                onChange={event => onSwitchPaneTab(event.currentTarget.value)}
              >
                {tabOptions.map(option => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>
            )}
          </>
        ) : (
          <span className="rd-tw-session-target" title={remoteTarget(host)}>{remoteTarget(host)}</span>
        )}
      </div>
      <div className={`rd-w-actions${splitMode ? ' rd-tw-pane-actions' : ''}`}>
        <Button className={splitMode ? 'rd-tw-compact-btn' : ''} disabled={!hasSelection}
          onMouseDown={event => event.preventDefault()}
          onClick={() => runtime.current?.copy({ clearSelection: false })}>
          {copied ? <Check aria-hidden="true" size={14} /> : <Copy aria-hidden="true" size={14} />}
          {copied ? '已复制' : '复制选区'}
        </Button>
        <Button className={splitMode ? 'rd-tw-compact-btn' : ''} disabled={status !== 'open'}
          onMouseDown={event => event.preventDefault()}
          onClick={() => runtime.current?.paste()}>
          <ClipboardPaste aria-hidden="true" size={14} />粘贴
        </Button>
        {isConnectedState
          ? <Button className={splitMode ? 'rd-tw-compact-btn' : ''} disabled={status === 'closing'} onClick={() => runtime.current?.close()}>
              <Plug aria-hidden="true" size={14} />
              {status === 'closeFailed' ? '重试断开' : status === 'closing' ? '正在断开' : '断开会话'}
            </Button>
          : <Button className={splitMode ? 'rd-tw-compact-btn' : ''} variant="primary" disabled={status === 'opening' || !hostReady} onClick={() => runtime.current?.open()}>
              <PlugZap aria-hidden="true" size={14} />
              {status === 'opening' ? '正在建立会话' : status === 'closed' ? '重新连接' : '建立会话'}
            </Button>}
        {splitMode && (
          <>
            <button type="button" className="rd-tw-icon-btn rd-tw-pane-icon"
              aria-label={`最大化终端 ${title}`} title="最大化为单屏"
              onClick={event => { event.stopPropagation(); onMaximizePane(); }}>
              <Maximize2 size={13} aria-hidden="true" />
            </button>
            <button type="button" className="rd-tw-icon-btn rd-tw-pane-icon rd-tw-pane-close"
              aria-label={`关闭窗格终端 ${title}`} title="关闭此终端"
              onClick={event => { event.stopPropagation(); onClosePane(); }}>
              <X size={14} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </header>
    {activeNotice && (
      <div className={`rd-tw-session-notice${showEditHostAction ? ' rd-tw-session-notice--action' : ''}`}>
        <Notice value={activeNotice} />
        {showEditHostAction && onEditHost && (
          <Button variant="primary" className="rd-tw-edit-host-btn" onClick={() => onEditHost(host)}>
            <ShieldAlert size={14} aria-hidden="true" />核对指纹 / 编辑主机
          </Button>
        )}
      </div>
    )}
    <div className="rd-w-terminal-view rd-tw-view"
      onMouseDown={() => {
        if (!focused) onFocusPane();
        runtime.current?.focus();
      }}
      onContextMenuCapture={openContextMenu}>
      <div ref={container} className="rd-w-xterm" />
    </div>
    {menu && <div ref={menuRef} className="rd-tf-menu rd-tw-menu" role="menu" aria-label="终端操作菜单"
      style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
      onMouseDown={event => event.preventDefault()}
      onContextMenu={event => event.preventDefault()}>
      <div className="rd-tf-menu-group">
        <button type="button" role="menuitem" className="rd-tf-menu-item" disabled={!hasSelection}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { setMenu(undefined); runtime.current?.copy({ clearSelection: false }); }}>
          <Copy size={14} aria-hidden="true" /><span>复制</span><kbd>{isMacPlatform ? '⌘C' : 'Ctrl+C'}</kbd>
        </button>
        <button type="button" role="menuitem" className="rd-tf-menu-item" disabled={status !== 'open'}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { setMenu(undefined); runtime.current?.paste(); }}>
          <ClipboardPaste size={14} aria-hidden="true" /><span>粘贴</span><kbd>{isMacPlatform ? '⌘V' : 'Ctrl+V'}</kbd>
        </button>
      </div>
      <div className="rd-tf-menu-group">
        <button type="button" role="menuitem" className="rd-tf-menu-item"
          onMouseDown={event => event.preventDefault()}
          onClick={() => { setMenu(undefined); runtime.current?.selectAll(); }}>
          <TextSelect size={14} aria-hidden="true" /><span>全选</span>
        </button>
        <button type="button" role="menuitem" className="rd-tf-menu-item"
          onMouseDown={event => event.preventDefault()}
          onClick={() => { setMenu(undefined); runtime.current?.clear(); }}>
          <Eraser size={14} aria-hidden="true" /><span>清屏</span>
        </button>
      </div>
    </div>}
    <footer className={`rd-w-terminal-footer${splitMode ? ' rd-tw-pane-footer' : ''}`}>
      <span>
        {splitMode
          ? (focused ? '当前焦点窗格 · 右键菜单可用' : '点击此窗格切换焦点与右侧文件目录')
          : (isMacPlatform
            ? <><kbd>⌘C</kbd> 复制 · <kbd>⌘V</kbd> 粘贴 · <kbd>Ctrl+C</kbd> 发送中断 · 右键菜单 · <kbd>Shift+Tab</kbd> 返回操作区</>
            : <>选中后 <kbd>Ctrl+C</kbd> / <kbd>Ctrl+Shift+C</kbd> 复制 · 无选区 <kbd>Ctrl+C</kbd> 中断 · <kbd>Ctrl+V</kbd> / <kbd>Ctrl+Shift+V</kbd> 粘贴 · 右键菜单 · <kbd>Shift+Tab</kbd> 返回操作区</>)}
      </span>
      <span>{dimensions ? `${dimensions.cols} 列 × ${dimensions.rows} 行` : '尺寸待测'}</span>
    </footer>
  </section>;
}

export function TerminalPane({
  api,
  host,
  hosts,
  visible = true,
  openRequest,
  onSelectHost,
  onEditHost,
  onAddHost,
  onSummaryChange,
}: TerminalPaneProps): JSX.Element {
  const allHosts = useMemo(() => {
    if (hosts.length > 0) return hosts;
    return host ? [host] : [];
  }, [hosts, host]);

  const hostMap = useMemo(() => {
    const map = new Map<string, Host>();
    for (const item of allHosts) map.set(item.id, item);
    if (host && hosts.length === 0 && !map.has(host.id)) map.set(host.id, host);
    return map;
  }, [allHosts, host, hosts.length]);

  const [workspace, setWorkspace] = useState<WorkspaceState>(() => ({
    nextTabSeq: 1,
    tabs: [],
    layout: createLayoutState(),
  }));
  const [filesOpen, setFilesOpen] = useState(true);
  const [filesWidth, setFilesWidth] = useState(360);
  const [fileClipboard, setFileClipboard] = useState<FileClipboard>();
  const [launcherQuery, setLauncherQuery] = useState('');
  const [selectedLauncherIds, setSelectedLauncherIds] = useState<string[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerPos, setPickerPos] = useState<PickerPosition>();

  const workbenchRef = useRef<HTMLDivElement>(null);
  const pickerPanelRef = useRef<HTMLDivElement>(null);
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  const pickerSearchRef = useRef<HTMLInputElement>(null);
  const tabRuntimes = useRef<Map<string, Runtime>>(new Map());
  const activeSessionIdsRef = useRef<Set<string>>(new Set());
  const lastRequestNonce = useRef<number>(0);
  const onSelectHostRef = useRef(onSelectHost);
  onSelectHostRef.current = onSelectHost;
  const onSummaryChangeRef = useRef(onSummaryChange);
  onSummaryChangeRef.current = onSummaryChange;
  const selectedHostIdRef = useRef(host?.id);
  selectedHostIdRef.current = host?.id;

  const syncSelectedHost = useCallback((nextHostId?: string) => {
    if (nextHostId && onSelectHostRef.current && nextHostId !== selectedHostIdRef.current) {
      onSelectHostRef.current(nextHostId);
    }
  }, []);

  const openTabForHost = useCallback((
    target: Host,
    options: { forceNew: boolean; autoConnect: boolean; targetSlot?: number; syncHost?: boolean },
  ) => {
    setWorkspace(previous => {
      if (!options.forceNew && options.targetSlot === undefined) {
        const existing = [...previous.tabs].reverse().find(item => item.hostId === target.id);
        if (existing) {
          return {
            ...previous,
            layout: placeTabInLayout(previous.layout, existing.id, { preferEmptySlot: false }),
          };
        }
      }
      const id = `tab-${previous.nextTabSeq}`;
      const maxSeq = previous.tabs.reduce((max, item) => (item.hostId === target.id ? Math.max(max, item.sequence) : max), 0);
      const nextTab: TerminalTab = {
        id,
        hostId: target.id,
        sequence: maxSeq + 1,
        status: 'idle',
        autoConnect: options.autoConnect && canConnect(target),
      };
      const nextTabs = [...previous.tabs, nextTab];
      const nextLayout = options.targetSlot !== undefined
        ? assignTabToSlot(previous.layout, options.targetSlot, id)
        : placeTabInLayout(previous.layout, id, { preferEmptySlot: true });
      return {
        nextTabSeq: previous.nextTabSeq + 1,
        tabs: nextTabs,
        layout: nextLayout,
      };
    });
    if (options.syncHost !== false) syncSelectedHost(target.id);
  }, [syncSelectedHost]);

  const openBatchHosts = useCallback((targets: readonly Host[]) => {
    const readyTargets = targets.filter(canConnect);
    if (readyTargets.length === 0) return;
    setWorkspace(previous => {
      let nextSeq = previous.nextTabSeq;
      const hostSeqMap = new Map<string, number>();
      for (const tab of previous.tabs) {
        hostSeqMap.set(tab.hostId, Math.max(hostSeqMap.get(tab.hostId) ?? 0, tab.sequence));
      }
      const created: TerminalTab[] = readyTargets.map(target => {
        const id = `tab-${nextSeq++}`;
        const seq = (hostSeqMap.get(target.id) ?? 0) + 1;
        hostSeqMap.set(target.id, seq);
        return {
          id,
          hostId: target.id,
          sequence: seq,
          status: 'idle',
          autoConnect: true,
        };
      });
      const nextTabs = [...previous.tabs, ...created];
      const nextLayout = openBatchTabsInLayout(
        previous.layout,
        created.map(tab => tab.id),
        nextTabs,
      );
      return {
        nextTabSeq: nextSeq,
        tabs: nextTabs,
        layout: nextLayout,
      };
    });
    setSelectedLauncherIds([]);
    syncSelectedHost(readyTargets[0]?.id);
  }, [syncSelectedHost]);

  // Remove tabs whose hosts were deleted from the host catalog; edited hosts keep their tab in place.
  useEffect(() => {
    setWorkspace(previous => {
      const removedIds = previous.tabs.filter(tab => !hostMap.has(tab.hostId)).map(tab => tab.id);
      if (removedIds.length === 0) return previous;
      const nextTabs = previous.tabs.filter(tab => hostMap.has(tab.hostId));
      return {
        ...previous,
        tabs: nextTabs,
        layout: removeTabsFromLayout(previous.layout, removedIds, nextTabs),
      };
    });
  }, [hostMap]);

  // Handle explicit open/switch requests from the shell (HostRail / HostRoute / topbar).
  useEffect(() => {
    if (!openRequest || openRequest.nonce === lastRequestNonce.current) return;
    lastRequestNonce.current = openRequest.nonce;
    const target = hostMap.get(openRequest.hostId);
    if (!target) return;
    openTabForHost(target, {
      forceNew: Boolean(openRequest.forceNew),
      autoConnect: openRequest.autoConnect ?? true,
      syncHost: false,
    });
  }, [openRequest, hostMap, openTabForHost]);

  // Report live session counts to the outer workbench shell.
  const summaryTotal = workspace.tabs.length;
  const summaryConnected = workspace.tabs.reduce((count, tab) => count + (tab.status === 'open' ? 1 : 0), 0);
  const summaryConnecting = workspace.tabs.reduce((count, tab) => count + (tab.status === 'opening' ? 1 : 0), 0);
  useEffect(() => {
    onSummaryChangeRef.current?.({
      total: summaryTotal,
      connected: summaryConnected,
      connecting: summaryConnecting,
    });
  }, [summaryTotal, summaryConnected, summaryConnecting]);

  const updatePickerPosition = useCallback(() => {
    const anchor = pickerButtonRef.current;
    if (!anchor) return;
    setPickerPos(computePickerPosition(anchor.getBoundingClientRect(), {
      width: window.innerWidth,
      height: window.innerHeight,
    }));
  }, []);

  // Position and dismiss the built-in server picker popover with viewport-safe fixed geometry.
  useLayoutEffect(() => {
    if (!pickerOpen) return;
    updatePickerPosition();
    window.addEventListener('resize', updatePickerPosition);
    window.addEventListener('scroll', updatePickerPosition, true);
    return () => {
      window.removeEventListener('resize', updatePickerPosition);
      window.removeEventListener('scroll', updatePickerPosition, true);
    };
  }, [pickerOpen, filesOpen, filesWidth, workspace.tabs.length, updatePickerPosition]);

  useEffect(() => {
    if (!pickerOpen) return;
    const frame = window.requestAnimationFrame(() => pickerSearchRef.current?.focus());
    function onOutside(event: Event) {
      const target = event.target as Node | null;
      if (!target) return;
      if (pickerButtonRef.current?.contains(target) || pickerPanelRef.current?.contains(target)) return;
      setPickerOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        setPickerOpen(false);
        pickerButtonRef.current?.focus();
      }
    }
    window.addEventListener('pointerdown', onOutside);
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pickerOpen]);

  // Close picker when terminal workspace is hidden.
  useEffect(() => {
    if (!visible) setPickerOpen(false);
  }, [visible]);

  const focusedTabId = getFocusedTabId(workspace.layout);
  const activeTab = workspace.tabs.find(item => item.id === focusedTabId) ?? workspace.tabs[workspace.tabs.length - 1];
  const activeHost = activeTab ? hostMap.get(activeTab.hostId) : (canConnect(host) ? host : undefined);
  const newTabTarget = (activeHost && canConnect(activeHost) ? activeHost : undefined)
    ?? (canConnect(host) ? host : allHosts.find(canConnect));

  const hostTabCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of workspace.tabs) counts.set(tab.hostId, (counts.get(tab.hostId) ?? 0) + 1);
    return counts;
  }, [workspace.tabs]);

  const getTabTitle = useCallback((tab: TerminalTab, tabHost: Host) => {
    const showSeq = (hostTabCounts.get(tab.hostId) ?? 0) > 1 || tab.sequence > 1;
    return `${hostDisplayName(tabHost)}${showSeq ? ` #${tab.sequence}` : ''}`;
  }, [hostTabCounts]);

  const tabOptions = useMemo(() => {
    const options: Array<{ id: string; label: string }> = [];
    for (const tab of workspace.tabs) {
      const tabHost = hostMap.get(tab.hostId);
      if (!tabHost) continue;
      options.push({ id: tab.id, label: getTabTitle(tab, tabHost) });
    }
    return options;
  }, [workspace.tabs, hostMap, getTabTitle]);

  const visibleSlotSet = useMemo(
    () => new Set(workspace.layout.slots.filter((id): id is string => id !== null)),
    [workspace.layout.slots],
  );

  const hiddenTabs = useMemo(
    () => workspace.tabs.filter(tab => !visibleSlotSet.has(tab.id)),
    [workspace.tabs, visibleSlotSet],
  );

  const launcherHosts = useMemo(
    () => allHosts.filter(item => matchesHostQuery(item, launcherQuery)),
    [allHosts, launcherQuery],
  );

  const connectableLauncherHosts = useMemo(
    () => launcherHosts.filter(canConnect),
    [launcherHosts],
  );

  const validSelectedIds = useMemo(
    () => selectedLauncherIds.filter(id => canConnect(hostMap.get(id))),
    [selectedLauncherIds, hostMap],
  );

  const selectedLauncherSet = useMemo(() => new Set(validSelectedIds), [validSelectedIds]);

  const pickerHosts = useMemo(
    () => allHosts.filter(item => matchesHostQuery(item, pickerQuery)),
    [allHosts, pickerQuery],
  );

  const connectableHosts = useMemo(() => allHosts.filter(canConnect), [allHosts]);

  function selectTab(tab: TerminalTab) {
    setWorkspace(previous => ({
      ...previous,
      layout: placeTabInLayout(previous.layout, tab.id, { preferEmptySlot: false }),
    }));
    syncSelectedHost(tab.hostId);
  }

  function handleFocusPane(tab: TerminalTab, slotIndex: number) {
    if (slotIndex < 0) return;
    setWorkspace(previous => ({
      ...previous,
      layout: focusSlot(previous.layout, slotIndex),
    }));
    syncSelectedHost(tab.hostId);
  }

  function handleFocusEmptySlot(slotIndex: number) {
    setWorkspace(previous => ({
      ...previous,
      layout: focusSlot(previous.layout, slotIndex),
    }));
  }

  function handleAssignSlot(slotIndex: number, tabId: string) {
    const chosenTab = workspace.tabs.find(item => item.id === tabId);
    setWorkspace(previous => ({
      ...previous,
      layout: assignTabToSlot(previous.layout, slotIndex, tabId),
    }));
    if (chosenTab) syncSelectedHost(chosenTab.hostId);
  }

  function handleMaximizeSlot(slotIndex: number) {
    const targetId = workspace.layout.slots[slotIndex];
    const targetTab = targetId ? workspace.tabs.find(item => item.id === targetId) : undefined;
    setWorkspace(previous => ({
      ...previous,
      layout: maximizeSlot(previous.layout, slotIndex),
    }));
    if (targetTab) syncSelectedHost(targetTab.hostId);
  }

  function handleLayoutChange(mode: TerminalLayoutMode) {
    setWorkspace(previous => ({
      ...previous,
      layout: setLayoutMode(previous.layout, mode, previous.tabs),
    }));
  }

  function closeTab(tabId: string) {
    const currentIdx = workspace.tabs.findIndex(item => item.id === tabId);
    let nextFocusedHostId: string | undefined;
    if (currentIdx >= 0) {
      const previewTabs = workspace.tabs.filter(item => item.id !== tabId);
      const preferredFallbackId = previewTabs[Math.min(currentIdx, previewTabs.length - 1)]?.id;
      const previewLayout = removeTabsFromLayout(workspace.layout, [tabId], previewTabs, preferredFallbackId);
      const nextFocusedId = getFocusedTabId(previewLayout);
      nextFocusedHostId = previewTabs.find(item => item.id === nextFocusedId)?.hostId;
    }
    setWorkspace(previous => {
      const idx = previous.tabs.findIndex(item => item.id === tabId);
      if (idx < 0) return previous;
      const nextTabs = previous.tabs.filter(item => item.id !== tabId);
      const preferredFallbackId = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id;
      const nextLayout = removeTabsFromLayout(previous.layout, [tabId], nextTabs, preferredFallbackId);
      return {
        ...previous,
        tabs: nextTabs,
        layout: nextLayout,
      };
    });
    if (nextFocusedHostId) syncSelectedHost(nextFocusedHostId);
  }

  function closeAllTabs() {
    setWorkspace(previous => (previous.tabs.length === 0 ? previous : {
      ...previous,
      tabs: [],
      layout: createLayoutState(),
    }));
  }

  const updateTabStatus = useCallback((tabId: string, nextStatus: Status) => {
    setWorkspace(previous => {
      let changed = false;
      const nextTabs = previous.tabs.map(item => {
        if (item.id === tabId && item.status !== nextStatus) {
          changed = true;
          return { ...item, status: nextStatus };
        }
        return item;
      });
      return changed ? { ...previous, tabs: nextTabs } : previous;
    });
  }, []);

  const registerTabRuntime = useCallback((tabId: string, handle: Runtime | null) => {
    if (handle) tabRuntimes.current.set(tabId, handle);
    else tabRuntimes.current.delete(tabId);
  }, []);

  function changeActiveTerminalDirectory(targetPath: string): { ok: boolean; message: string } {
    const command = buildCdCommand(targetPath, activeHost?.os);
    if (!command) {
      return { ok: false, message: '目录路径包含不安全字符，已阻止发送到终端。' };
    }
    if (!activeTab || activeTab.status !== 'open') {
      return { ok: false, message: '当前终端尚未连接，请先建立终端会话后再切换目录。' };
    }
    const handle = tabRuntimes.current.get(activeTab.id);
    if (!handle || !handle.sendInput(command)) {
      return { ok: false, message: '无法向当前终端发送切换目录命令，请检查终端连接状态。' };
    }
    return { ok: true, message: `已切换终端到 ${targetPath}` };
  }

  function toggleLauncherSelection(hostId: string) {
    setSelectedLauncherIds(previous => (
      previous.includes(hostId) ? previous.filter(id => id !== hostId) : [...previous, hostId]
    ));
  }

  function toggleSelectAllLauncher() {
    const filteredIds = connectableLauncherHosts.map(item => item.id);
    if (filteredIds.length === 0) return;
    const allSelected = filteredIds.every(id => selectedLauncherSet.has(id));
    if (allSelected) {
      const removeSet = new Set(filteredIds);
      setSelectedLauncherIds(previous => previous.filter(id => !removeSet.has(id)));
    } else {
      setSelectedLauncherIds(previous => Array.from(new Set([...previous, ...filteredIds])));
    }
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!filesOpen) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = filesWidth;
    const containerWidth = workbenchRef.current?.clientWidth ?? 1200;
    const maxFilesWidth = Math.max(280, Math.min(640, Math.floor(containerWidth * 0.55)));

    function onMove(moveEvent: PointerEvent) {
      const delta = startX - moveEvent.clientX;
      setFilesWidth(Math.max(260, Math.min(maxFilesWidth, startWidth + delta)));
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const hasTabs = workspace.tabs.length > 0;
  const stageLayout: TerminalLayoutMode = hasTabs ? workspace.layout.layout : 'single';
  const splitMode = hasTabs && workspace.layout.layout !== 'single';
  const allFilteredSelected = connectableLauncherHosts.length > 0
    && connectableLauncherHosts.every(item => selectedLauncherSet.has(item.id));
  const batchOpenLabel = validSelectedIds.length >= 3
    ? `同时打开所选终端（${validSelectedIds.length} 台 · 四分屏）`
    : validSelectedIds.length === 2
      ? '同时打开所选终端（2 台 · 左右分屏）'
      : validSelectedIds.length === 1
        ? '同时打开所选终端（1 台）'
        : '同时打开所选终端';

  return <section className="rd-widgets rd-widgets--terminal" aria-label="独立终端工作台">
    <div ref={workbenchRef} className={`rd-tw-workbench${filesOpen ? '' : ' rd-tw-files-collapsed'}`}
      style={filesOpen ? { gridTemplateColumns: `minmax(0, 1fr) 8px ${filesWidth}px` } : { gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
      <div className="rd-tw-center">
        <header className="rd-tw-tabbar">
          <div className="rd-tw-brand">
            <SquareTerminal size={16} aria-hidden="true" />
            <h2>远程终端</h2>
          </div>

          <div className="rd-tw-tabs" role="tablist" aria-label="已打开的终端会话">
            {workspace.tabs.map(tab => {
              const tabHost = hostMap.get(tab.hostId);
              if (!tabHost) return null;
              const slotIdx = workspace.layout.slots.indexOf(tab.id);
              const isSelected = activeTab?.id === tab.id;
              const isInSplit = splitMode && slotIdx >= 0 && !isSelected;
              const title = getTabTitle(tab, tabHost);
              return <div key={tab.id}
                className={`rd-tw-tab${isSelected ? ' is-active' : ''}${isInSplit ? ' is-in-split' : ''}`}
                onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeTab(tab.id); } }}>
                <button type="button" role="tab" aria-selected={isSelected} className="rd-tw-tab-main"
                  title={`${title} (${remoteTarget(tabHost)})`} onClick={() => selectTab(tab)}>
                  <span className={`rd-tw-tab-dot is-${tab.status}`} aria-hidden="true" />
                  <span className="rd-tw-tab-title">{title}</span>
                  {splitMode && slotIdx >= 0 && (
                    <span className="rd-tw-tab-pane" aria-hidden="true">{slotIdx + 1}</span>
                  )}
                </button>
                <button type="button" className="rd-tw-tab-close" aria-label={`关闭终端 ${title}`} title="关闭标签"
                  onClick={() => closeTab(tab.id)}>
                  <X size={13} aria-hidden="true" />
                </button>
              </div>;
            })}
          </div>

          <div className="rd-tw-tabbar-actions">
            <div className="rd-tw-picker-anchor">
              <button
                ref={pickerButtonRef}
                type="button"
                className={`rd-tw-connect-btn${pickerOpen ? ' is-active' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={pickerOpen}
                onClick={() => {
                  setPickerOpen(prev => {
                    const next = !prev;
                    if (next) {
                      setPickerQuery('');
                      updatePickerPosition();
                    }
                    return next;
                  });
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>连接服务器</span>
              </button>
            </div>

            <button type="button" className="rd-tw-icon-btn" disabled={!newTabTarget}
              title={newTabTarget ? `为 ${hostDisplayName(newTabTarget)} 新开终端标签` : '请先选择可用服务器'}
              aria-label="新建终端标签"
              onClick={() => { if (newTabTarget) openTabForHost(newTabTarget, { forceNew: true, autoConnect: true }); }}>
              <Plus size={16} aria-hidden="true" />
            </button>

            <div className="rd-tw-layout-group" role="group" aria-label="分屏布局">
              {layoutChoices.map(({ mode, label }) => (
                <button
                  key={mode}
                  type="button"
                  className={`rd-tw-icon-btn${workspace.layout.layout === mode ? ' is-active' : ''}`}
                  aria-label={label}
                  aria-pressed={workspace.layout.layout === mode}
                  title={label}
                  disabled={!hasTabs}
                  onClick={() => handleLayoutChange(mode)}
                >
                  {layoutIcon(mode)}
                </button>
              ))}
            </div>

            {workspace.tabs.length >= 2 && (
              <button
                type="button"
                className="rd-tw-close-all-btn"
                aria-label="关闭所有终端"
                title="全部断开并关闭所有终端"
                onClick={closeAllTabs}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>全部关闭</span>
              </button>
            )}

            <button type="button" className={`rd-tw-icon-btn${filesOpen ? ' is-active' : ''}`}
              title={filesOpen ? '收起右侧文件列表' : '展开右侧文件列表'}
              aria-label={filesOpen ? '收起右侧文件列表' : '展开右侧文件列表'}
              aria-expanded={filesOpen}
              onClick={() => setFilesOpen(prev => !prev)}>
              <FolderOpen size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="rd-tw-stage" data-layout={stageLayout}>
          {workspace.tabs.map(tab => {
            const tabHost = hostMap.get(tab.hostId);
            if (!tabHost) return null;
            const slotIndex = workspace.layout.slots.indexOf(tab.id);
            const inStage = slotIndex >= 0;
            const focused = inStage && workspace.layout.focusedSlot === slotIndex;
            const paneVisible = visible && inStage;
            const title = getTabTitle(tab, tabHost);
            return (
              <TerminalSessionView
                key={tab.id}
                api={api}
                host={tabHost}
                title={title}
                paneVisible={paneVisible}
                inStage={inStage}
                focused={focused}
                splitMode={splitMode}
                slotIndex={slotIndex}
                gridArea={inStage ? `pane-${slotIndex}` : undefined}
                layoutKey={`${workspace.layout.layout}:${slotIndex}`}
                autoConnect={tab.autoConnect}
                activeSessionIdsRef={activeSessionIdsRef}
                tabOptions={tabOptions}
                currentTabId={tab.id}
                onFocusPane={() => handleFocusPane(tab, slotIndex)}
                onSwitchPaneTab={nextTabId => handleAssignSlot(slotIndex, nextTabId)}
                onMaximizePane={() => handleMaximizeSlot(slotIndex)}
                onClosePane={() => closeTab(tab.id)}
                onEditHost={onEditHost}
                onStatusChange={next => updateTabStatus(tab.id, next)}
                onRuntimeChange={handle => registerTabRuntime(tab.id, handle)}
              />
            );
          })}

          {splitMode && workspace.layout.slots.map((slotTabId, slotIndex) => {
            if (slotTabId !== null) return null;
            const isSlotFocused = workspace.layout.focusedSlot === slotIndex;
            return (
              <div
                key={`empty-slot-${slotIndex}`}
                className={`rd-tw-slot-empty${isSlotFocused ? ' is-focused' : ''}`}
                style={{ gridArea: `pane-${slotIndex}` }}
                data-slot-index={slotIndex}
                onMouseDown={() => handleFocusEmptySlot(slotIndex)}
              >
                <div className="rd-tw-slot-empty-head">
                  <span className="rd-tw-slot-empty-badge">窗格 {slotIndex + 1}</span>
                  <strong>空闲分屏窗格</strong>
                </div>
                <p className="rd-tw-slot-empty-hint">选择一台服务器直接在此窗格建立终端，或置入已有隐藏标签。</p>

                {hiddenTabs.length > 0 && (
                  <div className="rd-tw-slot-section">
                    <span className="rd-tw-slot-section-label">放入已有终端标签</span>
                    <div className="rd-tw-slot-chips">
                      {hiddenTabs.map(tab => {
                        const tabHost = hostMap.get(tab.hostId);
                        if (!tabHost) return null;
                        const label = getTabTitle(tab, tabHost);
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            className="rd-tw-slot-chip"
                            onClick={() => handleAssignSlot(slotIndex, tab.id)}
                          >
                            <span className={`rd-tw-tab-dot is-${tab.status}`} aria-hidden="true" />
                            <span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="rd-tw-slot-section">
                  <span className="rd-tw-slot-section-label">快速连接服务器</span>
                  {connectableHosts.length === 0 ? (
                    <span className="rd-tw-slot-none">暂无就绪服务器</span>
                  ) : (
                    <div className="rd-tw-slot-host-list">
                      {connectableHosts.map(item => (
                        <button
                          key={item.id}
                          type="button"
                          className="rd-tw-slot-host-btn"
                          onClick={() => openTabForHost(item, { forceNew: true, autoConnect: true, targetSlot: slotIndex })}
                        >
                          <Server size={13} aria-hidden="true" />
                          <span className="rd-tw-slot-host-name">{hostDisplayName(item)}</span>
                          <small>{hostEndpoint(item)}</small>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {!hasTabs && (
            <div className="rd-tw-launcher-wrap" style={{ gridArea: 'pane-0' }}>
              <div className="rd-tw-launcher">
                <header className="rd-tw-launcher-head">
                  <div className="rd-tw-launcher-copy">
                    <span className="rd-w-glyph" aria-hidden="true"><SquareTerminal size={20} /></span>
                    <div>
                      <h3>独立多服务器终端启动器</h3>
                      <p>可勾选多台不同服务器一键并排开启终端，也可单机即点即连；切换到其他工作台页面时会话持续保活。</p>
                    </div>
                  </div>
                  {onAddHost && (
                    <Button variant="quiet" onClick={onAddHost}>
                      <Plus size={15} aria-hidden="true" />添加主机
                    </Button>
                  )}
                </header>

                {allHosts.length === 0 ? (
                  <div className="rd-tw-launcher-empty">
                    <Empty
                      icon={<Server size={24} />}
                      title="尚未添加任何服务器"
                      description="添加主机并完成 SSH 指纹核对后，即可在此同时打开多台服务器的远程终端。"
                    />
                    {onAddHost && (
                      <Button variant="primary" onClick={onAddHost}>
                        <Plus size={15} aria-hidden="true" />添加主机
                      </Button>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="rd-tw-launcher-bar">
                      <label className="rd-tw-launcher-search">
                        <Search size={15} aria-hidden="true" />
                        <input
                          type="search"
                          aria-label="搜索终端服务器"
                          placeholder="搜索服务器名称、地址、用户名或分组…"
                          value={launcherQuery}
                          onChange={event => setLauncherQuery(event.currentTarget.value)}
                        />
                      </label>
                      <div className="rd-tw-launcher-batch">
                        {connectableLauncherHosts.length > 0 && (
                          <Button variant="quiet" onClick={toggleSelectAllLauncher}>
                            {allFilteredSelected ? '取消全选' : `全选就绪（${connectableLauncherHosts.length}）`}
                          </Button>
                        )}
                        <Button
                          variant="primary"
                          disabled={validSelectedIds.length === 0}
                          onClick={() => {
                            const selectedTargets = allHosts.filter(item => selectedLauncherSet.has(item.id));
                            openBatchHosts(selectedTargets);
                          }}
                        >
                          <Columns2 size={15} aria-hidden="true" />
                          {batchOpenLabel}
                        </Button>
                      </div>
                    </div>

                    {launcherHosts.length === 0 ? (
                      <div className="rd-tw-launcher-empty">
                        <Empty
                          icon={<Search size={22} />}
                          title="没有匹配的服务器"
                          description="尝试调整关键词或清除筛选条件。"
                        />
                        <Button variant="quiet" onClick={() => setLauncherQuery('')}>清除筛选</Button>
                      </div>
                    ) : (
                      <div className="rd-tw-launcher-grid">
                        {launcherHosts.map(item => {
                          const ready: boolean = canConnect(item);
                          const checked = selectedLauncherSet.has(item.id);
                          const restriction = hostRestrictionShort(item);
                          const label = hostDisplayName(item);
                          const platformMeta = [item.os, item.arch].filter(Boolean).join(' / ');
                          return (
                            <article
                              key={item.id}
                              className={`rd-tw-host-card${checked ? ' is-selected' : ''}${ready ? '' : ' is-unready'}`}
                            >
                              <div className="rd-tw-host-card-top">
                                <label className="rd-tw-host-check">
                                  <input
                                    type="checkbox"
                                    aria-label={`选择服务器 ${label}`}
                                    checked={checked}
                                    disabled={!ready}
                                    onChange={() => toggleLauncherSelection(item.id)}
                                  />
                                  <span className="rd-tw-host-title">
                                    <strong>{label}</strong>
                                    <small>{hostEndpoint(item)}</small>
                                  </span>
                                </label>
                                <span className={`rd-w-chip ${ready ? 'rd-w-chip--good' : 'rd-w-chip--warning'}`}>
                                  {ready ? '就绪' : restriction}
                                </span>
                              </div>
                              <div className="rd-tw-host-card-meta">
                                {item.group && <span className="rd-w-chip">{item.group}</span>}
                                {platformMeta && <span className="rd-w-chip">{platformMeta}</span>}
                              </div>
                              <div className="rd-tw-host-card-actions">
                                {ready ? (
                                  <Button
                                    variant="primary"
                                    aria-label={`连接 ${label} 终端`}
                                    onClick={() => openTabForHost(item, { forceNew: true, autoConnect: true })}
                                  >
                                    <PlugZap size={14} aria-hidden="true" />连接终端
                                  </Button>
                                ) : onEditHost ? (
                                  <Button
                                    variant="quiet"
                                    aria-label={`核对指纹 / 编辑主机 ${label}`}
                                    onClick={() => onEditHost(item)}
                                  >
                                    <ShieldAlert size={14} aria-hidden="true" />核对指纹 / 编辑主机
                                  </Button>
                                ) : (
                                  <span className="rd-w-subtle">{hostRestrictionDetail(item)}</span>
                                )}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="rd-tw-splitter" role="separator" aria-orientation="vertical" aria-label="调整终端与文件列表宽度"
        onPointerDown={startResize}>
        <button type="button" className="rd-tw-splitter-toggle"
          title={filesOpen ? '收起文件列表' : '展开文件列表'}
          aria-label={filesOpen ? '收起文件列表' : '展开文件列表'}
          onPointerDown={event => event.stopPropagation()}
          onClick={() => setFilesOpen(prev => !prev)}>
          {filesOpen ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronLeft size={14} aria-hidden="true" />}
        </button>
      </div>

      {filesOpen && <TerminalFilePanel api={api} host={activeHost} hosts={allHosts} clipboard={fileClipboard}
        onClipboardChange={setFileClipboard} onTerminalCd={changeActiveTerminalDirectory} />}
    </div>

    {pickerOpen && (
      <div
        ref={pickerPanelRef}
        className="rd-tw-picker"
        role="dialog"
        aria-label="选择要连接的服务器"
        style={pickerPos ? {
          left: `${pickerPos.left}px`,
          width: `${pickerPos.width}px`,
          maxHeight: `${pickerPos.maxHeight}px`,
          ...(pickerPos.top !== undefined ? { top: `${pickerPos.top}px` } : {}),
          ...(pickerPos.bottom !== undefined ? { bottom: `${pickerPos.bottom}px` } : {}),
        } : undefined}
      >
        <div className="rd-tw-picker-search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={pickerSearchRef}
            type="search"
            aria-label="筛选服务器"
            placeholder="搜索名称、地址、用户或分组…"
            value={pickerQuery}
            onChange={event => setPickerQuery(event.currentTarget.value)}
          />
        </div>
        <div className="rd-tw-picker-list">
          {pickerHosts.length === 0 ? (
            <div className="rd-tw-picker-empty">
              {allHosts.length === 0 ? '暂无已保存的服务器' : '没有匹配的服务器'}
            </div>
          ) : pickerHosts.map(item => {
            const ready: boolean = canConnect(item);
            const openCount = hostTabCounts.get(item.id) ?? 0;
            const restriction = hostRestrictionShort(item);
            const label = hostDisplayName(item);
            return (
              <div key={item.id} className={`rd-tw-picker-item${ready ? '' : ' is-unready'}`}>
                {ready ? (
                  <button
                    type="button"
                    className="rd-tw-picker-main"
                    onClick={() => {
                      setPickerOpen(false);
                      openTabForHost(item, { forceNew: true, autoConnect: true });
                    }}
                  >
                    <div className="rd-tw-picker-row-top">
                      <span className="rd-tw-picker-name">
                        <Server size={13} aria-hidden="true" />
                        <strong>{label}</strong>
                      </span>
                      <span className="rd-tw-picker-badges">
                        {item.group && <span className="rd-tw-mini-chip">{item.group}</span>}
                        {openCount > 0 && <span className="rd-tw-mini-chip is-accent">已开 {openCount}</span>}
                        <span className="rd-tw-mini-chip is-good">就绪</span>
                      </span>
                    </div>
                    <div className="rd-tw-picker-endpoint">{hostEndpoint(item)}</div>
                  </button>
                ) : (
                  <div className="rd-tw-picker-unready-row">
                    <div className="rd-tw-picker-unready-info">
                      <div className="rd-tw-picker-row-top">
                        <span className="rd-tw-picker-name">
                          <Server size={13} aria-hidden="true" />
                          <strong>{label}</strong>
                        </span>
                        <span className="rd-tw-picker-badges">
                          {item.group && <span className="rd-tw-mini-chip">{item.group}</span>}
                          <span className="rd-tw-mini-chip is-warn">{restriction}</span>
                        </span>
                      </div>
                      <div className="rd-tw-picker-endpoint">{hostEndpoint(item)}</div>
                    </div>
                    {onEditHost && (
                      <button
                        type="button"
                        className="rd-tw-picker-edit-btn"
                        onClick={() => {
                          setPickerOpen(false);
                          onEditHost(item);
                        }}
                      >
                        核对指纹 / 编辑主机
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {onAddHost && (
          <div className="rd-tw-picker-footer">
            <button type="button" className="rd-tw-picker-add-btn"
              onClick={() => { setPickerOpen(false); onAddHost(); }}>
              <Plus size={14} aria-hidden="true" />添加主机
            </button>
          </div>
        )}
      </div>
    )}
  </section>;
}
