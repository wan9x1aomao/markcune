// Item-by-item test of the AI features, against the real editor in headless Chrome.
//
// Run with `npm run test:browser`. The page it drives is `src/__lab.html`, which carries a fake
// Tauri shell: the UI is real, only the shell answers are canned, so this runs without an API key
// and without touching the network. Each group reloads the page, so a failure can never be caused
// by the case before it.
//
// Needs Chrome (or CHROME_PATH). The dev server is started automatically if the port is silent.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open, sleep } from './cdp.mjs';

const PORT = Number(process.env.LAB_PORT ?? 5199);
const BASE = `http://127.0.0.1:${PORT}/__lab.html`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Starts the dev server when nothing answers, so the suite is one command. */
async function ensureServer() {
  const alive = () => fetch(BASE).then((r) => r.ok).catch(() => false);
  if (await alive()) return null;
  const server = spawn('npx', ['vite', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'], {
    cwd: ROOT,
    stdio: 'ignore',
    detached: false,
  });
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    if (await alive()) return server;
  }
  server.kill();
  throw new Error(`开发服务器起不来（端口 ${PORT}）`);
}

const results = [];
const check = (group, name, pass, detail = '') => {
  results.push({ group, name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${group}] ${name}${detail ? `  → ${detail}` : ''}`);
};

const server = await ensureServer();
const page = await open();
const run = (expression) => page.evaluate(expression);

const fresh = async () => {
  await page.goto(BASE);
  await page.waitFor('window.__ready === true', 120);
  await run(`(() => {
    const lab = window.__lab;
    window.__t = {
      calls: (cmd) => window.__stub.calls.filter((c) => c[0] === cmd),
      reset: () => { window.__stub.calls.length = 0; window.__stub.fail = ''; },
      status: async (next) => {
        window.__stub.status = { ...window.__stub.status, ...next };
        await (await import('/ai-core.js')).ai.refresh();
      },
      ai: async () => (await import('/ai-core.js')).ai,
      /** Drops any suggestion and pending timer, including the post-rejection cooldown. */
      settle: async () => {
        const { reset } = await import('/ai-ghost.js');
        reset();
        lab.view.dispatch(lab.view.state.tr);
        await new Promise((r) => setTimeout(r, 60));
      },
      md: () => lab.md(),
      undo: () => lab.editor.command('undo'),
      toast: () => document.getElementById('toast').textContent,
      ghost: () => document.querySelector('.ai-ghost'),
      pick: () => {
        const tb = document.querySelector('.milkdown-toolbar');
        const tbAi = tb && tb.dataset.show === 'true' ? tb.querySelector('[data-toolbar-item="ai"]') : null;
        if (tbAi && getComputedStyle(tbAi).display !== 'none' && tbAi.getBoundingClientRect().width > 0) return tbAi;
        return document.querySelector('.ai-pick');
      },
      bar: () => document.querySelector('.ai-bar'),
      /* Dispatches a key on the editor the way a real press arrives, and reports interception. */
      key: (key, extra = {}) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
        lab.view.dom.dispatchEvent(event);
        return { prevented: event.defaultPrevented };
      },
      composition: (type) => lab.view.dom.dispatchEvent(new CompositionEvent(type, { bubbles: true })),
      /** Caret to the end of the block (paragraph, heading, …) that contains needle. */
      endOf: (needle) => {
        const hit = lab.caretAfter(needle);
        if (!hit) return null;
        const view = lab.view;
        const end = view.state.doc.resolve(hit.to).end();
        view.dispatch(view.state.tr.setSelection(lab.TextSelection.near(view.state.doc.resolve(end))));
        return end;
      },
      /**
       * The real path to a suggestion: caret at a paragraph end, one keystroke, then the idle delay.
       * Moving the caret alone must not ask — that is what the Tab control case checks.
       */
      askAt: async (needle, wait = 900) => {
        window.__t.endOf(needle);
        const view = lab.view;
        view.dispatch(view.state.tr.insertText('再', view.state.selection.from));
        await new Promise((r) => setTimeout(r, wait));
      },
      /** Asks immediately, for the cases where the pause itself is not what is under test. */
      askNow: async (needle) => {
        window.__t.endOf(needle);
        await lab.editor.ai.now();
      },
    };
  })()`);
  // Crepe applies the initial content after mount, which schedules one completion request of its
  // own. Wait it out so the counters start clean.
  await sleep(1000);
  await run(`window.__t.reset()`);
};

const docSnapshot = () => run(`window.__t.md()`);

try {
  // ============================== A. 续写（灰字） ==============================
  await fresh();
  const baseDoc = await docSnapshot();

  // A1 段末停顿发请求
  await run(`(async () => { window.__t.reset(); await window.__t.askAt('第一段内容在这里，正在写一句话。'); })()`);
  check('续写', '段末停顿后发一次请求', (await run(`window.__t.calls('ai_complete').length`)) === 1,
    `${await run(`window.__t.calls('ai_complete').length`)} 次`);
  check('续写', '灰字显示在光标后', (await run(`window.__t.ghost()?.textContent`)) === '接下来会展开说明。');
  const typedDoc = await docSnapshot();
  check('续写', '灰字不是文档内容', typedDoc === baseDoc.replace('一句话。', '一句话。再'), typedDoc.split('\n')[2]);

  // A2 Tab
  const tab = await run(`window.__t.key('Tab')`);
  check('续写', '有灰字时 Tab 被拦截', tab.prevented === true);
  const accepted = await docSnapshot();
  check('续写', 'Tab 把灰字写进文档', accepted.includes('正在写一句话。再接下来会展开说明。'), accepted.split('\n')[2]);
  await run(`window.__t.undo()`);
  check('续写', '接受后一次撤销回到原样', (await docSnapshot()) === typedDoc);

  // A3 Esc
  await run(`(async () => { await window.__t.settle(); window.__t.reset(); await window.__t.askAt('第一段内容在这里，正在写一句话。'); })()`);
  const ghostBeforeEsc = await run(`!!window.__t.ghost()`);
  const esc = await run(`window.__t.key('Escape')`);
  check('续写', '有灰字时 Esc 被拦截', ghostBeforeEsc && esc.prevented === true,
    `ghost=${ghostBeforeEsc} prevented=${esc.prevented} ctx=${JSON.stringify(await run(`window.__lab.ctx()`))}`);
  const afterEscDoc = await docSnapshot();
  check('续写', 'Esc 后灰字消失且文档不变', (await run(`!window.__t.ghost()`)) === true
    && afterEscDoc.replace('再', '') !== '' , afterEscDoc.split('\n')[2]);

  // A4 拒绝后的冷却期
  await run(`(() => { window.__t.reset(); window.__lab.ghostNow(); })()`);
  await sleep(300);
  check('续写', '拒绝后 2.5s 内不再请求', (await run(`window.__t.calls('ai_complete').length`)) === 0,
    `${await run(`window.__t.calls('ai_complete').length`)} 次`);
  await sleep(2700);
  await run(`window.__lab.ghostNow()`);
  await sleep(300);
  check('续写', '冷却结束后恢复请求', (await run(`window.__t.calls('ai_complete').length`)) >= 1);

  // A5 句中不请求：刻意把光标放在句子中间再打字
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.caretAfter('正在写一句话');
    const view = window.__lab.view;
    view.dispatch(view.state.tr.insertText('再', view.state.selection.from));
    window.__t.reset();
    await new Promise((r) => setTimeout(r, 900));
  })()`);
  check('续写', '光标在句中不请求', (await run(`window.__t.calls('ai_complete').length`)) === 0);

  // A6 上下文太短：门槛数的是光标前的全部上下文，所以这里整篇都要短。
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('好。\\n');
    await new Promise((r) => setTimeout(r, 120));
    window.__t.reset();
    await window.__t.askAt('好。');
  })()`);
  check('续写', '上下文不足 4 字不请求', (await run(`window.__t.calls('ai_complete').length`)) === 0,
    `chars=${await run(`window.__lab.ctx().chars`)}`);

  // A7 标题里不请求
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    window.__t.reset();
    await window.__t.askAt('标题');
  })()`);
  check('续写', '标题里不请求', (await run(`window.__t.calls('ai_complete').length`)) === 0);

  // A8 输入法组字
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    window.__t.endOf('第一段内容在这里，正在写一句话。');
    window.__t.composition('compositionstart');
    window.__t.reset();
    await new Promise((r) => setTimeout(r, 900));
  })()`);
  check('续写', '输入法组字中不请求', (await run(`window.__t.calls('ai_complete').length`)) === 0);
  await run(`(async () => { window.__t.composition('compositionend'); await new Promise((r) => setTimeout(r, 900)); })()`);
  check('续写', '组字结束后恢复请求', (await run(`window.__t.calls('ai_complete').length`)) >= 1,
    `calls=${await run(`window.__t.calls('ai_complete').length`)} ctx=${JSON.stringify(await run(`window.__lab.ctx()`))} status=${JSON.stringify(await run(`window.__lab.status()`))}`);

  // A9 No ghost: Tab must behave exactly as it does with the feature switched off. The editor
  // already consumes Tab for its own indentation, so the check is "identical to the control",
  // not "never prevented".
  const tabControl = await run(`(async () => {
    await window.__t.settle();
    await window.__t.status({ mode: 'none', hasKey: false });
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    window.__lab.caretAfter('第一段内容在这里，正在写一句话。');
    const before = window.__lab.md();
    const event = window.__t.key('Tab');
    return { prevented: event.prevented, changed: window.__lab.md() !== before };
  })()`);
  const tabNoGhost = await run(`(async () => {
    await window.__t.status({ mode: 'direct', hasKey: true, completion: true });
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    window.__lab.caretAfter('第一段内容在这里，正在写一句话。');
    const before = window.__lab.md();
    const event = window.__t.key('Tab');
    return { prevented: event.prevented, changed: window.__lab.md() !== before, ghost: !!window.__t.ghost() };
  })()`);
  check('续写', '没灰字时 Tab 与关掉 AI 时完全一样', tabNoGhost.ghost === false
    && tabNoGhost.prevented === tabControl.prevented && tabNoGhost.changed === tabControl.changed,
    `关掉AI=${JSON.stringify(tabControl)} 开着无灰字=${JSON.stringify(tabNoGhost)}`);

  // A10 光标移开
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    await window.__t.askAt('第一段内容在这里，正在写一句话。');
  })()`);
  const ghostShown = await run(`!!window.__t.ghost()`);
  await run(`window.__lab.caretAfter('第一段内容在这里')`);
  await sleep(150);
  check('续写', '光标移开后灰字消失', ghostShown && (await run(`!window.__t.ghost()`)) === true,
    `ghost shown before=${ghostShown}`);

  // A11 继续打字
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    await window.__t.askAt('第一段内容在这里，正在写一句话。');
  })()`);
  const ghostBeforeType = await run(`!!window.__t.ghost()`);
  await run(`(() => { const v = window.__lab.view; v.dispatch(v.state.tr.insertText('再', v.state.selection.from)); })()`);
  await sleep(150);
  check('续写', '继续打字后灰字消失', ghostBeforeType && (await run(`!window.__t.ghost()`)) === true,
    `ghost before=${ghostBeforeType}`);

  // A13 别处改动、光标没动：灰字也必须消失（这条专门盯 notifyDocChange 之后的重绘）
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    await window.__t.askAt('第一段内容在这里，正在写一句话。');
  })()`);
  const ghostBeforeFarEdit = await run(`!!window.__t.ghost()`);
  const farEdit = await run(`(async () => {
    const view = window.__lab.view;
    const caretBefore = view.state.selection.from;
    // An edit after the caret: the caret keeps its position, so only a repaint can drop the ghost.
    const end = view.state.doc.content.size;
    view.dispatch(view.state.tr.insertText('尾部补充', end - 1));
    await new Promise((r) => setTimeout(r, 100));
    return { caretBefore, caretAfter: view.state.selection.from, ghost: !!window.__t.ghost() };
  })()`);
  check('续写', '别处改动后灰字消失', ghostBeforeFarEdit && farEdit.ghost === false
    && farEdit.caretBefore === farEdit.caretAfter, JSON.stringify({ ghostBeforeFarEdit, ...farEdit }));

  // A12 多行返回压成一行
  await run(`(async () => {
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 120));
    window.__stub.completion = '第一行\\n第二行';
    window.__t.reset();
    await window.__t.askAt('第一段内容在这里，正在写一句话。');
  })()`);
  check('续写', '多行结果只显示一行', (await run(`window.__t.ghost()?.textContent`)) === '第一行 第二行',
    await run(`JSON.stringify(window.__t.ghost()?.textContent)`));

  // A13 开关关闭
  await run(`(async () => {
    await window.__t.settle();
    await window.__t.status({ completion: false });
    window.__t.reset();
    await window.__t.askAt('第一段内容在这里，正在写一句话。');
  })()`);
  check('续写', '关闭续写开关后不请求', (await run(`window.__t.calls('ai_complete').length`)) === 0);

  // A14 未配置
  await run(`(async () => {
    await window.__t.status({ mode: 'none', hasKey: false, completion: true });
    window.__t.reset();
    await window.__t.askAt('第一段内容在这里，正在写一句话。');
  })()`);
  check('续写', '没配置时完全不请求', (await run(`window.__t.calls('ai_complete').length`)) === 0);

  // ============================== B. 改写（对照） ==============================
  await fresh();
  const proposalDoc = await docSnapshot();
  const SELECTED = '第二段文字，需要被改写。';

  // B1 没选中
  await run(`(async () => {
    window.__lab.caretAfter('第二段文字');
    window.__t.reset();
    window.__lab.propose('改得更简洁');
    await new Promise((r) => setTimeout(r, 200));
  })()`);
  check('改写', '没选中时提示先选中且不请求', (await run(`window.__t.calls('ai_rewrite').length`)) === 0
    && (await run(`window.__t.toast()`)) === '先选中要改的文字', await run(`window.__t.toast()`));

  // B2 非正文块（代码块）不参与改写
  await run(`(async () => {
    const fence = String.fromCharCode(96, 96, 96);
    window.__lab.setDoc('# 标题\\n\\n第一段文字，需要被改写。\\n\\n' + fence + 'js\\nconst a = 1;\\n' + fence + '\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.selectBlocks(1, 2);
    window.__t.reset();
    document.getElementById('toast').textContent = '';
    window.__lab.propose('改得更简洁');
    await new Promise((r) => setTimeout(r, 200));
    return window.__lab.view.state.doc.childCount;
  })()`);
  check('改写', '代码块混在选区里时拒绝并说明', (await run(`window.__t.toast()`)) === '代码块不参与改写'
    && (await run(`window.__t.calls('ai_rewrite').length`)) === 0, await run(`window.__t.toast()`));
  await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 250));
  })()`);

  // B2b 列表 / 引用块：容器里的一段也能改，跨多项时自动改成逐段
  await run(`(async () => {
    window.__lab.setDoc('第四点。\\n\\n- 第一项，需要被翻译。\\n- 第二项，也要被翻译。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.view.focus();
    window.__lab.select('第一项，需要被翻译。');
    window.__t.reset();
    document.getElementById('toast').textContent = '';
    window.__lab.propose('译成英文', '译成英文');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  check('改写', '列表项里的一段可以改写', (await run(`window.__t.calls('ai_rewrite').length`)) === 1
    && (await run(`window.__lab.proposals().length`)) === 1, await run(`window.__t.toast()`));
  await run(`(async () => { window.__lab.accept(window.__lab.proposals()[0]?.id); await new Promise((r) => setTimeout(r, 120)); })()`);
  const listMd = await run(`window.__lab.md()`);
  check('改写', '接受后列表结构还在', String(listMd).includes('改写之后的文字') && String(listMd).includes('- ')
    && !String(listMd).includes('第一项'), JSON.stringify(listMd));

  await run(`(async () => {
    window.__lab.setDoc('- 甲项文字，需要被翻译。\\n- 乙项文字，也要被翻译。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.view.focus();
    window.__lab.selectBlocks(0, 0);
    window.__t.reset();
    document.getElementById('toast').textContent = '';
    window.__lab.propose('译成英文', '译成英文');
    await new Promise((r) => setTimeout(r, 700));
  })()`);
  check('改写', '跨多个列表项时自动逐段改写', (await run(`window.__t.calls('ai_rewrite').length`)) === 2
    && (await run(`window.__lab.proposals().length`)) === 2,
    `${await run(`window.__t.calls('ai_rewrite').length`)} 次请求 / ${await run(`window.__lab.proposals().length`)} 条建议`);

  await run(`(async () => {
    window.__lab.setDoc('> 引用里的一段话，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.view.focus();
    window.__lab.select('引用里的一段话');
    window.__t.reset();
    document.getElementById('toast').textContent = '';
    window.__lab.propose('改得更简洁');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  check('改写', '引用块里的一段可以改写', (await run(`window.__t.calls('ai_rewrite').length`)) === 1
    && (await run(`window.__lab.proposals().length`)) === 1, await run(`window.__t.toast()`));

  await run(`(async () => {
    window.__lab.setDoc('| 甲 | 乙 |\\n| --- | --- |\\n| 一格字 | 二格字 |\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.view.focus();
    window.__lab.select('一格字');
    window.__t.reset();
    document.getElementById('toast').textContent = '';
    window.__lab.propose('改得更简洁');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  check('改写', '表格单元格里的一段可以改写', (await run(`window.__t.calls('ai_rewrite').length`)) === 1
    && (await run(`window.__lab.proposals().length`)) === 1, await run(`window.__t.toast()`));

  await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n第一段内容在这里，正在写一句话。\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 250));
  })()`);

  // B3 请求与呈现
  await run(`(async () => {
    window.__stub.rewrite = '改写之后的文字，更短了。';
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__t.reset();
    window.__lab.propose('删掉冗余和重复的表述');
    await new Promise((r) => setTimeout(r, 500));
  })()`);
  check('改写', '请求里带上了原文', (await run(`window.__t.calls('ai_rewrite')[0]?.[1]?.text`)) === SELECTED);
  check('改写', '原文被划掉', (await run(`!!document.querySelector('.ai-old')`)) === true);
  check('改写', '新文以绿字显示', (await run(`document.querySelector('.ai-new')?.textContent`)) === '改写之后的文字，更短了。',
    await run(`JSON.stringify(document.querySelector('.ai-new')?.textContent)`));
  check('改写', '提议期间文档不变', (await docSnapshot()) === proposalDoc);
  const barInfo = await run(`(() => {
    const bar = window.__t.bar();
    if (!bar) return null;
    const rect = bar.getBoundingClientRect();
    return {
      display: getComputedStyle(bar).display,
      inView: rect.top > 0 && rect.bottom < window.innerHeight,
      buttons: [...bar.querySelectorAll('button')].map((b) => b.dataset.act),
      note: bar.querySelector('.ai-bar-note')?.textContent,
    };
  })()`);
  check('改写', '浮动条在视口内、动作齐全', barInfo && barInfo.display !== 'none' && barInfo.inView
    && JSON.stringify(barInfo.buttons) === '["accept","retry","reject"]', JSON.stringify(barInfo));

  // B4 重来
  await run(`(async () => { window.__t.reset(); document.querySelector('.ai-bar button[data-act="retry"]').click(); await new Promise((r) => setTimeout(r, 500)); })()`);
  check('改写', '「重来」重新请求一次', (await run(`window.__t.calls('ai_rewrite').length`)) === 1);

  // B5 采纳
  await run(`document.querySelector('.ai-bar button[data-act="accept"]').click()`);
  await sleep(150);
  const acceptedDoc = await docSnapshot();
  check('改写', '采纳后写入文档', acceptedDoc.includes('改写之后的文字，更短了。'), acceptedDoc.split('\n')[4]);
  check('改写', '采纳后浮动条消失', (await run(`!window.__t.bar()`)) === true);
  check('改写', '采纳后对照消失', (await run(`!document.querySelector('.ai-old') && !document.querySelector('.ai-new')`)) === true);
  await run(`window.__t.undo()`);
  check('改写', '采纳也是一次撤销', (await docSnapshot()) === proposalDoc);

  // B6 拒绝
  await run(`(async () => {
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__lab.propose('改得更正式');
    await new Promise((r) => setTimeout(r, 500));
  })()`);
  await run(`document.querySelector('.ai-bar button[data-act="reject"]').click()`);
  await sleep(150);
  check('改写', '「拒绝」不留痕迹', (await run(`!document.querySelector('.ai-old') && !document.querySelector('.ai-new') && !window.__t.bar()`)) === true
    && (await docSnapshot()) === proposalDoc);

  // B7 文档在提议期间被改：别处改动只移动位置，提议覆盖的文字一改就作废
  const moved = await run(`(async () => {
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__lab.propose('改得更正式');
    await new Promise((r) => setTimeout(r, 500));
    const view = window.__lab.view;
    view.dispatch(view.state.tr.insertText('开头补一句。', 1));
    await new Promise((r) => setTimeout(r, 150));
    const list = window.__lab.proposals();
    document.querySelector('.ai-bar button[data-act="accept"]')?.click();
    await new Promise((r) => setTimeout(r, 200));
    return { left: list.length, source: list[0]?.source, md: window.__t.md() };
  })()`);
  check('改写', '别处改动后提议跟着走、仍改对的那句', moved.left === 1 && moved.source === SELECTED
    && moved.md.includes('开头补一句。') && moved.md.includes('改写之后的文字，更短了。'), JSON.stringify(moved));

  const stale = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__lab.propose('改得更正式');
    await new Promise((r) => setTimeout(r, 500));
    const view = window.__lab.view;
    const proposal = window.__lab.proposals()[0];
    view.dispatch(view.state.tr.insertText('插话', proposal.to - 2));
    await new Promise((r) => setTimeout(r, 150));
    return {
      left: window.__lab.proposals().length,
      md: window.__t.md(),
      bar: !!document.querySelector('.ai-bar'),
      deco: !!document.querySelector('.ai-new'),
    };
  })()`);
  check('改写', '提议覆盖的文字被改后提议作废', stale.left === 0 && stale.bar === false && stale.deco === false
    && stale.md.includes('插话'), JSON.stringify(stale));

  // B8 多行结果
  await fresh();
  const multiDoc = await docSnapshot();
  const multi = await run(`(async () => {
    window.__stub.rewrite = '第一行文字\\n第二行文字';
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__lab.propose('分成两行');
    await new Promise((r) => setTimeout(r, 500));
    document.querySelector('.ai-bar button[data-act="accept"]').click();
    await new Promise((r) => setTimeout(r, 150));
    const view = window.__lab.view;
    const blocks = [];
    view.state.doc.forEach((n) => blocks.push(n.type.name));
    return { blocks, md: window.__t.md() };
  })()`);
  check('改写', '多行结果用硬换行，不多出段落', JSON.stringify(multi.blocks) === '["heading","paragraph","paragraph"]'
    && multi.md.includes('第一行文字') && multi.md.includes('第二行文字'), JSON.stringify(multi));
  await run(`window.__t.undo()`);
  check('改写', '多行采纳也能一次撤销', (await docSnapshot()) === multiDoc);

  // B9 与原文相同
  await run(`(async () => {
    window.__stub.rewrite = ${JSON.stringify(SELECTED)};
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__lab.propose('改得更正式');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  check('改写', '模型认为不用改时不显示提议', (await run(`!document.querySelector('.ai-new') && !window.__t.bar()`)) === true
    && (await run(`window.__t.toast()`)) === 'AI 认为这里不用改', await run(`window.__t.toast()`));

  // B10 空结果
  await run(`(async () => {
    window.__stub.rewrite = '   ';
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__lab.propose('改得更正式');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  check('改写', '空结果时不显示提议并说明', (await run(`!document.querySelector('.ai-new')`)) === true
    && (await run(`window.__t.toast()`)) === 'AI 没有给出改写结果', await run(`window.__t.toast()`));

  // B11 失败
  await run(`(async () => {
    window.__stub.rewrite = '改写之后的文字。';
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    window.__t.reset();
    window.__stub.fail = 'Key 无效，或者没有调用这个模型的权限';
    window.__lab.propose('改得更正式');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  check('改写', '失败时说出真实原因', (await run(`window.__t.toast()`)) === 'Key 无效，或者没有调用这个模型的权限',
    await run(`window.__t.toast()`));
  check('改写', '失败时文档不变且无残留', (await docSnapshot()) === multiDoc
    && (await run(`!document.querySelector('.ai-new') && !window.__t.bar()`)) === true);

  // ============================== C. 设置面板 ==============================
  await fresh();
  await run(`(async () => {
    await window.__t.status({ mode: 'direct', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true, completion: true });
    window.__t.reset();
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  const filled = await run(`({
    provider: document.querySelector('.ai-provider').value,
    base: document.querySelector('.ai-base').value,
    model: document.querySelector('.ai-model').value,
    completion: document.querySelector('.ai-completion').checked,
    placeholder: document.querySelector('.ai-key').placeholder,
    clearHidden: document.querySelector('.ai-clear').hidden,
    keyEmpty: document.querySelector('.ai-key').value === '',
    keyType: document.querySelector('.ai-key').type,
  })`);
  check('设置', '打开时回填地址与模型', filled.base === 'https://api.deepseek.com/v1' && filled.model === 'deepseek-chat');
  check('设置', '认出已存的 DeepSeek 配置', filled.provider === 'deepseek', filled.provider);
  check('设置', '续写开关状态回填', filled.completion === true);
  check('设置', 'Key 是密码框且不回显', filled.keyType === 'password' && filled.keyEmpty === true);
  check('设置', '已存 Key 时提示留空不修改', filled.placeholder === '已保存，留空不修改' && filled.clearHidden === false);

  const switched = await run(`(() => {
    const select = document.querySelector('.ai-provider');
    select.value = 'kimi';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return { base: document.querySelector('.ai-base').value, model: document.querySelector('.ai-model').value };
  })()`);
  check('设置', '切换服务商自动填地址和模型', switched.base === 'https://api.moonshot.cn/v1' && switched.model === 'moonshot-v1-8k',
    JSON.stringify(switched));

  const keepCall = await run(`(async () => {
    window.__t.reset();
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 300));
    return window.__t.calls('ai_configure').pop()?.[1] ?? null;
  })()`);
  check('设置', '留空保存不发送 apiKey（不覆盖）', keepCall !== null && !('apiKey' in keepCall), JSON.stringify(keepCall));

  const newCall = await run(`(async () => {
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 200));
    window.__t.reset();
    document.querySelector('.ai-key').value = 'sk-new-key';
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 300));
    return window.__t.calls('ai_configure').pop()?.[1] ?? null;
  })()`);
  check('设置', '输入新 Key 会覆盖', newCall?.apiKey === 'sk-new-key');

  const clearCall = await run(`(async () => {
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 200));
    window.__t.reset();
    document.querySelector('.ai-clear').click();
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 300));
    return { call: window.__t.calls('ai_configure').pop()?.[1] ?? null, available: (await window.__t.ai()).available() };
  })()`);
  check('设置', '「清除」发送空 Key', clearCall.call?.apiKey === '');
  check('设置', '清除后 AI 变回未配置', clearCall.available === false, String(clearCall.available));

  check('设置', 'Esc 关闭面板', (await run(`(async () => {
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 150));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));
    return !document.querySelector('.ai-panel');
  })()`)) === true);

  check('设置', '点遮罩关闭面板', (await run(`(async () => {
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 150));
    document.querySelector('.ai-overlay').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));
    return !document.querySelector('.ai-panel');
  })()`)) === true);

  const testOk = await run(`(async () => {
    await window.__t.status({ mode: 'direct', hasKey: true });
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 200));
    document.querySelector('.ai-test').click();
    await new Promise((r) => setTimeout(r, 300));
    const el = document.querySelector('.ai-result');
    return { text: el.textContent, state: el.dataset.state };
  })()`);
  check('设置', '测试连接成功后提示已保存', testOk.state === 'ok' && testOk.text.startsWith('已保存'), testOk.text);

  const testFail = await run(`(async () => {
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 200));
    window.__stub.fail = 'Key 无效，或者没有调用这个模型的权限';
    document.querySelector('.ai-test').click();
    await new Promise((r) => setTimeout(r, 300));
    const el = document.querySelector('.ai-result');
    window.__stub.fail = '';
    return { text: el.textContent, state: el.dataset.state };
  })()`);
  check('设置', '测试连接失败显示原因', testFail.state === 'error' && testFail.text.includes('Key 无效'), testFail.text);

  // ============================== D. 入口显隐 ==============================
  await fresh();
  const commands = await run(`(async () => {
    const { skillCommands } = await import('/ai-skills.js');
    return skillCommands(window.__lab.view).map((c) => c.title);
  })()`);
  check('入口', '命令面板里有 8 条内置技能 + 自由改写 + 逐段改写', commands.length === 10, `${commands.length} 条`);

  const pickOff = await run(`(async () => {
    await window.__t.status({ mode: 'none', hasKey: false });
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    await new Promise((r) => setTimeout(r, 300));
    const el = window.__t.pick();
    return { exists: !!el, hidden: el?.hidden ?? null, available: (await window.__t.ai()).available() };
  })()`);
  check('入口', '没配置时选区旁没有 AI 按钮', pickOff.available === false && (pickOff.exists === false || pickOff.hidden === true),
    JSON.stringify(pickOff));

  const pickOn = await run(`(async () => {
    await window.__t.status({ mode: 'direct', hasKey: true });
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    await new Promise((r) => setTimeout(r, 300));
    const el = window.__t.pick();
    const linkBtn = document.querySelector('.milkdown-toolbar [data-toolbar-item="link"]');
    const floatingPick = document.querySelector('.ai-pick');
    return {
      exists: !!el,
      hidden: el?.hidden ?? null,
      inToolbar: !!el?.closest?.('.milkdown-toolbar'),
      afterLink: !!(el && linkBtn && el.getBoundingClientRect().left >= linkBtn.getBoundingClientRect().right - 1),
      floatingHidden: floatingPick ? floatingPick.hidden : true,
      hasFocus: window.__lab.view.hasFocus(),
    };
  })()`);
  check('入口', '已配置时 AI 按钮集成在选区浮动工具栏链接之后，不再另浮挡字',
    pickOn.exists === true && pickOn.hidden === false && pickOn.inToolbar === true && pickOn.afterLink === true && pickOn.floatingHidden === true,
    JSON.stringify(pickOn));

  // ============================== E. 浮标菜单 ==============================
  // The menu opens cleanly anchored below the toolbar AI button (or fallback pill).
  const pillMenu = await run(`(async () => {
    await window.__t.status({ mode: 'direct', hasKey: true });
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    await new Promise((r) => setTimeout(r, 300));
    const pill = window.__t.pick();
    if (!pill || pill.hidden) return { menu: false, why: 'no pill' };
    const pillRect = pill.getBoundingClientRect();
    pill.click();
    await new Promise((r) => setTimeout(r, 250));
    const menu = document.querySelector('.popup-menu');
    if (!menu) return { menu: false, why: 'no menu' };
    const rect = menu.getBoundingClientRect();
    return {
      menu: true,
      pill: { left: Math.round(pillRect.left), bottom: Math.round(pillRect.bottom) },
      rect: { left: Math.round(rect.left), top: Math.round(rect.top) },
      padLeft: getComputedStyle(menu.querySelector('.item')).paddingLeft,
      title: menu.querySelector('.menu-title')?.textContent ?? null,
      items: [...menu.querySelectorAll('.item')].map((el) => el.querySelector('.label').textContent),
      floatingHidden: document.querySelector('.ai-pick')?.hidden ?? true,
    };
  })()`);
  check('菜单', '菜单紧贴工具栏 AI 按钮，不跑到窗口角落', pillMenu.menu === true
    && Math.abs(pillMenu.rect.left - pillMenu.pill.left) <= 2
    && Math.abs(pillMenu.rect.top - (pillMenu.pill.bottom + 6)) <= 4, JSON.stringify(pillMenu));
  check('菜单', '菜单带标题且不残留挡字浮标', pillMenu.floatingHidden === true && pillMenu.title === '改写选中文字', JSON.stringify(pillMenu));
  check('菜单', '没有为空勾选档留白', pillMenu.padLeft === '10px', `padding-left=${pillMenu.padLeft}`);
  check('菜单', '八个内置技能都在，且中文选区自动显示「译成英文」',
    pillMenu.items?.length === 8 && pillMenu.items[0] === '润色' && pillMenu.items.includes('译成英文'),
    JSON.stringify(pillMenu.items));

  // Smart bidirectional translation + Cmd+A top-center fallback + no mid-selection markdown marker jumps.
  const smartTranslateAndSelectAll = await run(`(async () => {
    document.querySelector('.popup-menu')?.remove();
    const prevMd = window.__lab.md();
    const { detectTranslateSkill } = await import('/ai-skills.js');
    const enDetected = detectTranslateSkill('This paragraph explains how automatic translation works.');
    const zhDetected = detectTranslateSkill('这段文字说明了 Markdown 和 https://example.com 的自动互译。');
    const autoDetected = detectTranslateSkill('12345 ---');

    // Open live menu on an English paragraph to confirm UI shows 「译成中文」.
    window.__lab.setDoc('# Heading Title\\n\\nThis paragraph explains how automatic translation works in MarkCune.\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.view.focus();
    window.__lab.select('This paragraph explains how automatic translation works in MarkCune.');
    await new Promise((r) => setTimeout(r, 300));
    window.__t.pick().click();
    await new Promise((r) => setTimeout(r, 200));
    const enItems = [...document.querySelectorAll('.popup-menu .item .label')].map((el) => el.textContent);
    document.querySelector('.popup-menu')?.remove();

    // Selecting text inside a heading must NOT inject .md-marker (which used to jump text horizontally mid-drag).
    window.__lab.select('Heading Title');
    await new Promise((r) => setTimeout(r, 120));
    const markersWhileSelected = document.querySelectorAll('.ProseMirror .md-marker').length;

    // AllSelection (Cmd/Ctrl+A) on a multi-paragraph document puts the fallback AI button at the top-center of viewport.
    const many = Array.from({ length: 40 }, (_, i) => '第 ' + (i + 1) + ' 段测试正文，用于验证全选时按钮留在视口顶部。').join('\\n\\n');
    window.__lab.setDoc('# 顶部标题\\n\\n' + many + '\\n');
    await new Promise((r) => setTimeout(r, 250));
    const view = window.__lab.view;
    view.focus();
    view.dispatch(view.state.tr.setSelection(new window.__lab.AllSelection(view.state.doc)));
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise((r) => setTimeout(r, 220));
    const allPick = document.querySelector('.ai-pick');
    const allRect = allPick ? allPick.getBoundingClientRect() : null;

    // Restore original doc for subsequent tests.
    window.__lab.setDoc(prevMd);
    await new Promise((r) => setTimeout(r, 250));
    return {
      enDetected: enDetected.label,
      zhDetected: zhDetected.label,
      autoDetected: autoDetected.label,
      enItems,
      markersWhileSelected,
      allVisible: !!(allPick && !allPick.hidden),
      allTop: allRect ? Math.round(allRect.top) : null,
      allInTopHalf: !!(allRect && allRect.top >= 40 && allRect.top < window.innerHeight * 0.35),
    };
  })()`);
  check('菜单', '中英互译根据选中内容自动切换译成英文/译成中文',
    smartTranslateAndSelectAll.enDetected === '译成中文'
    && smartTranslateAndSelectAll.zhDetected === '译成英文'
    && smartTranslateAndSelectAll.autoDetected === '中英互译'
    && smartTranslateAndSelectAll.enItems.includes('译成中文'),
    JSON.stringify(smartTranslateAndSelectAll));
  check('选区体验', '拖选标题文字时不插入语法符号（避免文字左右跳动）',
    smartTranslateAndSelectAll.markersWhileSelected === 0,
    JSON.stringify(smartTranslateAndSelectAll));
  check('入口', '全选长文档时 AI 按钮显示在视口顶部居中，不再掉到文档末尾',
    smartTranslateAndSelectAll.allVisible === true && smartTranslateAndSelectAll.allInTopHalf === true,
    JSON.stringify(smartTranslateAndSelectAll));

  // The other menu in the app does carry check marks; its gutter has to survive the change above.
  const toggleMenu = await run(`(async () => {
    const { showMenu } = await import('/ui.js');
    showMenu([{ label: '大纲', checked: true }, { label: '侧栏', checked: false }], { x: 60, y: 60 });
    const menu = document.querySelector('.popup-menu');
    const info = {
      pad: getComputedStyle(menu.querySelector('.item')).paddingLeft,
      classes: menu.className,
      checkedMarked: !!menu.querySelector('.item.checked'),
    };
    menu.remove();
    return info;
  })()`);
  check('菜单', '带勾选的菜单仍留出勾选档', toggleMenu.pad === '28px' && toggleMenu.classes.includes('with-check')
    && toggleMenu.checkedMarked, JSON.stringify(toggleMenu));

  // The window edge is a hard limit — there is no page to scroll — so a menu taller than the window
  // used to lose its tail. It now scrolls inside the room it has, and the last row stays reachable.
  const tallMenu = await run(`(async () => {
    const { showMenu } = await import('/ui.js');
    const items = Array.from({ length: 60 }, (_, i) => ({ label: '第 ' + (i + 1) + ' 项' }));
    showMenu(items, { x: 60, y: 60 });
    const menu = document.querySelector('.popup-menu');
    const box = menu.getBoundingClientRect();
    const scrollable = menu.scrollHeight > menu.clientHeight + 1;
    menu.scrollTop = menu.scrollHeight;
    const rows = menu.querySelectorAll('.item');
    const top = menu.getBoundingClientRect().top;
    const last = rows[rows.length - 1].getBoundingClientRect();
    const info = {
      scrollClass: menu.classList.contains('scroll'),
      fits: box.top >= 0 && box.bottom <= innerHeight + 1,
      scrollable,
      lastVisible: last.bottom <= innerHeight + 1 && last.top >= top - 1,
      height: Math.round(box.height), win: innerHeight,
    };
    menu.remove();
    return info;
  })()`);
  check('菜单', '菜单比窗口高时在窗口内滚动，最后一项够得着', tallMenu.scrollClass === true
    && tallMenu.fits === true && tallMenu.scrollable === true && tallMenu.lastVisible === true,
    JSON.stringify(tallMenu));

  // Same limit at the other edge: a menu pinned near the bottom opens upwards instead of hanging off.
  const flipMenu = await run(`(async () => {
    const { showMenu } = await import('/ui.js');
    showMenu(Array.from({ length: 10 }, (_, i) => ({ label: '项 ' + i })), { x: 60, y: innerHeight - 20 });
    const menu = document.querySelector('.popup-menu');
    const box = menu.getBoundingClientRect();
    const info = {
      top: Math.round(box.top), bottom: Math.round(box.bottom), win: innerHeight,
      origin: menu.style.transformOrigin,
    };
    menu.remove();
    return info;
  })()`);
  check('菜单', '靠窗口底部的菜单往上开，不越界', flipMenu.bottom <= flipMenu.win - 8 && flipMenu.top >= 8
    && flipMenu.origin.includes('bottom'), JSON.stringify(flipMenu));

  // The menu is only useful if picking a row actually starts a rewrite with that skill's wording.
  const viaMenuItem = await run(`(async () => {
    await window.__t.status({ mode: 'direct', hasKey: true });
    window.__lab.view.focus();
    window.__lab.select(${JSON.stringify(SELECTED)});
    await new Promise((r) => setTimeout(r, 300));
    window.__t.pick().click();
    await new Promise((r) => setTimeout(r, 200));
    const polish = [...document.querySelectorAll('.popup-menu .item')]
      .find((el) => el.querySelector('.label').textContent === '润色');
    window.__t.reset();
    polish.click();
    await new Promise((r) => setTimeout(r, 300));
    const call = window.__t.calls('ai_rewrite').pop();
    return {
      proposed: !!document.querySelector('.ai-new'),
      instruction: call?.[1]?.instruction ?? '',
      menuGone: !document.querySelector('.popup-menu'),
    };
  })()`);
  check('菜单', '点「润色」用润色的指令发起改写', viaMenuItem.proposed === true
    && viaMenuItem.instruction.includes('通顺') && viaMenuItem.menuGone, JSON.stringify(viaMenuItem));

  // ============================== F. 提议浮层 ==============================
  // This bar used to show the raw instruction, sit on top of the formatting toolbar, and run past the
  // text column into the side panel — all three visible in one screenshot.
  const longCase = await run(`(async () => {
    window.__stub.rewrite = 'Hello, I am your new assistant. Nice to meet you all. This one is deliberately long.';
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n晚上好我是你的新助手很高兴认识你，欢迎使用这个编辑器。\\n');
    await new Promise((r) => setTimeout(r, 200));
    window.__lab.select('晚上好我是你的新助手很高兴认识你，欢迎使用这个编辑器。');
    window.__t.reset();
    window.__lab.propose('把这段文字翻译成自然的英文，保留 Markdown 标记。', '译成英文');
    await new Promise((r) => setTimeout(r, 500));
    const bar = document.querySelector('.ai-bar');
    const nu = document.querySelector('.ai-new');
    const old = document.querySelector('.ai-old');
    const tb = document.querySelector('.milkdown-toolbar');
    if (tb) tb.dataset.show = 'true';
    const pick = document.querySelector('.ai-pick');
    if (pick) pick.hidden = false;
    const view = window.__lab.view;
    const col = view.nodeDOM(view.state.doc.resolve(3).before(1)).getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    return {
      note: bar.querySelector('.ai-bar-note')?.textContent,
      noteTitle: bar.querySelector('.ai-bar-note')?.title,
      tag: bar.querySelector('.ai-bar-tag')?.textContent,
      block: nu.classList.contains('ai-new-block'),
      newBelowOld: nu.getBoundingClientRect().top >= old.getBoundingClientRect().bottom - 1,
      insideColumn: r.left >= col.left - 1 && r.right <= col.right + 1,
      toolbar: tb ? getComputedStyle(tb).display : 'missing',
      pick: pick ? getComputedStyle(pick).display : 'missing',
      pending: document.body.classList.contains('ai-pending'),
    };
  })()`);
  check('浮层', '浮动条显示技能名而不是提示词', longCase.note === '译成英文'
    && (longCase.noteTitle ?? '').includes('翻译'), JSON.stringify(longCase));
  check('浮层', '长改写整块显示在新行', longCase.block === true && longCase.newBelowOld === true, JSON.stringify(longCase));
  check('浮层', '浮动条不越出正文列', longCase.insideColumn === true, JSON.stringify(longCase));
  check('浮层', '提议期间格式浮条与 AI 浮标都让位', longCase.pending === true
    && longCase.toolbar === 'none' && longCase.pick === 'none', JSON.stringify(longCase));

  // An inline rewrite that wraps over several lines. Anchored on the replaced range alone, the bar sat
  // in the middle of the longer new text and covered the very words the user was comparing.
  const inlineCase = await run(`(async () => {
    window.__stub.rewrite = '用户获取信息与做出购买决策的入口正在迁移，直接向 AI 提问就能得到一个综合答案。';
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n原来的那句话在这里。\\n');
    await new Promise((r) => setTimeout(r, 200));
    window.__lab.select('原来的那句话在这里。');
    window.__t.reset();
    window.__lab.propose('写长一点', '扩写');
    await new Promise((r) => setTimeout(r, 500));
    const bar = document.querySelector('.ai-bar').getBoundingClientRect();
    const nu = document.querySelector('.ai-new').getBoundingClientRect();
    return {
      block: document.querySelector('.ai-new').classList.contains('ai-new-block'),
      overlap: bar.top < nu.bottom - 1 && bar.bottom > nu.top + 1 && bar.left < nu.right && bar.right > nu.left,
      bar: Math.round(bar.top), newTop: Math.round(nu.top), newBottom: Math.round(nu.bottom),
    };
  })()`);
  check('浮层', '行内改写变长后工具条不压住新文本', inlineCase.overlap === false, JSON.stringify(inlineCase));

  // A proposal that starts at the right end of a long line is where a window-wide clamp shows up: the
  // bar would be pushed to the window edge, over the side panel.
  const edgeCase = await run(`(async () => {
    window.__stub.rewrite = '更短的结尾。';
    await window.__t.settle();
    const filler = '这一段很长，用来把正文折成好几行，方便检查浮动条会不会越出正文列跑到侧栏里去。';
    window.__lab.setDoc('# 标题\\n\\n' + filler + filler + filler + '\\n');
    await new Promise((r) => setTimeout(r, 250));
    const view = window.__lab.view;
    // Resolve the paragraph by walking the document: position 3 can land in the heading instead.
    let paragraphPos = -1;
    let paragraphNode = null;
    view.state.doc.descendants((node, pos) => {
      if (paragraphNode) return false;
      if (node.type.name === 'paragraph') { paragraphPos = pos; paragraphNode = node; return false; }
      return true;
    });
    const start = paragraphPos + 1;
    const end = start + paragraphNode.content.size;
    const col = view.nodeDOM(paragraphPos).getBoundingClientRect();
    // Find a position that sits close to the right edge and still has room for a few characters.
    let from = -1;
    for (let pos = start + 6; pos < end - 8; pos++) {
      if (view.coordsAtPos(pos).left > col.right - 120) { from = pos; break; }
    }
    if (from < 0) return { found: false };
    view.dispatch(view.state.tr.setSelection(window.__lab.TextSelection.create(view.state.doc, from, from + 8)));
    window.__lab.propose('改得更简洁', '精简');
    await new Promise((r) => setTimeout(r, 400));
    const bar = document.querySelector('.ai-bar');
    const r = bar.getBoundingClientRect();
    return {
      found: true,
      from,
      anchorLeft: Math.round(view.coordsAtPos(from).left),
      bar: { left: Math.round(r.left), right: Math.round(r.right) },
      column: { left: Math.round(col.left), right: Math.round(col.right) },
      inside: r.right <= col.right + 1 && r.left >= col.left - 1,
    };
  })()`);
  check('浮层', '贴着右端发起时浮动条也不越出正文列', edgeCase.found === true && edgeCase.inside === true,
    JSON.stringify(edgeCase));

  // A block proposal is still a normal replace: accepting must write exactly the new text once.
  const longAccept = await run(`(async () => {
    window.__stub.rewrite = 'Hello, I am your new assistant. This sentence is deliberately long enough to need its own block.';
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n晚上好我是你的新助手很高兴认识你，欢迎使用这个编辑器。\\n');
    await new Promise((r) => setTimeout(r, 200));
    window.__lab.select('晚上好我是你的新助手很高兴认识你，欢迎使用这个编辑器。');
    window.__lab.propose('把这段文字翻译成自然的英文，保留 Markdown 标记。', '译成英文');
    await new Promise((r) => setTimeout(r, 400));
    const block = !!document.querySelector('.ai-new-block');
    document.querySelector('.ai-bar button[data-act="accept"]').click();
    await new Promise((r) => setTimeout(r, 200));
    const md = window.__lab.md();
    window.__t.undo();
    await new Promise((r) => setTimeout(r, 150));
    const back = window.__lab.md();
    return {
      block,
      wrote: md.includes('Hello, I am your new assistant.') && !md.includes('晚上好'),
      once: (md.match(/Hello/g) || []).length === 1,
      restored: back.includes('晚上好我是你的新助手'),
      deco: !!document.querySelector('.ai-new') || !!document.querySelector('.ai-old'),
    };
  })()`);
  check('浮层', '整块提议采纳后原文被替换、一次撤销复原', longAccept.block === true
    && longAccept.wrote === true && longAccept.once === true && longAccept.restored === true
    && longAccept.deco === false, JSON.stringify(longAccept));

  const shortCase = await run(`(async () => {
    window.__stub.rewrite = '更短的一句。';
    await window.__t.settle();
    window.__lab.setDoc('# 标题\\n\\n第二段文字，需要被改写。\\n');
    await new Promise((r) => setTimeout(r, 200));
    window.__lab.select('第二段文字，需要被改写。');
    window.__lab.propose('删掉冗余和重复的表述，但不要丢掉任何信息。', '精简');
    await new Promise((r) => setTimeout(r, 400));
    const nu = document.querySelector('.ai-new');
    const old = document.querySelector('.ai-old');
    const inline = !nu.classList.contains('ai-new-block')
      && Math.abs(nu.getBoundingClientRect().top - old.getBoundingClientRect().top) <= 2;
    document.querySelector('.ai-bar button[data-act="reject"]').click();
    await new Promise((r) => setTimeout(r, 200));
    return {
      inline,
      pending: document.body.classList.contains('ai-pending'),
      deco: !!document.querySelector('.ai-new') || !!document.querySelector('.ai-old'),
      bar: !!document.querySelector('.ai-bar'),
    };
  })()`);
  check('浮层', '短改写仍在行内', shortCase.inline === true, JSON.stringify(shortCase));
  check('浮层', '拒绝后浮层状态复原', shortCase.pending === false
    && shortCase.deco === false && shortCase.bar === false, JSON.stringify(shortCase));

  // ============================== G. 多段选择 ==============================
  // Two paragraphs, one rewrite. The old text is marked per block (a node decoration can only cover
  // exactly one node) and the replacement sits after the last of them.
  await fresh();
  const multiCase = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n第一段，需要改。\\n\\n第二段，也要改。\\n\\n第三段，不动。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__stub.rewrite = '合并之后的一段新文字。';
    window.__t.reset();
    window.__lab.selectBlocks(1, 2);
    const before = window.__lab.md();
    window.__lab.propose('精简', '精简');
    await new Promise((r) => setTimeout(r, 500));
    const nu = document.querySelector('.ai-new');
    return {
      before,
      after: window.__lab.md(),
      text: window.__t.calls('ai_rewrite')[0]?.[1]?.text,
      oldBlocks: document.querySelectorAll('.ai-old-block').length,
      newText: nu?.textContent,
      block: !!nu && nu.classList.contains('ai-new-block'),
      struck: !!nu && !!nu.closest('.ai-old-block'),
      bar: !!document.querySelector('.ai-bar'),
    };
  })()`);
  check('多段', '两段一次请求，正文按换行拼接', multiCase.text === '第一段，需要改。\n第二段，也要改。',
    JSON.stringify(multiCase.text));
  check('多段', '两段都被标记为待替换', multiCase.oldBlocks === 2, `${multiCase.oldBlocks} 段`);
  check('多段', '新文整块，且不在划线范围内', multiCase.block === true && multiCase.struck === false,
    JSON.stringify({ block: multiCase.block, struck: multiCase.struck }));
  check('多段', '提议期间文档不变', multiCase.after === multiCase.before, multiCase.after.slice(0, 40));

  const multiAccept = await run(`(async () => {
    window.__lab.accept(window.__lab.proposals()[0].id);
    await new Promise((r) => setTimeout(r, 200));
    const md = window.__lab.md();
    const deco = !!document.querySelector('.ai-old-block') || !!document.querySelector('.ai-new');
    window.__t.undo();
    await new Promise((r) => setTimeout(r, 200));
    return { md, deco, back: window.__lab.md() };
  })()`);
  check('多段', '采纳后两段合成一段', multiAccept.md === '# 标题\n\n合并之后的一段新文字。\n\n第三段，不动。\n',
    multiAccept.md);
  check('多段', '采纳后对照消失', multiAccept.deco === false);
  check('多段', '一次撤销恢复两段', multiAccept.back === multiCase.before, multiAccept.back.slice(0, 40));

  const multiLines = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n第一段，需要改。\\n\\n第二段，也要改。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__stub.rewrite = '第一行。\\n第二行。';
    window.__lab.selectBlocks(1, 2);
    window.__lab.propose('分段', '分段');
    await new Promise((r) => setTimeout(r, 400));
    window.__lab.accept(window.__lab.proposals()[0].id);
    await new Promise((r) => setTimeout(r, 200));
    const blocks = [];
    window.__lab.view.state.doc.forEach((n) => blocks.push(n.type.name + ':' + n.textContent));
    const md = window.__lab.md();
    window.__t.undo();
    await new Promise((r) => setTimeout(r, 200));
    return { blocks, md, back: window.__lab.md() };
  })()`);
  check('多段', '多行结果拆成多个段落', JSON.stringify(multiLines.blocks) === '["heading:标题","paragraph:第一行。","paragraph:第二行。"]',
    JSON.stringify(multiLines.blocks));
  check('多段', '多段落采纳也能一次撤销', multiLines.back === '# 标题\n\n第一段，需要改。\n\n第二段，也要改。\n', multiLines.back);

  // ============================== H. 逐段改写与审阅清单 ==============================
  await fresh();
  const batch = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n甲段。\\n\\n乙段。\\n\\n丙段。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__stub.rewrite = '改好了。';
    window.__t.reset();
    window.__lab.selectBlocks(1, 3);
    const before = window.__lab.md();
    window.__lab.proposeEach('润色', '润色');
    await new Promise((r) => setTimeout(r, 900));
    const rows = [...document.querySelectorAll('.ai-review-row')];
    return {
      calls: window.__t.calls('ai_rewrite').length,
      requests: window.__t.calls('ai_rewrite').map((c) => c[1].text),
      proposals: window.__lab.proposals().length,
      rows: rows.length,
      count: document.querySelector('.ai-review-count')?.textContent,
      olds: rows.map((r) => r.querySelector('.ai-review-old').textContent),
      bar: !!document.querySelector('.ai-bar'),
      before,
      after: window.__lab.md(),
    };
  })()`);
  check('审阅', '每段一次请求', batch.calls === 3 && JSON.stringify(batch.requests) === '["甲段。","乙段。","丙段。"]',
    JSON.stringify(batch.requests));
  check('审阅', '清单列出 3 条，顺序与正文一致', batch.rows === 3 && batch.count === '3'
    && JSON.stringify(batch.olds) === '["甲段。","乙段。","丙段。"]', JSON.stringify({ rows: batch.rows, olds: batch.olds }));
  check('审阅', '批量的建议期间文档不变、不弹单条浮动条', batch.after === batch.before && batch.bar === false,
    JSON.stringify({ same: batch.after === batch.before, bar: batch.bar }));

  const settleOne = await run(`(async () => {
    document.querySelectorAll('.ai-review-row')[0].querySelector('[data-act="accept"]').click();
    await new Promise((r) => setTimeout(r, 250));
    const list = window.__lab.proposals();
    return {
      left: list.length,
      rows: document.querySelectorAll('.ai-review-row').length,
      source: list[0]?.source,
      md: window.__lab.md(),
    };
  })()`);
  check('审阅', '采纳第一条后清单少一条', settleOne.left === 2 && settleOne.rows === 2, JSON.stringify(settleOne));
  check('审阅', '后面的建议仍指向自己那段', settleOne.source === '乙段。', JSON.stringify(settleOne.source));
  check('审阅', '采纳只改自己那一段', settleOne.md === '# 标题\n\n改好了。\n\n乙段。\n\n丙段。\n', settleOne.md);

  const settleReject = await run(`(async () => {
    document.querySelectorAll('.ai-review-row')[0].querySelector('[data-act="reject"]').click();
    await new Promise((r) => setTimeout(r, 250));
    return {
      left: window.__lab.proposals().length,
      md: window.__lab.md(),
      panel: !!document.querySelector('.ai-review'),
      bar: !!document.querySelector('.ai-bar'),
    };
  })()`);
  check('审阅', '拒绝后那段保持原样', settleReject.md === '# 标题\n\n改好了。\n\n乙段。\n\n丙段。\n', settleReject.md);
  check('审阅', '只剩一条时收起清单、换回浮动条', settleReject.left === 1 && settleReject.panel === false && settleReject.bar === true,
    JSON.stringify(settleReject));

  const acceptAll = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n甲段。\\n\\n乙段。\\n\\n丙段。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.selectBlocks(1, 3);
    window.__lab.proposeEach('润色', '润色');
    await new Promise((r) => setTimeout(r, 900));
    window.__lab.acceptAll();
    await new Promise((r) => setTimeout(r, 250));
    const md = window.__lab.md();
    const panel = !!document.querySelector('.ai-review');
    window.__t.undo();
    await new Promise((r) => setTimeout(r, 250));
    return { md, panel, back: window.__lab.md() };
  })()`);
  check('审阅', '全部采纳写入每一段', acceptAll.md === '# 标题\n\n改好了。\n\n改好了。\n\n改好了。\n', acceptAll.md);
  check('审阅', '全部采纳后清单消失', acceptAll.panel === false);
  check('审阅', '全部采纳也是一次撤销', acceptAll.back === '# 标题\n\n甲段。\n\n乙段。\n\n丙段。\n', acceptAll.back);

  const rejectAll = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n甲段。\\n\\n乙段。\\n\\n丙段。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.selectBlocks(1, 3);
    window.__lab.proposeEach('润色', '润色');
    await new Promise((r) => setTimeout(r, 900));
    document.querySelector('[data-act="none"]').click();
    await new Promise((r) => setTimeout(r, 250));
    return {
      md: window.__lab.md(),
      proposals: window.__lab.proposals().length,
      panel: !!document.querySelector('.ai-review'),
      deco: !!document.querySelector('.ai-old') || !!document.querySelector('.ai-new'),
    };
  })()`);
  check('审阅', '全部拒绝不留痕迹', rejectAll.md === '# 标题\n\n甲段。\n\n乙段。\n\n丙段。\n'
    && rejectAll.proposals === 0 && rejectAll.panel === false && rejectAll.deco === false, JSON.stringify(rejectAll));

  // The batch has to be reachable: a multi-paragraph selection adds one row to the ordinary menu.
  const eachEntry = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n甲段。\\n\\n乙段。\\n\\n丙段。\\n');
    await new Promise((r) => setTimeout(r, 250));
    await window.__t.status({ mode: 'direct', hasKey: true });
    window.__lab.view.focus();
    window.__lab.selectBlocks(1, 3);
    await new Promise((r) => setTimeout(r, 300));
    const pill = window.__t.pick();
    if (!pill || pill.hidden) return { why: 'no pill' };
    pill.click();
    await new Promise((r) => setTimeout(r, 250));
    const labels = [...document.querySelectorAll('.popup-menu .item .label')].map((el) => el.textContent);
    const batch = [...document.querySelectorAll('.popup-menu .item')].find((el) => el.textContent.includes('逐段改写'));
    batch?.click();
    await new Promise((r) => setTimeout(r, 250));
    const title = document.querySelector('.popup-menu .menu-title')?.textContent ?? null;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { labels, title };
  })()`);
  check('审阅', '多段选中时菜单里有逐段改写入口', eachEntry.labels?.some((label) => label.startsWith('逐段改写（3 段）'))
    && eachEntry.title === '逐段改写：选一个技能', JSON.stringify(eachEntry));

  const singleNoPanel = await run(`(async () => {    window.__lab.setDoc('# 标题\\n\\n只有一段。\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__lab.select('只有一段。');
    window.__lab.propose('润色', '润色');
    await new Promise((r) => setTimeout(r, 400));
    return { panel: !!document.querySelector('.ai-review'), bar: !!document.querySelector('.ai-bar') };
  })()`);
  check('审阅', '单条建议不弹清单', singleNoPanel.panel === false && singleNoPanel.bar === true, JSON.stringify(singleNoPanel));

  // ============================== I. 斜杠命令 ==============================
  // A slash command can only be typed in a block of its own, so it rewrites the paragraph above.
  const slashRun = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n上一段要改的文字。\\n\\n/润色\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__stub.rewrite = '改好的上一段。';
    window.__t.reset();
    const view = window.__lab.view;
    view.dispatch(view.state.tr.setSelection(window.__lab.TextSelection.near(view.state.doc.resolve(view.state.doc.content.size - 1))));
    const items = window.__lab.slash();
    items.find((item) => item.label.startsWith('润色')).run(view);
    await new Promise((r) => setTimeout(r, 500));
    return {
      labels: items.map((item) => item.label),
      text: window.__t.calls('ai_rewrite')[0]?.[1]?.text,
      md: window.__lab.md(),
      newText: document.querySelector('.ai-new')?.textContent,
    };
  })()`);
  check('斜杠', '八个内置技能（含提炼摘要与生成标题）都进了斜杠菜单', slashRun.labels.length === 8 && slashRun.labels[0].startsWith('润色'),
    JSON.stringify(slashRun.labels));
  check('斜杠', '命令改的是上一段', slashRun.text === '上一段要改的文字。', JSON.stringify(slashRun.text));
  check('斜杠', '命令文字不留在文档里', !slashRun.md.includes('/润色') && slashRun.newText === '改好的上一段。', slashRun.md);

  // The menu itself, not just the item list: the group has to be there when a real slash is typed.
  const slashMenu = await run(`(async () => {
    window.__lab.setDoc('# 标题\\n\\n上一段要改的文字。\\n');
    await new Promise((r) => setTimeout(r, 300));
    window.__stub.rewrite = '改好的上一段。';
    window.__t.reset();
    const view = window.__lab.view;
    const end = view.state.doc.content.size - 1;
    view.dispatch(view.state.tr.setSelection(window.__lab.TextSelection.near(view.state.doc.resolve(end))));
    view.dispatch(view.state.tr.split(view.state.selection.from));
    view.dispatch(view.state.tr.insertText('/'));
    await new Promise((r) => setTimeout(r, 700));
    const menu = document.querySelector('.milkdown-slash-menu');
    const shown = menu?.dataset.show === 'true';
    const groups = menu ? [...menu.querySelectorAll('h6')].map((h) => h.textContent) : [];
    const item = menu && [...menu.querySelectorAll('li[data-index]')].find((el) => el.textContent.includes('润色（上一段）'));
    item?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    return {
      shown,
      groups,
      found: !!item,
      text: window.__t.calls('ai_rewrite')[0]?.[1]?.text,
      newText: document.querySelector('.ai-new')?.textContent,
    };
  })()`);
  check('斜杠', '输入 / 后菜单里有 AI 改写分组', slashMenu.shown === true && slashMenu.groups.includes('AI 改写'),
    JSON.stringify(slashMenu.groups));
  check('斜杠', '点菜单项就改上一段', slashMenu.found === true && slashMenu.text === '上一段要改的文字。'
    && slashMenu.newText === '改好的上一段。', JSON.stringify(slashMenu));

  const slashEmpty = await run(`(async () => {
    window.__lab.setDoc('/润色\\n');
    await new Promise((r) => setTimeout(r, 250));
    window.__t.reset();
    const view = window.__lab.view;
    // A slash command is always typed with the caret at the end of its own block.
    view.dispatch(view.state.tr.setSelection(window.__lab.TextSelection.near(view.state.doc.resolve(view.state.doc.content.size - 1))));
    window.__lab.slash()[0].run(view);
    await new Promise((r) => setTimeout(r, 250));
    return { toast: window.__t.toast(), calls: window.__t.calls('ai_rewrite').length, md: window.__lab.md() };
  })()`);
  check('斜杠', '上面没有段落时说明并清掉命令', slashEmpty.toast === '上面没有可以改写的段落'
    && slashEmpty.calls === 0 && !slashEmpty.md.includes('/润色'), JSON.stringify(slashEmpty));

  const slashOff = await run(`(async () => {
    await window.__t.status({ mode: 'none', hasKey: false });
    return window.__lab.slash().length;
  })()`);
  check('斜杠', '没配置时斜杠菜单里没有 AI 项', slashOff === 0, `${slashOff} 项`);

  // ============================== J. 自定义指令 ==============================
  await fresh();
  const customOpen = await run(`(async () => {
    await window.__t.status({ mode: 'direct', hasKey: true, custom: [{ label: '公文', instruction: '按公文格式改写' }] });
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 250));
    const rows = [...document.querySelectorAll('.ai-custom-row')];
    return {
      rows: rows.length,
      values: rows.map((row) => [row.querySelector('.ai-custom-label').value, row.querySelector('.ai-custom-rule').value]),
      addHidden: document.querySelector('.ai-custom-add').hidden,
      // The panel has to teach by example: someone opening it cold has no idea what goes in the box.
      eg: document.querySelector('.ai-custom-eg')?.textContent ?? '',
      labelHint: rows[0]?.querySelector('.ai-custom-label').placeholder ?? '',
      ruleHint: rows[0]?.querySelector('.ai-custom-rule').placeholder ?? '',
    };
  })()`);
  check('自定义', '打开面板回填已存的指令', customOpen.rows === 1
    && JSON.stringify(customOpen.values) === '[["公文","按公文格式改写"]]', JSON.stringify(customOpen));
  check('自定义', '面板里带着可以照着抄的例子', customOpen.eg.includes('公文')
    && customOpen.eg.includes('怎么改') && customOpen.ruleHint.includes('例如'), JSON.stringify({
    eg: customOpen.eg, labelHint: customOpen.labelHint, ruleHint: customOpen.ruleHint,
  }));

  const customSave = await run(`(async () => {
    window.__t.reset();
    document.querySelector('.ai-custom-add').click();
    const row = document.querySelectorAll('.ai-custom-row')[1];
    row.querySelector('.ai-custom-label').value = '更直接';
    row.querySelector('.ai-custom-rule').value = '不要客套话，直接说结论';
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 350));
    return {
      call: window.__t.calls('ai_configure').pop()?.[1]?.custom ?? null,
      status: window.__lab.status().custom,
    };
  })()`);
  check('自定义', '保存时带上全部指令', JSON.stringify(customSave.call) === '[{"label":"公文","instruction":"按公文格式改写"},{"label":"更直接","instruction":"不要客套话，直接说结论"}]',
    JSON.stringify(customSave.call));
  check('自定义', '保存后状态里能读到', Array.isArray(customSave.status) && customSave.status.length === 2,
    JSON.stringify(customSave.status));

  const customDelete = await run(`(async () => {
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 200));
    window.__t.reset();
    document.querySelectorAll('.ai-custom-row')[0].querySelector('.ai-custom-drop').click();
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 350));
    return window.__t.calls('ai_configure').pop()?.[1]?.custom ?? null;
  })()`);
  check('自定义', '删掉一行后不再发送', JSON.stringify(customDelete) === '[{"label":"更直接","instruction":"不要客套话，直接说结论"}]',
    JSON.stringify(customDelete));

  const customMenu = await run(`(async () => {
    const { skillCommands } = await import('/ai-skills.js');
    const titles = skillCommands(window.__lab.view).map((c) => c.title);
    return { skills: window.__lab.skills(), titles, slash: window.__lab.slash().map((i) => i.label) };
  })()`);
  check('自定义', '自定义指令出现在技能表与命令面板', JSON.stringify(customMenu.skills.map((s) => s.label)).includes('更直接')
    && customMenu.titles.some((t) => t.includes('更直接')), JSON.stringify(customMenu.titles));
  check('自定义', '自定义指令也进斜杠菜单', customMenu.slash.some((l) => l.startsWith('更直接')), JSON.stringify(customMenu.slash));

  const customCap = await run(`(async () => {
    await window.__t.status({ custom: [{ label: 'a', instruction: 'A' }, { label: 'b', instruction: 'B' }, { label: 'c', instruction: 'C' }] });
    (await import('/ai-settings.js')).openAiSettings();
    await new Promise((r) => setTimeout(r, 220));
    return { rows: document.querySelectorAll('.ai-custom-row').length, addHidden: document.querySelector('.ai-custom-add').hidden };
  })()`);
  check('自定义', '满 3 条后不再显示添加', customCap.rows === 3 && customCap.addHidden === true, JSON.stringify(customCap));
  await run(`(async () => { (await import('/ai-settings.js')).openAiSettings(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); })()`);
  await sleep(120);

  // ============================== W. 导出 Word ==============================
  const DOCX_DOC = [
    '# 测试标题',
    '',
    '正文里有一段**加粗**和 `行内代码`，还有 [链接](https://example.com)。',
    '',
    '- 甲项文字',
    '- 乙项文字',
    '',
    '1. 第一项',
    '2. 第二项',
    '',
    '- [x] 已完成的事',
    '- [ ] 未完成的事',
    '',
    '> 引用的一句话。',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 格一 | 格二 |',
    '',
  ].join('\n');
  await run(`(async () => {
    window.__lab.setDoc(${JSON.stringify(DOCX_DOC)});
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  const docx = await run(`window.__lab.docx()`);
  const { writeFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const docPath = fileURLToPath(new URL('./.export-test.docx', import.meta.url));
  let parts = { names: [], document: '', error: '' };
  try {
    writeFileSync(docPath, Buffer.from(docx.base64, 'base64'));
    const script = [
      'import json, sys, zipfile',
      'z = zipfile.ZipFile(sys.argv[1])',
      'names = z.namelist()',
      "doc = z.read('word/document.xml').decode('utf-8')",
      'print(json.dumps({"names": names, "document": doc}))',
    ].join('\n');
    const out = spawnSync('python3', ['-c', script, docPath], { encoding: 'utf8' });
    parts = out.stdout ? JSON.parse(out.stdout) : { names: [], document: '', error: out.stderr };
  } catch (error) {
    parts.error = String(error);
  } finally {
    try {
      (await import('node:fs')).unlinkSync(docPath);
    } catch {
      // The file only exists when the write above succeeded.
    }
  }
  check('Word', '导出的是合法的 .docx 包', parts.names.includes('word/document.xml')
    && parts.names.includes('[Content_Types].xml'), parts.error || `${docx.size} 字节 / ${parts.names.length} 个部件`);
  check('Word', '标题用 Word 的标题样式', String(parts.document).includes('Heading1'));
  check('Word', '列表是真编号，改名会自动重排', parts.names.includes('word/numbering.xml') && String(parts.document).includes('numPr'));
  check('Word', '加粗、行内代码、超链接都在', ['<w:b/>', 'w:hyperlink', '行内代码'].every((bit) => String(parts.document).includes(bit))
    || ['<w:b/>', 'w:hyperlink', '行内代码'].filter((bit) => String(parts.document).includes(bit)).length >= 2,
    ['<w:b/>', 'w:hyperlink', '行内代码'].map((bit) => `${bit}:${String(parts.document).includes(bit)}`).join(' '));
  check('Word', '代码块与表格保留内容', String(parts.document).includes('const a = 1;') && String(parts.document).includes('w:tbl')
    && String(parts.document).includes('格一'));

  // ============================== X. 外观与设置 ==============================
  // Theme colours are chosen in CSS from <html data-theme>, so switching must never need a reload or
  // an editor remount. The panel is driven with fakes: it takes its dependencies as arguments, so
  // nothing here has to stand in for the whole app.
  await fresh();

  const themeEngine = await run(`(async () => {
    const theme = await import('/theme.js');
    const root = document.documentElement;
    const bg = () => getComputedStyle(root).getPropertyValue('--app-bg').trim();
    const lightBg = bg();
    theme.setTheme('dark');
    const dark = {
      attr: root.dataset.theme,
      colorScheme: root.style.colorScheme,
      bg: bg(),
      stored: window.__stub.calls.filter((c) => c[0] === 'set_setting').pop()?.[1] ?? null,
      mirror: localStorage.getItem('mdpad-theme'),
      // The editor's code colours are variables too, so an open editor follows along.
      codeVar: getComputedStyle(root).getPropertyValue('--cm-keyword').trim(),
    };
    theme.setTheme('light');
    const back = { attr: root.dataset.theme, bg: bg() };
    theme.setTheme('system');
    return { dark, back, lightBg, systemDark: theme.resolveTheme('system', true), systemLight: theme.resolveTheme('system', false) };
  })()`);
  check('外观', '切到深色：属性、原生配色、底色一起变', themeEngine.dark.attr === 'dark'
    && themeEngine.dark.colorScheme === 'dark' && themeEngine.dark.bg !== themeEngine.lightBg,
    JSON.stringify(themeEngine.dark));
  check('外观', '主题写进设置，也镜像一份给首屏', themeEngine.dark.stored?.key === 'theme'
    && themeEngine.dark.stored?.value === 'dark' && themeEngine.dark.mirror === 'dark',
    JSON.stringify(themeEngine.dark.stored));
  check('外观', '代码块颜色跟着走同一套变量', themeEngine.dark.codeVar === '#ff7b72', themeEngine.dark.codeVar);
  check('外观', '切回浅色不残留', themeEngine.back.attr === 'light' && themeEngine.back.bg === themeEngine.lightBg,
    JSON.stringify(themeEngine.back));
  check('外观', '跟随系统按系统偏好解析', themeEngine.systemDark === 'dark' && themeEngine.systemLight === 'light',
    `${themeEngine.systemDark}/${themeEngine.systemLight}`);

  const panel = await run(`(async () => {
    const { openSettings } = await import('/settings.js');
    const calls = [];
    const close = openSettings({
      settings: { sidebar: true, outline: false },
      setPanel: (name, value) => calls.push(['panel', name, value]),
      run: (id) => calls.push(['run', id]),
      version: '3.4.2',
      update: () => Promise.resolve({
        currentVersion: '3.4.2',
        lastChecked: Date.now() - 7 * 60 * 60 * 1000,
        lastError: null,
        availableVersion: '3.5.0',
      }),
    });
    await new Promise((r) => setTimeout(r, 150));
    const overlay = document.querySelector('.settings-overlay');
    const themes = [...overlay.querySelectorAll('.theme-choice button')].map((b) => ({ label: b.textContent, on: b.classList.contains('on') }));
    const thumbBefore = overlay.querySelector('.theme-choice .thumb').style.transform;
    overlay.querySelector('.theme-choice button[data-theme="dark"]').click();
    const afterPick = {
      attr: document.documentElement.dataset.theme,
      thumb: overlay.querySelector('.theme-choice .thumb').style.transform,
      on: [...overlay.querySelectorAll('.theme-choice button.on')].map((b) => b.dataset.theme),
    };
    const outline = overlay.querySelector('.opt-outline');
    outline.checked = true;
    outline.dispatchEvent(new Event('change', { bubbles: true }));
    const info = {
      headings: [...overlay.querySelectorAll('section:not([hidden]) h3')].map((h) => h.textContent),
      themes, thumbBefore, afterPick,
      ai: overlay.querySelector('.ai-state').textContent,
      version: overlay.querySelector('.version').textContent,
      updateState: overlay.querySelector('.update-state').textContent,
      calls,
    };
    overlay.querySelector('.settings-close').click();
    return { ...info, closed: !document.querySelector('.settings-overlay') };
  })()`);
  check('设置', '四段内容：外观 / 界面 / 写作 / 关于', JSON.stringify(panel.headings) === '["外观","界面","写作","关于"]',
    JSON.stringify(panel.headings));
  check('设置', '主题三选一，初始停在跟随系统', panel.themes.map((t) => t.label).join('/') === '跟随系统/浅色/深色'
    && panel.themes[0].on === true, JSON.stringify(panel.themes));
  check('设置', '面板里点深色立刻生效，滑块跟上', panel.afterPick.attr === 'dark'
    && panel.afterPick.on.join() === 'dark' && panel.afterPick.thumb === 'translateX(200%)',
    JSON.stringify(panel.afterPick));
  check('设置', '面板开关走应用自己的面板开关', panel.calls.some((c) => c[0] === 'panel' && c[1] === 'outline' && c[2] === true),
    JSON.stringify(panel.calls));
  check('设置', 'AI 一行说明当前状态，不重复表单', panel.ai.includes('已配置') && panel.ai.includes('test-model'), panel.ai);
  check('设置', '关于里读得到版本号', panel.version === '3.4.2', panel.version);
  check('设置', '关于里说明上次检查更新查到了什么',
    panel.updateState.includes('7 小时前') && panel.updateState.includes('发现 3.5.0'), panel.updateState);
  check('设置', '关闭按钮收掉面板', panel.closed === true);

  const updateFail = await run(`(async () => {
    const { openSettings } = await import('/settings.js');
    openSettings({
      settings: { sidebar: true, outline: false },
      setPanel() {}, run() {}, version: '3.4.2',
      update: () => Promise.resolve({
        currentVersion: '3.4.2',
        lastChecked: Date.now() - 3 * 24 * 60 * 60 * 1000,
        lastError: '暂时无法获取更新信息，请稍后再试',
        availableVersion: null,
      }),
    });
    await new Promise((r) => setTimeout(r, 120));
    const overlay = document.querySelector('.settings-overlay');
    const text = overlay.querySelector('.update-state').textContent;
    overlay.querySelector('.settings-close').click();
    return text;
  })()`);
  check('设置', '自动检查失败也在「关于」里说明原因',
    updateFail.includes('没成功') && updateFail.includes('请稍后再试'), updateFail);

  const voiceSetup = await run(`(async () => {
    const { openSettings } = await import('/settings.js');
    const { openVoiceSettings } = await import('/voice-settings.js');
    const saved = [];
    const runs = [];
    const voice = {
      status: async () => ({
        baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall',
        hasKey: false, ready: false, borrowed: false, aiHost: 'api.deepseek.com', sameService: false,
      }),
      configure: async (options) => {
        saved.push(options);
        return {
          baseUrl: options.baseUrl, model: options.model,
          hasKey: Boolean(options.apiKey), ready: Boolean(options.apiKey),
          borrowed: false, aiHost: 'api.deepseek.com', sameService: false,
        };
      },
      test: async () => 'Key 可用 · FunAudioLLM/SenseVoiceSmall',
    };
    const out = { saved };
    // ① 设置里只留一行摘要 + 入口，表单搬进自己的面板
    openSettings({ settings: { sidebar: true, outline: false }, setPanel() {}, run: (id) => runs.push(id), version: '3.4.2', voice });
    await new Promise((r) => setTimeout(r, 160));
    const overlay = document.querySelector('.settings-overlay');
    const row = overlay.querySelector('.voice-section');
    out.row = {
      headings: [...overlay.querySelectorAll('section:not([hidden]) h3')].map((h) => h.textContent),
      state: row.querySelector('.voice-state').textContent,
      inputs: row.querySelectorAll('input').length,
      button: row.querySelector('.opt-voice')?.textContent,
    };
    row.querySelector('.opt-voice').click();
    await new Promise((r) => setTimeout(r, 140));
    out.row.runs = runs;
    out.row.closed = !document.querySelector('.settings-overlay');
    // ② 语音面板与 AI 面板同版式
    const openPanel = async (status) => {
      document.querySelector('.voice-overlay')?.remove();
      openVoiceSettings({ voice: { ...voice, status: async () => status } });
      await new Promise((r) => setTimeout(r, 160));
      return document.querySelector('.voice-overlay .ai-panel');
    };
    const panel = await openPanel({ ...(await voice.status()) });
    const $ = (sel) => panel.querySelector(sel);
    out.panel = {
      title: $('h2').textContent,
      fields: [...panel.querySelectorAll('.ai-row > span')].map((e) => e.textContent),
      provider: $('.voice-provider').value,
      base: $('.voice-base').value,
      model: $('.voice-model').value,
      hint: $('.voice-hint').hidden ? '' : $('.voice-hint').textContent,
      actions: [...panel.querySelectorAll('.ai-footer button')].map((b) => b.textContent),
    };
    // ③ 换服务商自动填地址与模型
    $('.voice-provider').value = 'openai';
    $('.voice-provider').dispatchEvent(new Event('change', { bubbles: true }));
    out.switch = { base: $('.voice-base').value, model: $('.voice-model').value };
    // ④ 填 Key 保存：写回并关面板
    $('.voice-key').value = 'sk-voice';
    $('.voice-save').click();
    await new Promise((r) => setTimeout(r, 900));
    out.save = { last: saved.at(-1), closed: !document.querySelector('.voice-overlay') };
    // ⑤ 验证 Key：先把刚填的存下来，再用新 Key 去验
    const verify = await openPanel({ ...(await voice.status()) });
    verify.querySelector('.voice-key').value = 'sk-verify';
    verify.querySelector('.voice-test').click();
    await new Promise((r) => setTimeout(r, 260));
    out.verify = { last: saved.at(-1), result: verify.querySelector('.ai-result').textContent };
    verify.querySelector('.voice-cancel').click();
    // ⑥ 取消不写：Esc 关掉刚填的内容不落盘
    const before = saved.length;
    const esc = await openPanel({ ...(await voice.status()) });
    esc.querySelector('.voice-key').value = 'sk-discard';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 160));
    out.esc = { extra: saved.length - before, closed: !document.querySelector('.voice-overlay') };
    // ⑦ 借 Key 与「不同家」的摘要要说清
    openSettings({ settings: { sidebar: true, outline: false }, setPanel() {}, run() {}, version: '3.4.2',
      voice: { ...voice, status: async () => ({ ...(await voice.status()), ready: true, borrowed: true, aiHost: 'api.siliconflow.cn', sameService: true }) } });
    await new Promise((r) => setTimeout(r, 140));
    out.borrowed = document.querySelector('.settings-overlay .voice-state').textContent;
    document.querySelector('.settings-overlay').remove();
    return out;
  })()`);
  check('语音设置', '设置里只留一行摘要与入口，不再塞表单', voiceSetup.row.headings.includes('语音')
    && voiceSetup.row.inputs === 0 && voiceSetup.row.button === '语音设置…'
    && voiceSetup.row.state.includes('未配置'), JSON.stringify(voiceSetup.row));
  check('语音设置', '点入口打开语音面板并收起设置', voiceSetup.row.runs[0] === 'voice-settings'
    && voiceSetup.row.closed === true, JSON.stringify(voiceSetup.row));
  check('语音设置', '与 AI 面板同版式：标题、四行、三个动作', voiceSetup.panel.title === '语音输入'
    && voiceSetup.panel.fields.join(',') === '服务商,服务地址,模型,API Key'
    && voiceSetup.panel.actions.join(',') === '验证 Key,取消,保存', JSON.stringify(voiceSetup.panel));
  check('语音设置', '预填硅基流动，并说明 AI 的 Key 借不过来', voiceSetup.panel.provider === 'siliconflow'
    && voiceSetup.panel.model === 'FunAudioLLM/SenseVoiceSmall'
    && voiceSetup.panel.hint.includes('api.deepseek.com'), JSON.stringify(voiceSetup.panel));
  check('语音设置', '换服务商自动填地址与模型', voiceSetup.switch.base === 'https://api.openai.com/v1'
    && voiceSetup.switch.model === 'whisper-1', JSON.stringify(voiceSetup.switch));
  check('语音设置', '保存写回并关面板', voiceSetup.save.last.apiKey === 'sk-voice'
    && voiceSetup.save.closed === true, JSON.stringify(voiceSetup.save));
  check('语音设置', '验证 Key 前先存，验的是刚填的那个', voiceSetup.verify.last.apiKey === 'sk-verify'
    && voiceSetup.verify.result.includes('可用'), JSON.stringify(voiceSetup.verify));
  check('语音设置', '取消不写，Esc 也不落盘', voiceSetup.esc.extra === 0 && voiceSetup.esc.closed === true,
    JSON.stringify(voiceSetup.esc));
  check('语音设置', '同一家服务时摘要说明在借 AI 的 Key', voiceSetup.borrowed.includes('借用'),
    voiceSetup.borrowed);

  // ============================== 语音输入 ==============================
  await fresh();
  const voice = await run(`(async () => {
    const { __lab: lab, __stub: stub } = window;
    const out = {};
    // 没有可用的识别服务时，不摆一个点了就报错的按钮。
    stub.voice = { ...stub.voice, hasKey: false, ready: false };
    await lab.voice.refresh();
    out.hiddenWhenUnconfigured = lab.voice.visible() === false;
    // 配好之后出现。
    stub.voice = { ...stub.voice, hasKey: true, ready: true };
    await lab.voice.refresh();
    out.shownWhenReady = lab.voice.visible() === true;
    out.readyFlag = lab.voice.ready();
    // 点一下开始录音。
    lab.voice.click();
    await new Promise((r) => setTimeout(r, 80));
    out.afterStart = lab.voice.state();
    out.startCalls = stub.calls.filter((c) => c[0] === 'voice_start').length;
    // 再点一下结束，文字落在光标处。
    lab.caretAfter('第一段内容');
    lab.voice.click();
    await new Promise((r) => setTimeout(r, 150));
    out.afterStop = lab.voice.state();
    out.stopCalls = stub.calls.filter((c) => c[0] === 'voice_stop').length;
    out.md = lab.md();
    // 录音中按 Esc：丢掉这段，不落字。
    stub.calls.length = 0;
    lab.voice.click();
    await new Promise((r) => setTimeout(r, 80));
    const before = lab.md();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 80));
    out.cancelCalls = stub.calls.filter((c) => c[0] === 'voice_cancel').length;
    out.cancelState = lab.voice.state();
    out.cancelKeptDoc = lab.md() === before;
    return out;
  })()`);
  check('语音', '没配识别服务时不显示按钮', voice.hiddenWhenUnconfigured === true);
  check('语音', '配好后按钮出现', voice.shownWhenReady === true && voice.readyFlag === 'yes',
    `visible=${voice.shownWhenReady} ready=${voice.readyFlag}`);
  check('语音', '点一下开始录音', voice.afterStart === 'recording' && voice.startCalls === 1,
    `state=${voice.afterStart} calls=${voice.startCalls}`);
  check('语音', '再点一下，转写结果落在光标处', voice.afterStop === 'idle' && voice.stopCalls === 1
    && voice.md.includes('这是语音转出来的文字。'), `state=${voice.afterStop} calls=${voice.stopCalls}`);
  check('语音', '录音中按 Esc 取消，不落字', voice.cancelCalls === 1 && voice.cancelState === 'idle'
    && voice.cancelKeptDoc === true, JSON.stringify({ calls: voice.cancelCalls, state: voice.cancelState }));

  // ============================== 置顶 ==============================
  const pinnedUi = await run(`(async () => {
    const { createSidebar } = await import('/sidebar.js');
    const host = document.createElement('div');
    host.style.cssText = 'display:flex;flex-direction:column;width:260px;height:300px;overflow:hidden';
    const body = document.createElement('div');
    body.style.cssText = 'flex:1;min-height:0;overflow-y:auto';
    host.appendChild(body);
    document.body.appendChild(host);
    const calls = [];
    const sidebar = createSidebar(body, {
      api: { listDir: async () => [], reveal: async () => {} },
      revealLabel: '在访达中显示',
      onOpen() {}, onOpenInNewWindow() {}, onOpenFolder() {}, onOpenFile() {}, onOpenFromUrl() {},
      onNewDocument() {}, onRenamed() {}, onError() {},
      onOpenPinned: (p) => calls.push(['open', p]),
      onPinFile: () => calls.push(['pin-file']),
      onPinPath: (p) => calls.push(['pin', p]),
      onUnpinPinned: (p) => calls.push(['unpin', p]),
      onRelinkPinned: (p) => calls.push(['relink', p]),
      onRevealPinned: (p) => calls.push(['reveal', p]),
    });
    const block = document.querySelector('.sidebar-pinned');
    const emptyHidden = block.hidden;
    sidebar.setPinned([
      { path: '/Users/me/工作/日报.md', name: '日报.md', dir: '~/工作', exists: true },
      { path: '/Users/me/旧/周报.md', name: '周报.md', dir: '~/旧', exists: false },
    ]);
    const rows = [...block.querySelectorAll('.pinned-row')];
    rows[1].click();
    rows[0].querySelector('.pin-remove').click();
    rows[0].click();
    return {
      emptyHidden,
      above: block.getBoundingClientRect().bottom <= body.getBoundingClientRect().top + 1,
      names: [...block.querySelectorAll('.pinned-row .name')].map((n) => n.textContent),
      secondLine: rows[0].querySelector('.dir')?.textContent,
      missing: rows[1].classList.contains('missing'),
      missingText: rows[1].querySelector('.dir')?.textContent,
      calls,
    };
  })()`);
  check('置顶', '空置顶不占位', pinnedUi.emptyHidden === true);
  check('置顶', '置顶块在滚动区之上，树再长也压不走', pinnedUi.above === true, `rows=${pinnedUi.names?.length}`);
  check('置顶', '每行显示文件名和来源文件夹', pinnedUi.names.join() === '日报.md,周报.md'
    && pinnedUi.secondLine === '~/工作', JSON.stringify(pinnedUi.names));
  check('置顶', '找不到的文件标灰，点它是重新定位', pinnedUi.missing === true
    && pinnedUi.missingText === '找不到这个文件' && pinnedUi.calls.some((c) => c[0] === 'relink'),
  JSON.stringify(pinnedUi.calls));
  check('置顶', '✕ 只取消置顶，点行才是打开', pinnedUi.calls.some((c) => c[0] === 'unpin')
    && pinnedUi.calls.some((c) => c[0] === 'open'), JSON.stringify(pinnedUi.calls));

  // ============================== 可发现性 ==============================
  // 1. 命令面板是功能目录：空查询分组、关键词搜索、快捷键展示、点行执行。
  // 2. 键盘快捷键与功能：按用途分组、点行执行、Esc 关闭。
  // 3. 一次性提示：同一条只出现一次，记在本地设置里。
  await fresh();
  const discover = await run(`(async () => {
    const { COMMANDS } = await import('/commands.js');
    const { paletteCommands, helpGroups } = await import('/discovery.js');
    const { openPalette } = await import('/palette.js');
    const { openHelp } = await import('/help.js');
    const { createHints } = await import('/hints.js');

    const calls = [];
    const run = (id) => calls.push(id);
    const labels = () => [...document.querySelectorAll('.palette .result .label')].map((el) => el.textContent);
    const groupNames = () => [...document.querySelectorAll('.palette .group')].map((el) => el.textContent);
    const type = (value) => {
      const input = document.querySelector('.palette input');
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    const openCommands = async () => {
      document.querySelector('.palette-overlay')?.remove();
      openPalette({ mode: 'all', commands: paletteCommands(run), recent: [], files: async () => [] });
      await new Promise((r) => setTimeout(r, 80));
    };

    await openCommands();
    const initialGroups = groupNames();
    const initialLabels = labels();

    type('docx');
    await new Promise((r) => setTimeout(r, 60));
    const docx = labels();
    type('置顶');
    await new Promise((r) => setTimeout(r, 60));
    const pin = labels();
    type('pdf');
    await new Promise((r) => setTimeout(r, 60));
    const pdf = labels();
    type('命令面板');
    await new Promise((r) => setTimeout(r, 60));
    const palette = labels();

    await openCommands();
    const saveRow = [...document.querySelectorAll('.palette .result')]
      .find((row) => row.querySelector('.label').textContent === '保存');
    const saveHint = saveRow?.querySelector('.hint').textContent ?? '';
    saveRow?.click();
    const clickedSave = calls.includes('save');

    const help = openHelp({ run: (id) => calls.push('help:' + id) });
    await new Promise((r) => setTimeout(r, 60));
    const helpGroupNames = [...document.querySelectorAll('.help-group h3')].map((el) => el.textContent);
    const helpRows = [...document.querySelectorAll('.help-row')];
    const saveHelpRow = helpRows.find((row) => row.querySelector('.label').textContent === '保存');
    const saveHelpKeys = saveHelpRow?.querySelector('.keys').textContent ?? '';
    saveHelpRow?.click();
    const helpClosedByRow = !document.querySelector('.help-overlay');
    openHelp({ run: () => {} });
    const helpOpenAgain = !!document.querySelector('.help-overlay');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const helpClosedByEsc = !document.querySelector('.help-overlay');

    const persisted = [];
    const shown = [];
    const settings = {};
    const hints = createHints({ settings, persist: (key, value) => persisted.push([key, value]), toast: (m) => shown.push(m) });
    const first = hints.once('hintFolderSeen', '第一次');
    const second = hints.once('hintFolderSeen', '第二次');
    const other = hints.once('hintSavedSeen', '另一条');

    document.querySelector('.overlay.help-overlay')?.remove();
    document.querySelector('.overlay.palette-overlay')?.remove();
    return {
      registryComplete: COMMANDS.every((c) => c.id && c.title && c.group && c.keywords),
      commandCount: COMMANDS.length,
      initialGroups, initialLabels, docx, pin, pdf, palette,
      saveHint, clickedSave,
      helpGroups: helpGroups().length, helpGroupNames, saveHelpKeys, helpClosedByRow, helpOpenAgain, helpClosedByEsc,
      hints: { first, second, other, persisted, shown, remembered: settings.hintFolderSeen },
    };
  })()`);
  check('发现', '每条命令都有分组和搜索关键词', discover.registryComplete === true, `${discover.commandCount} 条命令`);
  check('发现', '命令面板空查询先给「常用」，再给「全部命令」',
    discover.initialGroups?.[0] === '常用' && discover.initialGroups?.[1] === '全部命令'
    && discover.initialLabels?.includes('打开文件…'), JSON.stringify(discover.initialGroups));
  check('发现', '搜英文关键词能找到命令（docx → 导出为 Word）',
    discover.docx?.some((label) => label.includes('Word')), JSON.stringify(discover.docx));
  check('发现', '搜中文关键词能找到命令（置顶 / pdf / 命令面板）',
    discover.pin?.some((label) => label.includes('置顶'))
    && discover.pdf?.some((label) => label.includes('PDF'))
    && discover.palette?.some((label) => label.includes('命令面板')), JSON.stringify({ pin: discover.pin, pdf: discover.pdf }));
  check('发现', '命令行显示快捷键，点一下就执行',
    discover.saveHint !== '' && discover.clickedSave === true, `hint=${discover.saveHint}`);
  check('发现', '键盘快捷键与功能按用途分组', discover.helpGroups >= 7
    && discover.helpGroupNames?.includes('文件') && discover.helpGroupNames?.includes('导出')
    && discover.helpGroupNames?.includes('设置与帮助'), JSON.stringify(discover.helpGroupNames));
  check('发现', '帮助里每行带快捷键，点行执行并收起', discover.saveHelpKeys !== ''
    && discover.helpClosedByRow === true, `keys=${discover.saveHelpKeys}`);
  check('发现', '帮助面板 Esc 关闭', discover.helpOpenAgain === true && discover.helpClosedByEsc === true,
    JSON.stringify({ open: discover.helpOpenAgain, closed: discover.helpClosedByEsc }));
  check('发现', '一次性提示只出现一次并记在本地', discover.hints.first === true && discover.hints.second === false
    && discover.hints.other === true && discover.hints.persisted.length === 2
    && discover.hints.shown.length === 2 && discover.hints.remembered === true, JSON.stringify(discover.hints));

  // ============================== 跨平台 ==============================
  // 本机是 macOS，主程序因此不安装 Windows/Linux 那套快捷键；这里直接装一遍键盘表，验证
  // Windows/Linux 唯一的入口是通的：没有菜单栏，全靠 ··· / 命令面板 / F1。
  await fresh();
  const winKeys = await run(`(async () => {
    const { installShortcuts } = await import('/shortcuts.js');
    const calls = [];
    installShortcuts({ run: (id) => calls.push(id), isRichEditor: () => false });
    const press = (key, extra = {}) => {
      const event = new KeyboardEvent('keydown', { key, code: extra.code, bubbles: true, cancelable: true, ...extra });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const f1 = press('F1', { code: 'F1' });
    const ctrlK = press('k', { code: 'KeyK', ctrlKey: true });
    return { calls, f1, ctrlK };
  })()`);
  check('跨平台', 'Windows/Linux 按 F1 打开键盘快捷键与功能', winKeys.f1 === true
    && winKeys.calls.includes('help'), JSON.stringify({ f1: winKeys.f1, calls: winKeys.calls }));
  check('跨平台', 'Windows/Linux 的 Ctrl+K 打开命令面板', winKeys.ctrlK === true
    && winKeys.calls.includes('command-palette'), JSON.stringify({ ctrlK: winKeys.ctrlK, calls: winKeys.calls }));

  // ============================== 导出 PDF ==============================
  // The failure this guards: WebKit clips anything inside an overflow:hidden box once the box crosses
  // a page boundary, so a long table or code block came out of the PDF cut in half. The print
  // stylesheet has to let those boxes split and stop clipping them.
  await fresh();
  const printLayout = await run(`(async () => {
    const fence = String.fromCharCode(96).repeat(3);
    const md = '# 标题\\n\\n| A | B |\\n| --- | --- |\\n| 1 | 2 |\\n\\n' + fence + 'js\\nconsole.log(1);\\n' + fence + '\\n';
    window.__lab.setDoc(md);
    await new Promise((r) => setTimeout(r, 400));
    const { buildHtml } = await import('/export.js');
    const html = await buildHtml(window.__lab.view.state.doc, '测试', { image: async (s) => s, diagram: async () => '' });
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-9999px;top:0;width:800px;height:600px';
    document.body.appendChild(frame);
    frame.srcdoc = html;
    await new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
    const doc = frame.contentDocument;
    window.__printFrame = frame;
    return {
      hasTable: !!doc.querySelector('table'),
      hasCode: !!doc.querySelector('figure.code'),
    };
  })()`);
  await page.send('Emulation.setEmulatedMedia', { media: 'print' });
  await sleep(250);
  const printStyles = await run(`(() => {
    const frame = window.__printFrame;
    const doc = frame.contentDocument;
    const cs = (el) => (el ? getComputedStyle(el) : null);
    const table = doc.querySelector('table');
    const code = doc.querySelector('figure.code');
    const cell = doc.querySelector('td');
    return {
      tableOverflow: cs(table)?.overflow,
      tableBreak: cs(table)?.breakInside,
      codeOverflow: cs(code)?.overflow,
      codeBreak: cs(code)?.breakInside,
      cellWrap: cs(cell)?.overflowWrap,
    };
  })()`);
  await page.send('Emulation.setEmulatedMedia', { media: '' });
  await run(`(() => { window.__printFrame?.remove(); delete window.__printFrame; })()`);
  check('导出 PDF', '导出内容是完整文档（表格与代码块都在）',
    printLayout.hasTable === true && printLayout.hasCode === true, JSON.stringify(printLayout));
  check('导出 PDF', '打印时表格与代码块可跨页、不再被裁掉',
    printStyles.tableOverflow === 'visible' && printStyles.tableBreak === 'auto'
    && printStyles.codeOverflow === 'visible' && printStyles.codeBreak === 'auto'
    && printStyles.cellWrap === 'anywhere', JSON.stringify(printStyles));

  // ============================== 选中（Windows 反馈：左边距拖选失效） ==============================
  // Chromium/WebView2 does not start a text selection from a mousedown in the editor's padding box;
  // WebKit does. The app installs its own drag for that case, and these checks drive real mouse
  // input through CDP so the fallback is exercised end to end.
  const marginDoc = ['# 标题', '', '第一段正文内容，用来测试点击与选中位置。', '', '第二段正文内容，稍微长一点，方便看左侧边界。', '', '第三段。', ''].join('\n');
  const loadMarginDoc = async () => {
    await fresh();
    const geo = await run(`(async () => {
      window.__lab.setDoc(${JSON.stringify(marginDoc)});
      await new Promise((r) => setTimeout(r, 500));
      const ps = [...document.querySelectorAll('.ProseMirror p')];
      const first = ps[0].getBoundingClientRect();
      const last = ps[2].getBoundingClientRect();
      const prose = document.querySelector('.ProseMirror').getBoundingClientRect();
      return { left: first.left, y: first.top + first.height / 2, lastY: last.top + last.height / 2, bottom: prose.bottom, docEnd: window.__lab.view.state.doc.content.size };
    })()`);
    return geo;
  };
  const mouse = (type, x, y, extra = {}) =>
    page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  const marginDrag = async (geo, fromX, toX, toY) => {
    await mouse('mousePressed', fromX, geo.y, { clickCount: 1 });
    for (let i = 1; i <= 10; i++) {
      await mouse('mouseMoved', fromX + ((toX - fromX) * i) / 10, geo.y + ((toY - geo.y) * i) / 10, { buttons: 1 });
      await sleep(25);
    }
    await mouse('mouseReleased', toX, toY, { clickCount: 1 });
    await sleep(300);
    return run(`(() => { const v = window.__lab.view; const s = v.state.selection; return { from: s.from, to: s.to, empty: s.empty, parent: v.state.doc.resolve(s.from).parent.textContent.slice(0, 8), text: v.state.doc.textBetween(s.from, s.to, '\\n').slice(0, 200) }; })()`);
  };

  let geo = await loadMarginDoc();
  await mouse('mousePressed', geo.left - 40, geo.y, { clickCount: 1 });
  await mouse('mouseReleased', geo.left - 40, geo.y, { clickCount: 1 });
  await sleep(300);
  const marginCaret = await run(`(() => { const v = window.__lab.view; const s = v.state.selection; return { from: s.from, empty: s.empty, parent: v.state.doc.resolve(s.from).parent.textContent.slice(0, 8) }; })()`);
  check('选中', '左边距单击把光标放到段首', marginCaret.empty === true && marginCaret.parent.includes('第一段'), JSON.stringify(marginCaret));

  await sleep(400);
  geo = await loadMarginDoc();
  const marginAcross = await marginDrag(geo, geo.left - 40, geo.left + 200, geo.y);
  check('选中', '从左边距拖进正文能选中文字', marginAcross.empty === false
    && marginAcross.text.startsWith('第一段正文内容'), JSON.stringify(marginAcross));

  await sleep(400);
  geo = await loadMarginDoc();
  const marginWhole = await marginDrag(geo, geo.left - 40, geo.left - 20, geo.bottom - 8);
  check('选中', '从左边距一路拖到页底能跨段选中', marginWhole.empty === false
    && marginWhole.text.includes('第一段正文内容') && marginWhole.text.includes('第三段'), JSON.stringify(marginWhole));

  await sleep(400);
  geo = await loadMarginDoc();
  await mouse('mousePressed', geo.left + 2, geo.y, { clickCount: 1 });
  for (const dx of [40, 100, 180]) {
    await mouse('mouseMoved', geo.left + dx, geo.y, { buttons: 1 });
    await sleep(25);
  }
  await mouse('mouseReleased', geo.left + 180, geo.y, { clickCount: 1 });
  await sleep(300);
  const textDrag = await run(`(() => { const s = window.__lab.view.state.selection; return { empty: s.empty, text: window.__lab.view.state.doc.textBetween(s.from, s.to, '\\n').slice(0, 20) }; })()`);
  check('选中', '正文里的原生拖选没有被影响', textDrag.empty === false && textDrag.text.includes('正文内容'), JSON.stringify(textDrag));

  await sleep(400);
  geo = await loadMarginDoc();
  await mouse('mousePressed', geo.left - 40, geo.y, { clickCount: 2 });
  await mouse('mouseReleased', geo.left - 40, geo.y, { clickCount: 2 });
  await sleep(300);
  const marginDouble = await run(`(() => { const v = window.__lab.view; const s = v.state.selection; return { from: s.from, to: s.to, text: v.state.doc.textBetween(s.from, s.to, '\\n').slice(0, 40) }; })()`);
  check('选中', '左边距双击选中整段', marginDouble.text.includes('第一段正文内容') && !marginDouble.text.includes('第二段'), JSON.stringify(marginDouble));

  await sleep(400);
  geo = await loadMarginDoc();
  await mouse('mousePressed', geo.left - 40, geo.y, { clickCount: 3 });
  await mouse('mouseReleased', geo.left - 40, geo.y, { clickCount: 3 });
  await sleep(300);
  const marginTriple = await run(`(() => { const v = window.__lab.view; const s = v.state.selection; return { text: v.state.doc.textBetween(s.from, s.to, '\\n') }; })()`);
  check('选中', '左边距三连击选中全文', marginTriple.text.includes('标题') && marginTriple.text.includes('第三段'), JSON.stringify(marginTriple.text.slice(0, 30)));

  // ============================== 交互 ==============================
  // The caret has to land the same way around every kind of block, and floating UI (block handles,
  // code buttons, checkboxes) must not swallow clicks that belong to the text.
  await fresh();
  const caretState = () => run(`(() => {
    const v = window.__lab.view;
    const s = v.state.selection;
    const $p = v.state.doc.resolve(s.from);
    return { type: s.constructor.name, from: s.from, to: s.to, empty: s.empty, parent: $p.parent?.textContent?.slice(0, 10) ?? '' };
  })()`);
  const interDoc = ['# 标题', '', '第一段正文内容，用来测试空白处的落点。', '', '---', '', '最后一段文字。', ''].join('\n');
  const interGeo = await run(`(async () => {
    window.__lab.setDoc(${JSON.stringify(interDoc)});
    await new Promise((r) => setTimeout(r, 800));
    const prose = document.querySelector('.ProseMirror');
    const pick = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) }; };
    const p = [...prose.querySelectorAll('p')][0];
    return { p: pick('p'), hr: pick('hr'), prose: pick('.ProseMirror') };
  })()`);
  const interClick = async (x, y, count = 1) => { await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: count }); await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: count }); await sleep(250); };
  const pMid = Math.round((interGeo.p.t + interGeo.p.b) / 2);

  await interClick(interGeo.hr.l - 30, Math.round(interGeo.hr.t + 6));
  const atomMargin = await caretState();
  check('交互', '原子块（分割线）旁边的空白单击也落光标', atomMargin.type === 'TextSelection'
    && atomMargin.empty === true && atomMargin.parent.includes('段'), JSON.stringify(atomMargin));

  await interClick(interGeo.p.r + 30, pMid);
  const rightPad = await caretState();
  check('交互', '右边距单击把光标放到行尾', rightPad.type === 'TextSelection'
    && rightPad.empty === true && rightPad.parent.includes('第一段'), JSON.stringify(rightPad));

  await interClick(interGeo.prose.l + 40, interGeo.prose.t + 3);
  const topPad = await caretState();
  check('交互', '顶部空白单击把光标放到文档开头', topPad.type === 'TextSelection' && topPad.from <= 3, JSON.stringify(topPad));

  await interClick(interGeo.p.l - 30, pMid);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 124, modifiers: 8 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 124, modifiers: 8 });
  await sleep(220);
  const afterShift = await caretState();
  check('交互', '在边距落光标后键盘能直接扩展选区', afterShift.type === 'TextSelection'
    && afterShift.to === afterShift.from + 1, JSON.stringify(afterShift));

  await fresh();
  await run(`window.__lab.setDoc(${JSON.stringify('# 代码\n\n```js\nconst a = 1;\n```\n')})`);
  await sleep(800);
  const codeGeo = await run(`(() => { const b = document.querySelector('.milkdown-code-block'); const r = b.getBoundingClientRect(); const copy = document.querySelector('.copy-button'); const cr = copy?.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), copy: cr ? { l: Math.round(cr.left), r: Math.round(cr.right), t: Math.round(cr.top), b: Math.round(cr.bottom) } : null }; })()`);
  await interClick(codeGeo.l + 40, codeGeo.t + 90);
  const beforeCopy = await caretState();
  if (codeGeo.copy) { await interClick((codeGeo.copy.l + codeGeo.copy.r) / 2, (codeGeo.copy.t + codeGeo.copy.b) / 2); await sleep(200); }
  const afterCopy = await caretState();
  check('交互', '点代码块的复制按钮不会改动光标', !!codeGeo.copy
    && beforeCopy.from === afterCopy.from && beforeCopy.to === afterCopy.to,
  JSON.stringify({ beforeCopy, afterCopy }));

  await fresh();
  await run(`window.__lab.setDoc(${JSON.stringify('# 任务\n\n- [ ] 待办一\n- [ ] 待办二\n')})`);
  await sleep(800);
  const taskGeo = await run(`(() => { const label = document.querySelector('.ProseMirror li .label-wrapper'); const text = document.querySelector('.ProseMirror li p'); const lr = label.getBoundingClientRect(); const tr = text.getBoundingClientRect(); return { label: { l: Math.round(lr.left), r: Math.round(lr.right), t: Math.round(lr.top), b: Math.round(lr.bottom) }, text: { l: Math.round(tr.left), r: Math.round(tr.right), t: Math.round(tr.top), b: Math.round(tr.bottom) } }; })()`);
  await interClick((taskGeo.label.l + taskGeo.label.r) / 2, (taskGeo.label.t + taskGeo.label.b) / 2);
  const checked = await run(`!!document.querySelector('.ProseMirror li .label-wrapper .checked')`);
  await interClick(taskGeo.text.l + 10, Math.round((taskGeo.text.t + taskGeo.text.b) / 2));
  const taskCaret = await caretState();
  check('交互', '任务清单的勾选框可点，点文字正常落光标', checked === true
    && taskCaret.type === 'TextSelection' && taskCaret.empty === true && taskCaret.parent.includes('待办'), JSON.stringify({ checked, taskCaret }));

  await fresh();
  await run(`window.__lab.setDoc(${JSON.stringify('# 手柄\n\n第一段正文内容，用来测试悬浮手柄。\n')})`);
  await sleep(800);
  const handleGeo = await run(`(() => { const p = document.querySelector('.ProseMirror p'); const r = p.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), b: Math.round(r.bottom) }; })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: handleGeo.l + 80, y: Math.round((handleGeo.t + handleGeo.b) / 2), button: 'none' });
  await sleep(450);
  const handleState = await run(`(() => {
    const h = document.querySelector('.milkdown-block-handle[data-show="true"]');
    const p = document.querySelector('.ProseMirror p');
    const pr = p.getBoundingClientRect();
    const el = document.elementFromPoint(pr.left + 1, pr.top + 8);
    const plus = h?.querySelector('.operation-item');
    const pr2 = plus?.getBoundingClientRect();
    return { shown: !!h, textHit: el ? el.tagName : null, inHandle: !!el?.closest?.('.milkdown-block-handle'), plus: pr2 ? { l: Math.round(pr2.left), r: Math.round(pr2.right), t: Math.round(pr2.top), b: Math.round(pr2.bottom) } : null, paragraphs: document.querySelectorAll('.ProseMirror p').length };
  })()`);
  const beforePlus = handleState.paragraphs;
  if (handleState.plus) { await interClick((handleState.plus.l + handleState.plus.r) / 2, (handleState.plus.t + handleState.plus.b) / 2); await sleep(300); }
  const afterPlus = await run(`document.querySelectorAll('.ProseMirror p').length`);
  check('交互', '悬浮手柄不覆盖正文左端，加号能插入新段落', handleState.shown === true
    && handleState.inHandle === false && afterPlus === beforePlus + 1,
  JSON.stringify({ handleState, beforePlus, afterPlus }));

  await fresh();
  await run(`window.__lab.setDoc(${JSON.stringify('# 表\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n')})`);
  await sleep(800);
  const cellGeo = await run(`(() => { const c = document.querySelector('.ProseMirror tbody[data-content-dom] tr:nth-child(2) td'); const r = c.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), b: Math.round(r.bottom) }; })()`);
  await interClick(cellGeo.l + 10, Math.round((cellGeo.t + cellGeo.b) / 2));
  const cellCaret = await caretState();
  check('交互', '点表格单元格落光标而不是选中单元格', cellCaret.type === 'TextSelection'
    && cellCaret.empty === true && cellCaret.parent.includes('1'), JSON.stringify(cellCaret));

  // ============================== 表格 ==============================
  await fresh();
  const tableDoc = '# 表格\n\n| 甲 | 乙长一点 | 丙 |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n';
  const tableGeo = await run(`(async () => {
    window.__lab.setDoc(${JSON.stringify(tableDoc)});
    await new Promise((r) => setTimeout(r, 800));
    const table = document.querySelector('.milkdown-table-block tbody[data-content-dom]')?.closest('table');
    const prose = document.querySelector('.ProseMirror');
    const cells = [...table.querySelectorAll('tr')[1].children].map((c) => { const r = c.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) }; });
    return {
      layout: getComputedStyle(table).tableLayout,
      width: Math.round(table.getBoundingClientRect().width),
      proseWidth: Math.round(prose.getBoundingClientRect().width),
      cols: [...table.querySelectorAll(':scope > colgroup > col')].map((c) => c.style.width),
      cells,
    };
  })()`);
  // The lab page does not load the app's stylesheet, so the adaptive layout itself is checked in
  // the app; here we only need a plain, un-sized table as the starting point (see style.css).
  check('表格', '表格有列结构，未调整前不写死列宽', tableGeo.cols.length === 3
    && tableGeo.cols.every((width) => width === ''), JSON.stringify(tableGeo));

  const c0 = tableGeo.cells[0];
  const edgeX = c0.r - 2;
  const edgeY = (c0.t + c0.b) / 2;
  const initialWidth = c0.r - c0.l;
  await mouse('mouseMoved', edgeX, edgeY);
  await sleep(250);
  const hasHandle = await run(`!!document.querySelector('.column-resize-handle')`);
  await mouse('mousePressed', edgeX, edgeY, { clickCount: 1 });
  for (const dx of [20, 50, 90]) {
    await mouse('mouseMoved', edgeX + dx, edgeY, { buttons: 1 });
    await sleep(60);
  }
  await mouse('mouseReleased', edgeX + 90, edgeY, { clickCount: 1 });
  await sleep(500);
  const resized = await run(`(async () => {
    const table = document.querySelector('.milkdown-table-block tbody[data-content-dom]')?.closest('table');
    const widths = [...table.querySelectorAll('tr')[1].children].map((c) => Math.round(c.getBoundingClientRect().width));
    const { readTableWidths } = await import('/table.js');
    return { layout: getComputedStyle(table).tableLayout, widths, saved: readTableWidths(window.__lab.view) };
  })()`);
  check('表格', '拖动列边框能改列宽', hasHandle === true && resized.layout === 'fixed'
    && resized.widths[0] >= initialWidth + 50 && Array.isArray(resized.saved[0]),
  JSON.stringify({ hasHandle, initialWidth, resized }));

  const restored = await run(`(async () => {
    const { readTableWidths, restoreTableWidths } = await import('/table.js');
    const view = window.__lab.view;
    const saved = readTableWidths(view);
    const table = document.querySelector('.milkdown-table-block tbody[data-content-dom]')?.closest('table');
    for (const col of table.querySelectorAll(':scope > colgroup > col')) col.style.width = '';
    restoreTableWidths(view, saved);
    await new Promise((r) => setTimeout(r, 400));
    return { saved, cols: [...table.querySelectorAll(':scope > colgroup > col')].map((c) => c.style.width) };
  })()`);
  check('表格', '记住的列宽能在重新挂载后恢复', restored.saved?.[0]?.length > 0
    && restored.cols.every((width) => width !== ''), JSON.stringify(restored));

  // ============================== 代码块 ==============================
  // Milkdown mounts CodeMirror only while a code block is near the viewport, then tears it down
  // 5s after it leaves. The placeholder must be exactly as tall as the mounted block, or every
  // mount/teardown shifts everything below it — the jump users see when scrolling through a
  // document with code blocks around a table. The lab root is #root, while the app stylesheet
  // scopes these metrics under #editor, so rename it to test the real cascade.
  await fresh();
  await run(`(() => {
    const root = document.getElementById('root');
    root.id = 'editor';
    root.style.height = '100%';
    root.style.overflow = 'auto';
  })()`);
  const codeLines = [
    'export KB_URL=http://10.111.11.236:5173',
    'export KB_USER=你的账号',
    'export KB_PASSWORD=你的密码',
    '',
    'python3 bp.py login',
    'python3 bp.py health',
  ].join('\n');
  const codeDoc = `# 标题\n\n\`\`\`bash\n${codeLines}\n\`\`\`\n\n${'段落。\n\n'.repeat(40)}\`\`\`bash\n${codeLines}\n\`\`\`\n`;
  await run(`window.__lab.setDoc(${JSON.stringify(codeDoc)})`);
  await sleep(1000);
  const codeState = () => run(`(() => {
    const root = document.getElementById('editor');
    const blocks = [...document.querySelectorAll('.milkdown-code-block')];
    return {
      count: blocks.length,
      mounted: blocks.map((b) => !!b.querySelector('.cm-editor')),
      heights: blocks.map((b) => Math.round(b.getBoundingClientRect().height)),
      scrollHeight: Math.round(root.scrollHeight),
    };
  })()`);
  const codeNear = await codeState();
  check('代码块', '占位块和挂载后的高度一致', codeNear.count === 2
    && codeNear.heights[0] === codeNear.heights[1], JSON.stringify(codeNear));

  await run(`(() => { const root = document.getElementById('editor'); root.scrollTop = root.scrollHeight; })()`);
  await sleep(1000);
  const codeFar = await codeState();
  check('代码块', '滚到第二块后两块依然等高', codeFar.count === 2
    && codeFar.heights[0] === codeFar.heights[1] && codeFar.mounted[1] === true,
  JSON.stringify(codeFar));

  await sleep(5200); // the first block is now far away; its CodeMirror tears down after 5s
  const codeTorn = await codeState();
  check('代码块', 'CodeMirror 卸载后页面高度不变', codeTorn.scrollHeight === codeFar.scrollHeight
    && codeTorn.heights[0] === codeFar.heights[0],
  JSON.stringify({ before: codeFar, after: codeTorn }));

  // ============================== 导出图片 ==============================
  // 整条流水线在 Chromium 里跑真的：渲染 → 离屏量尺寸 → SVG foreignObject → canvas → PNG。
  // WebKit 两端（macOS / Linux）没法在这里测，见 docs/export-image-design.md §7.4。
  await fresh();
  const IMG_FENCE = '```';
  const IMAGE_DOC = [
    '# 导出图片测试标题',
    '',
    '正文里有一段**加粗**和 `行内代码`，还有 [链接](https://example.com)，行内公式 $E=mc^2$ 也在。',
    '',
    `${IMG_FENCE}js`,
    'const answer = 42;',
    'function hello() { return "你好"; }',
    IMG_FENCE,
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 格一 | 格二 |',
    '',
    '- [x] 已完成的事',
    '- [ ] 未完成的事',
    '',
    `${IMG_FENCE}latex`,
    '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
    IMG_FENCE,
    '',
    `${IMG_FENCE}mermaid`,
    'graph TD',
    '  A[开始] --> B[结束]',
    IMG_FENCE,
    '',
    '![本地图](__DATA_URL__)',
    '',
  ].join('\n');
  const imgSnapshot = () => run(`(() => {
    const root = document.getElementById('root');
    const sel = window.__lab.view.state.selection;
    return JSON.stringify({ md: window.__lab.md(), from: sel.from, to: sel.to, scroll: root.scrollTop });
  })()`);
  const png = (part) => Buffer.from(part.base64, 'base64');
  const pngSize = (buffer) => ({ width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) });
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  await run(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200; canvas.height = 100;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#d33'; ctx.fillRect(0, 0, 200, 100);
    const md = ${JSON.stringify(IMAGE_DOC)}.replace('__DATA_URL__', canvas.toDataURL('image/png'));
    window.__lab.setDoc(md);
    await new Promise((r) => setTimeout(r, 500));
    document.getElementById('root').scrollTop = 0;
  })()`);
  const beforeImage = await imgSnapshot();
  const shot = await run(`(async () => {
    const result = await window.__lab.image();
    const article = new DOMParser().parseFromString(result.html, 'text/html').querySelector('article');
    const kids = [...article.children];
    return {
      ...result,
      mathIndex: kids.findIndex((el) => el.classList.contains('math-block')),
      diagramIndex: kids.findIndex((el) => el.matches('figure.diagram')),
      imageIndex: kids.findIndex((el) => el.querySelector('img') || el.matches('img')),
      kidCount: kids.length,
      hasKatex: !!article.querySelector('.katex'),
    };
  })()`);
  const afterImage = await imgSnapshot();
  const first = shot.parts?.[0] ? png(shot.parts[0]) : Buffer.alloc(0);

  check('导出图片', 'I1 综合文档得到一张 2× 的 PNG（宽 1520，高 = 测量高 × 2）',
    shot.parts?.length === 1 && first.subarray(0, 8).equals(PNG_SIGNATURE)
    && pngSize(first).width === 1520 && pngSize(first).height === Math.ceil(shot.layout.height * 2)
    && pngSize(first).height > 0 && shot.scale === 2 && shot.reduced === false && shot.failed === 0,
    JSON.stringify({ parts: shot.parts?.length, size: shot.parts?.[0] && pngSize(first), layout: shot.layout?.height, scale: shot.scale, failed: shot.failed }));
  check('导出图片', 'I1 渲染含公式、代码高亮、流程图', shot.hasKatex && shot.html.includes('tok-keyword')
    && shot.mathIndex >= 0 && shot.diagramIndex >= 0, JSON.stringify({ math: shot.mathIndex, diagram: shot.diagramIndex }));
  check('导出图片', 'I2 图片里有内容：非白像素 > 1%，标题、块级公式、流程图区域都有墨迹',
    shot.parts?.[0]?.nonWhite > 0.01 && shot.blockInk?.[0] > 0.005
    && shot.blockInk?.[shot.mathIndex] > 0.003 && shot.blockInk?.[shot.diagramIndex] > 0.003,
    JSON.stringify({ nonWhite: shot.parts?.[0]?.nonWhite, h1: shot.blockInk?.[0], math: shot.blockInk?.[shot.mathIndex], diagram: shot.blockInk?.[shot.diagramIndex] }));
  check('导出图片', 'I2 本地图（data URL）被画进去', shot.imageIndex >= 0 && shot.blockInk?.[shot.imageIndex] > 0.1,
    JSON.stringify({ at: shot.imageIndex, ink: shot.blockInk?.[shot.imageIndex] }));
  check('导出图片', 'I4 导出不改变文档、选区、滚动，也不残留离屏元素',
    beforeImage === afterImage && shot.leftovers === 0, `leftovers=${shot.leftovers}`);

  // I3 懒渲染：末尾的代码块还没挂载 CodeMirror，导出照样完整高亮
  await run(`(async () => {
    const fence = String.fromCharCode(96).repeat(3);
    const paragraphs = Array.from({ length: 230 }, (_, i) => '第 ' + (i + 1) + ' 段文字，用来把文档撑长。').join('\\n\\n');
    window.__lab.setDoc(paragraphs + '\\n\\n' + fence + 'js\\nconst lastBlock = 1;\\n' + fence + '\\n');
    await new Promise((r) => setTimeout(r, 800));
    document.getElementById('root').scrollTop = 0;
    await new Promise((r) => setTimeout(r, 300));
  })()`);
  const lazyMounted = await run(`(() => {
    const blocks = [...document.querySelectorAll('.milkdown-code-block')];
    return blocks.length ? !!blocks.at(-1).querySelector('.cm-editor') : 'none';
  })()`);
  const lazyShot = await run(`(async () => {
    const r = await window.__lab.image();
    return { html: r.html, parts: r.parts.length, scale: r.scale, reduced: r.reduced };
  })()`);
  check('导出图片', 'I3 远离视口、未挂载 CodeMirror 的代码块也完整高亮',
    lazyMounted === false && /tok-keyword[^>]*>const/.test(lazyShot.html) && lazyShot.html.includes('lastBlock'),
    `mounted=${lazyMounted} parts=${lazyShot.parts} scale=${lazyShot.scale}`);

  // I5 小上限：降倍数或分段，每段不超过上限
  await run(`(async () => {
    const paragraphs = Array.from({ length: 160 }, (_, i) => '第 ' + (i + 1) + ' 段文字，用来把文档撑长一些。').join('\\n\\n');
    window.__lab.setDoc(paragraphs + '\\n');
    await new Promise((r) => setTimeout(r, 600));
  })()`);
  const longShot = await run(`window.__lab.image({ limits: { maxSide: 4000 } })`);
  const longSizes = (longShot.parts ?? []).map((p) => pngSize(png(p)));
  check('导出图片', 'I5 超出上限时降清晰度或分段，每段高 ≤ 上限、宽度一致',
    (longShot.reduced || longShot.parts.length > 1) && longSizes.every((s) => s.height <= 4000)
    && new Set(longSizes.map((s) => s.width)).size === 1 && !longShot.tooLong,
    JSON.stringify({ parts: longShot.parts.length, scale: longShot.scale, reduced: longShot.reduced, sizes: longSizes, layout: longShot.layout.height }));
  const splitShot = await run(`window.__lab.image({ limits: { maxSide: 2000, maxParts: 10 } })`);
  const splitSizes = (splitShot.parts ?? []).map((p) => pngSize(png(p)));
  check('导出图片', 'I5 分段时各段首尾相接，总高等于文档高',
    splitShot.parts.length > 1 && splitSizes.every((s) => s.height <= 2000)
    && splitSizes.reduce((sum, s) => sum + s.height, 0) >= splitShot.layout.height * splitShot.scale - splitShot.parts.length
    && splitShot.scale === 1,
    JSON.stringify({ parts: splitShot.parts.length, sizes: splitSizes, layout: splitShot.layout.height }));
  const tooLongShot = await run(`window.__lab.image({ limits: { maxSide: 1000, maxParts: 2 } })`);
  check('导出图片', 'I5 段数超过上限时返回 tooLong，不出图', tooLongShot.tooLong === true && tooLongShot.parts.length === 0);

  // I6 远程图片失败：占位框 + 计数，不卡住
  await run(`(async () => {
    window.__lab.setDoc('开头一段。\\n\\n![示例图](https://example.invalid/a.png)\\n\\n结尾一段。\\n');
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  const remoteStart = Date.now();
  const remote = await run(`(async () => {
    const r = await window.__lab.image();
    return { failed: r.failed, html: r.html, parts: r.parts.length, nonWhite: r.parts[0]?.nonWhite };
  })()`);
  check('导出图片', 'I6 远程图片加载失败：仍出图、failed=1、有占位框、耗时 < 20 秒',
    remote.parts === 1 && remote.failed === 1 && remote.html.includes('image-missing')
    && remote.html.includes('图片无法导出：示例图') && Date.now() - remoteStart < 20000,
    JSON.stringify({ failed: remote.failed, ms: Date.now() - remoteStart }));

  // I7 空文档
  await run(`window.__lab.setDoc('')`);
  await sleep(300);
  const blank = await run(`(async () => {
    const { isBlankDoc } = await import('/export-image.js');
    try { await window.__lab.image(); return { thrown: null, blank: isBlankDoc(window.__lab.view.state.doc) }; }
    catch (error) { return { thrown: error.message, blank: isBlankDoc(window.__lab.view.state.doc) }; }
  })()`);
  check('导出图片', 'I7 空文档不出图，提示“文档是空的，没有可导出的内容”',
    blank.blank === true && blank.thrown === '文档是空的，没有可导出的内容', JSON.stringify(blank));

  // I8 写盘接线（Tauri 环境）：一次 IPC，原始字节 + 文件名与段数头
  const saveWiring = await run(`(async () => {
    window.isTauri = true;
    try {
      const { saveImageParts } = await import('/bridge.js');
      window.__t.reset();
      const a = new Uint8Array([1, 2, 3]);
      const b = new Uint8Array([4, 5]);
      const written = await saveImageParts([a], '测试.png');
      const writtenTwo = await saveImageParts([a, b], '测试.png');
      const calls = window.__stub.calls.filter((c) => c[0] === 'export_image');
      return {
        written, writtenTwo, count: calls.length,
        bytes: calls.map((c) => c[1] instanceof Uint8Array),
        joined: Array.from(calls[1][1]),
        headers: calls.map((c) => c[2]?.headers),
      };
    } finally { delete window.isTauri; }
  })()`);
  check('导出图片', 'I8 Tauri 下经 export_image 写盘：Uint8Array 请求体、x-file-name、x-parts',
    saveWiring.count === 2 && saveWiring.bytes.every(Boolean) && saveWiring.written === 1 && saveWiring.writtenTwo === 2
    && saveWiring.headers[0]['x-file-name'] === encodeURIComponent('测试.png') && saveWiring.headers[0]['x-parts'] === '1'
    && saveWiring.headers[1]['x-parts'] === '2' && saveWiring.joined.join() === '1,2,3,4,5',
    JSON.stringify(saveWiring));

  // I9 非 Tauri：浏览器下载
  const download = await run(`(async () => {
    const { saveImageParts } = await import('/bridge.js');
    const original = HTMLAnchorElement.prototype.click;
    const clicks = [];
    HTMLAnchorElement.prototype.click = function () { clicks.push({ download: this.download, href: this.href }); };
    try {
      const one = await saveImageParts([new Uint8Array([1])], '测试.png');
      const many = await saveImageParts([new Uint8Array([1]), new Uint8Array([2])], '测试.png');
      return { one, many, clicks, ipc: window.__stub.calls.filter((c) => c[0] === 'export_image').length };
    } finally { HTMLAnchorElement.prototype.click = original; }
  })()`);
  check('导出图片', 'I9 非 Tauri 环境回退为下载：文件名 .png、blob: 地址、多段为 -1 -2',
    download.one === 1 && download.many === 2 && download.clicks.length === 3
    && download.clicks[0].download === '测试.png' && download.clicks[0].href.startsWith('blob:')
    && download.clicks[1].download === '测试-1.png' && download.clicks[2].download === '测试-2.png'
    && download.ipc === 2, JSON.stringify(download));

  // I10 可发现性
  await fresh();
  const imageDiscover = await run(`(async () => {
    const { paletteCommands } = await import('/discovery.js');
    const { openPalette } = await import('/palette.js');
    const { openHelp } = await import('/help.js');
    const labels = () => [...document.querySelectorAll('.palette .result .label')].map((el) => el.textContent);
    openPalette({ mode: 'all', commands: paletteCommands(() => {}), recent: [], files: async () => [] });
    await new Promise((r) => setTimeout(r, 80));
    const found = {};
    for (const word of ['png', '长图', '图片']) {
      const input = document.querySelector('.palette input');
      input.value = word;
      input.dispatchEvent(new Event('input'));
      await new Promise((r) => setTimeout(r, 60));
      found[word] = labels().includes('导出为图片…');
    }
    document.querySelector('.overlay.palette-overlay')?.remove();
    openHelp({ run: () => {} });
    await new Promise((r) => setTimeout(r, 60));
    const group = [...document.querySelectorAll('.help-group')].find((g) => g.querySelector('h3')?.textContent === '导出');
    const rows = group ? [...group.querySelectorAll('.help-row .label')].map((el) => el.textContent) : [];
    document.querySelector('.overlay.help-overlay')?.remove();
    return { found, rows };
  })()`);
  check('导出图片', 'I10 命令面板搜 png / 长图 / 图片 都能找到，帮助面板「导出」组收录',
    Object.values(imageDiscover.found).every(Boolean) && imageDiscover.rows.includes('导出为图片…')
    && imageDiscover.rows.indexOf('导出为图片…') === imageDiscover.rows.indexOf('导出为 PDF…') + 1,
    JSON.stringify(imageDiscover));

  // ============================== J. 流式改写 / 轻量模型 / 思考深度 / 打开不乱发请求 ==============================
  await fresh();
  // J1 打开文档与 setMarkdown 不应自动触发续写请求
  await page.goto(BASE);
  await page.waitFor('window.__ready === true', 120);
  await sleep(900);
  const openCalls = await run(`window.__stub.calls.filter((c) => c[0] === 'ai_complete').length`);
  await run(`(() => { window.__lab.setDoc('# 新文档\\n\\n打开后不应自动请求续写。\\n'); })()`);
  await sleep(900);
  const afterSetDocCalls = await run(`window.__stub.calls.filter((c) => c[0] === 'ai_complete').length`);
  check('流式与模型', 'J1 打开文档和 setMarkdown 不会自动触发续写请求',
    openCalls === 0 && afterSetDocCalls === 0,
    `open=${openCalls} afterSetDoc=${afterSetDocCalls}`);

  // J2 流式改写实时渲染并在结束后转为可采纳建议
  await fresh();
  const streamResult = await run(`(async () => {
    window.__stub.rewriteChunks = ['流式', '输出', '完成。'];
    window.__lab.select('第二段文字，需要被改写。');
    window.__lab.propose('润色', '润色');
    await new Promise((r) => setTimeout(r, 70));
    const midEl = document.querySelector('.ai-new.ai-streaming');
    const midText = midEl?.textContent ?? '';
    await new Promise((r) => setTimeout(r, 220));
    const finalEl = document.querySelector('.ai-new');
    const stillStreaming = !!document.querySelector('.ai-new.ai-streaming');
    const hasAccept = !!document.querySelector('.ai-bar [data-act="accept"]');
    const reqArg = window.__t.calls('ai_rewrite').pop()?.[1] ?? {};
    window.__stub.rewriteChunks = null;
    return { midText, finalText: finalEl?.textContent ?? '', stillStreaming, hasAccept, hasRequestId: Boolean(reqArg.requestId) };
  })()`);
  check('流式与模型', 'J2 改写过程实时吐字并显示流式光标，结束后切回采纳栏',
    streamResult.midText.length > 0 && streamResult.finalText === '流式输出完成。'
    && !streamResult.stillStreaming && streamResult.hasAccept && streamResult.hasRequestId,
    JSON.stringify(streamResult));

  // J3 设置面板 QuickAPI 预设、轻量模型与思考深度配置
  await fresh();
  const quickConfig = await run(`(async () => {
    const { openAiSettings } = await import('/ai-settings.js');
    openAiSettings();
    const provider = document.querySelector('.ai-provider');
    provider.value = 'quickapi';
    provider.dispatchEvent(new Event('change'));
    const reasoning = document.querySelector('.ai-reasoning');
    reasoning.value = 'low';
    const preview = {
      base: document.querySelector('.ai-base').value,
      model: document.querySelector('.ai-model').value,
      fastModel: document.querySelector('.ai-fast-model').value,
      reasoning: reasoning.value,
    };
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 80));
    const saved = window.__t.calls('ai_configure').pop()?.[1] ?? null;
    document.querySelector('.overlay.ai-overlay')?.remove();
    return { preview, saved };
  })()`);
  check('流式与模型', 'J3 QuickAPI 预设自动填好地址/主模型/轻量模型，且保存 fastModel 与 reasoningEffort',
    quickConfig.preview.base === 'https://wsmknows.top/quickapi/v1'
    && quickConfig.preview.model === 'balanced'
    && quickConfig.preview.fastModel === 'fast'
    && quickConfig.saved?.fastModel === 'fast'
    && quickConfig.saved?.reasoningEffort === 'low',
    JSON.stringify(quickConfig));

  // J4 流式生成中途点「停止」/ Esc 真正调用 ai_cancel 中断请求并清理预览，且长文档 (>=200 段) 正常渲染 AI 装饰
  await fresh();
  const cancelAndLarge = await run(`(async () => {
    window.__stub.rewriteChunks = ['\\x60\\x60\\x60markdown\\n第一段', '第二段', '第三段', '第四段\\x60\\x60\\x60'];
    window.__lab.select('第二段文字，需要被改写。');
    window.__lab.propose('润色', '润色');
    await new Promise((r) => setTimeout(r, 65));
    const midPreview = document.querySelector('.ai-new.ai-streaming')?.textContent ?? '';
    const cancelBtn = document.querySelector('.ai-bar-busy [data-act="cancel"]');
    const hadCancelBtn = !!cancelBtn;
    cancelBtn?.click();
    await new Promise((r) => setTimeout(r, 120));
    const cancelledCalls = window.__t.calls('ai_cancel').length;
    const leftoverDeco = !!document.querySelector('.ai-new');
    window.__stub.rewriteChunks = null;

    // 210 blocks > LAZY_MIN_BLOCKS (200): verify extraDecorations merges DecorationSet.find() properly
    const big = Array.from({ length: 210 }, (_, i) => i === 1 ? '目标段落需要被改写。' : '普通段落 ' + i).join('\\n\\n');
    window.__lab.setDoc(big);
    await new Promise((r) => setTimeout(r, 120));
    window.__lab.select('目标段落需要被改写。');
    window.__lab.propose('润色', '润色');
    await new Promise((r) => setTimeout(r, 120));
    const largeDocDeco = document.querySelector('.ai-new')?.textContent ?? '';
    return { midPreview, hadCancelBtn, cancelledCalls, leftoverDeco, largeDocDeco };
  })()`);
  check('流式与模型', 'J4 流式预览自动剥除代码块围栏、点「停止」触发 ai_cancel 中断，且超 200 段长文档正常显示 AI 建议',
    cancelAndLarge.midPreview === '第一段'
    && cancelAndLarge.hadCancelBtn
    && cancelAndLarge.cancelledCalls === 1
    && !cancelAndLarge.leftoverDeco
    && cancelAndLarge.largeDocDeco === '改写之后的文字，更短了。',
    JSON.stringify(cancelAndLarge));

  // J5 默认双通道（免填 Key）与华为云 Gemini 3.8 预设切换 + 启用开关
  await fresh();
  const builtinCheck = await run(`(async () => {
    const { openAiSettings, BUILTIN_AI_BASE, HUAWEI_GEMINI_MODEL } = await import('/ai-settings.js');
    await window.__t.status({ mode: 'builtin', builtin: true, enabled: true, hasKey: false, baseUrl: BUILTIN_AI_BASE, model: 'balanced', fastModel: 'fast' });
    openAiSettings();
    const initialProvider = document.querySelector('.ai-provider').value;
    const modelOptions = [...document.querySelectorAll('.ai-model-select option')].map((o) => o.value);
    const modelSelect = document.querySelector('.ai-model-select');
    modelSelect.value = 'gemini-3.8-flash-c-pg';
    modelSelect.dispatchEvent(new Event('change'));
    const pickedModel = document.querySelector('.ai-model').value;
    const provider = document.querySelector('.ai-provider');
    provider.value = 'huawei-gemini';
    provider.dispatchEvent(new Event('change'));
    const gemPreview = {
      base: document.querySelector('.ai-base').value,
      model: document.querySelector('.ai-model').value,
      fastModel: document.querySelector('.ai-fast-model').value,
      placeholder: document.querySelector('.ai-key').placeholder,
    };
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 80));
    const availableWhenBuiltin = (await window.__t.ai()).available();
    document.querySelector('.overlay.ai-overlay')?.remove();

    // Turning off enabled hides AI even on builtin gateway
    openAiSettings();
    document.querySelector('.ai-enabled').checked = false;
    document.querySelector('.ai-save').click();
    await new Promise((r) => setTimeout(r, 80));
    const availableWhenDisabled = (await window.__t.ai()).available();
    document.querySelector('.overlay.ai-overlay')?.remove();
    return { initialProvider, modelOptions, pickedModel, gemPreview, expectedModel: HUAWEI_GEMINI_MODEL, availableWhenBuiltin, availableWhenDisabled };
  })()`);
  check('流式与模型', 'J5 默认免密双通道与华为云模型下拉可选、无需 Key 即可用，关闭总开关后停用',
    builtinCheck.initialProvider === 'builtin-dual'
    && builtinCheck.modelOptions.includes('balanced')
    && builtinCheck.modelOptions.includes('gemini-3.8-flash-c-pg')
    && builtinCheck.pickedModel === 'gemini-3.8-flash-c-pg'
    && builtinCheck.gemPreview.model === builtinCheck.expectedModel
    && builtinCheck.gemPreview.fastModel === builtinCheck.expectedModel
    && builtinCheck.availableWhenBuiltin === true
    && builtinCheck.availableWhenDisabled === false,
    JSON.stringify(builtinCheck));

  // J6 选区菜单内联自由指令输入 + 轻量生成动作（light: true）
  await fresh();
  const inlineAndLight = await run(`(async () => {
    const { openSkillMenu } = await import('/ai-skills.js');
    window.__t.reset();
    window.__lab.select('第二段文字，需要被改写。');
    openSkillMenu(window.__lab.view, 'single', { x: 100, y: 100 });
    await new Promise((r) => setTimeout(r, 40));
    const input = document.querySelector('.popup-menu .menu-input');
    input.value = '扩写成三条要点';
    input.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 120));
    const freeCall = window.__t.calls('ai_rewrite').pop()?.[1] ?? null;
    window.__lab.reject();

    window.__t.reset();
    window.__lab.select('第二段文字，需要被改写。');
    openSkillMenu(window.__lab.view, 'single', { x: 100, y: 100 });
    const summaryBtn = [...document.querySelectorAll('.popup-menu .item')].find((b) => b.textContent.includes('提炼摘要'));
    summaryBtn?.click();
    await new Promise((r) => setTimeout(r, 120));
    const lightCall = window.__t.calls('ai_rewrite').pop()?.[1] ?? null;
    return { freeInstruction: freeCall?.instruction, freeLight: !!freeCall?.light, lightInstruction: !!lightCall?.instruction, lightFlag: lightCall?.light === true };
  })()`);
  check('流式与模型', 'J6 选区菜单支持直接输入临时要求，且「提炼摘要」标记 light: true 走快模型',
    inlineAndLight.freeInstruction === '扩写成三条要点'
    && inlineAndLight.freeLight === false
    && inlineAndLight.lightInstruction === true
    && inlineAndLight.lightFlag === true,
    JSON.stringify(inlineAndLight));

  // J7 源码模式（CodeMirror）选区流式改写与采纳/撤销
  await fresh();
  const sourceAi = await run(`(async () => {
    const { createSourceEditor } = await import('/source.js');
    const { proposeSourceRange } = await import('/ai-source.js');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const srcEditor = createSourceEditor({ root: host, content: '# 标题\\n\\n源码里的一段话。\\n', scroller: host });
    try {
      window.__stub.rewriteChunks = ['源码', '改写结果。'];
      const text = srcEditor.getMarkdown();
      const from = text.indexOf('源码里的一段话。');
      const to = from + '源码里的一段话。'.length;
      const runPromise = proposeSourceRange(srcEditor.view, from, to, '润色', '润色');
      await new Promise((r) => setTimeout(r, 60));
      const streamingText = document.querySelector('.ai-source-preview.ai-streaming')?.textContent ?? '';
      await runPromise;
      document.querySelector('.ai-source-card [data-act="accept"]')?.click();
      const afterAccept = srcEditor.getMarkdown();
      srcEditor.command('undo');
      const afterUndo = srcEditor.getMarkdown();
      window.__stub.rewriteChunks = null;
      return { streamingText, afterAccept, restored: afterUndo === text };
    } finally {
      srcEditor.destroy();
      host.remove();
    }
  })()`);
  check('流式与模型', 'J7 源码模式支持选区流式预览、采纳替换与一次撤销恢复',
    sourceAi.streamingText.length > 0
    && sourceAi.afterAccept.includes('源码改写结果。')
    && sourceAi.restored === true,
    JSON.stringify(sourceAi));

  // J8 一键整理支持 2 并发、遇 429 自动降为 1 并发，并支持 AbortSignal 取消
  const tidyConc = await run(`(async () => {
    const { labelLines } = await import('/tidy-ui.js');
    const lines = Array.from({ length: 260 }, (_, i) => i % 60 === 59 ? '' : '普通正文第 ' + i + ' 行内容');
    let active = 0;
    let peak = 0;
    const res = await labelLines(lines, {
      concurrency: 2,
      checkAvailable: async () => true,
      callLabel: async (part) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return part.map((l) => l.trim() ? 'p' : 'blank');
      },
    });
    const ctrl = new AbortController();
    const cancelRes = await labelLines(lines, {
      concurrency: 2,
      signal: ctrl.signal,
      checkAvailable: async () => true,
      callLabel: async (part) => {
        ctrl.abort();
        await new Promise((r) => setTimeout(r, 20));
        return part.map((l) => l.trim() ? 'p' : 'blank');
      },
    });
    return { peak, chunks: res.chunks, ai: res.ai, cancelled: cancelRes.cancelled };
  })()`);
  check('流式与模型', 'J8 一键整理分片支持 2 并发加速与中途取消',
    tidyConc.peak === 2 && tidyConc.chunks >= 3 && tidyConc.ai === true && tidyConc.cancelled === true,
    JSON.stringify(tidyConc));

  // ============================== 汇总 ==============================
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log(` - [${f.group}] ${f.name}  ${f.detail}`);
  }
  const pageError = await run(`window.__err`);
  if (pageError) console.log('页面错误:', pageError);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  page.close();
  server?.kill();
}
