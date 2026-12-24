// 详情图单张滑动窗口替换执行器：统一超时预算 + 每轮重查根与编辑器 + 全阶段分源诊断留档 + 删前双帧全序列硬验（错序0删图）+ 删后双帧全量核验。
(async (op) => {
  const startedAt = Date.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const plain = v => typeof v === 'string' ? v.trim() : Number.isSafeInteger(v) ? String(v) : '';
  const all = (el, sel) => [...(el || document).querySelectorAll(sel)];
  const visible = el => !!el && el.isConnected && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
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

  const trace = { targetIndex: op?.targetIndex, oldInstanceId: op?.oldInstanceId, stages: {} };
  const fail = (stage, error, extra = {}) => ({ ok: false, stage, error, trace: { ...trace, ...extra } });

  if (!op || !op.oldInstanceId || !Number.isSafeInteger(op.targetIndex) || !op.base64 || !op.fileName) {
    return fail('args', '详情图替换指令缺少必填参数');
  }

  // 统一总超时预算（严格小于宿主 EvalAsyncScript 30s 上限，杜绝宿主超时后脚本继续删图）
  const totalBudgetMs = Math.min(Math.max(Number(op.deadlineMs) || 22000, 4000), 26000);
  const stableGapMs = Math.min(Math.max(Number(op.stableGapMs) || 95, 45), 600);
  const pollMs = 55;
  const deadline = startedAt + totalBudgetMs;
  const remainingMs = () => deadline - Date.now();

  const findNormalRoot = () => {
    const roots = all(document, '[class*="styles_previewInstanceImgSortableList__"]').filter(visible);
    if (roots.length > 1) return { error: '检测到多个可见详情图列表视图，已阻断' };
    if (roots.length === 0) return { error: '未找到唯一可见且连接中的普通详情图列表' };
    return { root: roots[0] };
  };

  // 严格限定在详情字段容器内定位上传控件：遇其他字段/表单级容器终止，遇首个 file input 无论是否禁用即刻终止。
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

  const findEditor = () => {
    for (const el of document.querySelectorAll('[id^="skuValue-"],[id^="skuValue-"] input[type=text]')) {
      if (!el.isConnected || !el.getClientRects().length) continue;
      let f = getFiber(el);
      for (let i = 0; f && i < 150; i++, f = f.return) {
        let h = f.memoizedState;
        for (let j = 0; h && j < 150; j++, h = h.next) {
          const cand = h.memoizedState?.[1]?.[1];
          if (cand?.form?.nodeArray && cand.originData?.sku_detail) return cand;
        }
      }
    }
    return null;
  };

  const detectPostProcessModal = () => {
    const el = all(document, '[role="dialog"],.ecom-g-modal,.ecom-g-confirm').find(node =>
      visible(node) && /拆分|裁切|裁剪|超长|尺寸不符|图片处理/.test(node.textContent || ''));
    return el ? plain(el.textContent).slice(0, 100) : '';
  };

  const readFormDesc = editor => {
    if (!editor?.form) return { readable: false, urls: [], keys: [] };
    try {
      const val = typeof editor.form.getFieldValue === 'function'
        ? editor.form.getFieldValue('description')
        : editor.form.node?.('description')?.state?.value;
      if (typeof val !== 'string') return { readable: false, urls: [], keys: [] };
      const doc = new DOMParser().parseFromString(val, 'text/html');
      const urls = [...doc.body.querySelectorAll('img')].map(img => cleanUrl(img.getAttribute('src') || ''));
      return { readable: true, urls, keys: urls.map(keyOf) };
    } catch { return { readable: false, urls: [], keys: [] }; }
  };

  // 解析抖店实时详情编辑表单 decorateInstanceMapForm（字段名 instance_map，保存前 description 保持初始原文不动）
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

  const readLiveDetailForm = (normalRoot, editor, formDesc) => {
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
      if (typeof editor?.form?.getFieldValue === 'function') {
        const cand = editor.form.getFieldValue('decorate/instance_map') ?? editor.form.getFieldValue('instance_map');
        if (cand !== undefined && cand !== '') { hasForm = true; formVal = cand; }
      } else if (typeof editor?.form?.node === 'function') {
        const n = editor.form.node('decorate')?.node?.('instance_map');
        if (n !== undefined && n !== null && n.state?.value !== undefined) { hasForm = true; formVal = n.state.value; }
      }
    } catch {
      hasForm = true;
      formThrew = true;
    }
    if (formThrew) {
      return { readable: false, source: 'instance_map_conflict', ids: [], urls: [], keys: [] };
    }
    const parsedFiber = hasFiber ? parseInstanceMapObj(fiberVal) : null;
    const parsedForm = hasForm ? parseInstanceMapObj(formVal) : null;
    if (hasFiber && hasForm) {
      if (!parsedFiber.readable || !parsedForm.readable ||
          JSON.stringify(parsedFiber.ids) !== JSON.stringify(parsedForm.ids) ||
          JSON.stringify(parsedFiber.keys) !== JSON.stringify(parsedForm.keys)) {
        return { readable: false, source: 'instance_map_conflict', ids: [], urls: [], keys: [] };
      }
      return { readable: true, source: 'instance_map', ids: parsedFiber.ids, urls: parsedFiber.urls, keys: parsedFiber.keys };
    }
    if (hasFiber) {
      return parsedFiber.readable
        ? { readable: true, source: 'instance_map', ids: parsedFiber.ids, urls: parsedFiber.urls, keys: parsedFiber.keys }
        : { readable: false, source: 'instance_map_invalid', ids: [], urls: [], keys: [] };
    }
    if (hasForm) {
      return parsedForm.readable
        ? { readable: true, source: 'instance_map', ids: parsedForm.ids, urls: parsedForm.urls, keys: parsedForm.keys }
        : { readable: false, source: 'instance_map_invalid', ids: [], urls: [], keys: [] };
    }
    if (location.hostname === 'fixture.invalid' && formDesc.readable) {
      return { readable: true, source: 'description', ids: [], urls: formDesc.urls, keys: formDesc.keys };
    }
    return { readable: false, source: 'missing', ids: [], urls: [], keys: [] };
  };

  const readSnapshot = () => {
    const rootRes = findNormalRoot();
    if (rootRes.error) return { ok: false, error: rootRes.error };
    const normalRoot = rootRes.root;
    const editor = findEditor();
    const formDesc = readFormDesc(editor);
    const liveForm = readLiveDetailForm(normalRoot, editor, formDesc);
    const postModal = detectPostProcessModal();
    const rawItems = [...normalRoot.children].filter(ch => ch.querySelector('img'));
    const items = rawItems.map((el, index) => {
      let instanceId = plain(el.dataset?.instanceId || '');
      let onDelete = null;
      let fiberUrl = '';
      for (let f = getFiber(el), d = 0; f && d < 10; f = f.return, d++) {
        if (!instanceId && typeof f.memoizedProps?.id === 'string' && f.memoizedProps.id.includes('$instance-id$')) {
          instanceId = f.memoizedProps.id;
        }
        if (!instanceId && typeof f.key === 'string' && f.key.includes('$instance-id$')) {
          instanceId = f.key.replace(/^\.\$/, '');
        }
      }
      const img = el.querySelector('img');
      for (let f = getFiber(img), d = 0; f && d < 12; f = f.return, d++) {
        if (!onDelete && typeof f.memoizedProps?.onDelete === 'function') onDelete = f.memoizedProps.onDelete;
        if (!fiberUrl && typeof f.memoizedProps?.url === 'string') fiberUrl = cleanUrl(f.memoizedProps.url);
        if (!instanceId && typeof f.memoizedProps?.id === 'string' && f.memoizedProps.id.includes('$instance-id$')) {
          instanceId = f.memoizedProps.id;
        }
      }
      const domAttrSrc = cleanUrl(img?.getAttribute('src') || '');
      const domDataSrc = cleanUrl(img?.dataset?.src || img?.dataset?.original || '');
      const domCurrentSrc = cleanUrl(img?.currentSrc || img?.src || '');
      const domUrl = domDataSrc || domCurrentSrc || domAttrSrc;
      const formUrl = liveForm.readable ? (liveForm.urls[index] || '') : '';
      const formId = liveForm.readable && liveForm.source === 'instance_map' ? (liveForm.ids[index] || '') : '';
      const fiberKey = keyOf(fiberUrl);
      const formKey = keyOf(formUrl);
      const domKey = keyOf(domUrl);
      const idMismatch = liveForm.readable && liveForm.source === 'instance_map' && (!formId || formId !== instanceId);
      const presentKeys = [...new Set([fiberKey, formKey, domKey].filter(Boolean))];
      const sourceConflict = idMismatch || !fiberKey || (liveForm.readable && (!formKey || fiberKey !== formKey)) || presentKeys.length > 1;
      const url = fiberUrl || formUrl || domUrl;
      const key = sourceConflict ? '' : (presentKeys[0] || '');
      return { el, index, instanceId, formId, url, key, fiberKey, formKey, domKey, domAttrKey: keyOf(domAttrSrc), domCurrentKey: keyOf(domCurrentSrc), sourceConflict, onDelete };
    });
    return { ok: true, normalRoot, editor, formDesc, liveForm, postModal, items };
  };

  // 生成不含签名参数的精简阶段快照，便于宿主落盘留证
  const compactSnap = (snap, extra = {}) => {
    if (!snap || !snap.ok) return { atMs: Date.now() - startedAt, ok: false, error: snap?.error || 'unreadable', ...extra };
    const t = op.targetIndex;
    const ids = snap.items.map(x => x.instanceId);
    const keys = snap.items.map(x => x.key);
    const conflicts = snap.items.filter(x => x.sourceConflict).map(x => ({
      index: x.index, id: x.instanceId, formId: x.formId, fiberKey: x.fiberKey, formKey: x.formKey, domKey: x.domKey
    }));
    const target = snap.items[t] || null;
    const lf = snap.liveForm || { readable: false, source: 'missing', ids: [], keys: [] };
    return {
      atMs: Date.now() - startedAt,
      count: snap.items.length,
      targetIndex: t,
      oldIdAt: ids.indexOf(op.oldInstanceId),
      targetSlot: target ? {
        id: target.instanceId, formId: target.formId, key: target.key, fiberKey: target.fiberKey, formKey: target.formKey, domKey: target.domKey, conflict: target.sourceConflict
      } : null,
      ids,
      keys,
      liveFormSource: lf.source,
      liveFormReadable: lf.readable,
      liveFormCount: lf.keys.length,
      liveFormMatchesDom: lf.readable && JSON.stringify(lf.keys) === JSON.stringify(keys),
      liveFormIdMatchesDom: lf.readable && (lf.source !== 'instance_map' || JSON.stringify(lf.ids) === JSON.stringify(ids)),
      formDescReadable: snap.formDesc.readable,
      formDescCount: snap.formDesc.keys.length,
      conflicts,
      postModal: snap.postModal || '',
      ...extra
    };
  };

  const isLiveFormSynced = (snap, expectedKeysJson, expectedIdsJson = null) => {
    const lf = snap?.liveForm;
    if (!lf?.readable) return false;
    if (JSON.stringify(lf.keys) !== expectedKeysJson) return false;
    if (lf.source === 'instance_map') {
      const targetIdsJson = expectedIdsJson ?? JSON.stringify(snap.items.map(x => x.instanceId));
      if (JSON.stringify(lf.ids) !== targetIdsJson) return false;
    }
    return true;
  };

  const seqDigest = items => JSON.stringify(items.map(x => [x.instanceId, x.key]));

  // 优先定位 @dnd-kit 的 DndContext.onDragEnd（带 collisionDetection，入参 { active:{id}, over:{id} }）；
  // 仅离线夹具 fixture.invalid 回退 normalRoot.onSortEnd，严禁向抖店 children 数组版 onSortEnd 误传对象。
  const findSortHandler = (sampleItemEl, normalRoot) => {
    if (sampleItemEl) {
      for (let f = getFiber(sampleItemEl), d = 0; f && d < 25; f = f.return, d++) {
        const p = f.memoizedProps;
        if (typeof p?.onDragEnd === 'function' && typeof p?.collisionDetection === 'function') {
          return { kind: 'dndContext', fn: p.onDragEnd };
        }
      }
    }
    if (location.hostname === 'fixture.invalid' && normalRoot) {
      for (let f = getFiber(normalRoot), d = 0; f && d < 16; f = f.return, d++) {
        if (typeof f.memoizedProps?.onSortEnd === 'function') return { kind: 'onSortEnd', fn: f.memoizedProps.onSortEnd };
        if (typeof f.memoizedProps?.onDragEnd === 'function') return { kind: 'dndContext', fn: f.memoizedProps.onDragEnd };
      }
    }
    return null;
  };

  // ========== 阶段 0：上传前基线与文件硬校验 ==========
  const beforeSnap = readSnapshot();
  trace.stages.before = compactSnap(beforeSnap);
  if (!beforeSnap.ok) return fail('locate', beforeSnap.error);
  if (beforeSnap.postModal) return fail('post-process', '上传前页面已有图片后处理弹窗，已止损');
  const fileInput = findDetailUploadInput(beforeSnap.normalRoot);
  if (!fileInput || fileInput.disabled) {
    return fail('locate', '详情图区域未找到可用的专属上传控件（已禁止跨区查找）');
  }
  const before = beforeSnap.items;
  const N = before.length;
  const t = op.targetIndex;
  if (N >= 50) return fail('limit', `详情图已满 ${N}/50，停止写入`);
  const beforeIdSet = new Set(before.map(x => x.instanceId).filter(Boolean));
  if (beforeIdSet.size !== N) return fail('locate', '当前详情图列表存在缺失或重复的 $instance-id$，已止损');
  if (before.some(x => x.sourceConflict || !x.key)) return fail('locate', '当前详情图存在 DOM/Fiber/表单来源不一致或空素材键，已止损');
  if (!isLiveFormSynced(beforeSnap, JSON.stringify(before.map(x => x.key)), JSON.stringify(before.map(x => x.instanceId)))) {
    return fail('locate', '上传前实时详情表单与页面详情图序列不一致，已止损');
  }
  if (t < 0 || t >= N || before[t].instanceId !== op.oldInstanceId) {
    return fail('locate', '目标旧图 $instance-id$ 与预期位置不一致，已止损');
  }
  const expectedOldKey = op.expectedOldDetailKey ? (keyOf(op.expectedOldDetailKey) || op.expectedOldDetailKey) : '';
  if (expectedOldKey && before[t].key !== expectedOldKey) {
    return fail('locate', '目标旧图素材键与冻结基线不一致，已止损');
  }
  const beforeSeqPairs = before.map(x => [x.instanceId, x.key]);
  const beforeSeqJson = JSON.stringify(beforeSeqPairs);

  // 上传前解码校验：体积 < 5MB 且宽度 620..1600px
  const bin = atob(op.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.byteLength === 0 || bytes.byteLength >= 5 * 1024 * 1024) {
    return fail('validate', '详情配置图体积为空或达到/超过 5MB 上限');
  }
  const mime = op.mime || 'image/png';
  const file = new File([bytes], op.fileName, { type: mime });
  try {
    const bmp = await createImageBitmap(file);
    const okWidth = bmp.width >= 620 && bmp.width <= 1600 && bmp.height > 0;
    const w = bmp.width;
    bmp.close();
    if (!okWidth) return fail('validate', `详情配置图宽度 ${w}px 超出平台限制（620-1600px）`);
  } catch {
    return fail('validate', '详情配置图解码失败');
  }
  if (remainingMs() < Math.min(4000, Math.floor(totalBudgetMs * 0.3))) return fail('deadline-before-upload', '总超时预算不足，已取消上传');

  // ========== 阶段 1：单张上传（N -> N+1）并等待双帧稳定且与表单一致 ==========
  const dt = new DataTransfer();
  dt.items.add(file);
  fileInput.files = dt.files;
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));

  const uploadDeadline = Math.min(deadline - Math.min(4500, Math.floor(totalBudgetMs * 0.35)), startedAt + Math.floor(totalBudgetMs * 0.55));
  let stableUpload = null;
  let lastUploadDigest = '';
  let lastUploadAt = 0;
  let lastUploadSnap = null;
  while (Date.now() < uploadDeadline) {
    const cur = readSnapshot();
    lastUploadSnap = cur;
    if (!cur.ok) { await sleep(pollMs); continue; }
    if (cur.postModal) {
      trace.stages.postModal = compactSnap(cur);
      return fail('post-process', '检测到平台图片后处理/拆图弹窗，已立即止损且未删旧图');
    }
    if (cur.items.length > N + 1) {
      trace.stages.splitDetected = compactSnap(cur);
      return fail('split-detected', `单张上传后图数异常变为 ${cur.items.length}（预期 ${N + 1}，疑似平台自动拆图），已立即止损且未删旧图`);
    }
    if (cur.items.length === N + 1) {
      const uniqueIds = new Set(cur.items.map(x => x.instanceId).filter(Boolean));
      const addedList = cur.items.filter(x => !beforeIdSet.has(x.instanceId));
      if (uniqueIds.size === N + 1 && addedList.length === 1) {
        const added = addedList[0];
        if (!trace.stages.afterUploadFirst) {
          trace.stages.afterUploadFirst = compactSnap(cur, { addedIdx: added.index, newId: added.instanceId, newKey: added.key });
        }
        // 去掉新增项必须完整还原原序，且新增项无来源冲突、非空 key、非旧图、实时详情表单同步一致
        const withoutAddedJson = JSON.stringify(cur.items.filter(x => x.instanceId !== added.instanceId).map(x => [x.instanceId, x.key]));
        const formSynced = isLiveFormSynced(cur, JSON.stringify(cur.items.map(x => x.key)), JSON.stringify(cur.items.map(x => x.instanceId)));
        const noConflict = !cur.items.some(x => x.sourceConflict || !x.key);
        if (withoutAddedJson === beforeSeqJson && formSynced && noConflict && added.key !== before[t].key) {
          const d = seqDigest(cur.items);
          const now = Date.now();
          if (d === lastUploadDigest && now - lastUploadAt >= stableGapMs) {
            stableUpload = { snap: cur, added };
            break;
          }
          if (d !== lastUploadDigest) { lastUploadDigest = d; lastUploadAt = now; }
        } else {
          lastUploadDigest = '';
        }
      }
    }
    await sleep(pollMs);
  }
  if (fileInput.isConnected && fileInput.files?.length === 1 && fileInput.files[0] === file) fileInput.value = '';
  if (!stableUpload) {
    trace.stages.uploadTimeoutLast = compactSnap(lastUploadSnap);
    if (lastUploadSnap?.ok && lastUploadSnap.items.length === N + 1) {
      const addedList = lastUploadSnap.items.filter(x => !beforeIdSet.has(x.instanceId));
      if (addedList.length === 1 && addedList[0].key && addedList[0].key === before[t].key) {
        return fail('same-asset', '新上传图片素材键与旧图完全相同，已止损且未删旧图');
      }
    }
    return fail('upload-timeout', '单张详情图上传未在预算内稳定同步至页面与表单，已止损且未删旧图');
  }

  const newInstanceId = stableUpload.added.instanceId;
  const newKey = stableUpload.added.key;
  const addedIdx = stableUpload.added.index;
  trace.stages.afterUploadStable = compactSnap(stableUpload.snap, { addedIdx, newId: newInstanceId, newKey });

  // ========== 阶段 2：触发原生排序并严格等待删前 N+1 全序列双帧稳定（任何偏差 0 删图） ==========
  // 无论上传落点在头、中、尾，按标准 arrayMove(addedIdx, t) 后全序列都必须是 [原前缀(0..t-1), 新图(t), 旧图(t+1), 原后缀(t+1..N-1)]
  const expectedPreDeletePairs = [
    ...beforeSeqPairs.slice(0, t),
    [newInstanceId, newKey],
    ...beforeSeqPairs.slice(t)
  ];
  const expectedPreDeleteJson = JSON.stringify(expectedPreDeletePairs);
  const expectedPreDeleteIdsJson = JSON.stringify(expectedPreDeletePairs.map(x => x[0]));
  const expectedPreDeleteKeysJson = JSON.stringify(expectedPreDeletePairs.map(x => x[1]));

  const alreadyAtExpectedPreDelete = seqDigest(stableUpload.snap.items) === expectedPreDeleteJson;
  if (!alreadyAtExpectedPreDelete) {
    if (remainingMs() < Math.min(3500, Math.floor(totalBudgetMs * 0.25))) return fail('deadline-before-sort', '剩余预算不足，已中止排序且未删旧图');
    const sorter = findSortHandler(stableUpload.added.el || stableUpload.snap.items[0]?.el, stableUpload.snap.normalRoot);
    if (!sorter) return fail('sort-missing', '未找到原生排序处理器，已停止且未删旧图');
    const targetOverId = stableUpload.snap.items[t]?.instanceId || op.oldInstanceId;
    trace.sortCall = { kind: sorter.kind, addedIdx, targetIndex: t, activeId: newInstanceId, overId: targetOverId };
    if (sorter.kind === 'onSortEnd') {
      sorter.fn({ oldIndex: addedIdx, newIndex: t, activeId: newInstanceId, overId: targetOverId });
    } else {
      sorter.fn({ active: { id: newInstanceId }, over: { id: targetOverId } });
    }
  }

  const sortDeadline = Math.min(deadline - Math.min(2500, Math.floor(totalBudgetMs * 0.2)), Date.now() + Math.min(5500, Math.floor(totalBudgetMs * 0.4)));
  let stablePreDelete = null;
  let lastSortDigest = '';
  let lastSortAt = 0;
  let lastSortSnap = null;
  while (Date.now() < sortDeadline) {
    const cur = readSnapshot();
    lastSortSnap = cur;
    if (!cur.ok) { await sleep(pollMs); continue; }
    if (cur.postModal) {
      trace.stages.postModal = compactSnap(cur);
      return fail('post-process', '排序阶段检测到平台图片后处理/拆图弹窗，已止损且未删旧图');
    }
    if (cur.items.length === N + 1) {
      const curDigest = seqDigest(cur.items);
      if (!trace.stages.afterSortFirst && cur.items[t]?.instanceId === newInstanceId) {
        trace.stages.afterSortFirst = compactSnap(cur, { newIdAt: cur.items.findIndex(x => x.instanceId === newInstanceId) });
      }
      const formSynced = isLiveFormSynced(cur, expectedPreDeleteKeysJson, expectedPreDeleteIdsJson);
      const noConflict = !cur.items.some(x => x.sourceConflict || !x.key);
      if (curDigest === expectedPreDeleteJson && formSynced && noConflict &&
          cur.items[t]?.instanceId === newInstanceId && cur.items[t]?.key === newKey &&
          cur.items[t + 1]?.instanceId === op.oldInstanceId && cur.items[t + 1]?.key === before[t].key) {
        const now = Date.now();
        if (curDigest === lastSortDigest && now - lastSortAt >= stableGapMs) {
          stablePreDelete = cur;
          break;
        }
        if (curDigest !== lastSortDigest) { lastSortDigest = curDigest; lastSortAt = now; }
      } else {
        lastSortDigest = '';
      }
    }
    await sleep(pollMs);
  }
  if (!stablePreDelete) {
    trace.stages.preDeleteMismatch = compactSnap(lastSortSnap, {
      newIdAt: lastSortSnap?.ok ? lastSortSnap.items.findIndex(x => x.instanceId === newInstanceId) : -1,
      expectedNewAt: t,
      expectedOldAt: t + 1
    });
    return fail('pre-delete-mismatch', '删前全序列未稳定收敛到预期 [前缀, 新图, 旧图, 后缀]，已止损且零删图');
  }
  trace.stages.afterSortStable = compactSnap(stablePreDelete, {
    newIdAt: t,
    oldIdAt: t + 1
  });

  // ========== 阶段 3：删前最后一次重取已提交树上的旧图节点并校验预算，随后执行删除 ==========
  if (remainingMs() < Math.min(2000, Math.floor(totalBudgetMs * 0.15))) {
    return fail('deadline-before-delete', '总超时预算即将耗尽，已取消删除旧图（零删图）');
  }
  const beforeDelSnap = readSnapshot();
  trace.stages.beforeDelete = compactSnap(beforeDelSnap, {
    newIdAt: beforeDelSnap?.ok ? beforeDelSnap.items.findIndex(x => x.instanceId === newInstanceId) : -1
  });
  if (!beforeDelSnap.ok || beforeDelSnap.postModal || seqDigest(beforeDelSnap.items) !== expectedPreDeleteJson ||
      !isLiveFormSynced(beforeDelSnap, expectedPreDeleteKeysJson, expectedPreDeleteIdsJson) ||
      beforeDelSnap.items.some(x => x.sourceConflict || !x.key)) {
    return fail('pre-delete-mismatch', '删除前瞬时重检发现页面或实时表单已变化、出现弹窗，已中止删除（零删图）');
  }
  const oldNode = beforeDelSnap.items[t + 1];
  if (!oldNode || oldNode.instanceId !== op.oldInstanceId || oldNode.key !== before[t].key) {
    return fail('delete-locate', '删除前旧图 $instance-id$ 与素材键未唯一落于预期位置 t+1，已中止删除');
  }
  const delBtn = oldNode.el.querySelector('[data-action="delete"],[aria-label="删除"]');
  let deleteMethod = '';
  if (delBtn) { deleteMethod = 'button'; delBtn.click(); }
  else if (typeof oldNode.onDelete === 'function') {
    if (location.hostname === 'fixture.invalid' && oldNode.onDelete.length > 0) {
      deleteMethod = 'fixture-onDelete-args';
      oldNode.onDelete(oldNode.index, oldNode.url);
    } else {
      deleteMethod = 'onDelete-0arg';
      oldNode.onDelete();
    }
  } else {
    return fail('delete-missing', '未找到旧图原生删除入口（零删图）');
  }
  trace.deleteMethod = deleteMethod;

  // ========== 阶段 4：删后有界等待 N 全序列双帧稳定 + 精确归因 ==========
  const expectedFinalPairs = beforeSeqPairs.map((pair, idx) => idx === t ? [newInstanceId, newKey] : pair);
  const expectedFinalJson = JSON.stringify(expectedFinalPairs);
  const expectedFinalIdsJson = JSON.stringify(expectedFinalPairs.map(x => x[0]));
  const expectedFinalKeysJson = JSON.stringify(expectedFinalPairs.map(x => x[1]));

  let stableFinal = null;
  let lastDelDigest = '';
  let lastDelAt = 0;
  let lastDelSnap = null;
  while (Date.now() < deadline) {
    const cur = readSnapshot();
    lastDelSnap = cur;
    if (!cur.ok) { await sleep(pollMs); continue; }
    if (cur.postModal) {
      trace.stages.postModal = compactSnap(cur);
      return fail('post-process', '删后检测到平台图片后处理/拆图弹窗，已阻断');
    }
    if (cur.items.length === N && !cur.items.some(x => x.instanceId === op.oldInstanceId)) {
      if (!trace.stages.afterDeleteFirst) {
        trace.stages.afterDeleteFirst = compactSnap(cur, {
          newIdAt: cur.items.findIndex(x => x.instanceId === newInstanceId),
          newKeyAt: cur.items.findIndex(x => x.key === newKey),
          targetIdMatch: cur.items[t]?.instanceId === newInstanceId,
          targetKeyMatch: cur.items[t]?.key === newKey
        });
      }
      const curDigest = seqDigest(cur.items);
      const formSynced = isLiveFormSynced(cur, expectedFinalKeysJson, expectedFinalIdsJson);
      const noConflict = !cur.items.some(x => x.sourceConflict || !x.key);
      if (curDigest === expectedFinalJson && formSynced && noConflict) {
        const now = Date.now();
        if (curDigest === lastDelDigest && now - lastDelAt >= stableGapMs) {
          stableFinal = cur;
          break;
        }
        if (curDigest !== lastDelDigest) { lastDelDigest = curDigest; lastDelAt = now; }
      } else {
        lastDelDigest = '';
      }
    }
    await sleep(pollMs);
  }

  if (!stableFinal) {
    const finalInfo = compactSnap(lastDelSnap, {
      newIdAt: lastDelSnap?.ok ? lastDelSnap.items.findIndex(x => x.instanceId === newInstanceId) : -1,
      newKeyAt: lastDelSnap?.ok ? lastDelSnap.items.findIndex(x => x.key === newKey) : -1,
      targetIdMatch: lastDelSnap?.ok ? lastDelSnap.items[t]?.instanceId === newInstanceId : false,
      targetKeyMatch: lastDelSnap?.ok ? lastDelSnap.items[t]?.key === newKey : false
    });
    trace.stages.afterDeleteFinal = finalInfo;
    if (!lastDelSnap?.ok || lastDelSnap.items.length !== N || lastDelSnap.items.some(x => x.instanceId === op.oldInstanceId)) {
      return fail('delete-timeout', '旧图删除超时，总数未稳定回到原值（诊断快照已留档）');
    }
    const target = lastDelSnap.items[t];
    const nonTargetBefore = JSON.stringify(beforeSeqPairs.filter((_, i) => i !== t));
    const nonTargetAfter = JSON.stringify(lastDelSnap.items.filter((_, i) => i !== t).map(x => [x.instanceId, x.key]));
    if (target?.sourceConflict) {
      return fail('verify-source-conflict', '回读核验失败：目标槽位 DOM/Fiber/表单三源素材键不一致（诊断快照已留档）');
    }
    if (target?.key === newKey && target?.instanceId !== newInstanceId) {
      return fail('verify-id-changed', '回读核验失败：目标槽位素材键吻合但实例 ID 在删后发生变化，已阻断取证（诊断快照已留档）');
    }
    if (target?.instanceId === newInstanceId && target?.key !== newKey) {
      return fail('verify-key-changed', '回读核验失败：目标槽位实例 ID 吻合但素材键发生变化（疑似占位图延迟转正或来源漂移，诊断快照已留档）');
    }
    if (target?.instanceId !== newInstanceId || target?.key !== newKey) {
      return fail('verify-target-mismatch', '回读核验失败：目标槽位不是本次新图（诊断快照已留档）');
    }
    if (nonTargetAfter !== nonTargetBefore) {
      return fail('verify-drift', '回读核验失败：非目标详情图顺序或内容发生偏移（诊断快照已留档）');
    }
    return fail('verify-form-desc', '回读核验失败：实时详情表单与页面详情图序列不一致（诊断快照已留档）');
  }

  trace.stages.afterDeleteStable = compactSnap(stableFinal, {
    newIdAt: t,
    targetIdMatch: true,
    targetKeyMatch: true
  });

  return {
    ok: true,
    position: t + 1,
    oldInstanceId: op.oldInstanceId,
    newInstanceId,
    oldUrl: before[t].url,
    newUrl: stableFinal.items[t].url,
    newKey,
    totalCount: stableFinal.items.length,
    finalItems: stableFinal.items.map(x => ({ index: x.index, instanceId: x.instanceId, url: x.url, key: x.key })),
    trace
  };
})
