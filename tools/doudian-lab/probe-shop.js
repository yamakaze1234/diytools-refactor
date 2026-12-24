(() => {
  // 只读取抖店商品管理页顶层的专用店名控件，忽略商品正文、输入框和隐藏元素。
  if (window !== window.top || location.origin !== 'https://fxg.jinritemai.com' ||
      location.pathname.replace(/\/+$/, '') !== '/ffa/g/list') return null;
  const visible = el => {
    if (el.closest('[hidden],[inert],[aria-hidden="true"],template') ||
        !el.checkVisibility({visibilityProperty:true, opacityProperty:true})) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8 && r.bottom > 0 && r.right > 0 &&
      r.top < innerHeight && r.left < innerWidth;
  };
  const primary = [...document.querySelectorAll('[class*="index_shopTitle__"] [class*="index_userName__"]')].filter(visible);
  // 商品管理页顶栏店名常直接挂在 index_userName__ 上而不包 index_shopTitle__，限定不在正文/表格/弹窗内。
  const secondary = [...document.querySelectorAll('[class*="index_userName__"]')].filter(el =>
    visible(el) && !el.closest('main,table,[role="dialog"],dialog'));
  const fallback = [...document.querySelectorAll('header [data-shop-name],header[data-shop-name],header [class*="shopName"],header [class*="shop-name"],[role="banner"] [data-shop-name]')].filter(visible);
  const markers = primary.length ? primary : secondary.length ? secondary : fallback;
  const names = new Set(markers.flatMap(el => [el.getAttribute('title'), el.dataset.shopName, el.innerText])
    .map(text => text?.trim()).filter(Boolean));
  if (names.size !== 1) return null;
  const [name] = names;
  return name.length <= 100 && !/[\u0000-\u001f\u007f]/u.test(name) ? name : null;
})()
