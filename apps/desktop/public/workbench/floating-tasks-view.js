/** 桌面独立悬浮后台任务窗纯视图层：支持样式 A 紧凑多任务卡片与样式 B 44px 极简环形进度胶囊。 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const KIND_PRIORITY = { attention: 0, running: 1, done: 2 };
const RING_RADIUS = 9;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export const FLOATING_WINDOW_LIMITS = Object.freeze({
  minWidth: 220,
  maxWidth: 380,
  minHeight: 44,
  maxHeight: 360,
});

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

/** 将窗口尺寸钳制在 Rust 契约允许的安全区间内。 */
export function clampWindowSize(width, height) {
  const w = Math.max(FLOATING_WINDOW_LIMITS.minWidth, Math.min(FLOATING_WINDOW_LIMITS.maxWidth, Math.ceil(Number(width) || 320)));
  const h = Math.max(FLOATING_WINDOW_LIMITS.minHeight, Math.min(FLOATING_WINDOW_LIMITS.maxHeight, Math.ceil(Number(height) || 64)));
  return { width: w, height: h };
}

/** 选出收起态胶囊优先展示的主任务（异常 > 运行中 > 已完成）。 */
export function pickPrimaryTask(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return null;
  return [...tasks].sort((a, b) => {
    const diff = (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9);
    if (diff !== 0) return diff;
    return 0; // 同级沿用汇总中心顺序，胶囊主项不随进度跳动。
  })[0];
}

/** 计算收起态胶囊的简短标题、百分比与按钮文案。 */
export function formatCapsuleSummary(tasks) {
  const primary = pickPrimaryTask(tasks);
  if (!primary) return null;
  const extraCount = Math.max(0, tasks.length - 1);
  const pct = primary.progress === null || primary.progress === undefined ? null : Math.max(0, Math.min(100, Math.round(Number(primary.progress))));
  const compactAction = primary.kind === 'attention'
    ? '立即处理'
    : primary.kind === 'done'
      ? '看结果'
      : '查看';
  return {
    primary,
    extraCount,
    pct,
    expandLabel: extraCount > 0 ? `+${extraCount} ▴` : '展开 ▴',
    actionLabel: compactAction,
  };
}

function buildRingIcon(kind, pct) {
  if (kind === 'attention') {
    const svg = svgEl('svg', { viewBox: '0 0 24 24', class: 'ft-capsule-icon is-attention', 'aria-hidden': 'true' });
    svg.append(
      svgEl('path', {
        d: 'M12 3.2L21.2 19.2C21.6 19.9 21.1 20.8 20.3 20.8H3.7C2.9 20.8 2.4 19.9 2.8 19.2L12 3.2Z',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linejoin': 'round',
      }),
      svgEl('line', { x1: '12', y1: '9.5', x2: '12', y2: '14.5', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' }),
      svgEl('circle', { cx: '12', cy: '17.4', r: '1.1', fill: 'currentColor' }),
    );
    return svg;
  }
  if (kind === 'done') {
    const svg = svgEl('svg', { viewBox: '0 0 24 24', class: 'ft-capsule-icon is-done', 'aria-hidden': 'true' });
    svg.append(
      svgEl('circle', { cx: '12', cy: '12', r: '9.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' }),
      svgEl('path', { d: 'M8 12.2L10.8 15L16.3 9.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
    );
    return svg;
  }
  const indeterminate = pct === null;
  const svg = svgEl('svg', {
    viewBox: '0 0 24 24',
    class: 'ft-ring' + (indeterminate ? ' is-indeterminate' : ''),
    'aria-hidden': 'true',
  });
  svg.append(svgEl('circle', {
    class: 'ft-ring-track',
    cx: '12',
    cy: '12',
    r: RING_RADIUS,
    fill: 'none',
    'stroke-width': '2.6',
  }));
  const dashOffset = indeterminate
    ? RING_CIRCUMFERENCE * 0.72
    : RING_CIRCUMFERENCE * (1 - pct / 100);
  svg.append(svgEl('circle', {
    class: 'ft-ring-value',
    cx: '12',
    cy: '12',
    r: RING_RADIUS,
    fill: 'none',
    'stroke-width': '2.6',
    'stroke-linecap': 'round',
    'stroke-dasharray': RING_CIRCUMFERENCE.toFixed(2),
    'stroke-dashoffset': dashOffset.toFixed(2),
  }));
  return svg;
}

function defaultCardActionLabel(task) {
  if (task.actionLabel) return task.actionLabel;
  if (task.kind === 'attention') return '立即处理';
  if (task.kind === 'done') return '看结果';
  return '查看任务';
}

function applyTheme(doc, theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  const root = doc?.documentElement;
  if (!root) return;
  root.dataset.workbenchTheme = normalized;
  root.classList.toggle('dark', normalized === 'dark');
}

/** 挂载桌面悬浮后台任务视图，提供状态更新、模式切换与实测尺寸上报。 */
export function mountFloatingTasksView(container, callbacks = {}) {
  const doc = container.ownerDocument || document;
  let state = {
    mode: 'expanded',
    snapshot: { theme: 'light', signature: '', attentionSignature: '', tasks: [] },
  };
  let lastReported = { mode: '', width: 0, height: 0 };
  let measureRaf = 0;

  const shell = el('div', 'ft-shell is-expanded');
  shell.setAttribute('role', 'region');
  shell.setAttribute('aria-label', 'DIY 工作台后台任务悬浮窗');
  container.replaceChildren(shell);

  const reportSize = (forceModeCallback = false) => {
    const rect = shell.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const { width, height } = clampWindowSize(rect.width, rect.height);
    const mode = state.mode === 'compact' ? 'compact' : 'expanded';
    const changed = mode !== lastReported.mode
      || Math.abs(width - lastReported.width) >= 1
      || Math.abs(height - lastReported.height) >= 1;
    if (!changed && !forceModeCallback) return;
    lastReported = { mode, width, height };
    if (forceModeCallback && typeof callbacks.onModeChange === 'function') {
      callbacks.onModeChange({ mode, width, height });
    } else if (typeof callbacks.onResize === 'function') {
      callbacks.onResize({ mode, width, height });
    } else if (typeof callbacks.onModeChange === 'function') {
      callbacks.onModeChange({ mode, width, height });
    }
  };

  const scheduleMeasure = (forceModeCallback = false) => {
    if (measureRaf) cancelAnimationFrame(measureRaf);
    measureRaf = requestAnimationFrame(() => {
      measureRaf = 0;
      reportSize(forceModeCallback);
    });
  };

  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => scheduleMeasure(false));
    resizeObserver.observe(shell);
  }

  // 非按钮区域按下左键启动原生窗口拖动，严禁吞掉按钮点击。
  const onMouseDown = event => {
    if (event.button !== 0) return;
    if (event.target?.closest?.('button, a, input, select, textarea, [data-no-drag]')) return;
    if (!event.target?.closest?.('[data-drag-region="1"]')) return;
    callbacks.onDragStart?.(event);
  };
  shell.addEventListener('mousedown', onMouseDown);

  function switchMode(nextMode) {
    const normalized = nextMode === 'compact' ? 'compact' : 'expanded';
    if (state.mode === normalized) return;
    state = { ...state, mode: normalized };
    render(true);
  }

  // 同一模式只挂载一次容器，任务增删或优先级改变时单独协调列表。
  let expanded, compact;
  function mountExpanded(tasks, snapshot) {
    const primary = pickPrimaryTask(tasks);
    const headerTone = primary?.kind || 'running';

    const card = el('section', `ft-card is-theme-${snapshot.theme}`);
    const head = el('header', 'ft-head');
    head.dataset.dragRegion = '1';

    const headLeft = el('div', 'ft-head-left');
    const dot = el('span', `ft-head-dot is-${headerTone}`);
    dot.setAttribute('aria-hidden', 'true');
    const heading = el('strong', 'ft-head-title', `DIY 工作台 · 后台任务 (${tasks.length})`);
    headLeft.append(dot, heading);

    const headActions = el('div', 'ft-head-actions');
    const collapseBtn = el('button', 'ft-head-btn', '收起');
    collapseBtn.type = 'button';
    collapseBtn.dataset.ftCollapse = '1';
    collapseBtn.setAttribute('aria-label', '收起为迷你胶囊');
    collapseBtn.onclick = () => switchMode('compact');

    const dismissBtn = el('button', 'ft-head-close', '×');
    dismissBtn.type = 'button';
    dismissBtn.dataset.ftDismiss = '1';
    dismissBtn.setAttribute('aria-label', '临时收起悬浮窗');
    dismissBtn.onclick = () => {
      const { snapshot } = state;
      const { tasks } = snapshot;
      const clearDone = tasks.length > 0 && tasks.every(t => t.kind === 'done');
      callbacks.onDismiss?.({ signature: snapshot.signature || '', clearDone });
    };

    headActions.append(collapseBtn, dismissBtn);
    head.append(headLeft, headActions);

    const list = el('div', 'ft-list');
    card.append(head, list);
    shell.className = 'ft-shell is-expanded';
    shell.dataset.mode = 'expanded';
    shell.replaceChildren(card);
    expanded = { card, dot, heading, list, rows: new Map() };
  }

  function createRow(task) {
    const item = el('article', 'ft-item');
    item.dataset.sourceId = task.sourceId;
    const top = el('div', 'ft-item-top');
    const meta = el('div', 'ft-item-meta');
    const badge = el('span'), title = el('span', 'ft-item-title');
    const button = el('button');
    button.type = 'button';
    button.dataset.ftOpen = task.sourceId;
    button.onclick = () => callbacks.onAction?.({ sourceId: task.sourceId, taskId: task.taskId });
    meta.append(badge, title);
    top.append(meta, button);
    item.append(top);
    const sub = el('div', 'ft-item-sub'), track = el('div', 'ft-track'), fill = el('div', 'ft-fill');
    track.append(fill);
    return { item, badge, title, button, sub, track, fill, prev: {} };
  }

  function updateRow(row, task) {
    const { item, badge, title, button, sub, track, fill, prev } = row;
    if (prev.kind !== task.kind) {
      item.className = 'ft-item is-' + task.kind;
      item.dataset.kind = task.kind;
      badge.className = 'ft-badge is-' + task.kind;
      button.className = 'ft-action-btn is-' + task.kind;
      if (task.kind === 'running') item.append(track);
      else track.remove();
    }
    if (prev.badge !== task.badge) badge.textContent = task.badge;
    if (prev.title !== task.title) title.title = title.textContent = task.title;
    if (prev.subtitle !== task.subtitle) {
      if (task.subtitle) {
        sub.title = sub.textContent = task.subtitle;
        if (!sub.parentNode) item.insertBefore(sub, track.parentNode ? track : null);
      } else sub.remove();
    }
    const label = defaultCardActionLabel(task);
    if (button.textContent !== label) button.textContent = label;
    if (prev.progress !== task.progress || prev.kind !== task.kind) {
      fill.classList.toggle('is-indeterminate', task.progress == null);
      fill.style.width = task.progress == null ? '' : task.progress + '%';
    }
    row.prev = task;
  }

  function renderExpanded(tasks, snapshot) {
    compact = null;
    if (!expanded) mountExpanded(tasks, snapshot);
    const { card, heading, dot, list, rows } = expanded;
    const tone = pickPrimaryTask(tasks).kind;
    if (!dot.classList.contains('is-' + tone)) dot.className = 'ft-head-dot is-' + tone;
    if (!card.classList.contains('is-theme-' + snapshot.theme)) card.className = 'ft-card is-theme-' + snapshot.theme;
    const text = 'DIY 工作台 · 后台任务 (' + tasks.length + ')';
    if (heading.textContent !== text) heading.textContent = text;
    const keys = tasks.map(t => JSON.stringify([t.sourceId, t.taskId]));
    for (const [key, row] of rows) {
      if (!keys.includes(key)) { row.item.remove(); rows.delete(key); }
    }
    tasks.forEach((task, i) => {
      const row = rows.get(keys[i]) || createRow(task);
      rows.set(keys[i], row);
      updateRow(row, task);
      if (list.children[i] !== row.item) {
        // 优先级变化时移动已有节点，支持 moveBefore 的宿主还可保留焦点。
        const before = list.children[i] || null;
        if (row.item.parentNode === list && list.moveBefore) list.moveBefore(row.item, before);
        else list.insertBefore(row.item, before);
      }
    });
  }

  function renderCompact(tasks) {
    expanded = null;
    const info = formatCapsuleSummary(tasks);
    if (compact && info && compact.kind === info.primary.kind) {
      const { primary, pct, expandLabel } = info;
      const { iconWrap, titleEl, expandBtn, openBtn, textWrap } = compact;
      if (titleEl.textContent !== primary.title) titleEl.title = titleEl.textContent = primary.title;
      if (expandBtn.textContent !== expandLabel) expandBtn.textContent = expandLabel;
      if (openBtn.dataset.ftOpen !== primary.sourceId) openBtn.dataset.ftOpen = primary.sourceId;
      if (compact.pct !== pct && primary.kind === 'running') {
        if (compact.pct === null || pct === null) iconWrap.replaceChildren(buildRingIcon(primary.kind, pct));
        else iconWrap.querySelector('.ft-ring-value').setAttribute('stroke-dashoffset', (RING_CIRCUMFERENCE * (1 - pct / 100)).toFixed(2));
        let value = textWrap.querySelector('.ft-capsule-pct');
        if (pct === null) value?.remove();
        else {
          if (!value) { value = el('span', 'ft-capsule-pct'); textWrap.append(value); }
          value.textContent = '· ' + pct + '%';
        }
        compact.pct = pct;
      }
      return;
    }
    if (!info) {
      shell.className = 'ft-shell is-empty';
      shell.dataset.mode = 'compact';
      shell.replaceChildren();
      return;
    }
    const { primary, pct, expandLabel, actionLabel } = info;
    const pill = el('section', `ft-capsule is-${primary.kind}`);
    pill.dataset.dragRegion = '1';
    pill.dataset.kind = primary.kind;

    const iconWrap = el('span', 'ft-capsule-lead');
    iconWrap.append(buildRingIcon(primary.kind, pct));

    const textWrap = el('div', 'ft-capsule-text');
    const titleEl = el('span', 'ft-capsule-title', primary.title);
    titleEl.title = primary.title;
    textWrap.append(titleEl);
    if (primary.kind === 'running' && pct !== null) {
      textWrap.append(el('span', 'ft-capsule-pct', `· ${pct}%`));
    }

    const controls = el('div', 'ft-capsule-actions');
    const expandBtn = el('button', 'ft-expand-btn', expandLabel);
    expandBtn.type = 'button';
    expandBtn.dataset.ftExpand = '1';
    expandBtn.setAttribute('aria-label', '展开后台任务卡片');
    expandBtn.onclick = () => switchMode('expanded');

    const openBtn = el('button', `ft-capsule-btn is-${primary.kind}`, actionLabel);
    openBtn.type = 'button';
    openBtn.dataset.ftOpen = primary.sourceId;
    openBtn.onclick = () => {
      const current = pickPrimaryTask(state.snapshot.tasks);
      if (current) callbacks.onAction?.({ sourceId: current.sourceId, taskId: current.taskId });
    };
    compact = { kind: primary.kind, pct, iconWrap, titleEl, expandBtn, openBtn, textWrap };

    controls.append(expandBtn, openBtn);
    pill.append(iconWrap, textWrap, controls);

    shell.className = 'ft-shell is-compact';
    shell.dataset.mode = 'compact';
    shell.replaceChildren(pill);
  }

  function render(forceModeCallback = false) {
    const snapshot = state.snapshot || { theme: 'light', signature: '', attentionSignature: '', tasks: [] };
    const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
    if (shell.dataset.theme !== snapshot.theme) {
      applyTheme(doc, snapshot.theme);
      shell.dataset.theme = snapshot.theme === 'dark' ? 'dark' : 'light';
    }
    if (!tasks.length) {
      expanded = compact = null;
      shell.className = 'ft-shell is-empty';
      shell.dataset.mode = state.mode;
      shell.replaceChildren();
      return;
    }
    if (state.mode === 'compact') {
      renderCompact(tasks);
    } else {
      renderExpanded(tasks, snapshot);
    }
    scheduleMeasure(forceModeCallback);
  }

  function setState(next) {
    if (!next || typeof next !== 'object') return;
    const mode = next.mode === 'compact' ? 'compact' : next.mode === 'expanded' ? 'expanded' : state.mode;
    const snapshot = next.snapshot && typeof next.snapshot === 'object' ? next.snapshot : state.snapshot;
    state = { mode, snapshot };
    render(false);
  }

  function dispose() {
    if (measureRaf) cancelAnimationFrame(measureRaf);
    measureRaf = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    shell.removeEventListener('mousedown', onMouseDown);
    container.replaceChildren();
  }

  return {
    setState,
    setMode: switchMode,
    getState: () => state,
    measureNow: () => reportSize(false),
    dispose,
  };
}
