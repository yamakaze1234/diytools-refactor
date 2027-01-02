// 规格区 SKU 图安全小并发覆盖替换执行器（每批 1..4 个独立规格行并行上传 + 统一非目标防误伤校验 + 双帧稳定收敛）。
(async (batch) => {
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

  const trace = { batchSize: Array.isArray(batch?.ops) ? batch.ops.length : 0, items: {} };
  const fail = (stage, error, extra = {}) => ({ ok: false, stage, error, trace: { ...trace, ...extra } });

  const ops = Array.isArray(batch?.ops) ? batch.ops : [];
  if (ops.length === 0 || ops.length > 6) {
    return fail('args', 'SKU 批量替换指令数量无效（须为 1..6）');
  }
  const seenConfigs = new Set();
  const seenSpecIds = new Set();
  for (const op of ops) {
    if (!op || !plain(op.configId) || !Number.isSafeInteger(op.specIndex) || op.specIndex < 0 ||
        !Number.isSafeInteger(op.specCount) || op.specIndex >= op.specCount ||
        !op.specValueId || !op.domGroupId || !op.specValueName || !op.base64 || !op.fileName) {
      return fail('args', 'SKU 替换指令缺少必填参数');
    }
    if (seenConfigs.has(op.configId)) return fail('args', '批次内存在重复配置');
    seenConfigs.add(op.configId);
    if (!seenSpecIds.has(op.specValueId)) seenSpecIds.add(op.specValueId);
    else return fail('args', `批次内存在重复规格值 ${op.specValueId}`);
  }

  const totalBudgetMs = Math.min(Math.max(Number(batch.deadlineMs) || 26000, 4000), 30000);
  const stableGapMs = Math.min(Math.max(Number(batch.stableGapMs) || 70, 35), 600);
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
          imgKey: keyOf(rawImg)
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
    return { readable, readError, duplicateSpecValueId, skus, valMap, errorFields, groupCount: specs.length };
  };
  // 每个批次都按预检的全链序号重认规格行。表单与可见 DOM 必须保持同一顺序。
  const checkOrder = (form, op) => {
    if (!form?.readable || form.duplicateSpecValueId || form.groupCount !== 1 ||
        form.valMap.size !== op.specCount || form.skus.length !== op.specCount) return false;
    const refs = new Set(form.valMap.keys());
    if (!form.skus.every(s => s.specDetailIds.length === 1 && refs.delete(s.specDetailIds[0]))) return false;
    const values = [...form.valMap.entries()];
    return values[op.specIndex]?.[0] === op.specValueId &&
      new Set(values.map(([, v]) => v.name)).size === op.specCount &&
      values.every(([, v]) => v.name && 'skuValue-' + v.groupName === op.domGroupId);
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
  // 仅在错峰派发阶段，允许同批已派发项展示临时 blob。最终回读从不使用此豁免。
  const dispatched = new Map();
  const pendingPreview = (i, img, value) => {
    const sent = dispatched.get(i);
    const src = img?.currentSrc || img?.src || '';
    if (!sent || sent.settledKey) return false;
    // 正式图地址与表单可能先后到达。这里只识别等待条件，不代表允许发包。
    const domKey = keyOf(src);
    if (domKey && value.imgKey && (domKey === sent.beforeDomKey) !== (value.imgKey === sent.beforeDomKey)) {
      const arriving = domKey === sent.beforeDomKey ? value.imgKey : domKey;
      if (sent.arriving && sent.arriving !== arriving) return false;
      sent.arriving = arriving;
      return true;
    }
    if (sent.arriving || value.imgKey !== sent.beforeDomKey || !src.startsWith('blob:')) return false;
    if (sent.preview && sent.preview !== src) return false;
    sent.preview = src;
    return true;
  };
  const locateRow = (op, form, dispatching = false) => {
    const groups = [...document.querySelectorAll('[id]')].filter(el => el.id === op.domGroupId && visible(el));
    if (groups.length !== 1) return { ok: false, error: `未找到唯一可见规格组容器 ${op.domGroupId}（命中 ${groups.length} 个）` };
    const group = groups[0];
    const rawRows = [...group.children].filter(r => r.querySelector('input[type="text"],input[type="file"]'));
    const values = form?.valMap ? [...form.valMap.values()] : [];
    const rows = businessRows(rawRows, values, dispatching ? pendingPreview : null);
    const hits = rows.filter(r => plain(r.querySelector('input[type="text"]')?.value || '') === plain(op.specValueName));
    if (hits.length !== 1) return { ok: false, error: `规格值「${op.specValueName}」匹配到 ${hits.length} 行（须严格唯一）` };
    const row = hits[0];
    if (rows.length !== op.specCount || rows[op.specIndex] !== row || !visible(row) ||
        rows.some((r,i) => !visible(r) || plain(r.querySelector('input[type="text"]')?.value) !== orderedNames[i])) {
      return { ok: false, error: '可见规格行数或顺序与全链图位不符' };
    }
    // 每次发包前核对全链。未派发项和非目标行即使表单与 DOM 同时变化也必须止损。
    if (dispatching) {
      const original = [...beforeForm.valMap.values()];
      let waiting = false;
      for (const [i, value] of values.entries()) {
        const sent = dispatched.get(i);
        const image = rows[i].querySelector('picture img') || rows[i].querySelector('img');
        const key = keyOf(image?.currentSrc || image?.src || '');
        if (!value.imgKey || (!sent && value.imgKey !== original[i].imgKey) ||
            (sent?.settledKey && sent.settledKey !== value.imgKey) ||
            (key !== value.imgKey && !pendingPreview(i, image, value))) {
          return { ok: false, error: '规格行原图或预览状态发生变化' };
        }
        if (sent?.arriving) {
          if (key !== value.imgKey) { waiting = true; continue; }
          if (key !== sent.arriving) return { ok: false, error: '已派发规格的新图地址再次改变' };
        }
        if (sent && key && key === value.imgKey && key !== sent.beforeDomKey) sent.settledKey = key;
      }
      if (waiting) return { ok: false, waiting: true };
    }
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

  // 1. 全批零写入前统一预检 + 文件解码校验（任一异常 0 上传立即中止）
  const editor0 = findEditor();
  if (!editor0) return fail('locate', '未找到商品表单实例');
  const beforeForm = readFormState(editor0);
  if (!beforeForm.readable) return fail('preflight', '上传前无法读取表单校验状态：' + beforeForm.readError);
  if (beforeForm.duplicateSpecValueId) return fail('preflight', '表单存在空或重复规格值 ID：' + beforeForm.duplicateSpecValueId);
  if (beforeForm.errorFields.length > 0) return fail('preflight', '上传前表单已有校验错误：' + beforeForm.errorFields.join('、'));

  const beforeNonBatchJson = JSON.stringify([...beforeForm.valMap.entries()]
    .filter(([id]) => !seenSpecIds.has(id))
    .map(([id, v]) => [id, v.groupName, v.name, v.imgKey]));
  const beforeSkuSnapshot = JSON.stringify(beforeForm.skus);
  const orderedNames = [...beforeForm.valMap.values()].map(v => v.name);
  const orderSignature = form => JSON.stringify([...form.valMap.entries()].map(([id,v]) => [id,v.groupName,v.name]));
  const baseline = orderSignature(beforeForm);

  const prepared = [];
  for (const op of ops) {
    const beforeVal = beforeForm.valMap.get(op.specValueId);
    if (!beforeVal) return fail('locate', `表单未找到规格值 ${op.specValueId}`);
    if (!checkOrder(beforeForm, op) || [...beforeForm.valMap.values()].some(v => !v.imgKey)) {
      return fail('shared-spec', '规格图缺失、共用或与全链图位顺序不一致，已止损');
    }
    if ('skuValue-' + beforeVal.groupName !== op.domGroupId || beforeVal.name !== plain(op.specValueName)) {
      return fail('locate', '表单规格组/规格名与指令不一致，已止损');
    }
    const located = locateRow(op, beforeForm);
    const itemTrace = {
      configId: op.configId, specIndex: op.specIndex,
      specValueId: op.specValueId,
      specValueName: op.specValueName,
      stages: {
        before: {
          atMs: Date.now() - startedAt,
          locatedOk: located.ok,
          domKey: located.domKey || '',
          formKey: beforeVal.imgKey || '',
          unlocked: !!located.unlocked
        }
      }
    };
    trace.items[op.specValueId] = itemTrace;
    if (!located.ok) return fail('locate', located.error);
    if (!located.unlocked) return fail('locate', `规格「${op.specValueName}」控件或规格图当前处于锁定/禁用状态`);
    if (!located.domKey || !beforeVal.imgKey) return fail('drift', `规格「${op.specValueName}」原图素材键为空，禁止覆盖`);
    if (located.domKey !== beforeVal.imgKey) return fail('drift', `规格「${op.specValueName}」DOM 与表单素材键不一致，已止损`);
    const expectedOldKey = op.expectedOldImgKey ? (keyOf(op.expectedOldImgKey) || op.expectedOldImgKey) : '';
    if (expectedOldKey && located.domKey !== expectedOldKey) {
      return fail('drift', `规格「${op.specValueName}」与预检基线不一致，已止损`);
    }
    const bin = atob(op.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.byteLength === 0 || bytes.byteLength >= 5 * 1024 * 1024) {
      return fail('validate', `规格「${op.specValueName}」SKU 图体积为空或超过 5MB`);
    }
    const file = new File([bytes], op.fileName, { type: op.mime || 'image/png' });
    try {
      const bmp = await createImageBitmap(file);
      const same = bmp.width > 0 && bmp.width === bmp.height;
      bmp.close();
      if (!same) return fail('validate', `规格「${op.specValueName}」SKU 图不是严格 1:1 方图`);
    } catch {
      return fail('validate', `规格「${op.specValueName}」SKU 图解码失败`);
    }
    prepared.push({ op, beforeDomKey: located.domKey, file, itemTrace, dispatchedInput: null });
  }

  // 2. 依次错峰 20ms 触发本批各独立行原生上传（每次触发前重取活节点，防止 React 重渲染导致旧 input 失联）
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    // 等待期间每次重新读取表单、DOM、锁及原下标。沿用整批预算，绝不重复派发已发送项。
    let fresh;
    while (Date.now() < deadline) {
      const editor = findEditor();
      const live = editor && readFormState(editor);
      if (!checkOrder(live, item.op) || orderSignature(live) !== baseline || live.errorFields.length ||
          JSON.stringify(live.skus) !== beforeSkuSnapshot || live.valMap.get(item.op.specValueId).imgKey !== item.beforeDomKey) {
        return fail('drift', '上传前规格组或原图发生变化，已止损');
      }
      fresh = locateRow(item.op, live, true);
      if (!fresh.waiting) break;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }
    if (!fresh || fresh.waiting || Date.now() >= deadline) {
      return fail('upload-timeout', '已派发规格图与表单未在预算内同步，后续行未发送');
    }
    if (!fresh.ok || !fresh.unlocked || fresh.domKey !== item.beforeDomKey) {
      return fail('locate', `规格「${item.op.specValueName}」上传前状态失效：${fresh.error || '已锁定'}`);
    }
    const dt = new DataTransfer();
    dt.items.add(item.file);
    fresh.input.files = dt.files;
    fresh.input.dispatchEvent(new Event('change', { bubbles: true }));
    item.dispatchedInput = fresh.input;
    dispatched.set(item.op.specIndex, item);
    if (i + 1 < prepared.length) await sleep(20);
  }

  // 3. 统一轮询直至本批全部行同时解锁、DOM/表单同步变化、无报错、全量 SKU 与非本批规格零偏移，且连续两帧稳定
  let stableResult = null;
  let lastDigest = '';
  let lastStableAt = 0;
  let lastObservedBySpec = {};
  let lastErrorFields = [];
  while (Date.now() < deadline) {
    const curEditor = findEditor();
    const curForm = curEditor ? readFormState(curEditor) : null;
    const formHealthy = Boolean(curForm?.readable && !curForm.duplicateSpecValueId && curForm.errorFields.length === 0);
    lastErrorFields = curForm?.errorFields || [];
    let allReady = formHealthy;
    const digestParts = [];
    const curMap = new Map();

    for (const item of prepared) {
      const curLoc = locateRow(item.op, curForm);
      const curVal = curForm?.valMap?.get(item.op.specValueId) || null;
      const obs = {
        atMs: Date.now() - startedAt,
        locatedOk: curLoc.ok,
        locateError: curLoc.error || '',
        unlocked: !!curLoc.unlocked,
        fileDisabled: !!curLoc.fileDisabled,
        ownerDisabled: !!curLoc.ownerDisabled,
        domKey: curLoc.domKey || '',
        formKey: curVal?.imgKey || '',
        formReadable: !!curForm?.readable
      };
      lastObservedBySpec[item.op.specValueId] = obs;
      if (!item.itemTrace.stages.afterUploadFirst && curLoc.ok &&
          ((curLoc.domKey && curLoc.domKey !== item.beforeDomKey) || (curVal?.imgKey && curVal.imgKey !== item.beforeDomKey))) {
        item.itemTrace.stages.afterUploadFirst = { ...obs };
      }
      const itemOk = Boolean(
        curLoc.ok && curLoc.unlocked && curLoc.domUrl && curLoc.domKey &&
        curLoc.domKey !== item.beforeDomKey && (!item.settledKey || item.settledKey === curLoc.domKey) && curVal?.imgKey === curLoc.domKey
      );
      if (!itemOk) allReady = false;
      else {
        digestParts.push(`${item.op.specValueId}|${curLoc.domKey}|${curVal.imgKey}`);
        curMap.set(item.op.specValueId, { curLoc, curVal });
      }
    }

    if (allReady) {
      const skuOk = JSON.stringify(curForm.skus) === beforeSkuSnapshot && orderSignature(curForm) === baseline &&
        prepared.every(item => checkOrder(curForm, item.op));
      const nonBatchOk = JSON.stringify([...curForm.valMap.entries()]
        .filter(([id]) => !seenSpecIds.has(id))
        .map(([id, v]) => [id, v.groupName, v.name, v.imgKey])) === beforeNonBatchJson;
      if (skuOk && nonBatchOk) {
        const d = digestParts.join(';;');
        const now = Date.now();
        if (d === lastDigest && now - lastStableAt >= stableGapMs) {
          stableResult = curMap;
          break;
        }
        if (d !== lastDigest) { lastDigest = d; lastStableAt = now; }
      } else {
        lastDigest = '';
      }
    } else {
      lastDigest = '';
    }
    await sleep(pollMs);
  }

  for (const item of prepared) {
    const inp = item.dispatchedInput;
    if (inp?.isConnected && inp.files?.length === 1 && inp.files[0] === item.file) inp.value = '';
  }

  if (!stableResult) {
    trace.lastObservedBySpec = lastObservedBySpec;
    if (lastErrorFields.length > 0) {
      return fail('verify-error', '上传后表单出现校验错误：' + lastErrorFields.join('、'));
    }
    const stuckLocked = prepared.find(item => {
      const o = lastObservedBySpec[item.op.specValueId];
      return o && o.locatedOk && !o.unlocked;
    });
    if (stuckLocked) {
      return fail('verify-locked', `规格「${stuckLocked.op.specValueName}」上传后长时间未解除禁用/锁态`);
    }
    const pendingNames = prepared
      .filter(item => {
        const o = lastObservedBySpec[item.op.specValueId];
        return !o || !o.domKey || o.domKey === item.beforeDomKey || o.formKey !== o.domKey;
      })
      .map(item => item.op.specValueName)
      .slice(0, 4);
    return fail('upload-timeout', `规格「${pendingNames.join('、') || prepared[0].op.specValueName}」上传后未在预算内稳定一致（诊断快照已留档）`);
  }

  const results = prepared.map(item => {
    const { curLoc, curVal } = stableResult.get(item.op.specValueId);
    item.itemTrace.stages.afterStable = {
      atMs: Date.now() - startedAt,
      unlocked: true,
      domKey: curLoc.domKey,
      formKey: curVal.imgKey,
      errorCount: 0
    };
    return {
      ok: true,
      configId: item.op.configId, specIndex: item.op.specIndex,
      specValueId: item.op.specValueId,
      specValueName: item.op.specValueName,
      oldImgKey: item.beforeDomKey,
      newImgUrl: curLoc.domUrl,
      newImgKey: curLoc.domKey,
      trace: item.itemTrace
    };
  });

  return { ok: true, results };
})
