/** 桌面主工作台通用后台任务状态汇总中心：零侵入汇总多任务源、同步深浅主题并分发悬浮窗唤醒动作。 */

const VALID_KINDS = new Set(['running', 'attention', 'done']);
const KIND_PRIORITY = { attention: 0, running: 1, done: 2 };
const MAX_TASKS = 8;
const MAX_TEXT_LENGTH = 240;

function trimText(value, maxLen = MAX_TEXT_LENGTH) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function normalizeProgress(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function normalizeTask(sourceId, raw, fallbackTime) {
  if (!raw || typeof raw !== 'object') return null;
  const id = trimText(sourceId, 128);
  const taskId = trimText(raw.taskId ?? raw.id ?? id, 128);
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : 'running';
  const title = trimText(raw.title);
  if (!id || !taskId || !title) return null;
  const defaultBadge = kind === 'attention' ? '需处理' : kind === 'done' ? '已完成' : '运行中';
  const defaultAction = kind === 'attention' ? '立即处理' : kind === 'done' ? '看结果' : '查看任务';
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : fallbackTime;
  return {
    sourceId: id,
    taskId,
    kind,
    title,
    subtitle: trimText(raw.subtitle ?? raw.sub ?? ''),
    badge: trimText(raw.badge ?? raw.pill ?? defaultBadge, 32) || defaultBadge,
    progress: normalizeProgress(raw.progress ?? raw.pct),
    countText: trimText(raw.countText ?? '', 48),
    actionLabel: trimText(raw.actionLabel ?? defaultAction, 32) || defaultAction,
    dismissible: Boolean(raw.dismissible ?? (kind !== 'running')),
    updatedAt,
  };
}

function readDocumentTheme(doc) {
  const root = doc?.documentElement;
  if (!root) return 'light';
  if (root.dataset?.workbenchTheme === 'dark' || root.classList?.contains?.('dark')) return 'dark';
  return 'light';
}

function sortTasks(list) {
  return [...list].sort((a, b) => {
    const rankDiff = (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    // Map 保持首次登记顺序，同级任务不随轮询交换位置。
    return 0;
  });
}

function buildSignature(tasks) {
  if (!tasks.length) return '';
  return tasks
    .map(t => `${t.sourceId}:${t.taskId}:${t.kind}:${t.title}:${t.countText}`)
    .join('|');
}

function buildAttentionSignature(tasks) {
  const flagged = tasks.filter(t => t.kind === 'attention');
  if (!flagged.length) return '';
  return flagged
    .map(t => `${t.sourceId}:${t.taskId}:${t.title}:${t.subtitle}:${t.countText}`)
    .join('|');
}

function structuralKey(snapshot) {
  return JSON.stringify({
    theme: snapshot.theme,
    attentionSignature: snapshot.attentionSignature,
    tasks: snapshot.tasks.map(t => [t.sourceId, t.taskId, t.kind, t.dismissible]),
  });
}

/** 创建后台任务状态汇总中心实例，支持依赖注入以便单测。 */
export function createBackgroundTasksFloatHub({
  win = globalThis.window,
  doc = globalThis.document,
  sync = null,
  listenAction = null,
  throttleMs = 180,
  now = () => Date.now(),
} = {}) {
  const sources = new Map();
  const entries = new Map();
  const subscribers = new Set();

  let disposed = false;
  let theme = readDocumentTheme(doc);
  let lastSentPayload = '';
  let lastSentStructure = '';
  let lastSentAt = 0;
  let flushTimer = null;
  let themeObserver = null;
  let unlistenAction = null;

  const getSyncFn = () => {
    if (typeof sync === 'function') return sync;
    const bridgeSync = win?.workbenchFloatingTasks?.sync;
    return typeof bridgeSync === 'function' ? bridgeSync : null;
  };

  function buildSnapshot() {
    const sorted = sortTasks([...entries.values()]).slice(0, MAX_TASKS);
    return {
      theme,
      signature: buildSignature(sorted),
      attentionSignature: buildAttentionSignature(sorted),
      tasks: sorted,
    };
  }

  function flushNow() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (disposed) return;
    const snapshot = buildSnapshot();
    const serialized = JSON.stringify(snapshot);
    if (serialized === lastSentPayload) return;
    lastSentPayload = serialized;
    lastSentStructure = structuralKey(snapshot);
    lastSentAt = now();
    for (const listener of subscribers) {
      try { listener(snapshot); } catch {}
    }
    const send = getSyncFn();
    if (send) {
      try {
        const result = send(snapshot);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
    }
  }

  function scheduleFlush(forceImmediate = false) {
    if (disposed) return;
    const snapshot = buildSnapshot();
    const serialized = JSON.stringify(snapshot);
    if (serialized === lastSentPayload) return;
    const nextStructure = structuralKey(snapshot);
    const immediate = forceImmediate || nextStructure !== lastSentStructure || throttleMs <= 0;
    const elapsed = now() - lastSentAt;
    if (immediate || elapsed >= throttleMs) {
      flushNow();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(flushNow, Math.max(0, throttleMs - elapsed));
    }
  }

  function registerSource(sourceId, handlers = {}) {
    const id = trimText(sourceId, 128);
    if (!id) return () => {};
    const record = {
      onOpen: typeof handlers.onOpen === 'function' ? handlers.onOpen : null,
      onDismiss: typeof handlers.onDismiss === 'function' ? handlers.onDismiss : null,
    };
    sources.set(id, record);
    return () => {
      if (sources.get(id) === record) sources.delete(id);
      if (entries.delete(id)) scheduleFlush(true);
    };
  }

  function publish(sourceId, item) {
    if (disposed) return;
    const id = trimText(sourceId, 128);
    if (!id) return;
    if (!item) {
      if (entries.delete(id)) scheduleFlush(true);
      return;
    }
    const normalized = normalizeTask(id, item, now());
    if (!normalized) {
      if (entries.delete(id)) scheduleFlush(true);
      return;
    }
    // 时间戳不影响显示；相同内容不重发，也不影响待发送的节流尾帧。
    const previous = entries.get(id);
    if (previous && Object.keys(normalized).every(key => key === 'updatedAt' || previous[key] === normalized[key])) return;
    entries.set(id, normalized);
    scheduleFlush(false);
  }

  function clearAll() {
    entries.clear();
    scheduleFlush(true);
  }

  function setTheme(nextTheme) {
    const normalized = nextTheme === 'dark' ? 'dark' : 'light';
    if (normalized === theme) return;
    theme = normalized;
    scheduleFlush(true);
  }

  function syncThemeFromDocument() {
    setTheme(readDocumentTheme(doc));
  }

  function handleAction(payload) {
    if (disposed || !payload || typeof payload !== 'object') return false;
    const action = payload.action;
    const requestedSource = typeof payload.sourceId === 'string' && payload.sourceId ? payload.sourceId : null;
    const taskId = typeof payload.taskId === 'string' && payload.taskId ? payload.taskId : null;

    if (action === 'open') {
      const targetSourceId = requestedSource || buildSnapshot().tasks[0]?.sourceId || null;
      if (!targetSourceId) return false;
      const handler = sources.get(targetSourceId)?.onOpen;
      if (!handler) return false;
      try {
        const result = handler({ sourceId: targetSourceId, taskId });
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
      return true;
    }

    if (action === 'dismiss') {
      if (requestedSource) {
        const handler = sources.get(requestedSource)?.onDismiss;
        if (!handler) return false;
        try { handler({ sourceId: requestedSource, taskId }); } catch {}
        return true;
      }
      let handled = false;
      for (const task of buildSnapshot().tasks) {
        if (!task.dismissible) continue;
        const handler = sources.get(task.sourceId)?.onDismiss;
        if (handler) {
          handled = true;
          try { handler({ sourceId: task.sourceId, taskId: task.taskId }); } catch {}
        }
      }
      return handled;
    }
    return false;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  }

  // 监听主文档主题变化，双通道（自定义事件 + DOM 属性）确保零延迟同步。
  const onThemeEvent = () => syncThemeFromDocument();
  win?.addEventListener?.('workbench-ui-theme-applied', onThemeEvent);
  if (typeof MutationObserver === 'function' && doc?.documentElement) {
    themeObserver = new MutationObserver(() => syncThemeFromDocument());
    themeObserver.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ['data-workbench-theme', 'class'],
    });
  }

  const actionBinder = typeof listenAction === 'function'
    ? listenAction
    : (typeof win?.workbenchFloatingTasks?.listenAction === 'function'
      ? win.workbenchFloatingTasks.listenAction
      : null);
  if (actionBinder) {
    try {
      const maybeStop = actionBinder(payload => handleAction(payload));
      if (typeof maybeStop === 'function') {
        unlistenAction = maybeStop;
      } else if (maybeStop && typeof maybeStop.then === 'function') {
        maybeStop.then(stop => {
          if (typeof stop !== 'function') return;
          if (disposed) { try { stop(); } catch {} }
          else unlistenAction = stop;
        }).catch(() => {});
      }
    } catch {}
  }

  function dispose() {
    if (disposed) return;
    clearAll();
    disposed = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    win?.removeEventListener?.('workbench-ui-theme-applied', onThemeEvent);
    themeObserver?.disconnect();
    themeObserver = null;
    if (typeof unlistenAction === 'function') {
      try { unlistenAction(); } catch {}
      unlistenAction = null;
    }
    sources.clear();
    entries.clear();
    subscribers.clear();
  }

  return {
    registerSource,
    publish,
    clearAll,
    setTheme,
    handleAction,
    subscribe,
    getSnapshot: buildSnapshot,
    dispose,
  };
}

/** 在工作台主 iframe 窗口安装单例发布中心，重复调用返回同一实例。 */
export function installBackgroundTasksFloatHub(win = globalThis.window) {
  if (!win) return null;
  if (win.workbenchBackgroundTasksHub) return win.workbenchBackgroundTasksHub;
  const hub = createBackgroundTasksFloatHub({ win, doc: win.document });
  win.workbenchBackgroundTasksHub = hub;
  return hub;
}
