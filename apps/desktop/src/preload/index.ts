import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { Bridge, CoreEvent, Fault, Methods, Result } from '@relaydock/protocol';
import { CALL_CHANNEL, EVENT_CHANNEL, allowedEventTopics, allowedMethods } from './channels';

const allowed = new Set<string>(allowedMethods);
const allowedTopics = new Set<string>(allowedEventTopics);
const MAX_BUFFERED_DETACHED_INIT = 4;

type EventListener = (event: CoreEvent) => void;

const subscribers = new Set<EventListener>();
const bufferedDetachedInit: CoreEvent[] = [];
let flushScheduled = false;
let hasHadSubscriber = false;

function dispatchToSubscribers(data: CoreEvent): void {
  for (const notify of Array.from(subscribers)) {
    notify(data);
  }
}

function flushBufferedDetachedInit(): void {
  flushScheduled = false;
  if (subscribers.size === 0 || bufferedDetachedInit.length === 0) return;
  const pending = bufferedDetachedInit.splice(0, bufferedDetachedInit.length);
  for (const event of pending) {
    dispatchToSubscribers(event);
  }
}

function scheduleDetachedInitFlush(): void {
  if (flushScheduled || bufferedDetachedInit.length === 0) return;
  flushScheduled = true;
  queueMicrotask(flushBufferedDetachedInit);
}

function onIpcEvent(_event: IpcRendererEvent, data: CoreEvent): void {
  if (!data || typeof data !== 'object' || typeof data.topic !== 'string' || !allowedTopics.has(data.topic)) {
    return;
  }
  if (data.topic === 'window.detachedInit' && (!hasHadSubscriber || flushScheduled)) {
    if (bufferedDetachedInit.length >= MAX_BUFFERED_DETACHED_INIT) {
      bufferedDetachedInit.shift();
    }
    bufferedDetachedInit.push(data);
    if (subscribers.size > 0) scheduleDetachedInitFlush();
    return;
  }
  dispatchToSubscribers(data);
}

const bridge: Bridge = {
  async call<K extends keyof Methods>(method: K, params: Methods[K][0]): Promise<Methods[K][1]> {
    if (typeof method !== 'string' || !allowed.has(method)) {
      throw { code: 'UNKNOWN_METHOD', message: '不支持此操作。', retryable: false } satisfies Fault;
    }
    let reply: Result;
    try {
      reply = await ipcRenderer.invoke(CALL_CHANNEL, method, params) as Result;
    } catch {
      // A native IPC failure can include internal stack frames and file names.
      throw { code: 'BRIDGE_UNAVAILABLE', message: '桌面连接已断开，请重新打开应用。', retryable: false } satisfies Fault;
    }
    // A plain Fault preserves its fields when crossing contextBridge, unlike Error.
    if (!reply.ok) throw reply.error;
    return reply.result as Methods[K][1];
  },
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('需要传入事件监听函数。');
    const notify: EventListener = (data) => {
      try {
        listener(data);
      } catch {
        // Do not let one renderer subscriber disrupt delivery to the others.
      }
    };
    subscribers.add(notify);
    hasHadSubscriber = true;
    scheduleDetachedInitFlush();
    return () => {
      subscribers.delete(notify);
    };
  },
};

if (process.isMainFrame) {
  ipcRenderer.on(EVENT_CHANNEL, onIpcEvent);
  contextBridge.exposeInMainWorld('relayDock', bridge);
}
