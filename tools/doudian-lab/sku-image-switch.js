// 仅读取当前商品的明确开关。没有可辨认的控件、多个规格组只看见局部开关或状态冲突时不作推断。
(capture => {
  const data = capture?.data ?? capture;
  if (!Array.isArray(data?.skus) || !data.skus.length) return capture;
  try {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    const groups = [...document.querySelectorAll('[id^="skuValue-"]')];
    if (!groups.length || !groups.every(visible)) return capture;
    const states = [];
    for (const el of document.querySelectorAll('[role="switch"],[role="checkbox"],input[type="checkbox"]')) {
      if (!visible(el)) continue;
      const label = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText ||
        el.closest('label')?.innerText || el.innerText || '').replace(/\s/g, '');
      // 单组的“规格图”控件必须与该规格同区。不能把页面其他区域或单个 SKU 的开关当成整链开关。
      const global = /^(?:开启|启用|添加)?SKU(?:图片|图)$/i.test(label);
      const local = /^(?:开启|启用|添加)?规格(?:图片|图)$/.test(label);
      if (!global && !local) continue;
      const groupArea = groups[0].parentElement;
      if (!groupArea || groupArea === document.body || !groupArea.contains(el)) continue;
      if (groups.some(group => group.contains(el) || !groupArea.contains(group))) return capture;
      if (local && groups.length !== 1) return capture;
      const aria = el.getAttribute('aria-checked');
      const state = el.matches('input[type="checkbox"]') ? String(el.checked) : aria;
      if (el.indeterminate || !['true','false'].includes(state) || (aria !== null && aria !== state)) {
        data.skuImageSwitchConflict = true;
        return capture;
      }
      states.push(state);
    }
    if (new Set(states).size > 1) data.skuImageSwitchConflict = true;
    else if (states.length) data.skuImagesEnabled = states[0] === 'true';
  } catch { /* UI 结构变化时只保留原采集结果，交给工作台提示待核。 */ }
  return capture;
})
