export const DB_SHORTCUTS_STORAGE_KEY = 'relaydock.db.shortcuts.v1';

export type DbShortcutActionId =
  | 'new_query'
  | 'new_connection'
  | 'command_palette'
  | 'console'
  | 'global_search'
  | 'execute_sql'
  | 'save_query'
  | 'toggle_sidebar'
  | 'toggle_bottom_dock'
  | 'toggle_right_inspector'
  | 'lock_workspace';

export interface DbShortcutActionDef {
  id: DbShortcutActionId;
  category: string;
  label: string;
  description: string;
  defaultCombo: string;
}

export const DB_SHORTCUT_ACTIONS: readonly DbShortcutActionDef[] = [
  {
    id: 'new_query',
    category: '查询与连接',
    label: '新建 SQL 查询',
    description: '在当前连接新建 SQL 查询标签页',
    defaultCombo: 'Ctrl+N',
  },
  {
    id: 'new_connection',
    category: '查询与连接',
    label: '新建数据库连接',
    description: '打开新建数据库连接向导',
    defaultCombo: 'Ctrl+Shift+N',
  },
  {
    id: 'command_palette',
    category: '导航与搜索',
    label: '命令面板',
    description: '打开数据库快速命令面板',
    defaultCombo: 'Ctrl+K',
  },
  {
    id: 'console',
    category: '查询与连接',
    label: '命令行界面 (Console)',
    description: '打开交互式 SQL / MongoDB 终端',
    defaultCombo: 'F6',
  },
  {
    id: 'global_search',
    category: '导航与搜索',
    label: '全局对象与数据搜索',
    description: '跨连接检索表、列、数据与 Redis Key',
    defaultCombo: 'Ctrl+Shift+F',
  },
  {
    id: 'execute_sql',
    category: '编辑器与数据',
    label: '执行 SQL / 快捷运行',
    description: '在当前 SQL 编辑器运行全部或已选语句',
    defaultCombo: 'Ctrl+Enter',
  },
  {
    id: 'save_query',
    category: '编辑器与数据',
    label: '保存查询 / 提交修改',
    description: '保存当前 SQL 查询或提交数据网格暂存修改',
    defaultCombo: 'Ctrl+S',
  },
  {
    id: 'toggle_sidebar',
    category: '工作区布局',
    label: '切换左侧对象树',
    description: '展开或收起左侧连接与对象资源管理器',
    defaultCombo: 'Ctrl+B',
  },
  {
    id: 'toggle_bottom_dock',
    category: '工作区布局',
    label: '切换底部面板',
    description: '展开或收起底部消息、历史、任务与事务面板',
    defaultCombo: 'Ctrl+J',
  },
  {
    id: 'toggle_right_inspector',
    category: '工作区布局',
    label: '切换右侧信息面板',
    description: '展开或收起右侧对象属性与数据预览面板',
    defaultCombo: 'Ctrl+Shift+I',
  },
  {
    id: 'lock_workspace',
    category: '安全与保护',
    label: '立即锁屏',
    description: '立即锁定工作台并擦除内存临时会话凭据',
    defaultCombo: 'Ctrl+Shift+L',
  },
] as const;

export type DbShortcutBindings = Record<DbShortcutActionId, string>;

export interface ShortcutConflict {
  actionId: DbShortcutActionId;
  label: string;
  combo: string;
}

export type KeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
>;

const ACTION_DEF_MAP = new Map<DbShortcutActionId, DbShortcutActionDef>(
  DB_SHORTCUT_ACTIONS.map((item) => [item.id, item]),
);

const STANDALONE_MODIFIERS = new Set([
  'control',
  'ctrl',
  'shift',
  'alt',
  'meta',
  'os',
  'altgraph',
  'dead',
  'unidentified',
  '',
]);

const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/i;
const MAX_COMBO_LEN = 48;

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function normalizeKeyName(rawKey: string): string {
  const key = rawKey.trim();
  if (!key) return '';
  const lower = key.toLowerCase();
  if (STANDALONE_MODIFIERS.has(lower)) return '';
  if (rawKey === ' ' || lower === 'space' || lower === 'spacebar') return 'Space';
  if (lower === 'esc' || lower === 'escape') return 'Escape';
  if (lower === 'return' || lower === 'enter') return 'Enter';
  if (lower === 'tab') return 'Tab';
  if (lower === 'backspace') return 'Backspace';
  if (lower === 'del' || lower === 'delete') return 'Delete';
  if (lower === 'arrowup' || lower === 'up') return 'ArrowUp';
  if (lower === 'arrowdown' || lower === 'down') return 'ArrowDown';
  if (lower === 'arrowleft' || lower === 'left') return 'ArrowLeft';
  if (lower === 'arrowright' || lower === 'right') return 'ArrowRight';
  if (FUNCTION_KEY_RE.test(key)) return key.toUpperCase();
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return key;
  if (key.length <= 16) return key;
  return '';
}

export function normalizeKeyCombo(combo: string): string {
  if (typeof combo !== 'string') return '';
  const trimmed = combo.trim();
  if (!trimmed || trimmed.length > MAX_COMBO_LEN) return '';
  const tokens = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) return '';

  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let primaryKey = '';

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'command' || lower === 'meta') {
      hasCtrl = true;
    } else if (lower === 'alt' || lower === 'option') {
      hasAlt = true;
    } else if (lower === 'shift') {
      hasShift = true;
    } else {
      const normalized = normalizeKeyName(token);
      if (!normalized) return '';
      if (primaryKey) return '';
      primaryKey = normalized;
    }
  }

  if (!primaryKey) return '';
  const parts: string[] = [];
  if (hasCtrl) parts.push('Ctrl');
  if (hasAlt) parts.push('Alt');
  if (hasShift) parts.push('Shift');
  parts.push(primaryKey);
  return parts.join('+');
}

export function isValidShortcutCombo(combo: string): boolean {
  const normalized = normalizeKeyCombo(combo);
  if (!normalized) return false;
  const parts = normalized.split('+');
  const key = parts[parts.length - 1];
  if (!key || key === 'Escape') return false;
  if (FUNCTION_KEY_RE.test(key)) return true;
  return parts.includes('Ctrl') || parts.includes('Alt');
}

export function formatKeyCombo(e: KeyEventLike): string {
  const primaryKey = normalizeKeyName(e.key);
  if (!primaryKey) return '';
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(primaryKey);
  return parts.join('+');
}

export function matchesShortcut(e: KeyEventLike, combo: string): boolean {
  const normalized = normalizeKeyCombo(combo);
  if (!normalized) return false;
  const pressed = formatKeyCombo(e);
  return pressed.length > 0 && pressed === normalized;
}

export function getDefaultShortcuts(): DbShortcutBindings {
  const result = {} as DbShortcutBindings;
  for (const action of DB_SHORTCUT_ACTIONS) {
    result[action.id] = action.defaultCombo;
  }
  return result;
}

export function loadShortcuts(): DbShortcutBindings {
  const defaults = getDefaultShortcuts();
  const storage = getStorage();
  if (!storage) return defaults;
  try {
    const raw = storage.getItem(DB_SHORTCUTS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    const rec = parsed as Record<string, unknown>;
    const source: Record<string, unknown> =
      rec.version === 1 && rec.bindings && typeof rec.bindings === 'object' && !Array.isArray(rec.bindings)
        ? (rec.bindings as Record<string, unknown>)
        : rec;

    const merged: DbShortcutBindings = { ...defaults };
    for (const action of DB_SHORTCUT_ACTIONS) {
      const candidate = source[action.id];
      if (typeof candidate !== 'string') continue;
      const normalized = normalizeKeyCombo(candidate);
      if (normalized && isValidShortcutCombo(normalized)) {
        merged[action.id] = normalized;
      }
    }
    return merged;
  } catch {
    return defaults;
  }
}

export function saveShortcuts(bindings: Partial<DbShortcutBindings>): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    const defaults = getDefaultShortcuts();
    const clean = {} as DbShortcutBindings;
    for (const action of DB_SHORTCUT_ACTIONS) {
      const candidate = bindings[action.id];
      const normalized = typeof candidate === 'string' ? normalizeKeyCombo(candidate) : '';
      clean[action.id] = normalized && isValidShortcutCombo(normalized) ? normalized : defaults[action.id];
    }
    storage.setItem(
      DB_SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ version: 1, bindings: clean }),
    );
    return true;
  } catch {
    return false;
  }
}

export function resetShortcuts(actionId?: DbShortcutActionId): DbShortcutBindings {
  const defaults = getDefaultShortcuts();
  if (actionId) {
    const current = loadShortcuts();
    const def = ACTION_DEF_MAP.get(actionId);
    if (def) {
      current[actionId] = def.defaultCombo;
    }
    saveShortcuts(current);
    return current;
  }
  saveShortcuts(defaults);
  return defaults;
}

export function findShortcutConflicts(
  bindings: DbShortcutBindings,
  targetActionId?: DbShortcutActionId,
  candidateCombo?: string,
): ShortcutConflict[] {
  if (targetActionId && candidateCombo !== undefined) {
    const normalized = normalizeKeyCombo(candidateCombo);
    if (!normalized) return [];
    const conflicts: ShortcutConflict[] = [];
    for (const action of DB_SHORTCUT_ACTIONS) {
      if (action.id === targetActionId) continue;
      if (normalizeKeyCombo(bindings[action.id]) === normalized) {
        conflicts.push({
          actionId: action.id,
          label: action.label,
          combo: normalized,
        });
      }
    }
    return conflicts;
  }

  const byCombo = new Map<string, DbShortcutActionDef[]>();
  for (const action of DB_SHORTCUT_ACTIONS) {
    const normalized = normalizeKeyCombo(bindings[action.id]);
    if (!normalized) continue;
    const bucket = byCombo.get(normalized);
    if (bucket) bucket.push(action);
    else byCombo.set(normalized, [action]);
  }

  const conflicts: ShortcutConflict[] = [];
  for (const [combo, list] of byCombo.entries()) {
    if (list.length < 2) continue;
    for (const action of list) {
      conflicts.push({
        actionId: action.id,
        label: action.label,
        combo,
      });
    }
  }
  return conflicts;
}

export function getShortcutConflictMap(
  bindings: DbShortcutBindings,
): Partial<Record<DbShortcutActionId, ShortcutConflict[]>> {
  const map: Partial<Record<DbShortcutActionId, ShortcutConflict[]>> = {};
  for (const action of DB_SHORTCUT_ACTIONS) {
    const others = findShortcutConflicts(bindings, action.id, bindings[action.id]);
    if (others.length > 0) {
      map[action.id] = others;
    }
  }
  return map;
}
