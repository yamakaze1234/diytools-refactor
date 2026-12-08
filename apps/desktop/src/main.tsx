/** 独立价格窗复用完整编辑器宿主，身份由主窗口建立。 */
import React from "react";
import ReactDOM from "react-dom/client";

const root = document.getElementById("root") as HTMLElement;
if (new URLSearchParams(location.search).get("view") === "price-profit") {
  import("./price-window").then(({ default: PriceWindow }) => {
    ReactDOM.createRoot(root).render(<PriceWindow />);
  }).catch(error => {
    root.textContent = "独立价格窗载入失败：" + String(error);
  });
} else {
  import("./App").then(({ default: App }) => {
    ReactDOM.createRoot(root).render(<React.StrictMode><App /></React.StrictMode>);
  });
}
