// 规格区 SKU 图原生覆盖替换执行器：统一超时预算 + 严格空键/防共用复核 + 等待行彻底解锁且无报错后双帧稳定 + 诊断快照留档。
(async (op) => {
  const startedAt = Date.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const plain = v => typeof v === 'string' ? v.trim() : Number.isSafeInteger(v) ? String(v) : '';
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

  const trace = { skuId: op?.skuId, specValueId: op?.specValueId, specValueName: op?.specValueName, stages: {} };
  const fail = (stage, error, extra = {}) => ({ ok: false, stage, error, trace: { ...trace, ...extra } });

  if (!op || !op.skuId || !op.specValueId || !op.domGroupId || !op.specValueName || !op.base64 || !op.fileName) {
    return fail('args', 'SKU 图替换指令缺少必填参数');
  }

  const totalBudgetMs = Math.min(Math.max(Number(op.deadlineMs) || 22000, 4000), 26000);
  const stableGapMs = Math.min(Math.max(Number(op.stableGapMs) || 70, 35), 600);
  const pollMs = 35;
  const deadline = startedAt + totalBudgetMs;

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
  const findImageOwner = el => {
    for (let f = getFiber(el), d = 0; f && d < 55; f = f.return, d++) {
      const p = f.memoizedProps;
      if (typeof p?.url === 'string' && typeof p.onDelete === 'function' && Object.prototype.hasOwnProperty.call(p, 'imgList')) {
        return { found: true, disabled: p.disabled === true };
      }
    }
    return { found: false, disabled: true };
  };
  const readFormState = editor => {
    const specs = Array.from(editor.form.nodeArray('spec_detail')?.state?.value || [])
      .filter(g => !g.is_default && plain(g.name) !== '默认');
    const skus = Array.from(editor.form.nodeArray('sku_detail')?.state?.value || []).map(r => ({
      skuId: plain(r.sku_id ?? r.skuId),
      specDetailIds: Array.from(r.spec_detail_ids || [], plain)
    }));
    const refMap = new Map();
    skus.forEach((s, rowIdx) => {
      const refToken = s.skuId || ('__row_' + rowIdx);
      for (const vid of s.specDetailIds) {
        if (!refMap.has(vid)) refMap.set(vid, []);
        refMap.get(vid).push(refToken);
      }
    });
    const valMap = new Map();
    let duplicateSpecValueId = '';
    for (const g of specs) {
      for (const v of Array.from(g.spec_values || [])) {
        const id = plain(v.id);
        if (!id || valMap.has(id)) { duplicateSpecValueId = id || 'empty'; continue; }
        const rawImg = plain(v.img_url).split(/[?#]/)[0];
        valMap.set(id, {
          groupName: plain(g.name),
          name: plain(v.name),
          imgUrl: cleanUrl(rawImg),
          imgKey: keyOf(rawImg),
          referencedSkuIds: refMap.get(id) || []
        });
      }
    }
    let readable = false;
    let readError = '';
    let errorFields = [];
    try {
      if (typeof editor.form.getAllChildren !== 'function') {
        readError = 'form.getAllChildren 不可用';
      } else {
        const children = Array.from(editor.form.getAllChildren() || []);
        errorFields = children
          .map(n => ({ field: plain(n?.field || n?.address || 'unknown'), err: extractNodeError(n?.state?.error) }))
          .filter(x => x.err)
          .map(x => `${x.field}:${x.err.slice(0, 60)}`);
        readable = true;
      }
    } catch (e) {
      readable = false;
      readError = String(e?.message || e);
    }
    return { readable, readError, duplicateSpecValueId, skus, valMap, errorFields };
  };

  const editor0 = findEditor();
  if (!editor0) return fail('locate', '未找到商品表单实例');
  const beforeForm = readFormState(editor0);
  if (!beforeForm.readable) return fail('preflight', '上传前无法读取表单校验状态：' + beforeForm.readError);
  if (beforeForm.duplicateSpecValueId) return fail('preflight', '表单存在空或重复规格值 ID：' + beforeForm.duplicateSpecValueId);
  if (beforeForm.errorFields.length > 0) return fail('preflight', '上传前表单已有校验错误：' + beforeForm.errorFields.join('、'));
  const beforeVal = beforeForm.valMap.get(op.specValueId);
  if (!beforeVal) return fail('locate', `表单未找到规格值 ${op.specValueId}`);

  // 写前完整三段链复核：skuId 唯一关联 specValueId、referencedSkuCount === 1、组名与规格名一致
  const skuRows = beforeForm.skus.filter(s => s.skuId === op.skuId);
  if (skuRows.length !== 1 || !skuRows[0].specDetailIds.includes(op.specValueId)) {
    return fail('locate', `SKU ${op.skuId} 未唯一关联规格值 ${op.specValueId}，已止损`);
  }
  const uniqueRefSkus = [...new Set(beforeVal.referencedSkuIds)];
  if (uniqueRefSkus.length !== 1 || uniqueRefSkus[0] !== op.skuId) {
    return fail('shared-spec', `规格值 ${op.specValueId} 被 ${uniqueRefSkus.length} 个 SKU 引用，已止损防误伤`);
  }
  if ('skuValue-' + beforeVal.groupName !== op.domGroupId || beforeVal.name !== plain(op.specValueName)) {
    return fail('locate', '表单规格组/规格名与指令不一致，已止损');
  }

  const beforeNonTargetVals = [...beforeForm.valMap.entries()]
    .filter(([id]) => id !== op.specValueId)
    .map(([id, v]) => [id, v.groupName, v.name, v.imgKey]);
  const beforeNonTargetJson = JSON.stringify(beforeNonTargetVals);
  const beforeSkuSnapshot = JSON.stringify(beforeForm.skus);

  const locateRow = () => {
    const groups = [...document.querySelectorAll('[id]')].filter(el => el.id === op.domGroupId && visible(el));
    if (groups.length !== 1) return { ok: false, error: `未找到唯一可见规格组容器 ${op.domGroupId}（命中 ${groups.length} 个）` };
    const group = groups[0];
    const rows = [...group.children].filter(r => r.querySelector('input[type="text"],input[type="file"]'));
    const hits = rows.filter(r => plain(r.querySelector('input[type="text"]')?.value || '') === plain(op.specValueName));
    if (hits.length !== 1) return { ok: false, error: `规格值「${op.specValueName}」匹配到 ${hits.length} 行（须严格唯一）` };
    const row = hits[0];
    const input = row.querySelector('input[type="file"]');
    if (!input) return { ok: false, error: `规格「${op.specValueName}」上传控件缺失` };
    const wrapper = row.querySelector('[class*="styles-module_imgWrapper"]');
    const owner = wrapper ? findImageOwner(wrapper) : { found: false, disabled: true };
    if (!owner.found) return { ok: false, error: `规格「${op.specValueName}」无法识别 React 图锁状态（fail-closed 阻断）` };
    const img = row.querySelector('picture img') || row.querySelector('img');
    const domUrl = cleanUrl(img?.currentSrc || img?.src || img?.getAttribute('src') || '');
    const domKey = keyOf(domUrl);
    return {
      ok: true,
      row,
      input,
      img,
      domUrl,
      domKey,
      fileDisabled: !!input.disabled,
      ownerDisabled: !!owner.disabled,
      unlocked: !input.disabled && !owner.disabled
    };
  };

  const located = locateRow();
  trace.stages.before = {
    atMs: Date.now() - startedAt,
    locatedOk: located.ok,
    domKey: located.domKey || '',
    formKey: beforeVal.imgKey || '',
    unlocked: !!located.unlocked
  };
  if (!located.ok) return fail('locate', located.error);
  if (!located.unlocked) return fail('locate', `规格「${op.specValueName}」控件或规格图当前处于锁定/禁用状态`);
  if (!located.domKey || !beforeVal.imgKey) return fail('drift', '目标规格图（DOM 或表单）素材键为空，禁止覆盖');
  if (located.domKey !== beforeVal.imgKey) return fail('drift', '目标规格图 DOM 与表单素材键不一致，已止损');

  const expectedOldKey = op.expectedOldImgKey ? (keyOf(op.expectedOldImgKey) || op.expectedOldImgKey) : '';
  if (expectedOldKey && located.domKey !== expectedOldKey) {
    return fail('drift', '目标规格图与预检基线不一致，已止损');
  }
  const beforeDomKey = located.domKey;

  // 解码并强制验证 1:1 且 < 5MB
  const bin = atob(op.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.byteLength === 0 || bytes.byteLength >= 5 * 1024 * 1024) {
    return fail('validate', 'SKU 图体积为空或超过 5MB');
  }
  const file = new File([bytes], op.fileName, { type: op.mime || 'image/png' });
  try {
    const bmp = await createImageBitmap(file);
    const same = bmp.width > 0 && bmp.width === bmp.height;
    bmp.close();
    if (!same) return fail('validate', 'SKU 图不是严格 1:1 方图');
  } catch {
    return fail('validate', 'SKU 图解码失败');
  }

  // 原生覆盖上传：绝不先删旧图、绝不重建 SKU
  const dt = new DataTransfer();
  dt.items.add(file);
  located.input.files = dt.files;
  located.input.dispatchEvent(new Event('change', { bubbles: true }));

  // 等待行彻底解锁、表单无校验错误、DOM 与实时表单一致、全量 SKU 与非目标不变，且连续两帧稳定
  let stable = null;
  let lastStableDigest = '';
  let lastStableAt = 0;
  let lastObserved = null;
  while (Date.now() < deadline) {
    const curLoc = locateRow();
    const curEditor = findEditor();
    const curForm = curEditor ? readFormState(curEditor) : null;
    const curVal = curForm?.valMap?.get(op.specValueId) || null;
    lastObserved = {
      atMs: Date.now() - startedAt,
      locatedOk: curLoc.ok,
      locateError: curLoc.error || '',
      unlocked: !!curLoc.unlocked,
      fileDisabled: !!curLoc.fileDisabled,
      ownerDisabled: !!curLoc.ownerDisabled,
      domKey: curLoc.domKey || '',
      formKey: curVal?.imgKey || '',
      formReadable: !!curForm?.readable,
      errorFields: curForm?.errorFields || []
    };

    if (!trace.stages.afterUploadFirst && curLoc.ok &&
        ((curLoc.domKey && curLoc.domKey !== beforeDomKey) || (curVal?.imgKey && curVal.imgKey !== beforeDomKey))) {
      trace.stages.afterUploadFirst = { ...lastObserved };
    }

    if (curLoc.ok && curLoc.unlocked && curForm?.readable && !curForm.duplicateSpecValueId && curForm.errorFields.length === 0 &&
        curLoc.domUrl && curLoc.domKey && curLoc.domKey !== beforeDomKey &&
        curVal?.imgKey === curLoc.domKey) {
      const skuOk = JSON.stringify(curForm.skus) === beforeSkuSnapshot;
      const nonTargetOk = JSON.stringify([...curForm.valMap.entries()]
        .filter(([id]) => id !== op.specValueId)
        .map(([id, v]) => [id, v.groupName, v.name, v.imgKey])) === beforeNonTargetJson;
      if (skuOk && nonTargetOk) {
        const d = `${curLoc.domKey}|${curVal.imgKey}`;
        const now = Date.now();
        if (d === lastStableDigest && now - lastStableAt >= stableGapMs) {
          stable = { curLoc, curVal, curForm };
          break;
        }
        if (d !== lastStableDigest) { lastStableDigest = d; lastStableAt = now; }
      } else {
        lastStableDigest = '';
      }
    } else {
      lastStableDigest = '';
    }
    await sleep(pollMs);
  }
  if (located.input.isConnected && located.input.files?.length === 1 && located.input.files[0] === file) located.input.value = '';

  if (!stable) {
    trace.stages.afterTimeoutLast = lastObserved;
    if (lastObserved?.errorFields?.length > 0) {
      return fail('verify-error', '上传后表单出现校验错误：' + lastObserved.errorFields.join('、'));
    }
    if (lastObserved && lastObserved.locatedOk && !lastObserved.unlocked) {
      return fail('verify-locked', `规格「${op.specValueName}」上传后长时间未解除禁用/锁态`);
    }
    return fail('upload-timeout', `规格「${op.specValueName}」上传后未在预算内稳定一致（诊断快照已留档）`);
  }

  trace.stages.afterStable = {
    atMs: Date.now() - startedAt,
    unlocked: true,
    domKey: stable.curLoc.domKey,
    formKey: stable.curVal.imgKey,
    errorCount: 0
  };

  return {
    ok: true,
    skuId: op.skuId,
    specValueId: op.specValueId,
    specValueName: op.specValueName,
    oldImgKey: beforeDomKey,
    newImgUrl: stable.curLoc.domUrl,
    newImgKey: stable.curLoc.domKey,
    trace
  };
})
