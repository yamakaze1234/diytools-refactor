// 仅后台只读原型使用：从同页 React 表单读取详情图并与可见编辑器 DOM 交叉核验，任何异常或复杂视图回退完整滚图。
((expectedId, expectedShop) => {
  if (window !== window.top || location.origin !== 'https://fxg.jinritemai.com' ||
      !/^\/ffa\/g\/create\/?$/.test(location.pathname)) return { fallback: 'route' };
  const all = (el, sel) => [...el.querySelectorAll(sel)];
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const one = items => items.length === 1 ? items[0] : '';
  const plain = v => typeof v === 'string' ? v.trim() : Number.isSafeInteger(v) ? String(v) : '';
  const ids = new URL(location.href).searchParams.getAll('product_id');
  const routeId = one(ids);
  if (!/^\d{1,40}$/.test(routeId) || routeId !== expectedId) return { fallback: 'route-id' };

  function clean(src) {
    if (!/^https:\/\//i.test(plain(src))) return '';
    try {
      const u = new URL(src);
      if (u.protocol !== 'https:' || u.username || u.password || u.port || u.pathname === '/') return '';
      if (!/(^|\.)(ecombdimg|byteimg|douyinpic|bytedance)\.com$/i.test(u.hostname)) return '';
      return u.origin + u.pathname;
    } catch { return ''; }
  }
  function key(url) {
    if (!url) return '';
    const u = new URL(url);
    if (!/(^|\.)ecombdimg\.com$/i.test(u.hostname)) return url;
    const path = u.pathname.replace(/^\/obj\/ecom-shop-material\//, '/ecom-shop-material/');
    return path.startsWith('/ecom-shop-material/') ? u.origin + path.replace(/~tplv-[^/]+$/, '') : url;
  }

  // 与 detail.user.js 完全一致的店铺与上市时间 SPU 识别。
  const valueOf = sel => one([...new Set(all(document, sel).filter(visible)
    .map(e => plain(e.value ?? e.dataset.shopName ?? e.textContent)).filter(x => x && x.length <= 100))]);
  const titles = all(document, '[class*="index_shopTitle__"] [class*="index_userName__"]');
  const names = [...new Set(titles.flatMap(e => [plain(e.title), plain(e.textContent)]).filter(Boolean))];
  const shop = titles.length ? one(names) :
    valueOf('[data-shop-name],header [class*="shopName"],[class*="shop-name"],[class*="shopName-"]');
  if (!shop || shop.length > 100) return { waiting: true };
  if (shop !== expectedShop) return { wrongShop: true, shop };
  const inputs = all(document, '[attr-field-id="上市时间"] input');
  const shown = inputs.filter(visible);
  const fields = shown.length ? shown : inputs;
  const spu = one([...new Set(fields.map(e => e.value.trim()))]);
  const detected = { productId: routeId, shop, spu: spu.trim() ? spu : '' };

  // 与 detail.user.js 共用同一 React Fiber 表单锚点。
  let editor = null;
  for (const el of document.querySelectorAll('[id^="skuValue-"],[id^="skuValue-"] input[type=text]')) {
    if (!el.getClientRects().length) continue;
    const fk = Object.getOwnPropertyNames(el).find(s => s.startsWith('__reactFiber$'));
    let f = fk ? el[fk] : null;
    for (let i = 0; f && i < 150; i++, f = f.return) {
      let h = f.memoizedState;
      for (let j = 0; h && j < 150; j++, h = h.next) {
        const cand = h.memoizedState?.[1]?.[1];
        if (!cand?.form?.nodeArray || !cand.originData?.sku_detail) continue;
        if (plain(cand.originData.product_id) !== routeId) return { fallback: 'product-mismatch' };
        editor = cand;
        break;
      }
      if (editor) break;
    }
    if (editor) break;
  }
  if (!editor) return { waiting: true };

  let rawSpecs, rawSkus;
  try {
    const rows = name => Array.from(editor.form.nodeArray(name).state.value);
    rawSpecs = rows('spec_detail').flatMap(g => Array.from(g.spec_values || [], v => ({
      isDefault: !!g.is_default, group: plain(g.name), name: plain(v.name), id: plain(v.id), image: plain(v.img_url).split(/[?#]/)[0]
    })));
    rawSkus = rows('sku_detail').map(r => ({
      skuId: plain(r.sku_id ?? r.skuId), ids: Array.from(r.spec_detail_ids || [], plain)
    }));
  } catch { return { waiting: true }; }

  const domSpecs = all(document, '[id^="skuValue-"]').filter(visible).flatMap(g =>
    [...g.children].filter(r => r.querySelector('input[type=text]')).map(r => ({
      group: g.id.slice(9), name: r.querySelector('input[type=text]').value.trim(),
      image: clean(r.querySelector('picture img')?.currentSrc || r.querySelector('picture img')?.src), id: ''
    })));
  const isDefault = v => v.isDefault || (v.group === '默认' && v.name === '默认' && !v.image);
  const specs = rawSpecs.filter(v => !isDefault(v)).map(v => ({
    group: plain(v.group), name: plain(v.name), id: plain(v.id),
    image: clean(v.image) || one(domSpecs.filter(d => d.group === v.group && d.name === v.name))?.image || ''
  }));
  const skus = [];
  for (const r of rawSkus) {
    const values = r.ids.filter(x => !rawSpecs.some(v => v.id === x && isDefault(v))).map(x => x && one(specs.filter(v => v.id === x)));
    skus.push({
      skuId: /^[1-9]\d{9,}$/.test(r.skuId) ? r.skuId : '',
      names: values.map(v => v?.name || ''),
      images: [...new Set(values.map(v => v?.image).filter(Boolean))]
    });
  }
  if (!skus.length) return { fallback: 'no-skus' };
  const shared = [...new Set(specs.map(v => key(v.image)).filter(Boolean))].map(imageKey => ({
    imageKey, skuIds: skus.filter(r => r.images.some(u => key(u) === imageKey)).map(r => r.skuId).filter(Boolean)
  }));

  // 严格校验详情描述 HTML：未保存改动、复杂装修、非可信图片地址一律回退。
  const rawDesc = editor.originData.description;
  if (typeof rawDesc !== 'string' || !rawDesc.trim()) return { fallback: 'empty-description' };
  try {
    const liveDesc = typeof editor.form.getFieldValue === 'function'
      ? editor.form.getFieldValue('description')
      : editor.form.node?.('description')?.state?.value;
    if (typeof liveDesc === 'string' && liveDesc !== rawDesc) return { fallback: 'unsaved-draft' };
  } catch {}
  const parsed = new DOMParser().parseFromString(rawDesc, 'text/html');
  if (parsed.body.querySelector('iframe,video,canvas,svg,table,object,embed,[style*="background-image"]'))
    return { fallback: 'complex-decoration' };
  const htmlImgs = [...parsed.body.querySelectorAll('img')];
  if (!htmlImgs.length || htmlImgs.length > 500) return { fallback: 'invalid-count' };
  const formUrls = htmlImgs.map(img => clean(img.getAttribute('src') || ''));
  if (formUrls.some(u => !u)) return { fallback: 'invalid-img' };

  // 检查当前编辑器 DOM 视图，复杂/高级装修或多视图直接回退，普通视图须核对槽位总数与已载入图片同序。
  const docs = [document, ...all(document, 'iframe').filter(visible).map(f => f.contentDocument).filter(Boolean)];
  const roots = css => docs.flatMap(d => all(d, css)).filter(visible);
  const advanced = roots('[class*="style_root__"]').filter(el =>
    (el.offsetWidth === 375 || parseFloat(getComputedStyle(el).width) === 375) && el.querySelector('img'));
  if (advanced.length) return { fallback: 'advanced-decoration' };
  const normal = roots('[class*="styles_previewInstanceImgSortableList__"]').filter(el => all(el, 'img').filter(visible).length > 0);
  if (normal.length > 1) return { fallback: 'multi-view' };

  // 并行校验全部图片实际可加载（不改 DOM，不降级跨域名校验）。
  const sig = routeId + '|' + formUrls.join('\n');
  let cache = window.__ddFormPreload;
  if (!cache || cache.sig !== sig) {
    cache = window.__ddFormPreload = { sig, total: formUrls.length, status: new Array(formUrls.length).fill(0), next: 0 };
    const pump = () => {
      while (cache.active < 8 && cache.next < formUrls.length) {
        const i = cache.next++;
        if (cache.status[i] !== 0) continue;
        cache.active++;
        const img = new Image();
        img.referrerPolicy = 'no-referrer';
        const done = ok => {
          cache.active--;
          if (cache.status[i] === 0) cache.status[i] = ok ? 1 : -1;
          pump();
        };
        img.onload = () => done(img.naturalWidth > 1 && img.naturalHeight > 1);
        img.onerror = () => done(false);
        img.src = formUrls[i];
      }
    };
    cache.active = 0;
    pump();
  }

  if (normal.length === 0) {
    const failed = cache.status.filter(s => s < 0).length;
    if (failed) return { fallback: 'image-load-failed' };
    return { waiting: true };
  }

  const domImgs = all(normal[0], 'img').filter(visible);
  if (domImgs.length !== formUrls.length) return { fallback: 'count-mismatch' };
  for (let i = 0; i < domImgs.length; i++) {
    const el = domImgs[i];
    if (el.complete && el.naturalWidth > 1 && el.naturalHeight > 1) {
      const domUrl = clean(el.dataset.src || el.dataset.original || el.currentSrc || el.src || '');
      if (!domUrl || key(domUrl) !== key(formUrls[i])) return { fallback: 'dom-url-mismatch' };
      if (cache.status[i] === 0) cache.status[i] = 1;
    }
  }
  const failed = cache.status.filter(s => s < 0).length;
  if (failed) return { fallback: 'image-load-failed' };
  const loaded = cache.status.filter(s => s > 0).length;
  const data = {
    schema: 'doudian.detail-map.v1', ...detected, detected,
    source: '表单', specs, skus, shared,
    detailSource: '表单直读', loaded: formUrls.length, pending: false, manual: false,
    warnings: ['仅含已加载的详情图，请核对总数及顺序'],
    detail: formUrls.map((url, i) => ({ position: i + 1, url, pending: false, role: 'original', number: null }))
  };
  return { ready: true, preload: { total: formUrls.length, loaded, failed }, data };
})
