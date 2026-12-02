import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseReleaseNotes } from '../src/update.js';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

// 1. Release note parsing strips duplicate version prefixes and splits bullet items cleanly.
assert.deepEqual(parseReleaseNotes('4.2.1：启动秒弹居中更新弹窗。'), {
  summary: '启动秒弹居中更新弹窗。',
  items: [],
});
assert.deepEqual(parseReleaseNotes('v4.2.1: 一句话摘要\r\n- 第一项改进\r\n* 第二项修复\r\n• 第三项优化'), {
  summary: '一句话摘要',
  items: ['第一项改进', '第二项修复', '第三项优化'],
});
assert.deepEqual(parseReleaseNotes(''), { summary: '', items: [] });
assert.deepEqual(parseReleaseNotes(null), { summary: '', items: [] });

// 2. Launch update check runs immediately without the old 5-second delay.
const mainJs = read('src/main.js');
assert.doesNotMatch(mainJs, /setTimeout\(\s*\(\)\s*=>\s*updater\.check\(true\),\s*5000\s*\)/);
assert.match(mainJs, /updater\.recheck\(\)/);

// 3. Updater uses centered modal + listens to background `update-available` event.
const updateJs = read('src/update.js');
assert.match(updateJs, /api\.on\('update-available'/);
assert.match(updateJs, /update-overlay/);
assert.match(updateJs, /update-modal/);

console.log('update ok');
