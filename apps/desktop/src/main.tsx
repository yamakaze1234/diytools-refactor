/** 桌面多视图入口：按 view 参数懒加载独立价格窗、后台任务悬浮窗或完整工作台宿主。 */
import React from "react";
import ReactDOM from "react-dom/client";

const root = document.getElementById("root") as HTMLElement;
const view = new URLSearchParams(location.search).get("view");
if (view === "price-profit") {
  import("./price-window").then(({ default: PriceWindow }) => {
    ReactDOM.createRoot(root).render(<PriceWindow />);
  }).catch(error => {
    root.textContent = "独立价格窗载入失败：" + String(error);
  });
} else if (view === "floating-tasks") {
  // 最早时机解除主工作台 Endfield 设计层并强制透明根，避免纸底色与斜切角样式污染独立悬浮窗。
  delete document.documentElement.dataset.workbenchDesign;
  document.documentElement.classList.add("floating-tasks-window");
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (link.dataset.floatingTasksCss === "1") continue;
    link.disabled = true;
    link.remove();
  }
  for (const node of [document.documentElement, document.body, root]) {
    if (!node) continue;
    node.style.setProperty("background", "transparent", "important");
    node.style.setProperty("background-color", "transparent", "important");
    node.style.setProperty("background-image", "none", "important");
    node.style.setProperty("margin", "0", "important");
    node.style.setProperty("padding", "0", "important");
    node.style.setProperty("border", "0", "important");
    node.style.setProperty("box-shadow", "none", "important");
  }
  import("./floating-tasks-window").then(({ default: mountFloatingTasksWindow }) => {
    void mountFloatingTasksWindow(root);
  }).catch(error => {
    root.textContent = "后台任务悬浮窗载入失败：" + String(error);
  });
} else {
  import("./App").then(({ default: App }) => {
    ReactDOM.createRoot(root).render(<React.StrictMode><App /></React.StrictMode>);
  });
}
