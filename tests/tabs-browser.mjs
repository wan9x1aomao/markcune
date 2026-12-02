// Real-browser regression for in-app document tabs: auto visibility, panel alignment, state isolation,
// batch open, duplicate disambiguation, shortcuts, focus mode, and background fs-changed reload.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, sleep } from './cdp.mjs';

const port = Number(process.env.TABS_TEST_PORT || 5257);
const root = fileURLToPath(new URL('..', import.meta.url));
const appVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const server = spawn('npx', ['vite', '--port', String(port), '--host', '127.0.0.1', '--strictPort'], { cwd: root, stdio: 'ignore' });

const boot = `
window.__errors=[];addEventListener('error',e=>__errors.push(e.message));addEventListener('unhandledrejection',e=>__errors.push(String(e.reason)));
window.__tabsStub={
  files:{
    '/demo/docs/README.md':'# 文档一\\n\\n来自 docs 目录的正文。',
    '/demo/api/README.md':'# 接口说明\\n\\n来自 api 目录的正文。',
    '/demo/third.md':'# 第三篇\\n\\n第三篇正文内容。',
    '/demo/fourth.md':'# 第四篇\\n\\n第四篇正文内容。',
    '/demo/fifth.md':'# 第五篇\\n\\n第五篇正文内容。',
    '/demo/sixth.md':'# 第六篇\\n\\n第六篇正文内容。',
  },
  listeners:{},
  calls:[],
  closedWindow:false,
  activeTab:null,
  emit(event,payload){for(const fn of this.listeners[event]||[])fn({payload});},
};
window.__TAURI_INTERNALS__={
  metadata:{currentWindow:{label:'main'},currentWebview:{label:'main',windowLabel:'main'}},
  transformCallback(callback){const id=Math.floor(Math.random()*1e9);window['_'+id]=callback;return id;},
  unregisterCallback(){},
  async invoke(cmd,args){
    __tabsStub.calls.push([cmd,args]);
    if(cmd==='plugin:event|listen'){
      (__tabsStub.listeners[args.event] ||= []).push(window['_'+args.handler]);
      return 1;
    }
    if(cmd==='window_init')return{
      platform:'windows',
      settings:{sidebar:true,outline:true},
      recentFiles:[],
      recentFolders:[],
      pinnedFiles:[],
      queuedPaths:[],
      startup:{kind:'file',path:'/demo/docs/README.md'},
    };
    if(cmd==='activate_tab'){__tabsStub.activeTab=args.tabId;return null;}
    if(cmd==='close_tab'){return null;}
    if(cmd==='read_document'){
      const content=__tabsStub.files[args.path];
      if(content==null)throw new Error('missing');
      return{path:args.path,bytes:content.length,content,position:null,rewritten:false};
    }
    if(cmd==='write_document'){return{status:'saved'};}
    if(cmd==='check_document'){return{status:'unchanged'};}
    if(cmd==='list_dir'){
      if(args.path==='/demo/docs')return[{name:'README.md',path:'/demo/docs/README.md',isDir:false}];
      return[];
    }
    if(cmd==='list_pinned'||cmd==='list_documents')return[];
    if(cmd==='ai_status')return{hasKey:false,completion:false};
    if(cmd==='voice_status')return{hasKey:false,ready:false};
    if(cmd==='update_status')return{currentVersion:${JSON.stringify(appVersion)}};
    if(cmd==='check_update')return null;
    if(cmd==='plugin:app|version')return${JSON.stringify(appVersion)};
    if(cmd==='plugin:window|close'||cmd==='close_window'){__tabsStub.closedWindow=true;return null;}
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
  assert.ok(ready, 'tabs test server');
  page = await open(null, { width: 1280, height: 860, scale: 1 });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: boot });
  await page.goto(`http://127.0.0.1:${port}/`);
  assert.ok(await page.waitFor('!!window.__mdpadDebug?.editor && window.__mdpadDebug.doc?.path === "/demo/docs/README.md"'));

  // 1. Single tab keeps #tabbar hidden and floating panels flush at y = 44px.
  const single = await page.evaluate(`(() => ({
    hidden: document.getElementById('tabbar').hidden,
    tabsOpen: document.body.classList.contains('tabs-open'),
    sidebarTop: document.getElementById('sidebar').getBoundingClientRect().top,
    outlineTop: document.getElementById('outline').getBoundingClientRect().top,
    contentTop: document.getElementById('content').getBoundingClientRect().top,
  }))()`);
  assert.deepEqual(single, { hidden: true, tabsOpen: false, sidebarTop: 44, outlineTop: 44, contentTop: 44 });

  // 2. Opening a second file reveals #tabbar inline inside #topbar, disambiguates duplicate README.md, and keeps panels flush at y = 44px.
  await page.evaluate(`__tabsStub.emit('open-path', { path: '/demo/api/README.md', isDir: false })`);
  assert.ok(await page.waitFor('__mdpadDebug.doc.path === "/demo/api/README.md" && __mdpadDebug.tabs.length === 2'));
  await sleep(80);
  const dual = await page.evaluate(`(() => {
    const tabbar = document.getElementById('tabbar');
    const modeSwitch = document.getElementById('mode-switch');
    const tabs = [...tabbar.querySelectorAll('.doc-tab')].map((el) => ({
      title: el.querySelector('.doc-tab-title')?.textContent,
      dir: el.querySelector('.doc-tab-dir')?.textContent ?? '',
      active: el.classList.contains('active'),
      dot: el.querySelector('.doc-tab-dot')?.className ?? '',
    }));
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    return {
      hidden: tabbar.hidden,
      docNameDisplay: getComputedStyle(document.getElementById('doc-name')).display,
      statusCardDisplay: getComputedStyle(document.getElementById('save-status')).display,
      tabbarTop: tabbar.getBoundingClientRect().top,
      tabbarHeight: tabbar.getBoundingClientRect().height,
      modeSwitchTop: modeSwitch.getBoundingClientRect().top,
      modeSwitchHeight: modeSwitch.getBoundingClientRect().height,
      noOverlap: tabbar.getBoundingClientRect().right <= modeSwitch.getBoundingClientRect().left,
      tabbarRadius: getComputedStyle(tabbar).borderTopLeftRadius,
      activeTabRadius: getComputedStyle(tabbar.querySelector('.doc-tab.active')).borderTopLeftRadius,
      sidebarTop: r('sidebar').top,
      outlineTop: r('outline').top,
      contentTop: r('content').top,
      tabs,
    };
  })()`);
  assert.equal(dual.hidden, false);
  assert.equal(dual.docNameDisplay, 'none');
  assert.equal(dual.statusCardDisplay, 'none');
  assert.equal(dual.tabbarTop, dual.modeSwitchTop);
  assert.equal(dual.tabbarHeight, dual.modeSwitchHeight);
  assert.equal(dual.noOverlap, true);
  assert.equal(dual.tabbarRadius, '10px');
  assert.equal(dual.activeTabRadius, '7px');
  assert.equal(dual.sidebarTop, 44);
  assert.equal(dual.outlineTop, 44);
  assert.equal(dual.contentTop, 44);
  assert.deepEqual(dual.tabs, [
    { title: 'README.md', dir: 'docs', active: false, dot: '' },
    { title: 'README.md', dir: 'api', active: true, dot: 'doc-tab-dot saved' },
  ]);

  // 3. Re-opening an already open file switches to its existing tab instead of duplicating it.
  await page.evaluate(`__tabsStub.emit('open-path', { path: '/demo/docs/README.md', isDir: false })`);
  assert.ok(await page.waitFor('__mdpadDebug.doc.path === "/demo/docs/README.md"'));
  assert.equal(await page.evaluate('__mdpadDebug.tabs.length'), 2);

  // 4. Per-tab view mode isolation + batch open-paths.
  await page.evaluate(`document.querySelector('[data-mode="source"]').click()`);
  assert.ok(await page.waitFor('window.__mdpadDebug?.editor?.kind === "source"'));
  await page.evaluate(`__tabsStub.emit('open-paths', { paths: ['/demo/third.md'], dropped: true })`);
  assert.ok(await page.waitFor('window.__mdpadDebug?.doc?.path === "/demo/third.md" && window.__mdpadDebug.tabs.length === 3 && window.__mdpadDebug?.editor?.kind === "rich"'));

  // Switch back to first tab (docs/README.md) -> restores source mode!
  await page.evaluate(`document.querySelector('#tabbar .doc-tab[data-index="0"]').click()`);
  assert.ok(await page.waitFor('window.__mdpadDebug?.doc?.path === "/demo/docs/README.md" && window.__mdpadDebug?.editor?.kind === "source"'));

  // 5. Background fs-changed reloads when switching to that tab.
  await page.evaluate(`(() => {
    __tabsStub.files['/demo/third.md'] = '# 第三篇（已更新）\\n\\n来自磁盘的新内容。';
    __tabsStub.emit('fs-changed', { docChanged: false, dirs: [], changedPaths: ['/demo/third.md'] });
  })()`);
  await page.evaluate(`document.querySelector('#tabbar .doc-tab[data-index="1"]').click()`);
  assert.ok(await page.waitFor('__mdpadDebug.doc.path === "/demo/third.md" && __mdpadDebug.editor.getMarkdown().includes("来自磁盘的新内容")'));

  // 6. Adaptive density compacts tab width as 4+ and 6+ tabs open without overlapping #mode-switch.
  assert.equal(await page.evaluate('document.getElementById("tabbar").dataset.density'), 'normal');
  await page.evaluate(`__tabsStub.emit('open-paths', { paths: ['/demo/fourth.md', '/demo/fifth.md', '/demo/sixth.md'], dropped: true })`);
  assert.ok(await page.waitFor('window.__mdpadDebug.tabs.length === 6'));
  const dense = await page.evaluate(`(() => {
    const tabbar = document.getElementById('tabbar');
    const modeSwitch = document.getElementById('mode-switch');
    const widths = [...tabbar.querySelectorAll('.doc-tab:not(.active)')].map((el) => el.getBoundingClientRect().width);
    return {
      density: tabbar.dataset.density,
      maxInactiveWidth: Math.max(...widths),
      noOverlap: tabbar.getBoundingClientRect().right <= modeSwitch.getBoundingClientRect().left,
      wordCountDisplay: getComputedStyle(document.getElementById('word-count')).display,
    };
  })()`);
  assert.equal(dense.density, 'dense');
  assert.ok(dense.maxInactiveWidth <= 97, JSON.stringify(dense));
  assert.equal(dense.noOverlap, true);
  assert.equal(dense.wordCountDisplay, 'none');

  // Close the 3 extra tabs back to 3 before checking focus mode & remaining close flow.
  for (let i = 0; i < 3; i++) {
    await page.evaluate(`__tabsStub.emit('menu', 'close')`);
    await page.waitFor(`window.__mdpadDebug.tabs.length === ${5 - i}`);
  }

  // 7. Focus mode hides #tabbar; exiting restores it.
  await page.evaluate(`__tabsStub.emit('menu', 'toggle-focus')`);
  assert.ok(await page.waitFor('document.body.classList.contains("focus") && document.getElementById("tabbar").hidden'));
  await page.evaluate(`__tabsStub.emit('menu', 'toggle-focus')`);
  assert.ok(await page.waitFor('!document.body.classList.contains("focus") && !document.getElementById("tabbar").hidden'));

  // 7. Closing tabs back down to 1 hides #tabbar and restores y = 44px; closing last tab closes window.
  await page.evaluate(`document.querySelector('#tabbar .doc-tab.active .doc-tab-close').click()`);
  assert.ok(await page.waitFor('__mdpadDebug.tabs.length === 2'));
  await page.evaluate(`__tabsStub.emit('menu', 'close')`);
  assert.ok(await page.waitFor('__mdpadDebug.tabs.length === 1 && document.getElementById("tabbar").hidden'));
  await sleep(60);
  assert.equal(await page.evaluate('document.getElementById("sidebar").getBoundingClientRect().top'), 44);
  assert.equal(await page.evaluate('__tabsStub.closedWindow'), false);

  await page.evaluate(`__tabsStub.emit('menu', 'close')`);
  assert.ok(await page.waitFor('__tabsStub.closedWindow === true'));
  assert.deepEqual(await page.evaluate('__errors'), []);
  console.log('tabs-browser ok');
} finally {
  page?.close();
  server.kill();
}
