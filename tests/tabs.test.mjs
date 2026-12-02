import assert from 'node:assert/strict';
import {
  closeTabState,
  createTab,
  findTabByPath,
  insertTab,
  isReusableEmptyTab,
  reorderTab,
  stepTab,
  tabAtShortcut,
  tabDisplayLabels,
  tabNeedsAttention,
} from '../src/tabs-model.js';

// Reusable empty tab detection
const blank = createTab({ id: 't1' });
assert.equal(isReusableEmptyTab(blank), true);
assert.equal(isReusableEmptyTab(createTab({ id: 't2', path: '/a.md' })), false);
assert.equal(isReusableEmptyTab(createTab({ id: 't3', hasDraftContent: true })), false);
assert.equal(isReusableEmptyTab(createTab({ id: 't4', content: 'hello' })), false);
assert.equal(isReusableEmptyTab(createTab({ id: 't5', pending: true })), false);
assert.equal(tabNeedsAttention(blank), false);
assert.equal(tabNeedsAttention(createTab({ id: 't6', hasDraftContent: true })), true);
assert.equal(tabNeedsAttention(createTab({ id: 't7', path: '/a.md', status: 'conflict' })), true);

// Insertion right after active tab
const a = createTab({ id: 'a', path: '/work/a.md' });
const b = createTab({ id: 'b', path: '/work/b.md' });
const c = createTab({ id: 'c', path: '/work/c.md' });
let tabs = insertTab([a, c], 'a', b);
assert.deepEqual(tabs.map((t) => t.id), ['a', 'b', 'c']);

// Cross-platform path deduplication
const winTab = createTab({ id: 'w', path: 'C:\\Docs\\Note.md' });
const linuxUpper = createTab({ id: 'lu', path: '/home/u/Docs/note.md' });
const linuxLower = createTab({ id: 'll', path: '/home/u/docs/note.md' });
assert.equal(findTabByPath([winTab], 'c:/docs/note.md')?.id, 'w');
assert.equal(findTabByPath([linuxUpper, linuxLower], '/home/u/docs/note.md')?.id, 'll');
assert.equal(findTabByPath([linuxUpper], '/home/u/docs/note.md'), null);

// Closing picks right neighbour, or left when closing the rightmost tab, and tracks closedStack
let closedStack = [];
let res = closeTabState(tabs, 'b', 'b', closedStack);
assert.deepEqual(res.tabs.map((t) => t.id), ['a', 'c']);
assert.equal(res.activeId, 'c');
assert.deepEqual(res.closedStack.map((item) => item.path), ['/work/b.md']);
closedStack = res.closedStack;

res = closeTabState(res.tabs, 'c', 'c', closedStack);
assert.deepEqual(res.tabs.map((t) => t.id), ['a']);
assert.equal(res.activeId, 'a');
assert.deepEqual(res.closedStack.map((item) => item.path), ['/work/c.md', '/work/b.md']);

// Closing an untitled tab does not pollute closedStack
const untitledRes = closeTabState([a, blank], 't1', 't1', res.closedStack);
assert.equal(untitledRes.closedStack.length, 2);

// Reorder, cycling, and 1..9 shortcut selection
const reordered = reorderTab([a, b, c], 2, 0);
assert.deepEqual(reordered.map((t) => t.id), ['c', 'a', 'b']);
assert.equal(stepTab(reordered, 'c', 1), 'a');
assert.equal(stepTab(reordered, 'c', -1), 'b');
assert.equal(tabAtShortcut(reordered, 1)?.id, 'c');
assert.equal(tabAtShortcut(reordered, 2)?.id, 'a');
assert.equal(tabAtShortcut(reordered, 8), null);
assert.equal(tabAtShortcut(reordered, 9)?.id, 'b');

// Duplicate filename disambiguation
const dup1 = createTab({ id: 'd1', path: '/repo/docs/README.md' });
const dup2 = createTab({ id: 'd2', path: '/repo/api/README.md' });
const unique = createTab({ id: 'u1', path: '/repo/guide.md' });
const labels = tabDisplayLabels([dup1, dup2, unique, blank]);
assert.deepEqual(labels.get('d1'), { title: 'README.md', dir: 'docs', tooltip: '/repo/docs/README.md' });
assert.deepEqual(labels.get('d2'), { title: 'README.md', dir: 'api', tooltip: '/repo/api/README.md' });
assert.deepEqual(labels.get('u1'), { title: 'guide.md', dir: '', tooltip: '/repo/guide.md' });
assert.deepEqual(labels.get('t1'), { title: '未命名', dir: '', tooltip: '未命名' });

console.log('tabs ok');
