/** 独立后台任务悬浮窗宿主入口：透明无边框窗口桥接官方 Tauri IPC、事件与原生拖动。 */
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

interface FloatingTaskSnapshot {
  theme?: 'light' | 'dark';
  signature?: string;
  attentionSignature?: string;
  tasks?: unknown[];
}

interface FloatingTasksViewState {
  mode: 'expanded' | 'compact';
  snapshot: FloatingTaskSnapshot;
}

interface FloatingTasksViewController {
  setState(next: FloatingTasksViewState): void;
  setMode(mode: 'expanded' | 'compact'): void;
  measureNow(): void;
  dispose(): void;
}

type MountViewFn = (
  container: HTMLElement,
  callbacks: {
    onModeChange?: (payload: { mode: 'expanded' | 'compact'; width: number; height: number }) => void;
    onResize?: (payload: { mode: 'expanded' | 'compact'; width: number; height: number }) => void;
    onAction?: (payload: { sourceId: string; taskId: string }) => void;
    onDismiss?: (payload: { signature: string; clearDone: boolean }) => void;
    onDragStart?: (event: MouseEvent) => void;
  },
) => FloatingTasksViewController;

function stripHostStylesheets(): void {
  // 移除 index.html 预载的主工作台样式表（如 endfield.css / endfield-workbench.css）并撤销设计层标记。
  delete document.documentElement.dataset.workbenchDesign;
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (link.dataset.floatingTasksCss === '1') continue;
    link.disabled = true;
    link.remove();
  }
}

function forceTransparentContainer(node: HTMLElement | null): void {
  if (!node) return;
  node.style.setProperty('background', 'transparent', 'important');
  node.style.setProperty('background-color', 'transparent', 'important');
  node.style.setProperty('background-image', 'none', 'important');
  node.style.setProperty('margin', '0', 'important');
  node.style.setProperty('padding', '0', 'important');
  node.style.setProperty('border', '0', 'important');
  node.style.setProperty('box-shadow', 'none', 'important');
}

function ensureTransparentRoot(root: HTMLElement): Promise<void> {
  // 入口首帧彻底剥离宿主样式并强制透明底，杜绝纸底矩形与斜切角按钮污染。
  stripHostStylesheets();
  const rootEl = document.documentElement;
  rootEl.classList.add('floating-tasks-window');
  forceTransparentContainer(rootEl);
  forceTransparentContainer(document.body);
  forceTransparentContainer(root);
  if (document.body) {
    document.body.style.setProperty('overflow', 'hidden', 'important');
  }
  const existing = document.querySelector<HTMLLinkElement>('link[data-floating-tasks-css="1"]');
  if (existing) return Promise.resolve();
  return new Promise(resolve => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/workbench/floating-tasks.css';
    link.dataset.floatingTasksCss = '1';
    link.onload = () => resolve();
    link.onerror = () => resolve();
    document.head.append(link);
  });
}

export default async function mountFloatingTasksWindow(root: HTMLElement): Promise<void> {
  await ensureTransparentRoot(root);
  const viewUrl = '/workbench/floating-tasks-view.js';
  const mod = (await import(/* @vite-ignore */ viewUrl)) as { mountFloatingTasksView: MountViewFn };
  const desktop = isTauri();
  let lastSizeKey = '';
  let dragging = false;

  const syncWindowSize = (payload: { mode: 'expanded' | 'compact'; width: number; height: number }) => {
    if (!desktop) return;
    const key = `${payload.mode}:${payload.width}x${payload.height}`;
    if (key === lastSizeKey) return;
    lastSizeKey = key;
    void invoke('floating_tasks_set_mode', {
      mode: payload.mode,
      width: payload.width,
      height: payload.height,
    }).catch(() => {});
  };

  const view = mod.mountFloatingTasksView(root, {
    onModeChange: syncWindowSize,
    onResize: syncWindowSize,
    onAction: ({ sourceId, taskId }) => {
      if (!desktop) return;
      void invoke('floating_tasks_focus_main', { sourceId, taskId }).catch(() => {});
    },
    onDismiss: ({ signature, clearDone }) => {
      if (!desktop) return;
      void invoke('floating_tasks_dismiss', { signature, clearDone }).catch(() => {});
    },
    onDragStart: () => {
      if (!desktop || dragging) return;
      dragging = true;
      void getCurrentWindow()
        .startDragging()
        .catch(() => {})
        .finally(() => {
          dragging = false;
          void invoke('floating_tasks_save_position').catch(() => {});
        });
    },
  });

  if (!desktop) return;

  // 先订阅状态事件，再调用 ready 握手拉取首帧快照，彻底消除创建期事件竞态。
  const unlisten = await listen<FloatingTasksViewState>(
    'floating-tasks:state',
    event => {
      if (event.payload) view.setState(event.payload);
    },
    { target: 'floating-tasks' },
  );
  window.addEventListener('unload', () => {
    unlisten();
    view.dispose();
  }, { once: true });

  try {
    const initial = await invoke<FloatingTasksViewState>('floating_tasks_ready');
    if (initial) view.setState(initial);
  } catch {
    // 宿主尚未推送任务时保持静默透明。
  }
}
