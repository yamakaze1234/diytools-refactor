// Phase 2 三态只读预检与对账脚本（initial / editing / post-submit），纯只读，0 写入。
((stage = 'initial') => {
  const plain = v => typeof v === 'string' ? v.trim() : Number.isSafeInteger(v) ? String(v) : '';
  const all = (el, sel) => [...(el || document).querySelectorAll(sel)];
  const visible = el => !!el && el.isConnected && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const one = items => items.length === 1 ? items[0] : '';
  const getFiber = el => {
    if (!el) return null;
    const k = Object.getOwnPropertyNames(el).find(s => s.startsWith('__reactFiber$'));
    return k ? el[k] : null;
  };
  const cleanUrl = src => {
    let s = plain(src);
    if (s.startsWith('//')) s = 'https:' + s;
    if (!/^https:\/\//i.test(s)) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' || u.username || u.password || u.port || u.pathname === '/') return '';
      if (!/(^|\.)(ecombdimg|byteimg|douyinpic|bytedance)\.com$|^fixture\.invalid$/i.test(u.hostname)) return '';
      return u.origin + u.pathname;
    } catch { return ''; }
  };
  const keyOf = url => {
    const uStr = cleanUrl(url);
    if (!uStr) return '';
    const u = new URL(uStr);
    const host = u.hostname.toLowerCase();
    if (!/(^|\.)ecombdimg\.com$/i.test(host)) return uStr;
    const path = u.pathname.replace(/^\/obj\/ecom-shop-material\//, '/ecom-shop-material/');
    if (!path.startsWith('/ecom-shop-material/')) return uStr;
    const canonHost = /^p\d+-aio\.ecombdimg\.com$/i.test(host) ? 'ecombdimg.com' : host;
    return 'https://' + canonHost + path.replace(/~tplv-[^/]+$/, '');
  };
  // 抖店表单正常字段的 node.state.error 往往是 { status: 'success', help: [] }，区分真实报错与正常状态对象（未知非白名单 status 按 fail-closed 拦下）。
  const extractNodeError = err => {
    if (!err) return '';
    if (typeof err === 'string') return err.trim();
    if (Array.isArray(err)) return err.map(extractNodeError).filter(Boolean).join('; ');
    if (typeof err === 'object') {
      const st = plain(err.status || err.validateStatus || '').toLowerCase();
      const help = Array.isArray(err.help)
        ? err.help.map(h => typeof h === 'string' ? h.trim() : extractNodeError(h)).filter(Boolean)
        : (typeof err.help === 'string' && err.help.trim() ? [err.help.trim()] : []);
      const nestedErrors = Array.isArray(err.errors) ? err.errors.map(extractNodeError).filter(Boolean) : [];
      const nestedErr = err.error && err.error !== err ? extractNodeError(err.error) : '';
      const msg = [plain(err.message || err.msg || err.text || ''), nestedErr, ...nestedErrors].filter(Boolean).join('; ');
      if (st === 'success' || st === 'valid' || st === 'validating' || st === 'normal' || st === 'warning') return '';
      if (st) return [...help, msg].filter(Boolean).join('; ') || st;
      if (help.length || msg) return [...help, msg].filter(Boolean).join('; ');
    }
    return '';
  };

  // 严格限定在详情图自身字段容器内查找上传控件，防止满额卸载或禁用时跨区上爬误抓顶部商品主图/规格图。
  const findDetailUploadInput = normalRoot => {
    let sec = normalRoot;
    for (let i = 0; sec && i < 6; i++) {
      if (sec === document.body || sec === document.documentElement || sec.tagName === 'FORM') break;
      if (sec.querySelector('[id^="skuValue-"],[attr-field-id="商品主图"],[attr-field-id="白底图"]')) break;
      const inputs = all(sec, 'input[type="file"]');
      if (inputs.length > 0) return inputs.length === 1 ? inputs[0] : null;
      if (sec.matches?.('[attr-field-id="商品详情"],[attr-field-id="详情描述"],[data-field="description"]')) break;
      sec = sec.parentElement;
    }
    return null;
  };

  if (window !== window.top) return { ready: false, reason: 'not-top' };
  const routeUrl = new URL(location.href);
  const allowedHost = routeUrl.hostname === 'fxg.jinritemai.com' || routeUrl.hostname === 'fixture.invalid';
  if (routeUrl.protocol !== 'https:' || !allowedHost || !/^\/ffa\/g\/create\/?$/.test(routeUrl.pathname)) {
    return { ready: false, reason: 'route' };
  }
  const routeId = one(routeUrl.searchParams.getAll('product_id'));
  if (!/^\d{1,40}$/.test(routeId)) return { ready: false, reason: 'route-id' };

  const titles = all(document, '[class*="index_shopTitle__"] [class*="index_userName__"]');
  const titleNames = [...new Set(titles.flatMap(e => [plain(e.title), plain(e.textContent)]).filter(Boolean))];
  const fallbackShop = one([...new Set(all(document, '[data-shop-name],header [class*="shopName"]').filter(visible)
    .map(e => plain(e.dataset.shopName || e.textContent)).filter(Boolean))]);
  const shop = titles.length ? one(titleNames) : fallbackShop;

  // 每次重新定位核心 React 表单实例
  let editor = null;
  for (const el of document.querySelectorAll('[id^="skuValue-"],[id^="skuValue-"] input[type=text]')) {
    if (!el.isConnected || !el.getClientRects().length) continue;
    let f = getFiber(el);
    for (let i = 0; f && i < 150; i++, f = f.return) {
      let h = f.memoizedState;
      for (let j = 0; h && j < 150; j++, h = h.next) {
        const cand = h.memoizedState?.[1]?.[1];
        if (cand?.form?.nodeArray && cand.originData?.sku_detail) { editor = cand; break; }
      }
      if (editor) break;
    }
    if (editor) break;
  }
  if (!editor) return { ready: false, reason: 'no-editor', routeId, shop };

  // 仅弱引用当前文档中的编辑器，不修改表单。导航或重建编辑器后不能复用旧基线。
  const sessions = window[Symbol.for('doudian.replace.sessions')] ??= new WeakMap();
  if (!sessions.has(editor)) sessions.set(editor, crypto.randomUUID());
  const editorSession = sessions.get(editor);
  const origin = editor.originData || {};
  const form = editor.form || {};
  const spuInputs = all(document, '[attr-field-id="上市时间"] input');
  const spu = one([...new Set((spuInputs.filter(visible).length ? spuInputs.filter(visible) : spuInputs).map(e => plain(e.value)))]);

  const rawDesc = typeof origin.description === 'string' ? origin.description : '';
  let liveDesc = '';
  let liveDescReadable = false;
  try {
    const val = typeof form.getFieldValue === 'function'
      ? form.getFieldValue('description')
      : form.node?.('description')?.state?.value;
    if (typeof val === 'string') { liveDesc = val; liveDescReadable = true; }
  } catch {}
  const parseDesc = html => {
    const doc = new DOMParser().parseFromString(html || '', 'text/html');
    const complex = !!doc.body.querySelector('iframe,video,canvas,svg,table,object,embed,map,area,[style*="background-image"]')
      || plain(doc.body.textContent || '').length > 0;
    const urls = [...doc.body.querySelectorAll('img')].map(img => cleanUrl(img.getAttribute('src') || ''));
    return { complex, urls, keys: urls.map(keyOf) };
  };
  const originDescParsed = parseDesc(rawDesc);
  const liveDescParsed = liveDescReadable ? parseDesc(liveDesc) : { complex: false, urls: [], keys: [] };

  const parseInstanceMapObj = mapVal => {
    if (!mapVal || typeof mapVal !== 'object' || Array.isArray(mapVal)) return { readable: false, ids: [], urls: [], keys: [] };
    let rootKey = '';
    if (mapVal['0'] && Array.isArray(mapVal['0'].children)) {
      rootKey = '0';
    } else {
      const cands = Object.keys(mapVal).filter(k => !k.includes('$instance-id$') && Array.isArray(mapVal[k]?.children));
      if (cands.length === 1) rootKey = cands[0];
    }
    if (!rootKey) return { readable: false, ids: [], urls: [], keys: [] };
    const children = mapVal[rootKey].children;
    if (!Array.isArray(children)) return { readable: false, ids: [], urls: [], keys: [] };
    const ids = [], urls = [], keys = [];
    for (const rawId of children) {
      const cid = plain(rawId);
      const node = cid ? mapVal[cid] : null;
      if (!cid || !node || typeof node !== 'object') return { readable: false, ids: [], urls: [], keys: [] };
      const v = node.value || {};
      const rawUrl = plain(v.image?.url) || (Array.isArray(v.imgList) ? plain(v.imgList[0]) : '') || plain(v.url);
      const url = cleanUrl(rawUrl);
      ids.push(cid);
      urls.push(url);
      keys.push(keyOf(url));
    }
    return { readable: true, ids, urls, keys };
  };

  // 检查普通视图（含多视图歧义）与高级装修画布
  const normalRoots = all(document, '[class*="styles_previewInstanceImgSortableList__"]').filter(visible);
  const hasMultiNormalViews = normalRoots.length > 1;
  const normalRoot = normalRoots.length === 1 ? normalRoots[0] : null;
  const advancedRoot = all(document, '[class*="style_root__"]').find(el =>
    visible(el) && (el.offsetWidth === 375 || parseFloat(getComputedStyle(el).width) === 375) && el.querySelector('img')) || null;

  let liveInstanceMap = { readable: false, present: false, conflict: false, ids: [], urls: [], keys: [] };
  {
    let hasFiber = false, fiberVal = undefined;
    if (normalRoot) {
      for (let f = getFiber(normalRoot), d = 0; f && d < 24; f = f.return, d++) {
        const p = f.memoizedProps;
        if (p && Object.prototype.hasOwnProperty.call(p, 'decorateInstanceMapForm') && p.decorateInstanceMapForm !== undefined) {
          hasFiber = true;
          fiberVal = p.decorateInstanceMapForm?.state?.value;
          break;
        }
      }
    }
    let hasForm = false, formThrew = false, formVal = undefined;
    try {
      if (typeof form.getFieldValue === 'function') {
        const cand = form.getFieldValue('decorate/instance_map') ?? form.getFieldValue('instance_map');
        if (cand !== undefined && cand !== '') { hasForm = true; formVal = cand; }
      } else if (typeof form.node === 'function') {
        const n = form.node('decorate')?.node?.('instance_map');
        if (n !== undefined && n !== null && n.state?.value !== undefined) { hasForm = true; formVal = n.state.value; }
      }
    } catch {
      hasForm = true;
      formThrew = true;
    }
    if (formThrew) {
      liveInstanceMap = { readable: false, present: true, conflict: true, ids: [], urls: [], keys: [] };
    } else if (hasFiber && hasForm) {
      const parsedFiber = parseInstanceMapObj(fiberVal);
      const parsedForm = parseInstanceMapObj(formVal);
      if (!parsedFiber.readable || !parsedForm.readable ||
          JSON.stringify(parsedFiber.ids) !== JSON.stringify(parsedForm.ids) ||
          JSON.stringify(parsedFiber.keys) !== JSON.stringify(parsedForm.keys)) {
        liveInstanceMap = { readable: false, present: true, conflict: true, ids: [], urls: [], keys: [] };
      } else {
        liveInstanceMap = { readable: true, present: true, conflict: false, ids: parsedFiber.ids, urls: parsedFiber.urls, keys: parsedFiber.keys };
      }
    } else if (hasFiber) {
      const parsedFiber = parseInstanceMapObj(fiberVal);
      liveInstanceMap = { readable: parsedFiber.readable, present: true, conflict: !parsedFiber.readable, ids: parsedFiber.ids, urls: parsedFiber.urls, keys: parsedFiber.keys };
    } else if (hasForm) {
      const parsedForm = parseInstanceMapObj(formVal);
      liveInstanceMap = { readable: parsedForm.readable, present: true, conflict: !parsedForm.readable, ids: parsedForm.ids, urls: parsedForm.urls, keys: parsedForm.keys };
    }
  }

  // editing 态优先读取实时 instance_map（抖店在点发布前不刷新 description）；仅离线夹具无 instance_map 时回退 liveDesc
  let liveDetailFormSource = 'missing';
  let liveDetailFormReadable = false;
  let liveDetailFormIds = [];
  let liveDetailFormUrls = [];
  let liveDetailFormKeys = [];
  if (liveInstanceMap.readable) {
    liveDetailFormSource = 'instance_map';
    liveDetailFormReadable = true;
    liveDetailFormIds = liveInstanceMap.ids;
    liveDetailFormUrls = liveInstanceMap.urls;
    liveDetailFormKeys = liveInstanceMap.keys;
  } else if (!liveInstanceMap.present && routeUrl.hostname === 'fixture.invalid' && liveDescReadable) {
    liveDetailFormSource = 'description';
    liveDetailFormReadable = true;
    liveDetailFormIds = [];
    liveDetailFormUrls = liveDescParsed.urls;
    liveDetailFormKeys = liveDescParsed.keys;
  } else if (liveInstanceMap.conflict) {
    liveDetailFormSource = 'instance_map_conflict';
  }

  const targetDescParsed = stage === 'initial' ? originDescParsed : (liveDescReadable ? liveDescParsed : { complex: false, urls: [], keys: [] });
  const hasComplexTag = stage === 'editing'
    ? (originDescParsed.complex || (liveDescReadable && liveDescParsed.complex))
    : targetDescParsed.complex;
  const descUrls = stage === 'editing' ? liveDetailFormUrls : targetDescParsed.urls;

  let detailDisabled = false;
  let maxUploadCount = null;
  let hasDetailFileInput = false;
  let detailFileDisabled = false;
  let detailSourceConflict = liveInstanceMap.conflict || hasMultiNormalViews;
  const detailItems = [];
  if (normalRoot) {
    for (let f = getFiber(normalRoot), d = 0; f && d < 16; f = f.return, d++) {
      if (f.memoizedProps && typeof f.memoizedProps.disabled === 'boolean' && Array.isArray(f.memoizedProps.imgList)) {
        detailDisabled = f.memoizedProps.disabled;
        break;
      }
    }
    const fileInput = findDetailUploadInput(normalRoot);
    if (fileInput) {
      hasDetailFileInput = true;
      detailFileDisabled = !!fileInput.disabled;
      for (let f = getFiber(fileInput), d = 0; f && d < 8; f = f.return, d++) {
        if (Number.isSafeInteger(f.memoizedProps?.maxCount)) {
          maxUploadCount = f.memoizedProps.maxCount;
          break;
        }
      }
    }
    const sortableItems = [...normalRoot.children].filter(ch => ch.querySelector('img'));
    if (liveInstanceMap.conflict) detailSourceConflict = true;
    if (routeUrl.hostname === 'fxg.jinritemai.com' && !liveInstanceMap.readable) detailSourceConflict = true;
    if (stage === 'editing') {
      if (!liveDetailFormReadable || liveDetailFormKeys.length !== sortableItems.length) detailSourceConflict = true;
    } else {
      if ((stage !== 'initial' && !liveDescReadable) || descUrls.length !== sortableItems.length) detailSourceConflict = true;
      if (liveInstanceMap.readable && liveInstanceMap.keys.length !== sortableItems.length) detailSourceConflict = true;
    }
    sortableItems.forEach((item, index) => {
      let instanceId = plain(item.dataset?.instanceId || '');
      let fiberUrl = '';
      for (let f = getFiber(item), d = 0; f && d < 10; f = f.return, d++) {
        if (!instanceId && typeof f.memoizedProps?.id === 'string' && f.memoizedProps.id.includes('$instance-id$')) {
          instanceId = f.memoizedProps.id;
        }
        if (!instanceId && typeof f.key === 'string' && f.key.includes('$instance-id$')) {
          instanceId = f.key.replace(/^\.\$/, '');
        }
      }
      const img = item.querySelector('img');
      for (let f = getFiber(img), d = 0; f && d < 12; f = f.return, d++) {
        if (!fiberUrl && typeof f.memoizedProps?.url === 'string') fiberUrl = cleanUrl(f.memoizedProps.url);
        if (!instanceId && typeof f.memoizedProps?.id === 'string' && f.memoizedProps.id.includes('$instance-id$')) {
          instanceId = f.memoizedProps.id;
        }
      }
      const domUrl = cleanUrl(img?.dataset?.src || img?.dataset?.original || img?.currentSrc || img?.src || img?.getAttribute('src') || '');
      const descUrl = descUrls[index] || '';
      const fiberKey = keyOf(fiberUrl);
      const descKey = keyOf(descUrl);
      const domKey = keyOf(domUrl);
      const instMapId = liveInstanceMap.readable ? (liveInstanceMap.ids[index] || '') : '';
      const instMapKey = liveInstanceMap.readable ? (liveInstanceMap.keys[index] || '') : '';
      const instMapMismatch = liveInstanceMap.readable && (!instMapId || instMapId !== instanceId || !instMapKey || instMapKey !== fiberKey);
      // 严格多源对齐：Fiber 与当前阶段权威表单源必须均非空且一致，若 instance_map 可读则 ID 与 key 同步校验，若 DOM 有键也须一致
      const presentKeys = [...new Set([fiberKey, descKey, instMapKey, domKey].filter(Boolean))];
      const sourceConflict = instMapMismatch || !fiberKey || !descKey || fiberKey !== descKey || presentKeys.length > 1;
      if (sourceConflict) detailSourceConflict = true;
      detailItems.push({
        index,
        instanceId,
        fiberUrl,
        descUrl,
        domUrl,
        fiberKey,
        descKey,
        instMapKey,
        domKey,
        sourceConflict,
        url: fiberUrl || descUrl || domUrl,
        key: sourceConflict ? '' : fiberKey
      });
    });
  }

  // 规格与 SKU：同时读取 originData 与 form.nodeArray，附带每个 spec_value 的 SKU 全量反向引用
  const normalizeSkus = list => Array.from(list || []).map(r => ({
    skuId: plain(r.sku_id ?? r.skuId),
    specDetailIds: Array.from(r.spec_detail_ids || [], plain)
  }));
  const originSkus = normalizeSkus(origin.sku_detail);
  const formSkus = normalizeSkus(form.nodeArray('sku_detail')?.state?.value);

  const buildRefMap = skus => {
    const map = new Map();
    skus.forEach((s, rowIdx) => {
      const refToken = s.skuId || ('__row_' + rowIdx);
      for (const vid of s.specDetailIds) {
        if (!map.has(vid)) map.set(vid, []);
        map.get(vid).push(refToken);
      }
    });
    return map;
  };
  const normalizeSpecGroups = (list, refMap) => Array.from(list || []).map(g => ({
    id: plain(g.id),
    name: plain(g.name),
    isDefault: !!g.is_default || plain(g.name) === '默认',
    values: Array.from(g.spec_values || []).map(v => {
      const id = plain(v.id);
      const rawImg = plain(v.img_url).split(/[?#]/)[0];
      const refs = refMap.get(id) || [];
      return {
        id,
        name: plain(v.name),
        hasImg: !!cleanUrl(rawImg),
        imgUrl: cleanUrl(rawImg),
        imgKey: keyOf(rawImg),
        referencedSkuIds: refs,
        referencedSkuCount: refs.length
      };
    })
  }));

  const originSpecGroups = normalizeSpecGroups(origin.spec_detail, buildRefMap(originSkus));
  const formSpecGroups = normalizeSpecGroups(form.nodeArray('spec_detail')?.state?.value, buildRefMap(formSkus));

  // DOM 规格行与 React 图锁检测（名称锁 textDisabled 与图锁 imageOwner.disabled 严格分离）
  const findImageOwner = el => {
    for (let f = getFiber(el), d = 0; f && d < 55; f = f.return, d++) {
      const p = f.memoizedProps;
      if (typeof p?.url === 'string' && typeof p.onDelete === 'function' && Object.prototype.hasOwnProperty.call(p, 'imgList')) {
        return { found: true, disabled: p.disabled === true };
      }
    }
    return { found: false, disabled: true };
  };
  // 两个脚本独立注入，末行判定须完全一致。只截去唯一的末尾空输入，绝不压缩中间行。
  const businessRows = (rows, values, pendingPreview = null) => {
    if (!values.length || rows.length !== values.length + 1) return rows;
    const tail = rows.at(-1);
    const inputs = tail.querySelectorAll('input');
    const text = inputs[0];
    if (!visible(tail) || inputs.length !== 1 || !text.matches('input[type="text"]') ||
        !visible(text) || text.value !== '' || text.defaultValue !== '' || tail.textContent.trim() !== '' ||
        tail.querySelector('img,picture,source,video,canvas,textarea,select,[contenteditable="true"],[class*="imgWrapper"],[data-src],[data-url]')) return rows;
    for (const node of [tail, ...tail.querySelectorAll('*')]) {
      if (findImageOwner(node).found || node.matches('[data-spec-id],[data-spec-value-id],[data-sku-id],[data-img-url]') ||
          getComputedStyle(node).backgroundImage.includes('url(')) return rows;
      const props = getFiber(node)?.memoizedProps;
      if (props && ['imgList','img_url','imageUrl','specValueId','spec_value_id','skuId','sku_id'].some(k => k in Object(props))) return rows;
    }
    // 业务行没有名称或图键、顺序不一致时不推断为空行。可见性另由等待及严校逐行复核。
    if (!values.every((v,i) => {
      const r = rows[i], img = r.querySelector('picture img') || r.querySelector('img');
      return v.name && v.imgKey && plain(r.querySelector('input[type="text"]')?.value) === v.name &&
        (keyOf(img?.currentSrc || img?.src || img?.getAttribute('src') || '') === v.imgKey || pendingPreview?.(i,img,v));
    })) return rows;
    return rows.slice(0, -1);
  };
  const realGroups = formSpecGroups.filter(g => !g.isDefault);
  const domSpecGroups = all(document, '[id^="skuValue-"]').map(g => {
    const rawRows = [...g.children].filter(r => r.querySelector('input[type="text"],input[type="file"]'));
    const values = realGroups.length === 1 && g.id === 'skuValue-' + realGroups[0].name ? realGroups[0].values : [];
    const rows = businessRows(rawRows, values);
    return {
      domId: g.id, rawRowCount: rawRows.length, tailPlaceholder: rows.length !== rawRows.length,
      visible: visible(g),
      rows: rows.map((r, index) => {
        const textInput = r.querySelector('input[type="text"]');
        const fileInput = r.querySelector('input[type="file"]');
        const wrapper = r.querySelector('[class*="styles-module_imgWrapper"]');
        const img = r.querySelector('picture img') || r.querySelector('img');
        const domImgSrc = img?.currentSrc || img?.src || img?.getAttribute('src') || '';
        return {
          index, visible: visible(r),
          name: plain(textInput?.value || ''),
          textDisabled: !!textInput?.disabled,
          hasFileInput: !!fileInput,
          fileDisabled: !!fileInput?.disabled,
          imgKey: keyOf(domImgSrc),
          imageOwner: wrapper ? findImageOwner(wrapper) : { found: false, disabled: true }
        };
      })
    };
  });

  // 表单整表改动与报错体检：getAllChildren 不可用或抛异常时显式 readable=false（fail-closed，绝不当零错误！）
  const modifiedFields = [];
  const errorFields = [];
  let formCleanReadable = false;
  let formCleanError = '';
  try {
    if (typeof form.getAllChildren !== 'function') {
      formCleanError = 'form.getAllChildren 不可用';
    } else {
      const children = Array.from(form.getAllChildren() || []);
      for (const node of children) {
        const key = plain(node?.field || node?.address || '');
        if (node?.state?.modified === true && key) modifiedFields.push(key);
        const errText = extractNodeError(node?.state?.error);
        if (errText && key) errorFields.push({ field: key, error: errText.slice(0, 120) });
      }
      formCleanReadable = true;
    }
  } catch (e) {
    formCleanReadable = false;
    formCleanError = String(e?.message || e || '读取表单校验节点异常').slice(0, 120);
  }

  let auditStatus = 'normal';
  const bannerTexts = all(document, '[role="alert"],[class*="alert"],[class*="banner"],[class*="audit"],[data-audit-status]')
    .filter(visible).map(el => plain(el.dataset?.auditStatus || el.textContent));
  if (bannerTexts.some(t => /审核驳回|未通过审核|已驳回|驳回|rejected/i.test(t))) auditStatus = 'rejected';
  else if (bannerTexts.some(t => /审核中|待审核|发布审核|商品审核|under_review/i.test(t))) auditStatus = 'under_review';
  else if (bannerTexts.some(t => /unknown|审核状态异常|审核异常|状态未知|草稿已恢复|已恢复草稿/i.test(t))) auditStatus = 'unknown';

  const liveDescEqualsOrigin = liveDescReadable &&
    liveDesc === rawDesc &&
    JSON.stringify(liveDescParsed.keys) === JSON.stringify(originDescParsed.keys);

  return {
    ready: true,
    stage,
    routeId,
    shop,
    spu,
    originProductId: plain(origin.product_id),
    hasNormalView: !!normalRoot,
    hasMultiNormalViews,
    hasAdvancedView: !!advancedRoot,
    detailDisabled,
    hasDetailFileInput,
    detailFileDisabled,
    detailSourceConflict,
    hasComplexTag,
    maxUploadCount,
    liveDescReadable,
    liveDescEqualsOrigin,
    editorSession,
    originDescKeys: originDescParsed.keys,
    liveDescKeys: liveDescParsed.keys,
    liveInstanceMapReadable: liveInstanceMap.readable,
    liveDetailFormSource,
    liveDetailFormReadable,
    liveDetailFormIds,
    liveDetailFormKeys,
    detailItems,
    originSpecGroups,
    formSpecGroups,
    originSkus,
    formSkus,
    domSpecGroups,
    formCleanliness: { readable: formCleanReadable, error: formCleanError, modifiedFields, errorFields },
    auditStatus
  };
})
