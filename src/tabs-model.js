// Pure document-tab state model: zero DOM dependencies so it stays fast and unit-testable.
import { basename, dirname, samePath } from './paths.js';

let nextTabNumber = 1;

export function createTab(overrides = {}) {
  return {
    id: overrides.id ?? `tab-${nextTabNumber++}`,
    path: null,
    draftId: null,
    raw: '',
    content: '',
    saved: null,
    snapshot: null,
    hasDraftContent: false,
    mode: 'rich',
    split: false,
    automaticReader: false,
    position: null,
    allowRemoteImages: false,
    status: 'idle',
    statusDetail: '',
    conflictReason: null,
    pending: false,
    diskChanged: false,
    revision: 0,
    deletionGuard: null,
    ...overrides,
  };
}

/** A pristine untitled tab with no edits or errors can be replaced when opening a file. */
export function isReusableEmptyTab(tab) {
  if (!tab) return false;
  return (
    !tab.path &&
    !tab.draftId &&
    !tab.hasDraftContent &&
    !tab.pending &&
    !tab.deletionGuard &&
    tab.status !== 'saving' &&
    tab.status !== 'error' &&
    tab.status !== 'conflict' &&
    !tab.content.trim()
  );
}

export function tabNeedsAttention(tab) {
  if (!tab) return false;
  return (
    !!tab.pending ||
    !!tab.deletionGuard ||
    tab.status === 'error' ||
    tab.status === 'conflict' ||
    (!tab.path && !!tab.hasDraftContent)
  );
}

export function findTabByPath(tabs, path) {
  if (!path) return null;
  return tabs.find((tab) => tab.path && samePath(tab.path, path)) ?? null;
}

/** Inserts a new tab right after the currently active tab (or at the end). */
export function insertTab(tabs, activeId, newTab) {
  const index = tabs.findIndex((tab) => tab.id === activeId);
  const next = [...tabs];
  if (index < 0) next.push(newTab);
  else next.splice(index + 1, 0, newTab);
  return next;
}

/**
 * Removes `targetId`, chooses the next active tab (right neighbour first, else left), and records
 * file-backed closed tabs on `closedStack` for "reopen closed tab".
 */
export function closeTabState(tabs, activeId, targetId, closedStack = [], maxClosed = 10) {
  const index = tabs.findIndex((tab) => tab.id === targetId);
  if (index < 0) return { tabs, activeId, closed: null, closedStack };
  const closed = tabs[index];
  const nextTabs = [...tabs.slice(0, index), ...tabs.slice(index + 1)];
  let nextActiveId = activeId;
  if (activeId === targetId) {
    const fallback = nextTabs[index] ?? nextTabs[index - 1] ?? null;
    nextActiveId = fallback ? fallback.id : null;
  }
  let nextClosed = closedStack;
  if (closed.path) {
    const filtered = closedStack.filter((item) => !samePath(item.path, closed.path));
    nextClosed = [{ path: closed.path, mode: closed.split ? 'split' : closed.mode }, ...filtered].slice(0, maxClosed);
  }
  return { tabs: nextTabs, activeId: nextActiveId, closed, closedStack: nextClosed };
}

export function reorderTab(tabs, fromIndex, toIndex) {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= tabs.length ||
    toIndex >= tabs.length
  ) {
    return tabs;
  }
  const next = [...tabs];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function stepTab(tabs, activeId, delta) {
  if (tabs.length < 2) return activeId;
  const index = tabs.findIndex((tab) => tab.id === activeId);
  if (index < 0) return tabs[0].id;
  const nextIndex = (index + delta + tabs.length) % tabs.length;
  return tabs[nextIndex].id;
}

/** 1..8 selects tab by 1-based index; 9 jumps to the last tab (standard browser/editor rule). */
export function tabAtShortcut(tabs, digit) {
  if (!tabs.length || digit < 1 || digit > 9) return null;
  if (digit === 9) return tabs[tabs.length - 1];
  return tabs[digit - 1] ?? null;
}

/**
 * Computes display labels for all open tabs. When two or more open tabs share the same filename
 * from different directories, attaches the immediate parent directory name to disambiguate.
 */
export function tabDisplayLabels(tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    if (!tab.path) continue;
    const name = basename(tab.path);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const labels = new Map();
  for (const tab of tabs) {
    if (!tab.path) {
      labels.set(tab.id, { title: '未命名', dir: '', tooltip: '未命名' });
      continue;
    }
    const name = basename(tab.path);
    const parent = basename(dirname(tab.path));
    const dir = (counts.get(name) ?? 0) > 1 && parent ? parent : '';
    labels.set(tab.id, { title: name, dir, tooltip: tab.path });
  }
  return labels;
}
