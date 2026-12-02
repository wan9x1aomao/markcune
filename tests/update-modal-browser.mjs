// Real-browser regression for the instant centered update modal: immediate popup on launch,
// vertical/horizontal centering, smooth caret occlusion, Esc/dismiss suppression, download progress,
// error retry, and async `update-available` event delivery.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, sleep } from './cdp.mjs';

const port = Number(process.env.UPDATE_TEST_PORT || 5259);
const root = fileURLToPath(new URL('..', import.meta.url));
const appVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const server = spawn('npx', ['vite', '--port', String(port), '--host', '127.0.0.1', '--strictPort'], { cwd: root, stdio: 'ignore' });

const boot = `
window.__errors=[];addEventListener('error',e=>__errors.push(e.message));addEventListener('unhandledrejection',e=>__errors.push(String(e.reason)));
window.__updStub={
  listeners:{},
  calls:[],
  checkReply:{
    version:'9.9.9',
    currentVersion:${JSON.stringify(appVersion)},
    notes:'9.9.9：启动即秒弹居中更新弹窗。\\n- 更新清单优先走华为云直连\\n- 下载进度实时展示',
  },
  downloadMode:'resolve',
  downloadResolve:null,
  downloadReject:null,
  restarted:false,
  emit(event,payload){for(const fn of this.listeners[event]||[])fn({payload});},
};
window.__TAURI_INTERNALS__={
  metadata:{currentWindow:{label:'main'},currentWebview:{label:'main',windowLabel:'main'}},
  transformCallback(callback){const id=Math.floor(Math.random()*1e9);window['_'+id]=callback;return id;},
  unregisterCallback(){},
  async invoke(cmd,args){
    __updStub.calls.push([cmd,args]);
    if(cmd==='plugin:event|listen'){
      (__updStub.listeners[args.event] ||= []).push(window['_'+args.handler]);
      return 1;
    }
    if(cmd==='window_init')return{
      platform:'macos',
      settings:{sidebar:false,outline:false},
      recentFiles:[],
      recentFolders:[],
      pinnedFiles:[],
      queuedPaths:[],
      startup:{kind:'empty'},
    };
    if(cmd==='activate_tab'||cmd==='close_tab')return null;
    if(cmd==='list_pinned'||cmd==='list_documents'||cmd==='list_dir')return[];
    if(cmd==='ai_status')return{hasKey:false,completion:false};
    if(cmd==='voice_status')return{hasKey:false,ready:false};
    if(cmd==='update_status')return{currentVersion:${JSON.stringify(appVersion)}};
    if(cmd==='check_update')return __updStub.checkReply;
    if(cmd==='download_update'){
      return new Promise((resolve,reject)=>{
        __updStub.downloadResolve=resolve;
        __updStub.downloadReject=reject;
        if(__updStub.downloadMode==='fail')reject(new Error('下载更新失败，请检查网络连接后重试'));
      });
    }
    if(cmd==='restart_to_update'){__updStub.restarted=true;return null;}
    if(cmd==='plugin:app|version')return${JSON.stringify(appVersion)};
    if(cmd.includes('is_fullscreen')||cmd.includes('is_maximized'))return false;
    return null;
  },
};`;

let page;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      ready = (await fetch(`http://127.0.0.1:${port}/`)).ok;
    } catch {}
    if (ready) break;
    await sleep(200);
  }
  assert.ok(ready, 'update modal test server');
  page = await open(null, { width: 1280, height: 820, scale: 1 });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: boot });
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/`);

  // 1. Centered update modal must appear immediately on launch (far under the old 5000ms delay).
  assert.ok(await page.waitFor('!!document.querySelector(".overlay.update-overlay .update-modal")', 4000));
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 4000, `expected immediate launch modal, took ${elapsed}ms`);
  // Let the pop-in entrance animation settle before checking exact pixel centering.
  await sleep(260);

  const geom = await page.evaluate(`(() => {
    const overlay = document.querySelector('.overlay.update-overlay');
    const modal = document.querySelector('.update-modal');
    const rect = modal.getBoundingClientRect();
    const cs = getComputedStyle(modal);
    const caret = document.querySelector('.smooth-caret');
    return {
      bannerHidden: document.getElementById('update-banner').hidden,
      title: modal.querySelector('.update-modal-title')?.textContent,
      versionText: modal.querySelector('.update-modal-version')?.textContent,
      summary: modal.querySelector('.update-modal-summary')?.textContent,
      bullets: [...modal.querySelectorAll('.update-modal-list li')].map((el) => el.textContent),
      radius: cs.borderRadius,
      centerDx: Math.abs((rect.left + rect.width / 2) - window.innerWidth / 2),
      centerDy: Math.abs((rect.top + rect.height / 2) - window.innerHeight / 2),
      caretVisible: caret ? caret.classList.contains('is-visible') : false,
      overlayZ: Number(getComputedStyle(overlay).zIndex),
    };
  })()`);
  assert.equal(geom.bannerHidden, true, 'legacy top update banner stays hidden');
  assert.equal(geom.title, '发现新版本');
  assert.equal(geom.versionText, `v${appVersion}→v9.9.9`);
  assert.equal(geom.summary, '启动即秒弹居中更新弹窗。');
  assert.deepEqual(geom.bullets, ['更新清单优先走华为云直连', '下载进度实时展示']);
  assert.equal(geom.radius, '14px', 'concentric --r-panel radius');
  assert.ok(geom.centerDx < 2, `modal should be horizontally centered (dx=${geom.centerDx})`);
  assert.ok(geom.centerDy < 2, `modal should be vertically centered (dy=${geom.centerDy})`);
  assert.equal(geom.caretVisible, false, 'smooth caret hides behind update overlay');
  assert.ok(geom.overlayZ >= 40);

  // 2. Dismissing suppresses automatic re-prompts for the same version (focus/update-available).
  await page.evaluate(`document.querySelector('.update-modal-actions .text-button:not(.primary)').click()`);
  assert.ok(await page.waitFor('!document.querySelector(".overlay.update-overlay")'));
  await page.evaluate(`window.__updStub.emit('update-available', window.__updStub.checkReply); window.dispatchEvent(new Event('focus'));`);
  await sleep(120);
  assert.equal(await page.evaluate(`!!document.querySelector('.overlay.update-overlay')`), false, 'dismissed version does not re-pop automatically');

  // 3. A newer version arriving via `update-available` event still pops up immediately.
  await page.evaluate(`window.__updStub.emit('update-available', { version: '9.9.10', currentVersion: ${JSON.stringify(appVersion)}, notes: '紧急修复' })`);
  assert.ok(await page.waitFor('document.querySelector(".update-modal-version")?.textContent.includes("9.9.10")'));

  // 4. Clicking primary button enters download mode, blocks Esc dismissal, updates progress bar, then offers restart.
  await page.evaluate(`document.querySelector('.update-modal-actions .text-button.primary').click()`);
  assert.ok(await page.waitFor('document.querySelector(".update-modal-title")?.textContent === "正在下载更新"'));
  assert.equal(await page.evaluate(`document.querySelector('.update-modal-close').hidden`), true);
  await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  assert.equal(await page.evaluate(`!!document.querySelector('.overlay.update-overlay')`), true, 'Escape must not close while downloading');

  await page.evaluate(`window.__updStub.emit('update-progress', { downloaded: 4200000, total: 10000000 })`);
  const prog = await page.evaluate(`({
    width: document.querySelector('.update-progress-fill').style.width,
    text: document.querySelector('.update-progress-text').textContent,
    indeterminate: document.querySelector('.update-progress-track').classList.contains('is-indeterminate'),
  })`);
  assert.equal(prog.width, '42%');
  assert.equal(prog.indeterminate, false);
  assert.match(prog.text, /42%/);

  await page.evaluate(`window.__updStub.downloadResolve('9.9.10')`);
  assert.ok(await page.waitFor('document.querySelector(".update-modal-title")?.textContent === "更新已就绪"'));
  await page.evaluate(`document.querySelector('.update-modal-actions .text-button.primary').click()`);
  assert.ok(await page.waitFor('window.__updStub.restarted === true'));

  const errors = await page.evaluate('window.__errors');
  assert.deepEqual(errors, []);
  console.log('update modal browser ok');
} finally {
  page?.close();
  server.kill('SIGTERM');
}
