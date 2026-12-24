// 事项 #421：桌面独立悬浮后台任务窗前端全量验收（汇总中心、纯正式零泄漏守卫、双形态 UI 与双主题对比度）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBackgroundTasksFloatHub } from '../public/workbench/background-tasks-float-hub.js';
import { clampWindowSize, formatCapsuleSummary, pickPrimaryTask } from '../public/workbench/floating-tasks-view.js';
import { createErpMatchingUi } from '../public/workbench/erp-matching-ui.js';
import { installWorkbenchBridge } from '../src/legacy/local-bridge.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const WORKBENCH_DIR = path.resolve(DESKTOP_DIR, 'public/workbench');

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function startStaticServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath === '/index.html') {
        // 真实复现桌面 index.html?view=floating-tasks 加载 endfield.css / endfield-workbench.css 的完整场景。
        const rawHtml = fs.readFileSync(path.join(DESKTOP_DIR, 'index.html'), 'utf8');
        const patched = rawHtml.replace(
          '<script type="module" src="/src/main.tsx"></script>',
          '<script type="module" src="/__floating-host-entry.js"></script>',
        );
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(patched);
        return;
      }
      if (urlPath === '/__floating-host-entry.js') {
        // 复刻 main.tsx + floating-tasks-window.ts 的透明隔离启动流程，直接挂载真实 floating-tasks-view.js。
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(`
          const root = document.getElementById('root');
          delete document.documentElement.dataset.workbenchDesign;
          document.documentElement.classList.add('floating-tasks-window');
          for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
            if (link.dataset.floatingTasksCss === '1') continue;
            link.disabled = true;
            link.remove();
          }
          for (const node of [document.documentElement, document.body, root]) {
            if (!node) continue;
            node.style.setProperty('background', 'transparent', 'important');
            node.style.setProperty('background-color', 'transparent', 'important');
            node.style.setProperty('background-image', 'none', 'important');
            node.style.setProperty('margin', '0', 'important');
            node.style.setProperty('padding', '0', 'important');
            node.style.setProperty('border', '0', 'important');
            node.style.setProperty('box-shadow', 'none', 'important');
          }
          const cssReady = new Promise(resolve => {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = '/workbench/floating-tasks.css';
            link.dataset.floatingTasksCss = '1';
            link.onload = () => resolve();
            link.onerror = () => resolve();
            document.head.append(link);
          });
          await cssReady;
          const { mountFloatingTasksView } = await import('/workbench/floating-tasks-view.js');
          window.__realIndexView = mountFloatingTasksView(root, {});
          window.__realIndexReady = true;
        `);
        return;
      }
      if (urlPath === '/floating-test.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN" class="floating-tasks-window" data-workbench-theme="light">
<head>
  <meta charset="utf-8" />
  <title>Floating Tasks Test</title>
  <link rel="stylesheet" href="/workbench/floating-tasks.css" />
  <style>
    body { padding: 16px !important; background: #eef1f5 !important; }
    html[data-workbench-theme="dark"] body { background: #0f1116 !important; }
  </style>
</head>
<body>
  <div id="root"></div>
</body>
</html>`);
        return;
      }
      if (urlPath.startsWith('/workbench/')) {
        const rel = urlPath.slice('/workbench/'.length);
        const target = path.resolve(WORKBENCH_DIR, rel);
        if (!target.startsWith(WORKBENCH_DIR) || !fs.existsSync(target)) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'content-type': MIME_MAP[ext] || 'application/octet-stream' });
        fs.createReadStream(target).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('静态隔离守卫：正式通用文件零 detail/doudian/抖店/详情图 泄漏，且 app.js 剥离后零残留', () => {
  const forbidden = /detail|doudian|抖店|详情图/i;
  for (const rel of [
    'public/workbench/background-tasks-float-hub.js',
    'public/workbench/floating-tasks-view.js',
    'public/workbench/floating-tasks.css',
    'src/floating-tasks-window.ts',
    'src/main.tsx',
  ]) {
    const content = fs.readFileSync(path.join(DESKTOP_DIR, rel), 'utf8');
    assert.equal(forbidden.test(content), false, `${rel} 不得包含任何测试版专属字样`);
  }

  // local-bridge.ts 中新加的 workbenchFloatingTasks 位于主窗通用区，且不包含测试版字段
  const bridge = fs.readFileSync(path.join(DESKTOP_DIR, 'src/legacy/local-bridge.ts'), 'utf8');
  assert.match(bridge, /targetWindow\.workbenchFloatingTasks\s*=\s*\{/);
  assert.match(bridge, /floating_tasks_sync/);
  assert.match(bridge, /floating-tasks:action/);

  // 模拟 vite-workbench.mjs 纯正式剥离，确认 app.js 零测试版残留
  const appJs = fs.readFileSync(path.join(WORKBENCH_DIR, 'app.js'), 'utf8');
  const stripped = appJs
    .replace(/\/\* DETAIL_LAB_ONLY \*\/[\s\S]*?\/\* END_DETAIL_LAB_ONLY \*\//g, '')
    .replace(/ *\/\/ DETAIL_LAB_BEGIN[\s\S]*?\/\/ DETAIL_LAB_END/, '')
    .replaceAll('detailPending()', 'false');
  assert.equal(
    /DETAIL_LAB|detailLab|detailMap|detailReplace|notifyDetailReplaceSaved|详情图定位/.test(stripped),
    false,
    '纯正式剥离后 app.js 不得残留测试版入口',
  );
  assert.match(stripped, /installBackgroundTasksFloatHub/);
});

test('local-bridge 仅为主窗安装 workbenchFloatingTasks，独立价格窗不暴露该桥', async () => {
  const calls = [];
  const mainFrame = {
    location: new URL('http://localhost:1420/workbench/index.html?workspace=nas'),
    fetch: async () => new Response('{}'),
    addEventListener: () => {},
  };
  await installWorkbenchBridge(mainFrame, {
    nasMain: true,
    invoke: async (command, args) => {
      calls.push({ command, args });
      return undefined;
    },
  });
  assert.equal(typeof mainFrame.workbenchFloatingTasks?.sync, 'function');
  await mainFrame.workbenchFloatingTasks.sync({ theme: 'dark', signature: 's1', attentionSignature: '', tasks: [] });
  assert.deepEqual(calls, [{
    command: 'floating_tasks_sync',
    args: { snapshot: { theme: 'dark', signature: 's1', attentionSignature: '', tasks: [] } },
  }]);

  const priceFrame = {
    location: new URL('http://localhost:1420/workbench/index.html?workspace=nas&window=price-profit'),
    fetch: async () => new Response('{}'),
    addEventListener: () => {},
  };
  await installWorkbenchBridge(priceFrame, { nasMain: true, invoke: async () => undefined });
  assert.equal(priceFrame.workbenchFloatingTasks, undefined);
});

test('汇总中心：多源排序（异常 > 运行中 > 已完成）、进度节流、状态跃迁即时推送、主题同步与动作路由', async () => {
  let clock = 1000;
  const synced = [];
  let actionListener = null;
  const listeners = new Map();
  const fakeDoc = {
    documentElement: {
      dataset: { workbenchTheme: 'light' },
      classList: { contains: () => false },
    },
  };
  const fakeWin = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name) { listeners.delete(name); },
  };

  const hub = createBackgroundTasksFloatHub({
    win: fakeWin,
    doc: fakeDoc,
    throttleMs: 180,
    now: () => clock,
    sync: snap => synced.push(structuredClone(snap)),
    listenAction: fn => {
      actionListener = fn;
      return () => { actionListener = null; };
    },
  });

  const opened = [];
  const dismissed = [];
  hub.registerSource('erp-matching', {
    onOpen: info => opened.push(['erp', info]),
    onDismiss: info => dismissed.push(['erp', info]),
  });
  hub.registerSource('batch-replace', {
    onOpen: info => opened.push(['batch', info]),
    onDismiss: info => dismissed.push(['batch', info]),
  });

  // 首次发布立即推送
  hub.publish('erp-matching', {
    taskId: 'erp-1',
    kind: 'done',
    badge: '已完成',
    title: 'ERP 匹配 · 12/12',
    subtitle: '全部匹配完成',
    progress: 100,
    countText: '12/12',
    updatedAt: 1000,
  });
  assert.equal(synced.length, 1);
  assert.equal(synced[0].theme, 'light');
  assert.equal(synced[0].tasks.length, 1);

  // 同载荷去重不重复发 IPC
  hub.publish('erp-matching', {
    taskId: 'erp-1',
    kind: 'done',
    badge: '已完成',
    title: 'ERP 匹配 · 12/12',
    subtitle: '全部匹配完成',
    progress: 100,
    countText: '12/12',
    updatedAt: 1000,
  });
  assert.equal(synced.length, 1);

  // 第二个源加入（结构变化）立即推送，且 running 排在 done 前面
  clock = 1020;
  hub.publish('batch-replace', {
    taskId: 'job-2',
    kind: 'running',
    badge: '运行中',
    title: '批量任务 · 1/4',
    subtitle: '处理第 1 项',
    progress: 20,
    countText: '1/4',
    updatedAt: 1020,
  });
  assert.equal(synced.length, 2);
  assert.deepEqual(synced[1].tasks.map(t => t.sourceId), ['batch-replace', 'erp-matching']);

  // 高频进度变化走 180ms 节流
  clock = 1050;
  hub.publish('batch-replace', {
    taskId: 'job-2',
    kind: 'running',
    badge: '运行中',
    title: '批量任务 · 1/4',
    subtitle: '处理第 1 项 35%',
    progress: 35,
    countText: '1/4',
    updatedAt: 1020,
  });
  assert.equal(synced.length, 2, '180ms 内同结构进度变化应节流合并');

  // 状态跃迁到 attention 时 0ms 立即推送，并更新 attentionSignature
  clock = 1070;
  hub.publish('batch-replace', {
    taskId: 'job-2',
    kind: 'attention',
    badge: '需处理',
    title: '批量任务 · 异常 1 条',
    subtitle: '等待人工核对',
    progress: 100,
    countText: '1/4',
    updatedAt: 1070,
  });
  assert.equal(synced.length, 3, '状态跃迁到 attention 必须 0ms 立即同步');
  assert.equal(synced[2].tasks[0].kind, 'attention');
  assert.ok(synced[2].attentionSignature.includes('batch-replace:job-2'));

  // 主题切换即时同步
  fakeDoc.documentElement.dataset.workbenchTheme = 'dark';
  listeners.get('workbench-ui-theme-applied')?.();
  assert.equal(synced.length, 4);
  assert.equal(synced[3].theme, 'dark');

  // 动作路由：指定源、默认主任务、dismiss
  actionListener({ action: 'open', sourceId: 'erp-matching', taskId: 'erp-1' });
  actionListener({ action: 'open' });
  actionListener({ action: 'dismiss' });
  assert.equal(opened.length, 2);
  assert.equal(opened[0][0], 'erp');
  assert.equal(opened[1][0], 'batch');
  assert.equal(dismissed.length, 2);

  // clearAll 立即推空列表
  hub.clearAll();
  assert.equal(synced.at(-1).tasks.length, 0);
  hub.dispose();
  assert.equal(actionListener, null);
});

test('ERP 匹配 UI 接入汇总中心：运行中、待核验、完成留驻与精准唤醒', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const published = [];
  const fakeNode = () => ({
    hidden: true,
    className: '',
    dataset: {},
    innerHTML: '',
    classList: { toggle() {}, remove() {}, add() {} },
    setAttribute() {},
    replaceChildren() {},
    remove() {},
    append() {},
    onclick: null,
  });
  const fakeDoc = {
    body: fakeNode(),
    documentElement: { dataset: { workbenchTheme: 'light' }, classList: { contains: () => false } },
    createElement: () => fakeNode(),
    querySelector: () => null,
  };
  let openCalls = 0;
  let currentJob = {
    id: 'erp-job-7',
    active: true,
    phase: 'running',
    finished: 5,
    total: 10,
    items: [],
  };
  const hub = createBackgroundTasksFloatHub({
    win: { addEventListener() {}, removeEventListener() {} },
    doc: fakeDoc,
    throttleMs: 0,
    sync: snap => published.push(structuredClone(snap)),
  });
  globalThis.document = fakeDoc;
  globalThis.window = { workbenchBackgroundTasksHub: hub };

  try {
    const ui = createErpMatchingUi({
      storage: null,
      request: async ({ action }) => {
        if (action === 'match_status') return { job: currentJob, supportsReviewQueue: true };
        if (action === 'match_clear') return { job: null };
        if (action === 'status') return { connected: true, supportsShopMatching: true };
        return {};
      },
      openDialog: () => { openCalls++; },
      closeDialog: () => {},
      errorText: e => String(e),
      selectedIds: () => [],
      locateConfig: async () => {},
    });

    await new Promise(r => setTimeout(r, 30));
    const runningSnap = published.at(-1);
    assert.equal(runningSnap.tasks.length, 1);
    assert.equal(runningSnap.tasks[0].sourceId, 'erp-matching');
    assert.equal(runningSnap.tasks[0].kind, 'running');
    assert.equal(runningSnap.tasks[0].progress, 50);
    assert.equal(runningSnap.tasks[0].countText, '5/10');

    // 模拟任务完成后 clearTask -> 仍留驻一条 done 快照供桌面悬浮窗展示
    currentJob = {
      id: 'erp-job-7',
      active: false,
      phase: 'done',
      finished: 10,
      total: 10,
      actionCounts: { update: 4, already: 6 },
      items: [],
    };
    await new Promise(r => setTimeout(r, 680));
    const doneSnap = published.at(-1);
    assert.equal(doneSnap.tasks.length, 1);
    assert.equal(doneSnap.tasks[0].kind, 'done');
    assert.equal(doneSnap.tasks[0].actionLabel, '看结果');

    // 点 × dismiss 后清除完成态
    hub.handleAction({ action: 'dismiss', sourceId: 'erp-matching' });
    assert.equal(published.at(-1).tasks.length, 0);

    // 通过 hub 精准唤醒 ERP 弹窗（验证 Promise 由 hub 兜底，不产生未捕获异常）
    hub.handleAction({ action: 'open', sourceId: 'erp-matching' });
    assert.equal(openCalls, 1);
    await new Promise(r => setTimeout(r, 20));

    ui.dispose();
  } finally {
    hub.dispose();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('纯函数边界：clampWindowSize 与 formatCapsuleSummary 胶囊优先级与 +N ▴ 计算', () => {
  assert.deepEqual(clampWindowSize(100, 20), { width: 220, height: 44 });
  assert.deepEqual(clampWindowSize(500, 900), { width: 380, height: 360 });

  const tasks = [
    { sourceId: 'a', taskId: '1', kind: 'done', title: '任务A', progress: 100, updatedAt: 30 },
    { sourceId: 'b', taskId: '2', kind: 'running', title: '任务B', progress: 62, updatedAt: 20 },
  ];
  assert.equal(pickPrimaryTask(tasks).sourceId, 'b');
  const cap = formatCapsuleSummary(tasks);
  assert.equal(cap.expandLabel, '+1 ▴');
  assert.equal(cap.actionLabel, '查看');
  assert.equal(cap.pct, 62);

  const single = formatCapsuleSummary([{ sourceId: 'c', taskId: '3', kind: 'attention', title: '异常任务', progress: null, updatedAt: 50 }]);
  assert.equal(single.expandLabel, '展开 ▴');
  assert.equal(single.actionLabel, '立即处理');
  assert.equal(single.pct, null);
});

test('Playwright 双形态 UI + 双主题全控件对比度 >= 4.5 + 44px 胶囊高度 + 0 溢出 + 拖拽/交互验收', async () => {
  const { server, baseUrl } = await startStaticServer();
  let browser = null;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext({ viewport: { width: 420, height: 420 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/floating-test.html`, { waitUntil: 'domcontentloaded' });

    await page.evaluate(async () => {
      const { mountFloatingTasksView } = await import('/workbench/floating-tasks-view.js');
      window.__events = { mode: [], action: [], dismiss: [], drag: 0 };
      window.__view = mountFloatingTasksView(document.getElementById('root'), {
        onModeChange: payload => window.__events.mode.push(payload),
        onResize: payload => window.__events.mode.push(payload),
        onAction: payload => window.__events.action.push(payload),
        onDismiss: payload => window.__events.dismiss.push(payload),
        onDragStart: () => { window.__events.drag++; },
      });
    });

    const auditScenario = async (label, mode, snapshot) => {
      await page.evaluate(({ mode, snapshot }) => {
        window.__view.setState({ mode, snapshot });
      }, { mode, snapshot });
      await page.waitForTimeout(80);

      return await page.evaluate(name => {
        const parseColor = str => {
          const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (!m) return null;
          return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
        };
        const blend = (fg, bg) => ({
          r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
          g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
          b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
          a: 1,
        });
        const lum = c => {
          const f = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
        };
        const ratio = (c1, c2) => {
          const l1 = lum(c1), l2 = lum(c2);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const effectiveBg = node => {
          let cur = node;
          const layers = [];
          while (cur) {
            if (cur instanceof Element) {
              const c = parseColor(getComputedStyle(cur).backgroundColor);
              if (c && c.a > 0) layers.push(c);
              cur = cur.parentElement;
            } else break;
          }
          let bg = { r: 255, g: 255, b: 255, a: 1 };
          for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
          return bg;
        };

        const shell = document.querySelector('.ft-shell');
        const selectors = [
          '.ft-head-title', '.ft-head-btn', '.ft-head-close',
          '.ft-badge', '.ft-item-title', '.ft-item-sub', '.ft-action-btn',
          '.ft-capsule-title', '.ft-capsule-pct', '.ft-expand-btn', '.ft-capsule-btn',
        ];
        const contrasts = [];
        for (const sel of selectors) {
          for (const node of shell.querySelectorAll(sel)) {
            const st = getComputedStyle(node);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const fg = parseColor(st.color);
            const bg = effectiveBg(node);
            if (!fg) continue;
            contrasts.push({ sel, text: node.textContent.trim(), ratio: Number(ratio(fg, bg).toFixed(2)) });
          }
        }
        const capsule = shell.querySelector('.ft-capsule');
        const card = shell.querySelector('.ft-card');
        const overflow = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
        return {
          name,
          minContrast: Math.min(...contrasts.map(c => c.ratio)),
          contrasts,
          overflow,
          capsuleHeight: capsule ? Math.round(capsule.getBoundingClientRect().height) : null,
          cardWidth: card ? Math.round(card.getBoundingClientRect().width) : null,
          hasIndeterminateRing: Boolean(shell.querySelector('.ft-ring.is-indeterminate')),
          expandText: shell.querySelector('.ft-expand-btn')?.textContent?.trim() || null,
        };
      }, label);
    };

    const twoRunning = theme => ({
      theme,
      signature: 's-two-run',
      attentionSignature: '',
      tasks: [
        { sourceId: 'task-a', taskId: '1', kind: 'running', badge: '处理中', title: '批量任务 A · 3/6', subtitle: '「X400CG竖装无卡」· 正在处理 6/10 · 62%', progress: 62, countText: '3/6', actionLabel: '查看任务', dismissible: false, updatedAt: 200 },
        { sourceId: 'erp-matching', taskId: '2', kind: 'running', badge: '匹配中', title: 'ERP 匹配 · 8/12', subtitle: '英特尔官方旗舰店 · 后台匹配进行中', progress: 67, countText: '8/12', actionLabel: '查看', dismissible: false, updatedAt: 100 },
      ],
    });
    const attentionAndDone = theme => ({
      theme,
      signature: 's-att-done',
      attentionSignature: 'att-1',
      tasks: [
        { sourceId: 'task-a', taskId: '1', kind: 'attention', badge: '需处理', title: '批量任务 · 异常 1 条', subtitle: '「P80白」遇到二次确认弹窗，已暂停等待你核对', progress: 100, countText: '1/6', actionLabel: '立即处理', dismissible: true, updatedAt: 300 },
        { sourceId: 'erp-matching', taskId: '2', kind: 'done', badge: '已完成', title: 'ERP 匹配 · 12/12', subtitle: '全部匹配完成，点击可回到工作台查看详情', progress: 100, countText: '12/12', actionLabel: '看结果', dismissible: true, updatedAt: 200 },
      ],
    });
    const singleIndeterminate = theme => ({
      theme,
      signature: 's-single-indet',
      attentionSignature: '',
      tasks: [
        { sourceId: 'erp-matching', taskId: '3', kind: 'running', badge: '核验中', title: 'ERP 只读核验', subtitle: '正在核验远端结果…', progress: null, countText: '', actionLabel: '查看任务', dismissible: false, updatedAt: 400 },
      ],
    });
    const singleDone = theme => ({
      theme,
      signature: 's-single-done',
      attentionSignature: '',
      tasks: [
        { sourceId: 'erp-matching', taskId: '4', kind: 'done', badge: '已完成', title: 'ERP 匹配 · 12/12', subtitle: '全部完成', progress: 100, countText: '12/12', actionLabel: '看结果', dismissible: true, updatedAt: 500 },
      ],
    });

    const checks = [
      await auditScenario('expanded-running-light', 'expanded', twoRunning('light')),
      await auditScenario('expanded-running-dark', 'expanded', twoRunning('dark')),
      await auditScenario('expanded-att-done-light', 'expanded', attentionAndDone('light')),
      await auditScenario('expanded-att-done-dark', 'expanded', attentionAndDone('dark')),
      await auditScenario('compact-running-light', 'compact', twoRunning('light')),
      await auditScenario('compact-running-dark', 'compact', twoRunning('dark')),
      await auditScenario('compact-indeterminate-dark', 'compact', singleIndeterminate('dark')),
      await auditScenario('compact-attention-light', 'compact', attentionAndDone('light')),
      await auditScenario('compact-attention-dark', 'compact', attentionAndDone('dark')),
      await auditScenario('compact-done-light', 'compact', singleDone('light')),
      await auditScenario('compact-done-dark', 'compact', singleDone('dark')),
    ];

    for (const res of checks) {
      assert.ok(res.minContrast >= 4.5, `${res.name} 对比度不足：${JSON.stringify(res.contrasts)}`);
      assert.equal(res.overflow, 0, `${res.name} 存在横向溢出`);
      if (res.name.startsWith('expanded-')) assert.equal(res.cardWidth, 320, `${res.name} 卡片宽度应为 320px`);
      if (res.name.startsWith('compact-')) assert.equal(res.capsuleHeight, 44, `${res.name} 胶囊高度应为 44px`);
    }
    assert.equal(checks.find(c => c.name === 'compact-running-light').expandText, '+1 ▴');
    assert.equal(checks.find(c => c.name === 'compact-indeterminate-dark').hasIndeterminateRing, true);
    assert.equal(checks.find(c => c.name === 'compact-indeterminate-dark').expandText, '展开 ▴');

    // 验证交互：收起 -> 展开 -> 点击操作按钮 -> 点 × 关闭 -> 仅拖拽区域触发 drag
    await page.evaluate(snapshot => {
      window.__events = { mode: [], action: [], dismiss: [], drag: 0 };
      window.__view.setState({ mode: 'expanded', snapshot });
    }, twoRunning('light'));
    await page.waitForTimeout(40);

    // 拖拽头空白区 mousedown 应触发 drag；点按钮不应触发 drag
    await page.evaluate(() => {
      const head = document.querySelector('.ft-head');
      head.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      const btn = document.querySelector('[data-ft-collapse]');
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      btn.click();
    });
    // 等到视图和模式回调都收起，避免慢机上固定延时早于动画完成。
    await page.waitForFunction(() => document.querySelector('.ft-shell')?.dataset.mode === 'compact'
      && window.__events.mode.at(-1)?.mode === 'compact', null, { timeout: 5000 });
    const afterCollapse = await page.evaluate(() => ({
      mode: document.querySelector('.ft-shell').dataset.mode,
      drag: window.__events.drag,
      lastMode: window.__events.mode.at(-1),
    }));
    assert.equal(afterCollapse.mode, 'compact');
    assert.equal(afterCollapse.drag, 1, '只有非按钮拖拽区应触发 startDragging');
    assert.equal(afterCollapse.lastMode.mode, 'compact');

    // 胶囊内点「查看」与「+1 ▴」
    await page.evaluate(() => {
      document.querySelector('[data-ft-open]').click();
      document.querySelector('[data-ft-expand]').click();
    });
    await page.waitForTimeout(40);
    await page.evaluate(() => {
      document.querySelector('[data-ft-dismiss]').click();
    });
    const interaction = await page.evaluate(() => ({
      mode: document.querySelector('.ft-shell').dataset.mode,
      action: window.__events.action,
      dismiss: window.__events.dismiss,
    }));
    assert.equal(interaction.mode, 'expanded');
    assert.deepEqual(interaction.action, [{ sourceId: 'task-a', taskId: '1' }]);
    assert.deepEqual(interaction.dismiss, [{ signature: 's-two-run', clearDone: false }]);
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
});

test('Playwright 换图任务接入汇总中心：弹窗开着运行中即同步推送、转后台与精确唤醒', async () => {
  const { server, baseUrl } = await startStaticServer();
  let browser = null;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/floating-test.html`, { waitUntil: 'domcontentloaded' });

    const result = await page.evaluate(async () => {
      const { installBackgroundTasksFloatHub } = await import('/workbench/background-tasks-float-hub.js');
      const { createReplaceTaskController } = await import('/workbench/detail-replace-ui.js');
      const { replaceImageKey } = await import('/workbench/detail-replace-model.js');
      const synced = [];
      let actionHandler = null;
      window.workbenchFloatingTasks = {
        sync: snap => { synced.push(structuredClone(snap)); return Promise.resolve(); },
        listenAction: fn => { actionHandler = fn; return Promise.resolve(() => { actionHandler = null; }); },
      };
      const hub = installBackgroundTasksFloatHub(window);
      const shop = { id: 'intel', name: '英特尔官方旗舰店' };
      const cfg = {
        id: 'wb1-c1', shopId: 'intel', productId: 'wb1', product: '217木纹白',
        spu: '3833562956193464799', skuId: '1000101', name: '配置1', version: '进阶版',
        shortName: '配置1：测试主机', price: 3999, nasVersion: 1, workspaceOrder: 10,
        parts: [{ slot: 'CPU', name: 'i5-14490F', qty: 1, goodsId: '100' }],
      };
      const rec = {
        schema: 'doudian.detail-map.v1', shopId: 'intel', shop: shop.name,
        workbenchProductId: 'wb1', doudianProductId: '3833562956193464799',
        productId: '3833562956193464799', spu: '3833562956193464799',
        actualSpu: '3833562956193464799',
        detected: { productId: '3833562956193464799', shop: shop.name, spu: '3833562956193464799' },
        start: 2, counts: [1, 0], skippedConfigIds: [], loaded: 3, pending: false,
        specs: [], shared: [], warnings: [], differences: [],
        confirmedAt: '2026-12-24T01:00:00.000Z', updatedAt: '2026-12-24T01:00:00.000Z', reviewedDifferences: true,
        skus: [{
          skuId: '1000101', name: '配置1', names: ['配置1'],
          images: ['https://p3-aio.ecombdimg.com/ecom-shop-material/wb1_sku_1.png'],
          img: 'https://p3-aio.ecombdimg.com/ecom-shop-material/wb1_sku_1.png',
        }],
        detail: [1, 2, 3].map(i => ({ position: i, url: `https://p3-aio.ecombdimg.com/ecom-shop-material/wb1_img_${i}.png`, pending: false })),
      };
      let resolveTakeover = null;
      const ctrl = createReplaceTaskController({
        shop: () => shop,
        readFullConfigs: () => [cfg],
        readDirtyDraftIds: () => [],
        readLiveSnapshot: async link => ({ frozenBasis: link.frozenBasis, hasDirtyDraft: false }),
        ensureLinkLoaded: async () => {},
        readAddonSnapshot: () => [],
        readSavedRecord: async () => rec,
        saveDetailMapRecord: async (_, next) => next,
        renderReplaceAssets: async ({ targets }) => {
          const map = new Map();
          const sha = 'c'.repeat(64);
          const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
          for (const t of targets) {
            if (t.wantDetail) map.set('detail:' + t.configId, { kind: 'detail', width: 1000, height: 1396, bytes: 1024, mime: 'image/png', sha256: sha, base64: b64, fileName: 'd.png' });
            if (t.wantSku) map.set('sku:' + t.configId, { kind: 'sku', width: 1400, height: 1400, bytes: 1024, mime: 'image/png', sha256: sha, base64: b64, fileName: 's.png' });
          }
          return map;
        },
        invoke: async req => {
          if (req.action === 'replace-read-intents') return { intents: [] };
          if (req.action === 'replace-clear-intent' || req.action === 'replace-cleanup-staging') return { ok: true };
          if (req.action === 'replace-stage-asset') return { ok: true, fileName: req.fileName, sha256: req.sha256 };
          if (req.action === 'replace-takeover') {
            return await new Promise(resolve => { resolveTakeover = resolve; });
          }
          return null;
        },
        toast: () => {},
      });

      const prod = {
        shopId: 'intel', shop: shop.name, workbenchProductId: 'wb1',
        name: '217木纹白', spu: '3833562956193464799', doudianProductId: '3833562956193464799',
        skuIds: ['1000101'], versions: ['进阶版'], counts: [1, 0],
        configs: [cfg], record: rec,
      };
      await ctrl.openDialog({ productsList: [prod], selectedProductIds: ['wb1'], fullConfigs: [cfg] });
      const dlg = document.getElementById('dd-replace-dialog');
      dlg.querySelector('#ddr-run').click();
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const wait = () => {
          if (resolveTakeover) return resolve();
          if (Date.now() > deadline) {
            const job = ctrl.getCurrentJob();
            return reject(Error('takeover timeout: ' + JSON.stringify(job?.links?.map(l => ({ status: l.status, blockers: l.blockers })))));
          }
          setTimeout(wait, 15);
        };
        wait();
      });

      // 关键：此时弹窗仍在主窗内打开，汇总中心应已收到 running 任务，确保直接最小化主窗时立即浮出
      const snapWhileOpen = structuredClone(hub.getSnapshot());
      dlg.querySelector('#ddr-background').click();
      const closedToBg = !dlg.open;
      actionHandler({ action: 'open', sourceId: 'doudian-replace' });
      const reopenedByHub = dlg.open;

      // 结束任务清理
      const beforeKeys = rec.detail.map(d => replaceImageKey(d.url));
      resolveTakeover({ status: 'already_up_to_date', alreadyUpToDate: true, exposedToUser: false, beforeDetailKeys: beforeKeys, afterDetailKeys: beforeKeys, detailReplaced: [], skuReplaced: [], alreadySameDetailCount: 1, alreadySameSkuCount: 1 });
      await new Promise(r => setTimeout(r, 80));
      ctrl.dispose();
      hub.dispose();
      return {
        dialogWasOpen: true,
        runningPublishedWhileOpen: snapWhileOpen.tasks.some(t => t.sourceId === 'doudian-replace' && t.kind === 'running'),
        closedToBg,
        reopenedByHub,
        syncedCount: synced.length,
      };
    });

    assert.equal(result.runningPublishedWhileOpen, true, '弹窗开着运行中也必须同步推送 running 状态给桌面悬浮窗');
    assert.equal(result.closedToBg, true);
    assert.equal(result.reopenedByHub, true, '点击桌面悬浮窗动作应精准唤回换图弹窗');
    assert.ok(result.syncedCount >= 2);
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
});

test('Playwright 真实 index.html?view=floating-tasks（含 endfield.css 预载）透明底与无斜切角强断言回归', async () => {
  const { server, baseUrl } = await startStaticServer();
  let browser = null;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext({ viewport: { width: 420, height: 360 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/index.html?view=floating-tasks`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__realIndexReady === true);

    const scenarios = [
      {
        name: 'real-index-expanded-light',
        mode: 'expanded',
        snapshot: {
          theme: 'light',
          signature: 's-real-1',
          attentionSignature: '',
          tasks: [
            { sourceId: 'task-a', taskId: '1', kind: 'running', badge: '处理中', title: '后台任务 · 1/4', subtitle: '正在处理第 1 项…', progress: 28, countText: '1/4', actionLabel: '查看任务', dismissible: false, updatedAt: 200 },
          ],
        },
      },
      {
        name: 'real-index-expanded-dark',
        mode: 'expanded',
        snapshot: {
          theme: 'dark',
          signature: 's-real-2',
          attentionSignature: 'att-1',
          tasks: [
            { sourceId: 'task-a', taskId: '1', kind: 'attention', badge: '需处理', title: '后台任务 · 异常 1 条', subtitle: '遇到异常，请核对', progress: 100, countText: '1/4', actionLabel: '立即处理', dismissible: true, updatedAt: 300 },
            { sourceId: 'erp-matching', taskId: '2', kind: 'done', badge: '已完成', title: 'ERP 匹配 · 12/12', subtitle: '全部匹配完成', progress: 100, countText: '12/12', actionLabel: '看结果', dismissible: true, updatedAt: 200 },
          ],
        },
      },
      {
        name: 'real-index-compact-light',
        mode: 'compact',
        snapshot: {
          theme: 'light',
          signature: 's-real-3',
          attentionSignature: '',
          tasks: [
            { sourceId: 'task-a', taskId: '1', kind: 'running', badge: '处理中', title: '后台任务 · 3/6', subtitle: '62%', progress: 62, countText: '3/6', actionLabel: '查看任务', dismissible: false, updatedAt: 200 },
            { sourceId: 'erp-matching', taskId: '2', kind: 'running', badge: '匹配中', title: 'ERP 匹配 · 8/12', subtitle: '进行中', progress: 67, countText: '8/12', actionLabel: '查看', dismissible: false, updatedAt: 100 },
          ],
        },
      },
      {
        name: 'real-index-compact-dark',
        mode: 'compact',
        snapshot: {
          theme: 'dark',
          signature: 's-real-4',
          attentionSignature: 'att-2',
          tasks: [
            { sourceId: 'task-a', taskId: '1', kind: 'attention', badge: '需处理', title: '任务需人工处理 (1 条)', subtitle: '等待确认', progress: 100, countText: '1/4', actionLabel: '立即处理', dismissible: true, updatedAt: 300 },
          ],
        },
      },
    ];

    for (const sc of scenarios) {
      await page.evaluate(({ mode, snapshot }) => {
        window.__realIndexView.setState({ mode, snapshot });
      }, sc);
      await page.waitForTimeout(60);

      const audit = await page.evaluate(() => {
        const parseColor = str => {
          const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (!m) return null;
          return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
        };
        const blend = (fg, bg) => ({
          r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
          g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
          b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
          a: 1,
        });
        const lum = c => {
          const f = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
        };
        const ratio = (c1, c2) => {
          const l1 = lum(c1), l2 = lum(c2);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const effectiveBg = node => {
          let cur = node;
          const layers = [];
          while (cur) {
            if (cur instanceof Element) {
              const c = parseColor(getComputedStyle(cur).backgroundColor);
              if (c && c.a > 0) layers.push(c);
              cur = cur.parentElement;
            } else break;
          }
          let bg = { r: 255, g: 255, b: 255, a: 1 };
          for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
          return bg;
        };

        const htmlSt = getComputedStyle(document.documentElement);
        const bodySt = getComputedStyle(document.body);
        const rootSt = getComputedStyle(document.getElementById('root'));
        const shell = document.querySelector('.ft-shell');
        const buttons = [...shell.querySelectorAll('button')].map(btn => {
          const st = getComputedStyle(btn);
          return {
            text: btn.textContent.trim(),
            clipPath: st.clipPath,
            borderRadius: st.borderRadius,
            bg: st.backgroundColor,
            color: st.color,
          };
        });
        const selectors = [
          '.ft-head-title', '.ft-head-btn', '.ft-head-close',
          '.ft-badge', '.ft-item-title', '.ft-item-sub', '.ft-action-btn',
          '.ft-capsule-title', '.ft-capsule-pct', '.ft-expand-btn', '.ft-capsule-btn',
        ];
        const contrasts = [];
        for (const sel of selectors) {
          for (const node of shell.querySelectorAll(sel)) {
            const st = getComputedStyle(node);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const fg = parseColor(st.color);
            const bg = effectiveBg(node);
            if (!fg) continue;
            contrasts.push({ sel, text: node.textContent.trim(), ratio: Number(ratio(fg, bg).toFixed(2)) });
          }
        }
        const overflow = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
        return {
          workbenchDesign: document.documentElement.dataset.workbenchDesign ?? null,
          remainingStylesheets: [...document.querySelectorAll('link[rel="stylesheet"]')].map(l => l.getAttribute('href')),
          htmlBg: htmlSt.backgroundColor,
          htmlBgImg: htmlSt.backgroundImage,
          bodyBg: bodySt.backgroundColor,
          bodyBgImg: bodySt.backgroundImage,
          rootBg: rootSt.backgroundColor,
          rootBgImg: rootSt.backgroundImage,
          buttons,
          minContrast: Math.min(...contrasts.map(c => c.ratio)),
          contrasts,
          overflow,
        };
      });

      assert.equal(audit.workbenchDesign, null, `${sc.name} 不应保留 data-workbench-design`);
      assert.deepEqual(audit.remainingStylesheets, ['/workbench/floating-tasks.css'], `${sc.name} 仅应保留 floating-tasks.css`);
      assert.equal(audit.htmlBg, 'rgba(0, 0, 0, 0)', `${sc.name} html 必须完全透明`);
      assert.equal(audit.htmlBgImg, 'none', `${sc.name} html 不得有背景图`);
      assert.equal(audit.bodyBg, 'rgba(0, 0, 0, 0)', `${sc.name} body 必须完全透明`);
      assert.equal(audit.bodyBgImg, 'none', `${sc.name} body 不得有背景图`);
      assert.equal(audit.rootBg, 'rgba(0, 0, 0, 0)', `${sc.name} #root 必须完全透明`);
      assert.equal(audit.rootBgImg, 'none', `${sc.name} #root 不得有背景图`);
      assert.ok(audit.buttons.length >= 2, `${sc.name} 应渲染悬浮窗操作按钮`);
      for (const btn of audit.buttons) {
        assert.equal(btn.clipPath, 'none', `${sc.name} 按钮「${btn.text}」不得被斜切角覆盖`);
        assert.notEqual(btn.borderRadius, '0px', `${sc.name} 按钮「${btn.text}」必须保留圆角`);
      }
      assert.ok(audit.minContrast >= 4.5, `${sc.name} 对比度不足：${JSON.stringify(audit.contrasts)}`);
      assert.equal(audit.overflow, 0, `${sc.name} 存在横向溢出`);
    }
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
});
