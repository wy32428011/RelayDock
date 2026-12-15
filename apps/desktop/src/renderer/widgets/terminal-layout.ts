export type TerminalLayoutMode = 'single' | 'split-h' | 'split-v' | 'grid';

export interface TerminalLayoutState {
  layout: TerminalLayoutMode;
  slots: Array<string | null>;
  focusedSlot: number;
}

export interface LayoutTabRef {
  id: string;
  hostId: string;
}

export function layoutSlotCount(layout: TerminalLayoutMode): number {
  switch (layout) {
    case 'single':
      return 1;
    case 'split-h':
    case 'split-v':
      return 2;
    case 'grid':
      return 4;
  }
}

export function createLayoutState(
  initialTabId?: string,
  layout: TerminalLayoutMode = 'single',
): TerminalLayoutState {
  const cap = layoutSlotCount(layout);
  const slots: Array<string | null> = Array.from({ length: cap }, () => null);
  if (initialTabId) slots[0] = initialTabId;
  return { layout, slots, focusedSlot: 0 };
}

export function getFocusedTabId(state: TerminalLayoutState): string | undefined {
  const direct = state.slots[state.focusedSlot];
  if (direct) return direct;
  return state.slots.find((id): id is string => id !== null) ?? undefined;
}

function clampFocusedSlot(slots: readonly (string | null)[], preferred: number): number {
  const max = Math.max(0, slots.length - 1);
  const clamped = Math.max(0, Math.min(preferred, max));
  if (slots[clamped] !== null) return clamped;
  const firstOccupied = slots.findIndex((id) => id !== null);
  return firstOccupied >= 0 ? firstOccupied : clamped;
}

function fillEmptySlots(
  slots: Array<string | null>,
  tabs: readonly LayoutTabRef[],
  preferredTabId?: string,
): Array<string | null> {
  const tabById = new Map<string, LayoutTabRef>();
  for (const tab of tabs) tabById.set(tab.id, tab);

  const usedTabIds = new Set<string>();
  const usedHostIds = new Set<string>();
  for (const id of slots) {
    if (!id) continue;
    usedTabIds.add(id);
    const ref = tabById.get(id);
    if (ref) usedHostIds.add(ref.hostId);
  }

  const remaining = tabs.filter((tab) => !usedTabIds.has(tab.id));
  if (remaining.length === 0) return slots;

  const next = [...slots];
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== null || remaining.length === 0) continue;
    // Prioritize tabs belonging to servers not yet visible on screen.
    let pickIdx = -1;
    if (preferredTabId) {
      const prefIdx = remaining.findIndex((tab) => tab.id === preferredTabId);
      if (prefIdx >= 0 && !usedHostIds.has(remaining[prefIdx]!.hostId)) {
        pickIdx = prefIdx;
      }
    }
    if (pickIdx < 0) {
      pickIdx = remaining.findIndex((tab) => !usedHostIds.has(tab.hostId));
    }
    if (pickIdx < 0 && preferredTabId) {
      pickIdx = remaining.findIndex((tab) => tab.id === preferredTabId);
    }
    if (pickIdx < 0) {
      pickIdx = 0;
    }
    const [picked] = remaining.splice(pickIdx, 1);
    if (!picked) break;
    next[i] = picked.id;
    usedTabIds.add(picked.id);
    usedHostIds.add(picked.hostId);
  }
  return next;
}

export function setLayoutMode(
  state: TerminalLayoutState,
  nextLayout: TerminalLayoutMode,
  tabs: readonly LayoutTabRef[],
): TerminalLayoutState {
  const cap = layoutSlotCount(nextLayout);
  const validIds = new Set(tabs.map((tab) => tab.id));
  const rawFocused = getFocusedTabId(state);
  const focusedTabId = rawFocused && validIds.has(rawFocused) ? rawFocused : (tabs[tabs.length - 1]?.id ?? null);

  if (nextLayout === 'single') {
    return {
      layout: 'single',
      slots: [focusedTabId],
      focusedSlot: 0,
    };
  }

  const nextSlots: Array<string | null> = Array.from({ length: cap }, () => null);
  const seen = new Set<string>();
  for (let i = 0; i < Math.min(cap, state.slots.length); i++) {
    const id = state.slots[i];
    if (id && validIds.has(id) && !seen.has(id)) {
      nextSlots[i] = id;
      seen.add(id);
    }
  }

  let nextFocused = Math.max(0, Math.min(state.focusedSlot, cap - 1));
  if (focusedTabId) {
    const existingIdx = nextSlots.indexOf(focusedTabId);
    if (existingIdx >= 0) {
      nextFocused = existingIdx;
    } else {
      const emptyIdx = nextSlots.indexOf(null);
      const targetIdx = emptyIdx >= 0 ? emptyIdx : cap - 1;
      nextSlots[targetIdx] = focusedTabId;
      nextFocused = targetIdx;
    }
  }

  const filled = fillEmptySlots(nextSlots, tabs);
  return {
    layout: nextLayout,
    slots: filled,
    focusedSlot: clampFocusedSlot(filled, nextFocused),
  };
}

export function assignTabToSlot(
  state: TerminalLayoutState,
  slotIndex: number,
  tabId: string,
): TerminalLayoutState {
  if (slotIndex < 0 || slotIndex >= state.slots.length) return state;
  if (state.slots[slotIndex] === tabId) {
    return state.focusedSlot === slotIndex ? state : { ...state, focusedSlot: slotIndex };
  }
  const slots = [...state.slots];
  const existingIdx = slots.indexOf(tabId);
  if (existingIdx >= 0) {
    const displaced = slots[slotIndex] ?? null;
    slots[slotIndex] = tabId;
    slots[existingIdx] = displaced;
  } else {
    slots[slotIndex] = tabId;
  }
  return {
    layout: state.layout,
    slots,
    focusedSlot: slotIndex,
  };
}

export function placeTabInLayout(
  state: TerminalLayoutState,
  tabId: string,
  options?: { targetSlot?: number; preferEmptySlot?: boolean },
): TerminalLayoutState {
  if (options?.targetSlot !== undefined) {
    return assignTabToSlot(state, options.targetSlot, tabId);
  }
  const existingIdx = state.slots.indexOf(tabId);
  if (existingIdx >= 0) {
    return state.focusedSlot === existingIdx ? state : { ...state, focusedSlot: existingIdx };
  }
  const preferEmpty = options?.preferEmptySlot ?? true;
  if (state.slots[state.focusedSlot] === null) {
    return assignTabToSlot(state, state.focusedSlot, tabId);
  }
  if (preferEmpty) {
    const emptyIdx = state.slots.indexOf(null);
    if (emptyIdx >= 0) {
      return assignTabToSlot(state, emptyIdx, tabId);
    }
  }
  const targetSlot = Math.max(0, Math.min(state.focusedSlot, state.slots.length - 1));
  return assignTabToSlot(state, targetSlot, tabId);
}

export function openBatchTabsInLayout(
  state: TerminalLayoutState,
  newTabIds: readonly string[],
  tabs: readonly LayoutTabRef[],
): TerminalLayoutState {
  const uniqueNew = Array.from(new Set(newTabIds));
  if (uniqueNew.length === 0) return state;
  if (uniqueNew.length === 1) {
    return placeTabInLayout(state, uniqueNew[0]!, { preferEmptySlot: true });
  }
  const targetLayout: TerminalLayoutMode = uniqueNew.length >= 3 ? 'grid' : 'split-h';
  const cap = layoutSlotCount(targetLayout);
  const slots: Array<string | null> = Array.from({ length: cap }, (_, i) => uniqueNew[i] ?? null);
  const filled = fillEmptySlots(slots, tabs);
  return {
    layout: targetLayout,
    slots: filled,
    focusedSlot: 0,
  };
}

export function focusSlot(state: TerminalLayoutState, slotIndex: number): TerminalLayoutState {
  if (slotIndex < 0 || slotIndex >= state.slots.length || state.focusedSlot === slotIndex) {
    return state;
  }
  return { ...state, focusedSlot: slotIndex };
}

export function maximizeSlot(state: TerminalLayoutState, slotIndex: number): TerminalLayoutState {
  const chosen =
    (slotIndex >= 0 && slotIndex < state.slots.length ? state.slots[slotIndex] : null) ??
    getFocusedTabId(state) ??
    null;
  return {
    layout: 'single',
    slots: [chosen],
    focusedSlot: 0,
  };
}

export function removeTabsFromLayout(
  state: TerminalLayoutState,
  removedTabIds: readonly string[],
  remainingTabs: readonly LayoutTabRef[],
  preferredFallbackId?: string,
): TerminalLayoutState {
  if (remainingTabs.length === 0) {
    return createLayoutState();
  }
  const removedSet = new Set(removedTabIds);
  const remainingSet = new Set(remainingTabs.map((tab) => tab.id));
  const seen = new Set<string>();
  const cleaned: Array<string | null> = state.slots.map((id) => {
    if (!id || removedSet.has(id) || !remainingSet.has(id) || seen.has(id)) return null;
    seen.add(id);
    return id;
  });

  const filled = fillEmptySlots(cleaned, remainingTabs, preferredFallbackId);
  const focusedSlot = clampFocusedSlot(filled, state.focusedSlot);
  return {
    layout: state.layout,
    slots: filled,
    focusedSlot,
  };
}

export function reconcileLayout(
  state: TerminalLayoutState,
  tabs: readonly LayoutTabRef[],
): TerminalLayoutState {
  return removeTabsFromLayout(state, [], tabs);
}
