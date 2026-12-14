import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bridge, Methods } from '@relaydock/protocol';
import { readClipboardText, writeClipboardText } from './clipboard';

function mockBridge(handlers: Partial<Record<keyof Methods, (params: unknown) => unknown>>): {
  api: Bridge;
  call: ReturnType<typeof vi.fn>;
} {
  const call = vi.fn(async (method: keyof Methods, params: unknown) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected method ${method}`);
    return handler(params);
  });
  return {
    api: { call: call as Bridge['call'], subscribe: () => () => undefined },
    call,
  };
}

describe('renderer clipboard helper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Reflect.deleteProperty(document, 'execCommand');
    document.body.innerHTML = '';
  });

  it('writeClipboardText prefers Electron clipboard.writeText IPC when available', async () => {
    const webWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: webWrite }, configurable: true });
    const { api, call } = mockBridge({ 'clipboard.writeText': () => ({ ok: true }) });

    await writeClipboardText(api, 'echo 你好\n');

    expect(call).toHaveBeenCalledWith('clipboard.writeText', { text: 'echo 你好\n' });
    expect(webWrite).not.toHaveBeenCalled();
  });

  it('writeClipboardText falls back to navigator.clipboard when IPC fails or is absent', async () => {
    const webWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: webWrite }, configurable: true });
    const { api } = mockBridge({ 'clipboard.writeText': () => { throw new Error('IPC unavailable'); } });

    await writeClipboardText(api, 'fallback-web');
    expect(webWrite).toHaveBeenCalledWith('fallback-web');

    await writeClipboardText(undefined, 'preview-web');
    expect(webWrite).toHaveBeenCalledWith('preview-web');
  });

  it('writeClipboardText falls back to offscreen textarea execCommand and restores focus and cleans DOM', async () => {
    const webWrite = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: webWrite }, configurable: true });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });

    const originalButton = document.createElement('button');
    document.body.appendChild(originalButton);
    originalButton.focus();
    expect(document.activeElement).toBe(originalButton);

    const { api } = mockBridge({ 'clipboard.writeText': () => ({ ok: false }) });
    await writeClipboardText(api, 'legacy-copy-text');

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelectorAll('textarea')).toHaveLength(0);
    expect(document.activeElement).toBe(originalButton);
  });

  it('writeClipboardText throws when all mechanisms fail', async () => {
    const webWrite = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: webWrite }, configurable: true });
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => false), configurable: true });
    const { api } = mockBridge({ 'clipboard.writeText': () => { throw new Error('denied'); } });

    await expect(writeClipboardText(api, 'fail-text')).rejects.toThrow('系统未允许写入剪贴板。');
  });

  it('readClipboardText prefers Electron clipboard.readText IPC and preserves empty string', async () => {
    const webRead = vi.fn().mockResolvedValue('should-not-read');
    Object.defineProperty(navigator, 'clipboard', { value: { readText: webRead }, configurable: true });
    const { api, call } = mockBridge({ 'clipboard.readText': () => ({ text: '' }) });

    const text = await readClipboardText(api);

    expect(call).toHaveBeenCalledWith('clipboard.readText', {});
    expect(text).toBe('');
    expect(webRead).not.toHaveBeenCalled();
  });

  it('readClipboardText falls back to navigator.clipboard.readText and throws when all fail', async () => {
    const webRead = vi.fn().mockResolvedValue('from-web-clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: { readText: webRead }, configurable: true });
    const { api } = mockBridge({ 'clipboard.readText': () => { throw new Error('IPC missing'); } });

    await expect(readClipboardText(api)).resolves.toBe('from-web-clipboard');

    webRead.mockRejectedValueOnce(new Error('denied'));
    await expect(readClipboardText(api)).rejects.toThrow('denied');

    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    await expect(readClipboardText(undefined)).rejects.toThrow('系统未允许主动读取剪贴板。');
  });
});
