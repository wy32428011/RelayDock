import type { Bridge } from '@relaydock/protocol';

function execCommandCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') {
    return false;
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = typeof window !== 'undefined' ? window.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        try { selection.addRange(range); } catch { /* Ignore ranges detached during fallback copy. */ }
      }
    }
    if (active && active.isConnected) {
      try { active.focus({ preventScroll: true }); } catch { /* Ignore unfocusable previous element. */ }
    }
  }
}

export async function writeClipboardText(api: Bridge | undefined, text: string): Promise<void> {
  if (api) {
    try {
      const result = await api.call('clipboard.writeText', { text });
      if (result?.ok) return;
    } catch {
      // Fall back to Web Clipboard API / execCommand in browser preview or partial test mocks.
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to execCommand when Web Clipboard permission or origin checks fail.
    }
  }
  if (execCommandCopy(text)) return;
  throw new Error('系统未允许写入剪贴板。');
}

export async function readClipboardText(api: Bridge | undefined): Promise<string> {
  if (api) {
    try {
      const result = await api.call('clipboard.readText', {});
      if (result && typeof result.text === 'string') return result.text;
    } catch {
      // Fall back to Web Clipboard API in browser preview or partial test mocks.
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function') {
    const text = await navigator.clipboard.readText();
    if (typeof text === 'string') return text;
  }
  throw new Error('系统未允许主动读取剪贴板。');
}
