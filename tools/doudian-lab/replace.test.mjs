import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {preflightDoudianPage} from '../../apps/desktop/public/workbench/detail-replace-model.js';

const {chromium} = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))('playwright');

// 合成合法 1x1 像素或指定尺寸 PNG（离线零依赖）
async function makePngBase64(page, width, height, color = '#22aa66') {
  return page.evaluate(({w, h, c}) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, w, h);
    return canvas.toDataURL('image/png').split(',')[1];
  }, {w: width, h: height, c: color});
}

// 构造复刻 Phase 0 实证结构的离线抖店商品编辑页（0 外网访问）
function buildFixtureHtml({
  productId = '3797540741002166472',
  shop = '英特尔官方旗舰店',
  detailCount = 34,
  sharedSpec = false,
  textDisabled = true,
  fileDisabled = false,
  ownerFound = true,
  ownerDisabled = false,
  splitUpload = false,
  showPostProcessModal = false
} = {}) {
  const config = JSON.stringify({
    productId, shop, detailCount, sharedSpec, textDisabled, fileDisabled, ownerFound, ownerDisabled, splitUpload, showPostProcessModal
  });
  return `<!doctype html><meta charset="utf-8"><title>离线抖店编辑页夹具</title>
  <div class="index_shopTitle__x"><span class="index_userName__y" title="${shop}">${shop}</span></div>
  <div attr-field-id="上市时间"><input value="${productId}"></div>
  <section id="detail-section">
    <div id="sortable-list" class="styles_previewInstanceImgSortableList__mock"></div>
    <div id="upload-box"><span>上传图片</span><input id="detail-upload" type="file" accept="image/*" multiple></div>
    <div id="post-modal" role="dialog" style="display:none">图片超长，是否进行裁剪拆分？</div>
  </section>
  <section id="spec-section">
    <div id="skuValue-配置"></div>
  </section>
  <script>
  (() => {
    const cfg = ${config};
    let seq = 1000;
    const state = {
      detail: Array.from({length: cfg.detailCount}, (_, i) => ({
        id: '$instance-id$orig-' + (i + 1),
        url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/detail_' + (i + 1) + '.png'
      })),
      specs: [
        {
          id: 'grp_1', name: '配置', is_default: false,
          spec_values: Array.from({length: 3}, (_, i) => ({
            id: 'val_' + (i + 1),
            name: '配置' + (i + 1),
            img_url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_' + (i + 1) + '.png'
          }))
        },
        {
          id: 'grp_default', name: '默认', is_default: true,
          spec_values: [{id: 'def_1', name: '默认', img_url: ''}]
        }
      ],
      skus: cfg.sharedSpec
        ? [
            {sku_id: '500000000001', spec_detail_ids: ['val_1']},
            {sku_id: '500000000002', spec_detail_ids: ['val_1']},
            {sku_id: '500000000003', spec_detail_ids: ['val_2']},
            {sku_id: '500000000004', spec_detail_ids: ['val_3']}
          ]
        : [
            {sku_id: '500000000001', spec_detail_ids: ['val_1']},
            {sku_id: '500000000002', spec_detail_ids: ['val_2']},
            {sku_id: '500000000003', spec_detail_ids: ['val_3']}
          ],
      modified: { description: false, spec_detail: false, price: false, stock: false }
    };

    const descHtml = () => state.detail.map(x => '<img src="' + x.url + '">').join('');
    const originData = {
      product_id: cfg.productId,
      description: descHtml(),
      // Phase 0 实证：originData.spec_detail 不含默认占位组
      spec_detail: [JSON.parse(JSON.stringify(state.specs[0]))],
      sku_detail: JSON.parse(JSON.stringify(state.skus))
    };

    const form = {
      node(name) {
        if (name === 'description') return { state: { value: descHtml(), modified: state.modified.description, error: null } };
        return null;
      },
      nodeArray(name) {
        if (name === 'spec_detail') return { state: { value: state.specs } };
        if (name === 'sku_detail') return { state: { value: state.skus } };
        return { state: { value: [] } };
      },
      getAllChildren() {
        return [
          { field: 'description', state: { modified: state.modified.description, error: null } },
          { field: 'spec_detail', state: { modified: state.modified.spec_detail, error: null } },
          { field: 'price', state: { modified: state.modified.price, error: null } },
          { field: 'stock', state: { modified: state.modified.stock, error: null } }
        ];
      }
    };

    const editor = { originData, form };
    const listEl = document.getElementById('sortable-list');
    const uploadEl = document.getElementById('detail-upload');

    function renderDetail() {
      listEl.innerHTML = '';
      listEl['__reactFiber$mock'] = {
        memoizedProps: {
          disabled: false,
          imgList: state.detail.map(x => x.url),
          onSortEnd({oldIndex, newIndex}) {
            const [moved] = state.detail.splice(oldIndex, 1);
            state.detail.splice(newIndex, 0, moved);
            state.modified.description = true;
            renderDetail();
          }
        },
        return: null
      };
      if (uploadEl) {
        uploadEl['__reactFiber$mock'] = {
          memoizedProps: { maxCount: Math.max(0, 50 - state.detail.length) },
          return: null
        };
      }
      state.detail.forEach((item, idx) => {
        const div = document.createElement('div');
        div.className = 'styles_previewInstanceImgSortableItem__mock';
        div.dataset.instanceId = item.id;
        div['__reactFiber$mock'] = { key: '.$' + item.id, memoizedProps: { id: item.id }, return: null };
        const img = document.createElement('img');
        img.src = item.url;
        img['__reactFiber$mock'] = {
          memoizedProps: {
            id: item.id,
            url: item.url,
            onDelete(index) {
              state.detail.splice(index, 1);
              state.modified.description = true;
              renderDetail();
            }
          },
          return: div['__reactFiber$mock']
        };
        div.append(img);
        listEl.append(div);
      });
    }

    if (uploadEl) uploadEl.addEventListener('change', () => {
      if (!uploadEl.files?.length) return;
      if (cfg.showPostProcessModal) {
        document.getElementById('post-modal').style.display = 'block';
        return;
      }
      const addOne = () => {
        seq++;
        state.detail.push({
          id: '$instance-id$new-' + seq,
          url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/uploaded_' + seq + '.png'
        });
      };
      addOne();
      if (cfg.splitUpload) addOne(); // 模拟平台自动拆图成 2 张
      state.modified.description = true;
      renderDetail();
    });

    function renderSpecs() {
      const group = document.getElementById('skuValue-配置');
      group.innerHTML = '';
      group['__reactFiber$mock'] = {
        memoizedState: { memoizedState: [null, [null, editor]], next: null },
        return: null
      };
      state.specs[0].spec_values.forEach(val => {
        const row = document.createElement('div');
        const txt = document.createElement('input');
        txt.type = 'text';
        txt.value = val.name;
        txt.disabled = cfg.textDisabled;
        const wrap = document.createElement('div');
        wrap.className = 'styles-module_imgWrapper__mock';
        if (cfg.ownerFound) {
          wrap['__reactFiber$mock'] = {
            memoizedProps: { url: val.img_url, imgList: [val.img_url], onDelete: () => {}, disabled: cfg.ownerDisabled },
            return: group['__reactFiber$mock']
          };
        }
        const pic = document.createElement('picture');
        const img = document.createElement('img');
        img.src = val.img_url;
        pic.append(img);
        wrap.append(pic);
        const fi = document.createElement('input');
        fi.type = 'file';
        fi.disabled = cfg.fileDisabled;
        fi.addEventListener('change', () => {
          if (!fi.files?.length) return;
          seq++;
          val.img_url = 'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_new_' + seq + '.png';
          state.modified.spec_detail = true;
          renderSpecs();
        });
        row.append(txt, wrap, fi);
        row['__reactFiber$mock'] = { return: group['__reactFiber$mock'] };
        group.append(row);
      });
    }

    renderDetail();
    renderSpecs();
    window.__fixtureState = state;
  })();
  </script>`;
}

// 模拟工作台下发整链的有效配置图位，不能从局部目标重新编号。
function orderBasis(probe, positions) {
  const bindingOwners=probe.detailItems.map((_,i)=>positions.includes(i+1)?'c'+(positions.indexOf(i+1)+1):null);
  return {bindingOwners,recordDetailKeys:probe.detailItems.map(x=>x.url)};
}
test('离线全链路：1:1 单规格 + 滑动窗口换配置图 + SKU 覆盖 + 表单改动体检', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const detailJs = await readFile(new URL('replace-detail.js', import.meta.url), 'utf8');
  const skuJs = await readFile(new URL('replace-sku-batch.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let html = buildFixtureHtml({detailCount: 34});
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.includes('/ffa/g/create')) {
        return route.fulfill({body: html, contentType: 'text/html; charset=utf-8'});
      }
      return route.fulfill({body: '', contentType: 'image/png'});
    });
    const page = await context.newPage();
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});

    const probe = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(probe.ready, true);
    assert.equal(probe.detailItems.length, 34);
    assert.equal(probe.maxUploadCount, 16);

    const frozenPlan = {
      shop: '英特尔官方旗舰店',
      doudianProductId: '3797540741002166472',
      linkedOriginalSpu: '',
      expectedDetailKeys: probe.detailItems.map(x => x.url),
      frozenBasis:orderBasis(probe,[3,4,6]),
      targets: [
        {configId: 'c1', name: '配置1', position: 3, specIndex:0, specCount:3, wantSku:true},
        {configId: 'c3', name: '配置3', position: 6, specIndex:2, specCount:3, wantSku:true}
      ]
    };
    const pf = preflightDoudianPage(frozenPlan, probe, {
      detailOps: frozenPlan.targets.map(t => ({configId: t.configId, name: t.name, position: t.position, expectedOldDetailKey: probe.detailItems[t.position - 1].url})),
      skuOps: frozenPlan.targets
    });
    assert.equal(pf.ok, true, pf.blockers.join('；'));

    const detailPng = await makePngBase64(page, 790, 900, '#3366cc');
    const skuPng = await makePngBase64(page, 800, 800, '#cc6633');

    // 逐张滑动窗口替换第 3 张和第 6 张（跳过中间固定图）
    for (const d of pf.detailPlan) {
      const r = await page.evaluate(
        ({script, arg}) => eval(script)(arg),
        {script: detailJs, arg: {targetIndex: d.targetIndex, oldInstanceId: d.oldInstanceId, expectedOldDetailKey: d.expectedOldDetailKey, base64: detailPng, fileName: `slot_${d.position}.png`}}
      );
      assert.equal(r.ok, true, r.error);
      assert.equal(r.totalCount, 34);
    }

    // 与原生端共用批写脚本，从绑定的第 3、6 张分别取规格第 1、3 行。
    const uploaded = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: skuJs, arg: {ops:pf.skuPlan.map(s=>({...s,base64:skuPng,fileName:'sku_'+s.configId+'.png'}))}}
    );
    assert.equal(uploaded.ok, true, uploaded.error);
    assert.deepEqual(uploaded.results.map(r=>[r.configId,r.specIndex]),[['c1',0],['c3',2]]);

    // 编辑态体检：仅 description 和 spec_detail 变更，price/stock 未变且无错误
    const afterProbe = await page.evaluate(`(${preflightJs})('editing')`);
    assert.deepEqual(afterProbe.formCleanliness.modifiedFields.sort(), ['description', 'spec_detail']);
    assert.equal(afterProbe.formCleanliness.errorFields.length, 0);
    assert.equal(afterProbe.detailItems.length, 34);
  } finally {
    await browser.close();
  }
});

test('离线全链路：47/50 接近上限链连续滑动窗口替换 5 张不爆上限；满 50/50 直接阻断', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const detailJs = await readFile(new URL('replace-detail.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let html = buildFixtureHtml({detailCount: 47});
    await context.route('**/*', route => route.fulfill({body: route.request().url().includes('/ffa/g/create') ? html : '', contentType: 'text/html; charset=utf-8'}));
    const page = await context.newPage();
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});

    const probe47 = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(probe47.maxUploadCount, 3);
    const detailPng = await makePngBase64(page, 790, 900, '#228844');

    // 仅剩 3 空位，但通过单张滑动窗口连续换 5 张，全程峰值 48，0 爆上限
    for (let idx = 5; idx < 10; idx++) {
      const cur = await page.evaluate(`(${preflightJs})('editing')`);
      const target = cur.detailItems[idx];
      const r = await page.evaluate(
        ({script, arg}) => eval(script)(arg),
        {script: detailJs, arg: {targetIndex: idx, oldInstanceId: target.instanceId, expectedOldDetailKey: target.url, base64: detailPng, fileName: `slot_${idx}.png`}}
      );
      assert.equal(r.ok, true, r.error);
      assert.equal(r.totalCount, 47);
    }

    // 满 50/50 链：预检阻断
    html = buildFixtureHtml({detailCount: 50});
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const probe50 = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(probe50.maxUploadCount, 0);
    const pf50 = preflightDoudianPage({
      shop: '英特尔官方旗舰店',
      doudianProductId: '3797540741002166472',
      linkedOriginalSpu: '',
      expectedDetailKeys: probe50.detailItems.map(x => x.url),
      targets: [{configId: 'c1', name: '配置1', skuId: '500000000001', position: 1}]
    }, probe50, {detailOps: [{configId: 'c1', name: '配置1', position: 1, expectedOldDetailKey: probe50.detailItems[0].url}], skuOps: []});
    assert.equal(pf50.ok, false);
    assert.ok(pf50.blockers.some(b => b.includes('50/50')));
  } finally {
    await browser.close();
  }
});

test('离线异常注入：多规格共用图、活动图锁、Fiber 缺失与拆图/弹窗止损不删旧图', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const detailJs = await readFile(new URL('replace-detail.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let html = '';
    await context.route('**/*', route => route.fulfill({body: route.request().url().includes('/ffa/g/create') ? html : '', contentType: 'text/html; charset=utf-8'}));
    const page = await context.newPage();

    // 1. 多规格共用图阻断
    html = buildFixtureHtml({sharedSpec: true});
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const sharedProbe = await page.evaluate(`(${preflightJs})('initial')`);
    const sharedPf = preflightDoudianPage({
      shop: '英特尔官方旗舰店', doudianProductId: '3797540741002166472', linkedOriginalSpu: '',
      expectedDetailKeys: sharedProbe.detailItems.map(x => x.url),
      frozenBasis:orderBasis(sharedProbe,[1,2,3]),
      targets:[{configId:'c1',position:1,wantSku:true}]
    }, sharedProbe, {detailOps: [], skuOps: [{configId: 'c1', name: '配置1', position:1,specCount:3,specIndex:0}]});
    assert.equal(sharedPf.ok, false);
    assert.ok(sharedPf.blockers.some(b => b.includes('多规格共用图跳过')));

    // 2. 活动真图锁与 Fiber 未知（fail-closed）
    for (const [opts, keyword] of [[{ownerDisabled: true}, '已被活动/平台锁定'], [{ownerFound: false}, '无法识别规格图锁定状态']]) {
      html = buildFixtureHtml(opts);
      await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
      const lockProbe = await page.evaluate(`(${preflightJs})('initial')`);
      const lockPf = preflightDoudianPage({
        shop: '英特尔官方旗舰店', doudianProductId: '3797540741002166472', linkedOriginalSpu: '',
        expectedDetailKeys: lockProbe.detailItems.map(x => x.url),
        frozenBasis:orderBasis(lockProbe,[1,2,3]),
        targets:[{configId:'c1',position:1,wantSku:true}]
      }, lockProbe, {detailOps: [], skuOps: [{configId: 'c1', name: '配置1', position:1,specCount:3,specIndex:0}]});
      assert.equal(lockPf.ok, false);
      assert.ok(lockPf.blockers.some(b => b.includes(keyword)));
    }

    // 3. 单张上传触发平台自动拆图（变为 N+2）→ 止损且保留旧图
    html = buildFixtureHtml({detailCount: 10, splitUpload: true});
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const splitProbe = await page.evaluate(`(${preflightJs})('initial')`);
    const png = await makePngBase64(page, 790, 900, '#993333');
    const splitRes = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: splitProbe.detailItems[2].instanceId, expectedOldDetailKey: splitProbe.detailItems[2].url, base64: png, fileName: 'split.png'}}
    );
    assert.equal(splitRes.ok, false);
    assert.equal(splitRes.stage, 'split-detected');
    const afterSplit = await page.evaluate(`(${preflightJs})('editing')`);
    assert.ok(afterSplit.detailItems.some(x => x.instanceId === splitProbe.detailItems[2].instanceId), '止损后旧图不得被删');

    // 4. 平台拆图二次确认弹窗 → 止损且保留旧图
    html = buildFixtureHtml({detailCount: 10, showPostProcessModal: true});
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const modalProbe = await page.evaluate(`(${preflightJs})('initial')`);
    const modalRes = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: modalProbe.detailItems[2].instanceId, expectedOldDetailKey: modalProbe.detailItems[2].url, base64: png, fileName: 'modal.png'}}
    );
    assert.equal(modalRes.ok, false);
    assert.equal(modalRes.stage, 'post-process');

    // 5. P0-1 回归：详情上传框卸载/禁用时，即使顶部存在可用商品主图 input[type=file]，也绝不跨区误抓！
    html = buildFixtureHtml({detailCount: 10})
      .replace('<section id="detail-section">', '<div attr-field-id="商品主图"><input id="main-pic-upload" type="file" accept="image/*"></div><section id="detail-section" attr-field-id="商品详情">')
      .replace('<input id="detail-upload" type="file" accept="image/*" multiple>', '');
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const noDetailUploadProbe = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(noDetailUploadProbe.hasDetailFileInput, false);
    const noUploadRes = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: noDetailUploadProbe.detailItems[2].instanceId, expectedOldDetailKey: noDetailUploadProbe.detailItems[2].url, base64: png, fileName: 'x.png'}}
    );
    assert.equal(noUploadRes.ok, false);
    assert.equal(noUploadRes.stage, 'locate');

    // 6. P1-4 回归：详情图宽度不在 620..1600px 时在上传前被兜底拦截；多普通视图被预检拦截
    html = buildFixtureHtml({detailCount: 10});
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const narrowPng = await makePngBase64(page, 500, 900, '#444444');
    const narrowProbe = await page.evaluate(`(${preflightJs})('initial')`);
    const narrowRes = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: narrowProbe.detailItems[2].instanceId, expectedOldDetailKey: narrowProbe.detailItems[2].url, base64: narrowPng, fileName: 'narrow.png'}}
    );
    assert.equal(narrowRes.ok, false);
    assert.equal(narrowRes.stage, 'validate');
    // 走真实上传入口，边界以解码宽度及原始字节数为准。
    for (const width of [619, 620, 1400, 1600, 1601, 0]) {
      await page.reload({waitUntil:'domcontentloaded'});
      const slot = (await page.evaluate(`(${preflightJs})('initial')`)).detailItems[2];
      const base64 = width ? await makePngBase64(page, width, 900) : Buffer.alloc(5*1024*1024).toString('base64');
      const result = await page.evaluate(({script,arg}) => eval(script)(arg), {script:detailJs,
        arg:{targetIndex:2,oldInstanceId:slot.instanceId,expectedOldDetailKey:slot.key,base64,fileName:'boundary.png'}});
      assert.equal(result.ok, width >= 620 && width <= 1600, width + ': ' + result.error);
      if (!result.ok) assert.equal(result.stage, 'validate');
    }
  } finally {
    await browser.close();
  }
});

test('真机形态回归：success 校验对象不误报、真实 error 对象必阻断、DndContext 排序+0参删除、CDN分片与协议相对SKU图匹配', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const detailJs = await readFile(new URL('replace-detail.js', import.meta.url), 'utf8');
  const skuJs = await readFile(new URL('replace-sku.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let injectRealError = false;
    const htmlFor = () => `<!doctype html><html><body>
      <div class="index_shopTitle__1"><span class="index_userName__1">英特尔官方旗舰店</span></div>
      <div attr-field-id="上市时间"><input type="text" value="3797540741002166472"></div>
      <section id="detail-section" attr-field-id="商品详情">
        <input id="detail-upload" type="file" accept="image/*" multiple>
        <div class="styles_previewInstanceImgSortableList__abc" id="detail-list"></div>
      </section>
      <div id="skuValue-配置"></div>
      <script>
        const originDescImgs = [0,1,2,3].map(i => ({
          id: '$instance-id$real-' + i,
          url: 'https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_det_' + i + '_www1000-1367'
        }));
        let detailImgs = originDescImgs.map(x => ({...x}));
        let skuImgUrl = 'https://p9-aio.ecombdimg.com/obj/ecom-shop-material/png_m_sku_0_www1400-1400';
        const formChildren = [
          { field: 'freight_id', state: { modified: false, error: { help: [], status: 'success' } } },
          { field: 'img_url', state: { modified: false, error: { field: 'img_url', help: [], status: 'success' } } },
          ...( ${injectRealError} ? [{ field: 'title', state: { modified: false, error: { help: ['标题含违禁词'], status: 'error' } } }] : [])
        ];
        const editor = {
          originData: {
            product_id: '3858180473964593258',
            description: originDescImgs.map(x => '<img src="' + x.url + '"/>').join(''),
            spec_detail: [{ id: 'g1', name: '配置', spec_values: [{ id: 'v1', name: '配置1', img_url: skuImgUrl }] }],
            sku_detail: [{ sku_id: '500000000001', spec_detail_ids: ['v1'] }]
          },
          form: {
            getFieldValue: k => k === 'description' ? detailImgs.map(x => '<img src="' + x.url + '"/>').join('') : '',
            getAllChildren: () => formChildren,
            nodeArray: k => k === 'spec_detail'
              ? { state: { value: [{ id: 'g1', name: '配置', spec_values: [{ id: 'v1', name: '配置1', img_url: skuImgUrl }] }] } }
              : { state: { value: [{ sku_id: '500000000001', spec_detail_ids: ['v1'] }] } }
          }
        };
        const dndFiber = {
          memoizedProps: {
            collisionDetection: () => [],
            onDragEnd: ({ active, over }) => {
              const a = detailImgs.findIndex(x => x.id === active.id);
              const l = detailImgs.findIndex(x => x.id === over.id);
              if (a >= 0 && l >= 0 && a !== l) {
                const [m] = detailImgs.splice(a, 1);
                detailImgs.splice(l, 0, m);
                render();
              }
            }
          },
          return: { memoizedProps: { disabled: false, imgList: detailImgs, onSortEnd: arr => { if (!Array.isArray(arr)) throw Error('onSortEnd expects string[]'); } }, return: null }
        };
        const listEl = document.getElementById('detail-list');
        listEl.__reactFiber$1 = { memoizedProps: { disabled: false, imgList: detailImgs, onSortEnd: arr => { if (!Array.isArray(arr)) throw Error('onSortEnd expects string[]'); } }, return: null };
        const uploadEl = document.getElementById('detail-upload');
        uploadEl.__reactFiber$1 = { memoizedProps: { maxCount: 46 }, return: null };
        uploadEl.addEventListener('change', () => {
          const nid = '$instance-id$uploaded-' + Date.now();
          detailImgs.push({ id: nid, url: 'https://p6-aio.ecombdimg.com/obj/ecom-shop-material/png_m_newdet_www1000-1367' });
          render();
        });
        function render() {
          listEl.innerHTML = '';
          for (const item of detailImgs) {
            const box = document.createElement('div');
            const img = document.createElement('img');
            img.src = item.url;
            const idCopy = item.id;
            img.__reactFiber$1 = { memoizedProps: { id: idCopy, url: item.url, onDelete: function() { detailImgs = detailImgs.filter(x => x.id !== idCopy); render(); } }, return: dndFiber };
            box.__reactFiber$1 = { memoizedProps: { id: idCopy }, return: dndFiber };
            box.appendChild(img);
            listEl.appendChild(box);
          }
          const sg = document.getElementById('skuValue-配置');
          sg.innerHTML = '';
          const row = document.createElement('div');
          const txt = document.createElement('input'); txt.type = 'text'; txt.value = '配置1'; txt.disabled = true;
          const wrap = document.createElement('div'); wrap.className = 'styles-module_imgWrapper_x';
          const pic = document.createElement('picture');
          const simg = document.createElement('img');
          // 模拟抖店真实场景：表单是 p9-aio /obj/，DOM src 是协议相对 //p3-aio 且带 ~tplv- 后缀
          simg.setAttribute('src', skuImgUrl.replace('https://p9-aio.', '//p3-aio.').replace('/obj/', '/') + '~tplv-qzsgku4lz6-fxg-image:0:q75.image');
          pic.appendChild(simg); wrap.appendChild(pic);
          const finp = document.createElement('input'); finp.type = 'file';
          finp.addEventListener('change', () => {
            skuImgUrl = 'https://p6-aio.ecombdimg.com/obj/ecom-shop-material/png_m_newsku_www1400-1400';
            render();
          });
          wrap.__reactFiber$1 = { memoizedProps: { url: skuImgUrl, onDelete: () => {}, imgList: [skuImgUrl], disabled: false }, return: null };
          txt.__reactFiber$1 = { memoizedState: { memoizedState: [null, [null, editor]], next: null }, return: null };
          row.append(txt, wrap, finp);
          sg.appendChild(row);
        }
        render();
      </script></body></html>`;
    await context.route('**/*', route => route.fulfill({body: route.request().url().includes('/ffa/g/create') ? htmlFor() : '', contentType: 'text/html; charset=utf-8'}));
    const page = await context.newPage();

    // 1. status:'success', help:[] 不误报 errorFields；DOM 协议相对 p3-aio 准确归一匹配表单 p9-aio
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const probeOk = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(probeOk.formCleanliness.errorFields.length, 0);
    assert.equal(probeOk.domSpecGroups[0].rows[0].imgKey, probeOk.formSpecGroups[0].values[0].imgKey);
    assert.equal(probeOk.domSpecGroups[0].rows[0].imgKey, 'https://ecombdimg.com/ecom-shop-material/png_m_sku_0_www1400-1400');

    // 2. DndContext.onDragEnd({active, over}) + 0参 onDelete() 正常完成替换而不触发 children-array onSortEnd 异常
    const detPng = await makePngBase64(page, 790, 900, '#123456');
    const detRes = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 1, oldInstanceId: '$instance-id$real-1', expectedOldDetailKey: 'https://ecombdimg.com/ecom-shop-material/png_m_det_1_www1000-1367', base64: detPng, fileName: 'd1.png'}}
    );
    assert.equal(detRes.ok, true, detRes.error);
    assert.equal(detRes.totalCount, 4);

    // 3. SKU 图跨 CDN 分片（p9-aio -> p3-aio -> p6-aio）正常通过基线校验与上传回读
    const skuPng = await makePngBase64(page, 800, 800, '#654321');
    const skuRes = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: skuJs, arg: {skuId: '500000000001', specValueId: 'v1', domGroupId: 'skuValue-配置', specValueName: '配置1', expectedOldImgKey: 'https://ecombdimg.com/ecom-shop-material/png_m_sku_0_www1400-1400', base64: skuPng, fileName: 's1.png'}}
    );
    assert.equal(skuRes.ok, true, skuRes.error);

    // 4. 真实 status:'error' 必须被准确检出并阻断
    injectRealError = true;
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const probeErr = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(probeErr.formCleanliness.readable, true);
    assert.equal(probeErr.formCleanliness.errorFields.length, 1);
    assert.equal(probeErr.formCleanliness.errorFields[0].field, 'title');
  } finally {
    await browser.close();
  }
});

test('秘书龙清单离线压力测试：头/中/尾插×首/中/末槽、连换2张、swap零删图、删后ID重建、延迟URL转正、晚到拆图、SKU延迟解锁/晚报错、不可读表单fail-closed', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const detailJs = await readFile(new URL('replace-detail.js', import.meta.url), 'utf8');
  const skuJs = await readFile(new URL('replace-sku.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let scenario = {};
    const buildStressHtml = () => {
      const cfg = JSON.stringify({
        count: 6,
        insertPos: 'tail', // 'head' | 'mid' | 'tail'
        sortMode: 'arrayMove', // 'arrayMove' | 'swap'
        remountIdOnDelete: false,
        delayedUrlMs: 0,
        lateModalMs: 0,
        skuUnlockMs: 0,
        skuLateErrorMs: 0,
        brokenGetAllChildren: false,
        ...scenario
      });
      return `<!doctype html><html><body>
        <div class="index_shopTitle__1"><span class="index_userName__1">英特尔官方旗舰店</span></div>
        <div attr-field-id="上市时间"><input type="text" value="3797540741002166472"></div>
        <section id="detail-section" attr-field-id="商品详情">
          <input id="detail-upload" type="file" accept="image/*" multiple>
          <div class="styles_previewInstanceImgSortableList__abc" id="detail-list"></div>
        </section>
        <div id="skuValue-配置"></div>
        <div id="late-modal" role="dialog" style="display:none">图片尺寸超长，是否自动拆分裁切？</div>
        <script>
          const cfg = ${cfg};
          window.__deleteCalls = 0;
          let seq = 0;
          let detailImgs = Array.from({length: cfg.count}, (_, i) => ({
            id: '$instance-id$orig-' + i,
            url: 'https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_d' + i + '_www1000-1367'
          }));
          const originDesc = detailImgs.map(x => '<img src="' + x.url + '"/>').join('');
          const buildInstanceMap = (srcList = detailImgs) => {
            const list = cfg.staleInstanceMap ? srcList.slice(0, -1) : srcList;
            const m = { '0': { children: list.map(x => x.id) } };
            for (const x of list) m[x.id] = { value: { image: { url: x.url }, imgList: [x.url] } };
            return m;
          };
          const initInstanceMap = buildInstanceMap();
          const decorateInstanceMapForm = { state: { value: cfg.corruptFiberInstanceMap ? [] : initInstanceMap } };
          let skuImgUrl = 'https://p9-aio.ecombdimg.com/obj/ecom-shop-material/png_m_sku_init_www1400-1400';
          let skuLocked = false;
          let formErrors = [{ field: 'ok_f', state: { modified: false, error: { help: [], status: 'success' } } }];
          const editor = {
            originData: {
              product_id: '3858180473964593258',
              description: originDesc,
              spec_detail: [{ id: 'g1', name: '配置', spec_values: [{ id: 'v1', name: '配置1', img_url: skuImgUrl }] }],
              sku_detail: [{ sku_id: '500000000001', spec_detail_ids: ['v1'] }]
            },
            form: {
              // 真实抖店编辑期间 description 保持初始原文不动，实时详情图写入 instance_map（decorateInstanceMapForm）
              getFieldValue: k => k === 'description'
                ? (cfg.freezeDescription ? originDesc : detailImgs.map(x => '<img src="' + x.url + '"/>').join(''))
                : (k === 'instance_map' && cfg.useInstanceMap ? (cfg.freezeInstanceMapAfterInit ? initInstanceMap : buildInstanceMap()) : undefined),
              getAllChildren: cfg.brokenGetAllChildren ? () => { throw new Error('form broken'); } : () => formErrors,
              nodeArray: k => k === 'spec_detail'
                ? { state: { value: [{ id: 'g1', name: '配置', spec_values: [{ id: 'v1', name: '配置1', img_url: skuImgUrl }] }] } }
                : { state: { value: [{ sku_id: '500000000001', spec_detail_ids: ['v1'] }] } }
            }
          };
          const dndFiber = {
            memoizedProps: {
              collisionDetection: () => [],
              onDragEnd: ({ active, over }) => {
                const a = detailImgs.findIndex(x => x.id === active.id);
                const l = detailImgs.findIndex(x => x.id === over.id);
                if (a >= 0 && l >= 0 && a !== l) {
                  if (cfg.sortMode === 'swap') {
                    const tmp = detailImgs[a]; detailImgs[a] = detailImgs[l]; detailImgs[l] = tmp;
                  } else {
                    const [m] = detailImgs.splice(a, 1);
                    detailImgs.splice(l, 0, m);
                  }
                  render();
                }
              }
            },
            return: { memoizedProps: { disabled: false, imgList: detailImgs }, return: null }
          };
          const listEl = document.getElementById('detail-list');
          const syncListFiber = () => {
            if (cfg.useInstanceMap) {
              decorateInstanceMapForm.state.value = cfg.corruptFiberInstanceMap
                ? []
                : (cfg.freezeInstanceMapAfterInit ? initInstanceMap : buildInstanceMap());
            }
            listEl.__reactFiber$1 = {
              memoizedProps: { disabled: false, imgList: detailImgs },
              return: cfg.useInstanceMap ? { memoizedProps: { formField: 'instance_map', decorateInstanceMapForm }, return: null } : null
            };
          };
          syncListFiber();
          const uploadEl = document.getElementById('detail-upload');
          uploadEl.__reactFiber$1 = { memoizedProps: { maxCount: 50 - cfg.count }, return: null };
          uploadEl.addEventListener('change', () => {
            seq++;
            const nid = '$instance-id$new-' + seq;
            const initialUrl = cfg.delayedUrlMs > 0
              ? 'https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_temp_' + seq + '_www1000-1367'
              : 'https://p6-aio.ecombdimg.com/obj/ecom-shop-material/png_m_final_' + seq + '_www1000-1367';
            const item = { id: nid, url: initialUrl };
            if (cfg.insertPos === 'head') detailImgs.unshift(item);
            else if (cfg.insertPos === 'mid') detailImgs.splice(Math.floor(detailImgs.length / 2), 0, item);
            else detailImgs.push(item);
            render();
            if (cfg.delayedUrlMs > 0) {
              setTimeout(() => {
                const hit = detailImgs.find(x => x.id === nid);
                if (hit) { hit.url = 'https://p6-aio.ecombdimg.com/obj/ecom-shop-material/png_m_final_' + seq + '_www1000-1367'; render(); }
              }, cfg.delayedUrlMs);
            }
            if (cfg.lateModalMs > 0) {
              setTimeout(() => { document.getElementById('late-modal').style.display = 'block'; }, cfg.lateModalMs);
            }
          });
          function render() {
            syncListFiber();
            listEl.innerHTML = '';
            for (const item of detailImgs) {
              const box = document.createElement('div');
              const img = document.createElement('img');
              img.src = item.url;
              const idCopy = item.id;
              img.__reactFiber$1 = {
                memoizedProps: {
                  id: idCopy,
                  url: item.url,
                  onDelete: function() {
                    window.__deleteCalls++;
                    detailImgs = detailImgs.filter(x => x.id !== idCopy);
                    if (cfg.remountIdOnDelete) {
                      detailImgs = detailImgs.map((x, idx) => ({ ...x, id: '$instance-id$remount-' + idx + '-' + window.__deleteCalls }));
                    }
                    render();
                  }
                },
                return: dndFiber
              };
              box.__reactFiber$1 = { memoizedProps: { id: idCopy }, return: dndFiber };
              box.appendChild(img);
              listEl.appendChild(box);
            }
            const sg = document.getElementById('skuValue-配置');
            sg.innerHTML = '';
            const row = document.createElement('div');
            const txt = document.createElement('input'); txt.type = 'text'; txt.value = '配置1'; txt.disabled = true;
            const wrap = document.createElement('div'); wrap.className = 'styles-module_imgWrapper_x';
            const pic = document.createElement('picture');
            const simg = document.createElement('img');
            simg.setAttribute('src', skuImgUrl.replace(/^https:\\/\\/p\\d+-aio\\./, '//p3-aio.').replace('/obj/', '/') + '~tplv-qzsgku4lz6-fxg-image:0:q75.image');
            pic.appendChild(simg); wrap.appendChild(pic);
            const finp = document.createElement('input'); finp.type = 'file'; finp.disabled = skuLocked;
            finp.addEventListener('change', () => {
              seq++;
              skuImgUrl = 'https://p6-aio.ecombdimg.com/obj/ecom-shop-material/png_m_sku_new_' + seq + '_www1400-1400';
              if (cfg.skuUnlockMs > 0) {
                skuLocked = true;
                render();
                setTimeout(() => { skuLocked = false; render(); }, cfg.skuUnlockMs);
              } else {
                render();
              }
              if (cfg.skuLateErrorMs > 0) {
                setTimeout(() => {
                  formErrors = [{ field: 'img_url', state: { modified: true, error: { status: 'error', help: ['图片审核失败'] } } }];
                }, cfg.skuLateErrorMs);
              }
            });
            wrap.__reactFiber$1 = { memoizedProps: { url: skuImgUrl, onDelete: () => {}, imgList: [skuImgUrl], disabled: skuLocked }, return: null };
            txt.__reactFiber$1 = { memoizedState: { memoizedState: [null, [null, editor]], next: null }, return: null };
            row.append(txt, wrap, finp);
            sg.appendChild(row);
          }
          render();
        </script></body></html>`;
    };
    await context.route('**/*', route => route.fulfill({body: route.request().url().includes('/ffa/g/create') ? buildStressHtml() : '', contentType: 'text/html; charset=utf-8'}));
    const page = await context.newPage();
    const detPng = await makePngBase64(page, 790, 900, '#117733');
    const skuPng = await makePngBase64(page, 800, 800, '#773311');

    // 1. 头/中/尾插入 × 首/中/末目标槽位全组合 + 连续换两张（重锚验证）
    for (const [insertPos, t] of [['head', 0], ['head', 3], ['mid', 2], ['tail', 0], ['tail', 5]]) {
      scenario = { count: 6, insertPos, sortMode: 'arrayMove' };
      await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
      const p0 = await page.evaluate(`(${preflightJs})('initial')`);
      const r1 = await page.evaluate(
        ({script, arg}) => eval(script)(arg),
        {script: detailJs, arg: {targetIndex: t, oldInstanceId: p0.detailItems[t].instanceId, expectedOldDetailKey: p0.detailItems[t].key, base64: detPng, fileName: `m_${insertPos}_${t}.png`, stableGapMs: 80}}
      );
      assert.equal(r1.ok, true, `${insertPos}/${t}: ${r1.error}`);
      assert.equal(r1.totalCount, 6);
      // 紧接着按 r1.finalItems 重锚再换下一张（连续两张验证）
      if (insertPos === 'tail' && t === 0) {
        const nextT = 4;
        const r2 = await page.evaluate(
          ({script, arg}) => eval(script)(arg),
          {script: detailJs, arg: {targetIndex: nextT, oldInstanceId: r1.finalItems[nextT].instanceId, expectedOldDetailKey: r1.finalItems[nextT].key, base64: detPng, fileName: 'second.png', stableGapMs: 80}}
        );
        assert.equal(r2.ok, true, `second op: ${r2.error}`);
        assert.equal(r2.totalCount, 6);
        assert.equal(r2.finalItems[0].key, r1.newKey);
      }
    }

    // 2. 平台排序实为 swap（而非 arrayMove）：删前全序列不匹配，必须在 0 次删除调用下止损！
    scenario = { count: 6, insertPos: 'tail', sortMode: 'swap' };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pSwap = await page.evaluate(`(${preflightJs})('initial')`);
    const rSwap = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pSwap.detailItems[2].instanceId, expectedOldDetailKey: pSwap.detailItems[2].key, base64: detPng, fileName: 'swap.png', deadlineMs: 4200, stableGapMs: 80}}
    );
    assert.equal(rSwap.ok, false);
    assert.equal(rSwap.stage, 'pre-delete-mismatch');
    assert.equal(await page.evaluate(() => window.__deleteCalls), 0, '错序 swap 时绝不得调用删除');

    // 3. 删后平台重建实例 ID：必须精准报 verify-id-changed 并附带完整诊断 trace
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', remountIdOnDelete: true };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pRem = await page.evaluate(`(${preflightJs})('initial')`);
    const rRem = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pRem.detailItems[2].instanceId, expectedOldDetailKey: pRem.detailItems[2].key, base64: detPng, fileName: 'remount.png', deadlineMs: 4200, stableGapMs: 80}}
    );
    assert.equal(rRem.ok, false);
    assert.equal(rRem.stage, 'verify-id-changed');
    assert.ok(rRem.trace?.stages?.afterDeleteFinal?.targetKeyMatch === true);
    assert.ok(rRem.trace?.stages?.afterDeleteFinal?.targetIdMatch === false);

    // 4a. 上传首帧占位 URL 在稳定窗口内（100ms）转正：等待双帧稳定后以最终 URL 成功
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', delayedUrlMs: 100 };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pDelay = await page.evaluate(`(${preflightJs})('initial')`);
    const rDelay = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pDelay.detailItems[2].instanceId, expectedOldDetailKey: pDelay.detailItems[2].key, base64: detPng, fileName: 'delay.png', stableGapMs: 240}}
    );
    assert.equal(rDelay.ok, true, rDelay.error);
    assert.match(rDelay.newKey, /png_m_final_/);

    // 4b. 若占位 URL 在排序后才晚变（160ms 落于上传稳定与排序稳定之间）：删前全序列校验立即拦截且 0 删图
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', delayedUrlMs: 160 };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pLateUrl = await page.evaluate(`(${preflightJs})('initial')`);
    const rLateUrl = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pLateUrl.detailItems[2].instanceId, expectedOldDetailKey: pLateUrl.detailItems[2].key, base64: detPng, fileName: 'lateurl.png', deadlineMs: 4200, stableGapMs: 100}}
    );
    assert.equal(rLateUrl.ok, false);
    assert.equal(rLateUrl.stage, 'pre-delete-mismatch');
    assert.equal(await page.evaluate(() => window.__deleteCalls), 0, '晚变 URL 必须在删前止损且零删图');

    // 5. 晚到拆图弹窗（上传 150ms 后出现）：在删前被拦截且删除调用为 0
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', lateModalMs: 150 };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pModal = await page.evaluate(`(${preflightJs})('initial')`);
    const rModal = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pModal.detailItems[2].instanceId, expectedOldDetailKey: pModal.detailItems[2].key, base64: detPng, fileName: 'modal.png', stableGapMs: 250}}
    );
    assert.equal(rModal.ok, false);
    assert.equal(rModal.stage, 'post-process');
    assert.equal(await page.evaluate(() => window.__deleteCalls), 0, '晚到拆图弹窗不得删旧图');

    // 6. SKU 延迟 300ms 解锁：耐心等待解锁并双帧稳定后通过
    scenario = { count: 6, skuUnlockMs: 300 };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const rSkuUnlock = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: skuJs, arg: {skuId: '500000000001', specValueId: 'v1', domGroupId: 'skuValue-配置', specValueName: '配置1', expectedOldImgKey: 'https://ecombdimg.com/ecom-shop-material/png_m_sku_init_www1400-1400', base64: skuPng, fileName: 'sku_ok.png', stableGapMs: 100}}
    );
    assert.equal(rSkuUnlock.ok, true, rSkuUnlock.error);

    // 7. SKU 解锁前出现晚到表单校验报错：必须拦截在 verify-error
    scenario = { count: 6, skuUnlockMs: 200, skuLateErrorMs: 80 };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const rSkuErr = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: skuJs, arg: {skuId: '500000000001', specValueId: 'v1', domGroupId: 'skuValue-配置', specValueName: '配置1', expectedOldImgKey: 'https://ecombdimg.com/ecom-shop-material/png_m_sku_init_www1400-1400', base64: skuPng, fileName: 'sku_err.png', deadlineMs: 4200, stableGapMs: 120}}
    );
    assert.equal(rSkuErr.ok, false);
    assert.equal(rSkuErr.stage, 'verify-error');

    // 8. form.getAllChildren 异常时显式 readable:false（绝不当零错误）
    scenario = { count: 6, brokenGetAllChildren: true };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pBroken = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(pBroken.formCleanliness.readable, false);

    // 9. 真实抖店形态：编辑期间 form.description 保持初始原文不动，仅 decorateInstanceMapForm (instance_map) 更新
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', useInstanceMap: true, freezeDescription: true };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pInst0 = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(pInst0.detailSourceConflict, false);
    assert.equal(pInst0.liveInstanceMapReadable, true);
    assert.equal(pInst0.liveDetailFormSource, 'instance_map');
    const rInst = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pInst0.detailItems[2].instanceId, expectedOldDetailKey: pInst0.detailItems[2].key, base64: detPng, fileName: 'inst_map.png', stableGapMs: 80}}
    );
    assert.equal(rInst.ok, true, `real-shape instance_map: ${rInst.error}`);
    assert.equal(rInst.totalCount, 6);
    assert.equal(rInst.trace.stages.afterDeleteStable.liveFormSource, 'instance_map');
    assert.equal(rInst.trace.stages.afterDeleteStable.liveFormIdMatchesDom, true);
    const pInstEdit = await page.evaluate(`(${preflightJs})('editing')`);
    assert.equal(pInstEdit.detailSourceConflict, false);
    assert.equal(pInstEdit.liveDetailFormSource, 'instance_map');
    assert.equal(pInstEdit.liveDetailFormReadable, true);
    assert.equal(pInstEdit.liveDetailFormKeys[2], rInst.newKey);
    assert.equal(pInstEdit.liveDetailFormIds[2], rInst.newInstanceId);
    // 确认此时 description 确实仍停留在初始旧图，不会阻断 editing 终审
    assert.equal(pInstEdit.liveDescKeys[2], pInst0.detailItems[2].key);

    // 10a. 若 instance_map 初始即滞后，上传前即止损且零删图
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', useInstanceMap: true, freezeDescription: true, staleInstanceMap: true };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pStale = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(pStale.detailSourceConflict, true);
    const rStale = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pStale.detailItems[2].instanceId, expectedOldDetailKey: pStale.detailItems[2].key, base64: detPng, fileName: 'stale_inst.png', deadlineMs: 4200, stableGapMs: 80}}
    );
    assert.equal(rStale.ok, false);
    assert.equal(await page.evaluate(() => window.__deleteCalls), 0, 'instance_map 初始不同步时绝不得删图');

    // 10b. 初始同步、但上传后 instance_map 冻结不更新：必须停在 upload-timeout 且零删图
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', useInstanceMap: true, freezeDescription: true, freezeInstanceMapAfterInit: true };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pFreeze = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(pFreeze.detailSourceConflict, false);
    const rFreeze = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pFreeze.detailItems[2].instanceId, expectedOldDetailKey: pFreeze.detailItems[2].key, base64: detPng, fileName: 'freeze_inst.png', deadlineMs: 4200, stableGapMs: 80}}
    );
    assert.equal(rFreeze.ok, false);
    assert.equal(rFreeze.stage, 'upload-timeout');
    assert.equal(await page.evaluate(() => window.__deleteCalls), 0, '上传后 instance_map 不刷新时绝不得删图');

    // 10c. Fiber 侧 decorateInstanceMapForm 损坏为数组 [] 而 editor.form 有效：双源冲突必须 fail-closed
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', useInstanceMap: true, freezeDescription: true, corruptFiberInstanceMap: true };
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pCorrupt = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(pCorrupt.detailSourceConflict, true);
    assert.equal(pCorrupt.liveDetailFormSource, 'instance_map_conflict');

    // 10d. 真机域名 fxg.jinritemai.com 下缺失 instance_map 严禁回退 description
    scenario = { count: 6, insertPos: 'tail', sortMode: 'arrayMove', useInstanceMap: false, freezeDescription: false };
    await page.goto('https://fxg.jinritemai.com/ffa/g/create?product_id=3858180473964593258', {waitUntil: 'domcontentloaded'});
    const pRealMissing = await page.evaluate(`(${preflightJs})('initial')`);
    assert.equal(pRealMissing.detailSourceConflict, true);
    assert.equal(pRealMissing.liveDetailFormSource, 'missing');
    const rRealMissing = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {script: detailJs, arg: {targetIndex: 2, oldInstanceId: pRealMissing.detailItems[2].instanceId, expectedOldDetailKey: pRealMissing.detailItems[2].fiberKey, base64: detPng, fileName: 'real_missing.png', deadlineMs: 4200, stableGapMs: 80}}
    );
    assert.equal(rRealMissing.ok, false);
    assert.equal(await page.evaluate(() => window.__deleteCalls), 0, '真机域名缺失 instance_map 绝不得回退 description 或删图');
  } finally {
    await browser.close();
  }
});

test('replace-sku-batch.js：小并发多行 SKU 图同步覆盖（非本批零偏移、锁态/共用/非1:1全拦截）', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const skuBatchJs = await readFile(new URL('replace-sku-batch.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let html = buildFixtureHtml({detailCount: 10});
    await context.route('**/*', route => route.fulfill({body: route.request().url().includes('/ffa/g/create') ? html : '', contentType: 'text/html; charset=utf-8'}));
    const page = await context.newPage();
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});

    const skuPng1 = await makePngBase64(page, 800, 800, '#cc6633');
    const skuPng2 = await makePngBase64(page, 800, 800, '#3366cc');
    const badRatioPng = await makePngBase64(page, 800, 600, '#aa3333');

    // 1. 一次并发替换配置1 与 配置3（保留非本批的配置2 原图零改动、SKU 映射零改动）
    const p0 = await page.evaluate(`(${preflightJs})('initial')`);
    const v2Before = p0.formSpecGroups[0].values.find(v => v.id === 'val_2').imgKey;
    // 序位被压缩、缺失或越界时首写前停止，即使配置名和原素材都正确也不能补猜。
    for (const change of [{specCount:2},{specIndex:0},{specIndex:undefined},{specIndex:3}]) {
      const op = {configId:'c1', specIndex:2,specCount:3, specValueId:'val_3',domGroupId:'skuValue-配置',
        specValueName:'配置3',base64:skuPng2,fileName:'bad-order.png',...change};
      const bad=await page.evaluate(({script,op})=>eval(script)({ops:[op]}),{script:skuBatchJs,op});
      assert.equal(bad.ok,false);
    }
    const still=await page.evaluate(`(${preflightJs})('initial')`);
    assert.deepEqual(still.formSpecGroups,p0.formSpecGroups);
    const rBatch = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {
        script: skuBatchJs,
        arg: {
          ops: [
            {configId: 'c3', specIndex:0, specCount:3, specValueId: 'val_1', domGroupId: 'skuValue-配置', specValueName: '配置1', expectedOldImgKey: 'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_1.png', base64: skuPng1, fileName: 'sku_1.png'},
            {configId: 'c1', specIndex:2, specCount:3, specValueId: 'val_3', domGroupId: 'skuValue-配置', specValueName: '配置3', expectedOldImgKey: 'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_3.png', base64: skuPng2, fileName: 'sku_3.png'}
          ],
          stableGapMs: 50
        }
      }
    );
    assert.equal(rBatch.ok, true, rBatch.error);
    assert.equal(rBatch.results.length, 2);
    assert.deepEqual(rBatch.results.map(x=>[x.configId,x.specIndex]),[['c3',0],['c1',2]]);
    assert.notEqual(rBatch.results[0].newImgKey, rBatch.results[0].oldImgKey);
    assert.notEqual(rBatch.results[1].newImgKey, rBatch.results[1].oldImgKey);
    const pAfter = await page.evaluate(`(${preflightJs})('editing')`);
    assert.equal(pAfter.formSpecGroups[0].values.find(v => v.id === 'val_2').imgKey, v2Before, '非本批配置2原图不得变化');
    assert.equal(pAfter.formCleanliness.errorFields.length, 0);

    // 2. 批次内任一项不是 1:1 方图，零上传全部中止
    const rBad = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {
        script: skuBatchJs,
        arg: {
          ops: [
            {configId: 'c2', specIndex:1, specCount:3, specValueId: 'val_2', domGroupId: 'skuValue-配置', specValueName: '配置2', expectedOldImgKey: v2Before, base64: badRatioPng, fileName: 'bad.png'}
          ]
        }
      }
    );
    assert.equal(rBad.ok, false);
    assert.equal(rBad.stage, 'validate');
    const pAfterBad = await page.evaluate(`(${preflightJs})('editing')`);
    assert.equal(pAfterBad.formSpecGroups[0].values.find(v => v.id === 'val_2').imgKey, v2Before);

    // 3. 多规格共用图批次直接拦截在 shared-spec
    html = buildFixtureHtml({detailCount: 10, sharedSpec: true});
    await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472', {waitUntil: 'domcontentloaded'});
    const rShared = await page.evaluate(
      ({script, arg}) => eval(script)(arg),
      {
        script: skuBatchJs,
        arg: {
          ops: [
            {configId: 'c3', specIndex:0, specCount:3, specValueId: 'val_1', domGroupId: 'skuValue-配置', specValueName: '配置1', expectedOldImgKey: 'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_1.png', base64: skuPng1, fileName: 'sku_1.png'}
          ]
        }
      }
    );
    assert.equal(rShared.ok, false);
    assert.equal(rShared.stage, 'shared-spec');
  } finally {
    await browser.close();
  }
});

test('WorkbenchReader 发布成功自动检测：真实抖店 SPA 提交成功页必识别，返回列表与编辑页普通 toast 绝不误关', async () => {
  const cs = await readFile(new URL('WorkbenchReader.cs', import.meta.url), 'utf8');
  const extractRawScript = name => {
    const m = new RegExp(`const string ${name}\\s*=\\s*"""\\r?\\n([\\s\\S]*?)\\r?\\n\\s*""";`).exec(cs);
    assert.ok(m, `未能从 WorkbenchReader.cs 提取 ${name}`);
    return m[1];
  };
  const installObserverScript = extractRawScript('InstallTakeoverPublishObserverScript');
  const probeScript = extractRawScript('TakeoverPublishStateProbeScript');

  const pid = '3834829632184647903';
  let currentHtml = '';
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('https://fxg.jinritemai.com/')) {
        return route.fulfill({body: currentHtml, contentType: 'text/html; charset=utf-8'});
      }
      return route.fulfill({body: '', contentType: 'text/plain'});
    });
    const page = await context.newPage();

    // 1. 复现真实抖店发布成功 SPA 结果页（URL 停留在 /ffa/g/create?product_id=...，编辑表单消失，CSS Module 普通 div 渲染完整结果页）
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品创建</title>
      <header><a>&lt; 返回商家后台</a><span>商品创建</span><div>英特尔官方旗舰店</div></header>
      <main>
        <div class="index_card__a1b2">
          <div class="index_title__x9y8">商品提交成功，继续发布商品视频，分享到抖音</div>
          <div class="index_sub__z7w6">商品提交成功，变更商品信息需审核通过后生效，审核周期为1-2个工作日。您可以在“商品管理-审核记录”中查看审核进度，请耐心等待。</div>
          <div class="index_actions__c3d4">
            <button type="button" class="ecom-btn">继续发布</button>
            <button type="button" class="ecom-btn">返回商品列表</button>
            <button type="button" class="ecom-btn">编辑商品</button>
            <button type="button" class="ecom-btn"><span>邀请购买</span><span>复制链接</span></button>
          </div>
        </div>
      </main>`;
    await page.goto(`https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`, {waitUntil: 'domcontentloaded'});
    await page.evaluate(installObserverScript);
    const resNoClick = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(resNoClick.hasEditForm, false);
    assert.equal(resNoClick.hasPublishBtn, false);
    assert.equal(resNoClick.hasFormError, false);
    assert.ok(resNoClick.cueCount >= 5, `预期命中 >= 5 项结果页特征，实际 ${resNoClick.cueCount}`);
    assert.equal(resNoClick.strongResultPage, true, '即使点击监听未捕获，真实完整提交成功页也必须触发 strongResultPage');
    assert.equal(resNoClick.spaSuccess, true);

    // 2. 从真实编辑页点击「发布商品」后切到同页 SPA 提交成功态：记录真实点击且触发 spaSuccess
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
      <div id="edit-root">
        <div attr-field-id="上市时间"><input value="${pid}"></div>
        <div id="skuValue-配置"><input value="配置1"></div>
        <div class="styles_previewInstanceImgSortableList__mock"><img src="https://fxg.jinritemai.com/a.png"></div>
        <button id="pub-btn" type="button" class="ecom-btn">发布商品</button>
      </div>`;
    await page.goto(`https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`, {waitUntil: 'domcontentloaded'});
    await page.evaluate(installObserverScript);
    await page.locator('#pub-btn').click();
    const whileEditing = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(whileEditing.clicked, true);
    assert.equal(whileEditing.clickedProductId, pid);
    assert.equal(whileEditing.hasEditForm, true);
    assert.equal(whileEditing.hasPublishBtn, true);
    assert.equal(whileEditing.strongResultPage, false);
    assert.equal(whileEditing.spaSuccess, false, '刚点击发布、编辑表单尚未消失时绝不能提前关窗');

    // 3. 编辑页出现含「提交成功」/「商品提交成功」的普通 toast 或侧边提示，但编辑表单仍在：必须不误关
    await page.evaluate(() => {
      const toast = document.createElement('div');
      toast.setAttribute('role', 'status');
      toast.className = 'ecom-message-success';
      toast.textContent = '提交成功，审核通过后生效，可返回商品列表或继续发布';
      document.body.append(toast);
    });
    const withToastOnEdit = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(withToastOnEdit.hasEditForm, true);
    assert.equal(withToastOnEdit.strongResultPage, false, '编辑表单仍在时普通 toast 绝不误判为结果页');
    assert.equal(withToastOnEdit.spaSuccess, false, '编辑表单仍在时绝不误关窗口');

    // 4. 表单存在校验错误时，即便按钮消失也绝不误判
    await page.evaluate(() => {
      document.getElementById('edit-root').innerHTML = `
        <div class="ecom-form-item-explain-error">请填写必填项</div>
        <div>商品提交成功，审核通过后生效</div>
        <button>继续发布</button><button>返回商品列表</button>`;
    });
    const withFormErr = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(withFormErr.hasFormError, true);
    assert.equal(withFormErr.strongResultPage, false);
    assert.equal(withFormErr.spaSuccess, false);

    // 5. 未点发布直接点「< 返回商家后台」跳转到商品列表页：绝不误判为已发布
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品管理</title>
      <header><a>商家后台</a><span>商品管理</span></header>
      <main>
        <h1>商品列表</h1>
        <button type="button">创建商品</button>
        <button type="button">编辑商品</button>
        <button type="button">复制链接</button>
        <div>共 52 个商品 · 审核中 2 个</div>
      </main>`;
    await page.goto('https://fxg.jinritemai.com/ffa/g/list', {waitUntil: 'domcontentloaded'});
    await page.evaluate(installObserverScript);
    const backToList = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(backToList.clicked, false);
    assert.equal(backToList.strongResultPage, false, '直接返回商品列表页绝不误判为已发布');
    assert.equal(backToList.spaSuccess, false);

    // 确认 C# 侧保留离开编辑页防误关护栏，同时允许 StrongResultPage 触发条件 B 自动关窗
    assert.match(cs, /IsSafeLeftEditPage\(u\)\s*&&\s*!probeState\.StrongResultPage/);
    assert.match(cs, /bool matchedSuccessResult\s*=\s*probeState\.StrongResultPage\s*\|\|\s*\(HasRecentPublishClick\(\)\s*&&\s*probeState\.SpaSuccess\)/);
  } finally {
    await browser.close();
  }
});

test('WorkbenchReader 自动发布安全闸门：体检通过单次点击识别成功页；红字/多按钮/二次确认弹窗绝不盲点并转人工', async () => {
  const cs = await readFile(new URL('WorkbenchReader.cs', import.meta.url), 'utf8');
  const extractRawScript = name => {
    const m = new RegExp(`const string ${name}\\s*=\\s*"""\\r?\\n([\\s\\S]*?)\\r?\\n\\s*""";`).exec(cs);
    assert.ok(m, `未能从 WorkbenchReader.cs 提取 ${name}`);
    return m[1];
  };
  const precheckScript = extractRawScript('AutoPublishPrecheckScript');
  const clickOnceScript = extractRawScript('AutoPublishClickOnceScript');
  const probeScript = extractRawScript('TakeoverPublishStateProbeScript');

  const pid = '3834829632184647903';
  let currentHtml = '';
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    await context.route('**/*', route => {
      if (route.request().url().startsWith('https://fxg.jinritemai.com/')) {
        return route.fulfill({body: currentHtml, contentType: 'text/html; charset=utf-8'});
      }
      return route.fulfill({body: '', contentType: 'text/plain'});
    });
    const page = await context.newPage();

    // 1. 体检通过 -> 仅点击一次「发布商品」（二次调用被防重拦截）-> 切入真实提交成功页 -> 自动识别关窗
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
      <div id="app">
        <div id="skuValue-配置"><input value="配置1"></div>
        <button type="button" class="ecom-btn">保存草稿</button>
        <button type="button" class="ecom-btn">预览</button>
        <button id="main-pub" type="button" class="ecom-btn">发布商品</button>
      </div>
      <script>
        window.__pubClicks = 0;
        document.getElementById('main-pub').addEventListener('click', () => {
          window.__pubClicks++;
          document.getElementById('app').innerHTML =
            '<div class="index_title__1">商品提交成功，继续发布商品视频，分享到抖音</div>' +
            '<div class="index_sub__2">商品提交成功，变更商品信息需审核通过后生效，审核周期为1-2个工作日。</div>' +
            '<button class="ecom-btn">继续发布</button><button class="ecom-btn">返回商品列表</button>' +
            '<button class="ecom-btn">编辑商品</button><button class="ecom-btn">复制链接</button>';
        });
      </script>`;
    await page.goto(`https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`, {waitUntil: 'domcontentloaded'});
    const preOk = await page.evaluate(({s, id}) => eval(s)(id), {s: precheckScript, id: pid});
    assert.equal(preOk.ok, true, preOk.reason);
    assert.equal(preOk.buttonText, '发布商品');

    const click1 = await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid});
    assert.equal(click1.clicked, true);
    const click2 = await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid});
    assert.equal(click2.clicked, false, '禁止重复点击发布');
    assert.equal(await page.evaluate(() => window.__pubClicks), 1);

    const afterSuccess = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(afterSuccess.strongResultPage, true);
    assert.equal(afterSuccess.hasBlockingModal, false);

    // 2. 点击前存在表单校验红字 -> 体检直接拒绝，绝不点击
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
      <div class="ecom-form-item-explain-error">价格不能为空</div>
      <button id="main-pub" type="button" class="ecom-btn">发布商品</button>`;
    await page.goto(`https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`, {waitUntil: 'domcontentloaded'});
    const preErr = await page.evaluate(({s, id}) => eval(s)(id), {s: precheckScript, id: pid});
    assert.equal(preErr.ok, false);
    assert.match(preErr.reason, /校验红字/);

    // 3. 点击前已存在可见弹窗 -> 体检直接拒绝
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
      <div class="ecom-modal" role="dialog" style="width:320px;height:180px">请先确认类目变更</div>
      <button id="main-pub" type="button" class="ecom-btn">发布商品</button>`;
    await page.goto(`https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`, {waitUntil: 'domcontentloaded'});
    const preModal = await page.evaluate(({s, id}) => eval(s)(id), {s: precheckScript, id: pid});
    assert.equal(preModal.ok, false);
    assert.match(preModal.reason, /弹窗/);

    // 4. 点击「发布商品」后抖店弹出二次确认弹窗 -> 立刻检测 hasBlockingModal=true，严禁点弹窗内「确认发布」
    currentHtml = `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
      <div id="skuValue-配置"><input value="配置1"></div>
      <button id="main-pub" type="button" class="ecom-btn">发布商品</button>
      <div id="modal-slot"></div>
      <script>
        window.__modalConfirmClicks = 0;
        document.getElementById('main-pub').addEventListener('click', () => {
          document.getElementById('modal-slot').innerHTML =
            '<div class="ecom-modal" role="dialog" style="width:360px;height:180px">' +
            '<p>该商品价格波动较大，确认继续发布？</p>' +
            '<button id="modal-confirm" type="button" onclick="window.__modalConfirmClicks++">确认发布</button></div>';
        });
      </script>`;
    await page.goto(`https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`, {waitUntil: 'domcontentloaded'});
    const clickModalCase = await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid});
    assert.equal(clickModalCase.clicked, true);
    const modalProbe = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(modalProbe.hasBlockingModal, true, '弹出二次确认框必须触发 hasBlockingModal');
    assert.equal(modalProbe.strongResultPage, false);
    assert.equal(await page.evaluate(() => window.__modalConfirmClicks), 0, '绝不得自动点击二次确认弹窗内任何按钮');

    // 5. 核对 C# 看门狗具备 12 秒超时、弹窗严格白名单与转人工兜底、红字立即转人工接管护栏
    assert.match(cs, /DateTime\.UtcNow\.AddSeconds\(12\)/);
    assert.match(cs, /if\s*\(probeState\.HasBlockingModal\)[\s\S]{0,800}AutoPublishConfirmDiscountRiskModalOnceScript[\s\S]{0,2400}FallbackManual/);
    assert.match(cs, /if\s*\(probeState\.HasFormError\)[\s\S]{0,160}FallbackManual/);
  } finally {
    await browser.close();
  }
});

test('主卡 509：自动发布严格校验折叠明细并放行白名单价格风险提醒（单提醒/双提醒共存正例 + 全量反例 + C# 状态机护栏）', async () => {
  const cs = await readFile(new URL('WorkbenchReader.cs', import.meta.url), 'utf8');
  const extractRawScript = name => {
    const m = new RegExp(`const string ${name}\\s*=\\s*"""\\r?\\n([\\s\\S]*?)\\r?\\n\\s*""";`).exec(cs);
    assert.ok(m, `未能从 WorkbenchReader.cs 提取 ${name}`);
    return m[1];
  };
  const precheckScript = extractRawScript('AutoPublishPrecheckScript');
  const clickOnceScript = extractRawScript('AutoPublishClickOnceScript');
  const confirmModalScript = extractRawScript('AutoPublishConfirmDiscountRiskModalOnceScript');
  const probeScript = extractRawScript('TakeoverPublishStateProbeScript');

  // 完全脱敏合成商品 ID（严禁使用任何真实店铺 SPU/SKU 数据）
  const pid = '9900112233445566778';
  const BODY_DISCOUNT_RISK = '优惠后到手折扣价格（到手价/原价)低于风险折扣价，可能存在资损风险，建议修改后提交';
  const BODY_HIGH_PRICE_30D = '系统识别到商品价格超出近30日最低成交价20%以上，价格过高，将影响商品的曝光转化，建议设置更合理的价格';

  // 生成脱敏合成高价段 SKU 折叠明细 HTML
  const buildHighPriceFoldHtml = (count, { hideMode = 'display-none', extraLine = '' } = {}) => {
    const style = hideMode === 'max-height'
      ? 'max-height:0;overflow:hidden'
      : (hideMode === 'visible' ? '' : 'display:none');
    const items = Array.from({ length: count }, (_, idx) => {
      const no = String(idx + 1).padStart(2, '0');
      const spec = `示例配置${no}：标准机型A${no}/分期版`;
      const low30 = 4000 + idx * 300;
      const pct = (((15000 - low30) / low30) * 100).toFixed(2);
      return `<div class="sku-row"><div>规格（${spec}）</div><div>SKU价格￥15000.00比近30日最低成交价￥${low30}.00高出比例${pct}%</div></div>`;
    }).join('');
    return `<div class="fold-detail" style="${style}">${items}${extraLine ? `<div>${extraLine}</div>` : ''}</div>`;
  };

  // 生成脱敏合成低折扣段 SKU 折叠与计算明细 HTML（支持店铺直减券与店铺满减券两种真实扣减格式）
  const buildLowDiscountFoldHtml = (count, {
    hideMode = 'display-none',
    couponMode = 'direct', // 'direct' | 'full_reduce'
    extraCalcLine = '',
    extraTailLine = '',
    mismatchCalcSpec = false
  } = {}) => {
    const style = hideMode === 'max-height'
      ? 'max-height:0;overflow:hidden'
      : (hideMode === 'visible' ? '' : 'display:none');
    const items = Array.from({ length: count }, (_, idx) => {
      const no = String(idx + 1).padStart(2, '0');
      const spec = `示例配置${no}：进阶主机B${no}`;
      const calcSpec = mismatchCalcSpec && idx === 0 ? `示例配置${no}：不一致规格` : spec;
      const origPrice = couponMode === 'direct' ? 35000 : 15000;
      const estPrice = couponMode === 'direct' ? 10500 + idx * 900 : 4400 + idx * 350;
      const promoPrice = estPrice + 500;
      const diff = origPrice - promoPrice;
      const discount = ((estPrice / origPrice) * 10).toFixed(1);
      const couponText = couponMode === 'direct'
        ? '店铺直减券：直减500'
        : '店铺满减券：满4000减500';
      return `<div class="sku-row">
        <div>规格（${spec}）</div>
        <div>预估到手折扣:${discount}折 低于风险折扣:8.0折</div>
        <div class="calc-box">
          <div>计算明细</div>
          <div>规格：${calcSpec}</div>
          <div>SKU最低到手价</div>
          <div>¥${estPrice}</div>
          <div>SKU原价</div>
          <div>¥${origPrice}</div>
          <div>¥${diff}</div>
          <div>限时限量购：￥${promoPrice.toLocaleString('en-US')}.00</div>
          <div>¥500</div>
          <div>${couponText}</div>
          ${extraCalcLine && idx === 0 ? `<div>${extraCalcLine}</div>` : ''}
        </div>
      </div>`;
    }).join('');
    return `<div class="fold-detail" style="${style}">${items}${extraTailLine ? `<div>${extraTailLine}</div>` : ''}</div>`;
  };

  // 构造离线抖店编辑页与贴近真实 .ecom-g-modal 结构的脱敏弹窗夹具（零外网访问）
  const buildModalHtml = ({
    modalTitle = '发布提醒',
    useAriaLabelledBy = true,
    closeChar = '',
    sections = [
      { body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(3) }
    ],
    extraCardsHtml = '',
    goButtons = [{ text: '去确认' }],
    foldText = '展开',
    footerButtons = [
      { id: 'btn-continue', text: '不修改，继续发布', disabled: false, dataBtm: 'd48384' },
      { id: 'btn-back', text: '返回确认', disabled: false, dataBtm: 'd21434' }
    ],
    useFooterContainer = true,
    extraBodyBtnHtml = '',
    secondModalHtml = '',
    outsideContinueBtn = false,
    domFormError = '',
    fiberFormError = false,
    captchaMask = false,
    showModalBeforeClick = false
  } = {}) => {
    const sectionsHtml = sections.map(s => `<div class="price-sec"><div>${s.body}</div>${s.detailHtml || ''}</div>`).join('');
    const goHtml = goButtons.map(g => `<button type="button" class="ecom-g-btn btn-go" onclick="window.__goClicks++">${g.text}</button>`).join('');
    const footerBtnHtml = footerButtons.map(b => `
      <button id="${b.id}" type="button" class="ecom-g-btn${b.disabled ? ' ecom-g-btn-disabled' : ''}"${b.disabled ? ' disabled' : ''}${b.dataBtm ? ` data-btm="${b.dataBtm}"` : ''}>${b.text}</button>`).join('');
    const modalMarkup = `
      <div class="ecom-g-modal" role="dialog"${useAriaLabelledBy ? ' aria-labelledby="dd-modal-title-509"' : ''} style="width:480px;min-height:240px">
        <div class="ecom-g-modal-content">
          <div class="ecom-g-modal-header">
            <div id="dd-modal-title-509" class="ecom-g-modal-title">${modalTitle}</div>
            ${closeChar ? `<button type="button" class="ecom-g-modal-close">${closeChar}</button>` : ''}
          </div>
          <div class="ecom-g-modal-body">
            <div class="ecom-g-alert">
              <div class="remind-head"><span>请确认价格</span>${goHtml}</div>
              ${sectionsHtml}
              ${foldText ? `<div class="fold-toggle">${foldText}</div>` : ''}
            </div>
            ${extraCardsHtml}
            ${extraBodyBtnHtml}
          </div>
          ${useFooterContainer ? `<div class="ecom-g-modal-footer">${footerBtnHtml}</div>` : `<div class="plain-actions">${footerBtnHtml}</div>`}
        </div>
      </div>${secondModalHtml}`;

    return `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
      <div id="app">
        <div id="skuValue-配置"><input value="示例配置01"></div>
        <div attr-field-id="售价"><input id="price-input" value="15000"></div>
        ${domFormError ? `<div class="ecom-form-item-explain-error">${domFormError}</div>` : ''}
        <button id="main-pub" type="button" class="ecom-btn">发布商品</button>
        ${outsideContinueBtn ? '<button id="outside-continue" type="button" class="ecom-g-btn" onclick="window.__outsideContinueClicks++">不修改，继续发布</button>' : ''}
      </div>
      ${captchaMask ? '<div class="captcha-mask" style="width:320px;height:200px">请完成安全验证</div>' : ''}
      <div id="modal-slot">${showModalBeforeClick ? modalMarkup : ''}</div>
      <script>
        window.__pubClicks = 0;
        window.__continueClicks = 0;
        window.__goClicks = 0;
        window.__backClicks = 0;
        window.__outsideContinueClicks = 0;
        if (${Boolean(fiberFormError)}) {
          const skuEl = document.getElementById('skuValue-配置');
          const editor = {
            originData: { sku_detail: [{ sku_id: '1' }] },
            form: { getAllChildren: () => [{ field: 'price', state: { error: { status: 'error', help: ['价格字段校验失败'] } } }] }
          };
          skuEl['__reactFiber$mock'] = { memoizedState: { memoizedState: [null, [null, editor]], next: null }, return: null };
        }
        const modalMarkup = ${JSON.stringify(modalMarkup)};
        const bindModalEvents = () => {
          const backBtn = document.getElementById('btn-back');
          if (backBtn) backBtn.addEventListener('click', () => { window.__backClicks++; });
          const contBtn = document.getElementById('btn-continue');
          if (contBtn) contBtn.addEventListener('click', () => {
            window.__continueClicks++;
            document.getElementById('modal-slot').innerHTML = '';
          });
        };
        if (${Boolean(showModalBeforeClick)}) bindModalEvents();
        document.getElementById('main-pub').addEventListener('click', () => {
          window.__pubClicks++;
          document.getElementById('modal-slot').innerHTML = modalMarkup;
          bindModalEvents();
        });
      </script>`;
  };

  let currentHtml = '';
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    await context.route('**/*', route => {
      if (route.request().url().startsWith('https://fxg.jinritemai.com/')) {
        return route.fulfill({body: currentHtml, contentType: 'text/html; charset=utf-8'});
      }
      return route.fulfill({body: '', contentType: 'text/plain'});
    });
    const page = await context.newPage();
    const url = `https://fxg.jinritemai.com/ffa/g/create?product_id=${pid}`;

    const switchToRealSuccessPage = () => page.evaluate(() => {
      document.getElementById('app').innerHTML =
        '<div class="index_title__1">商品提交成功，继续发布商品视频，分享到抖音</div>' +
        '<div class="index_sub__2">商品提交成功，变更商品信息需审核通过后生效，审核周期为1-2个工作日。</div>' +
        '<button class="ecom-btn">继续发布</button><button class="ecom-btn">返回商品列表</button>' +
        '<button class="ecom-btn">编辑商品</button><button class="ecom-btn">复制链接</button>';
    });

    // 正例 A：脱敏版 14 套仅低折扣（含中英文混用括号、店铺直减券：直减500、展开、14 条折叠明细、无 20% 文字）
    currentHtml = buildModalHtml({
      sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(14, { hideMode: 'max-height', couponMode: 'direct' }) }]
    });
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: precheckScript, id: pid})).ok, true);
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid})).hasBlockingModal, true);

    const okA = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
    assert.equal(okA.confirmed, true, okA.reason);
    assert.equal(okA.matchedKind, 'discount_risk');
    assert.equal(okA.buttonText, '不修改，继续发布');
    assert.deepEqual(
      await page.evaluate(() => ({ cont: window.__continueClicks, go: window.__goClicks, back: window.__backClicks, price: document.getElementById('price-input')?.value })),
      { cont: 1, go: 0, back: 0, price: '15000' }
    );
    // 点完弹窗未切入成功页前绝不当作成功
    const afterAEdit = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(afterAEdit.hasBlockingModal, false);
    assert.equal(afterAEdit.strongResultPage, false);
    assert.equal(afterAEdit.spaSuccess, false);
    await switchToRealSuccessPage();
    const afterASuccess = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid});
    assert.equal(afterASuccess.strongResultPage, true);
    assert.equal(afterASuccess.spaSuccess, true);

    // 正例 B：脱敏版仅高于近 30 日最低成交价 20% 以上（含多条折叠 SKU 高价明细）
    currentHtml = buildModalHtml({
      sections: [{ body: BODY_HIGH_PRICE_30D, detailHtml: buildHighPriceFoldHtml(6, { hideMode: 'display-none' }) }]
    });
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
    const okB = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
    assert.equal(okB.confirmed, true, okB.reason);
    assert.equal(okB.matchedKind, 'high_price_30d');
    assert.deepEqual(
      await page.evaluate(() => ({ cont: window.__continueClicks, go: window.__goClicks, back: window.__backClicks, price: document.getElementById('price-input')?.value })),
      { cont: 1, go: 0, back: 0, price: '15000' }
    );
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid})).strongResultPage, false);
    await switchToRealSuccessPage();
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid})).strongResultPage, true);

    // 正例 C1：脱敏版 10 套双提醒同窗共存（高价在前 + 低折扣在后 + 店铺满减券 + data-btm="d48384" / "d21434"）
    currentHtml = buildModalHtml({
      sections: [
        { body: BODY_HIGH_PRICE_30D, detailHtml: buildHighPriceFoldHtml(10, { hideMode: 'max-height' }) },
        { body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(10, { hideMode: 'max-height', couponMode: 'full_reduce' }) }
      ]
    });
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
    const okC1 = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
    assert.equal(okC1.confirmed, true, okC1.reason);
    assert.equal(okC1.matchedKind, 'both_price_alerts');
    assert.deepEqual(
      await page.evaluate(() => ({ cont: window.__continueClicks, go: window.__goClicks, back: window.__backClicks, price: document.getElementById('price-input')?.value })),
      { cont: 1, go: 0, back: 0, price: '15000' }
    );
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid})).spaSuccess, false);
    await switchToRealSuccessPage();
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: pid})).strongResultPage, true);

    // 正例 C2：两种提醒反向顺序共存（低折扣在前 + 高价在后）且按钮不含 data-btm 时同样兼容放行
    currentHtml = buildModalHtml({
      sections: [
        { body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2, { hideMode: 'display-none', couponMode: 'direct' }) },
        { body: BODY_HIGH_PRICE_30D, detailHtml: buildHighPriceFoldHtml(2, { hideMode: 'display-none' }) }
      ],
      footerButtons: [
        { id: 'btn-continue', text: '不修改，继续发布', disabled: false, dataBtm: '' },
        { id: 'btn-back', text: '返回确认', disabled: false, dataBtm: '' }
      ]
    });
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
    const okC2 = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
    assert.equal(okC2.confirmed, true, okC2.reason);
    assert.equal(okC2.matchedKind, 'both_price_alerts');
    assert.equal(await page.evaluate(() => window.__continueClicks), 1);

    // 反例 1：折叠区或计算明细内混入未知提醒 / 非价格提醒 / 第三种价格提醒 / 规格不匹配 -> 严格拦截（0 点击）
    const hiddenPoisonCases = [
      {
        label: 'display:none 折叠区隐藏非价格提醒（库存不足）',
        opts: {
          sections: [{ body: BODY_HIGH_PRICE_30D, detailHtml: buildHighPriceFoldHtml(2, { hideMode: 'display-none', extraLine: '库存不足，请补充库存后再发布' }) }]
        }
      },
      {
        label: 'max-height:0 折叠区隐藏非价格提醒（主图不合规）',
        opts: {
          sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2, { hideMode: 'max-height', extraTailLine: '主图不合规，请更换白底主图' }) }]
        }
      },
      {
        label: '折叠区混入第三种价格提示',
        opts: {
          sections: [
            { body: BODY_HIGH_PRICE_30D, detailHtml: buildHighPriceFoldHtml(1, { hideMode: 'display-none', extraLine: '该商品价格波动较大，确认继续发布？' }) }
          ]
        }
      },
      {
        label: '计算明细混入带异常关键词的算价行',
        opts: {
          sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2, { hideMode: 'display-none', extraCalcLine: '店铺直减券异常风险：直减500' }) }]
        }
      },
      {
        label: '计算明细混入未知非促销字段行',
        opts: {
          sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2, { hideMode: 'display-none', extraCalcLine: '类目资质核验：待补传' }) }]
        }
      },
      {
        label: '计算明细规格名与外层规格不一致',
        opts: {
          sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2, { hideMode: 'display-none', mismatchCalcSpec: true }) }]
        }
      }
    ];
    for (const c of hiddenPoisonCases) {
      currentHtml = buildModalHtml(c.opts);
      await page.goto(url, {waitUntil: 'domcontentloaded'});
      assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
      const res = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
      assert.equal(res.confirmed, false, `${c.label} 必须拦截`);
      assert.equal(await page.evaluate(() => window.__continueClicks + window.__goClicks + window.__backClicks), 0, `${c.label} 必须 0 点击`);
    }

    // 反例 2：第二张提醒卡片 / 第二个「去确认」/ 非 20% 变体（30%、近60日、其他价格提示）-> 严格拦截（0 点击）
    const cardAndVariantCases = [
      {
        label: '同弹窗存在第二张提醒卡片与第二个去确认',
        opts: {
          sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(1) }],
          extraCardsHtml: '<div class="ecom-g-alert"><div>请确认库存</div><button class="ecom-g-btn" onclick="window.__goClicks++">去确认</button><div>部分 SKU 库存为 0</div></div>'
        }
      },
      {
        label: '同一卡片内出现第二个去确认按钮',
        opts: {
          sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(1) }],
          goButtons: [{ text: '去确认' }, { text: '去确认' }]
        }
      },
      {
        label: '非 20% 变体（改为 30%）',
        opts: {
          sections: [{ body: '系统识别到商品价格超出近30日最低成交价30%以上，价格过高，将影响商品的曝光转化，建议设置更合理的价格', detailHtml: buildHighPriceFoldHtml(1) }]
        }
      },
      {
        label: '非近 30 日变体（改为近 60 日）',
        opts: {
          sections: [{ body: '系统识别到商品价格超出近60日最低成交价20%以上，价格过高，将影响商品的曝光转化，建议设置更合理的价格', detailHtml: buildHighPriceFoldHtml(1) }]
        }
      },
      {
        label: '其他价格提示（低于历史最低价）',
        opts: {
          sections: [{ body: '低于历史最低价，建议修改后再提交', detailHtml: '' }]
        }
      }
    ];
    for (const c of cardAndVariantCases) {
      currentHtml = buildModalHtml(c.opts);
      await page.goto(url, {waitUntil: 'domcontentloaded'});
      assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
      const res = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
      assert.equal(res.confirmed, false, `${c.label} 必须拦截`);
      assert.equal(await page.evaluate(() => window.__continueClicks + window.__goClicks + window.__backClicks), 0);
    }

    // 反例 3a：重复弹出 / 首次确认后再次弹出不同类型白名单 -> 第二次严格拦截（总点击恒为 1）
    currentHtml = buildModalHtml({
      sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2) }]
    });
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid})).confirmed, true);
    await page.evaluate(body => {
      document.getElementById('modal-slot').innerHTML =
        `<div class="ecom-g-modal" role="dialog" style="width:480px;min-height:220px"><div class="ecom-g-modal-content"><div class="ecom-g-modal-title">发布提醒</div><div>请确认价格</div><button class="ecom-g-btn" onclick="window.__goClicks++">去确认</button><div>${body}</div><div class="ecom-g-modal-footer"><button class="ecom-g-btn" data-btm="d48384" onclick="window.__continueClicks++">不修改，继续发布</button><button class="ecom-g-btn" data-btm="d21434" onclick="window.__backClicks++">返回确认</button></div></div></div>`;
    }, BODY_HIGH_PRICE_30D);
    const repeatRes = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
    assert.equal(repeatRes.confirmed, false, '同商品二次弹出必须拒绝点击');
    assert.equal(await page.evaluate(() => window.__continueClicks), 1);
    // 只读复核可检出弹窗类型已变为 high_price_30d（与首次 discount_risk 不符，C# 侧在宽限期内亦立即停手）
    const inspectShift = await page.evaluate(({s, id}) => eval(s)(id, true), {s: confirmModalScript, id: pid});
    assert.equal(inspectShift.confirmed, false);
    assert.equal(inspectShift.matchedKind, 'high_price_30d');
    assert.equal(await page.evaluate(() => window.__continueClicks), 1);

    // 反例 3b：未先点「发布商品」/ 预检阶段已存在 .ecom-g-modal 弹窗 -> 严格拦截（0 点击）
    currentHtml = buildModalHtml({
      sections: [{ body: BODY_DISCOUNT_RISK, detailHtml: buildLowDiscountFoldHtml(2) }],
      showModalBeforeClick: true
    });
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: precheckScript, id: pid})).ok, false, '预检阶段已存在 .ecom-g-modal 必须拒绝');
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid})).confirmed, false, '未点击发布商品前绝不得确认弹窗');
    assert.equal(await page.evaluate(() => window.__continueClicks + window.__goClicks + window.__backClicks), 0);

    // 反例 3c：未知弹窗标题 / 多独立弹窗 / 验证码遮罩 / DOM 表单红字 / React Fiber 错误 / 按钮禁用、缺失、非 footer、d21434 伪装 -> 严格拦截（0 点击）
    const envAndButtonCases = [
      { label: '非发布提醒标题', opts: { modalTitle: '违规提示' } },
      { label: '同时存在 2 个独立可见弹窗', opts: { secondModalHtml: '<div class="ecom-g-modal" role="dialog" style="width:320px;height:140px">另一个提醒弹窗</div>' } },
      { label: '存在验证码遮罩', opts: { captchaMask: true } },
      { label: '存在 DOM 表单红字', opts: { domFormError: '商品售价格式错误' } },
      { label: '存在 React Fiber 表单错误', opts: { fiberFormError: true } },
      {
        label: '继续发布按钮禁用',
        opts: {
          footerButtons: [
            { id: 'btn-continue', text: '不修改，继续发布', disabled: true, dataBtm: 'd48384' },
            { id: 'btn-back', text: '返回确认', disabled: false, dataBtm: 'd21434' }
          ]
        }
      },
      {
        label: '按钮缺失且弹窗外存在同名按钮',
        opts: {
          footerButtons: [{ id: 'btn-back', text: '返回确认', disabled: false, dataBtm: 'd21434' }],
          outsideContinueBtn: true
        }
      },
      {
        label: '仅有去确认与返回确认',
        opts: {
          footerButtons: [{ id: 'btn-back', text: '返回确认', disabled: false, dataBtm: 'd21434' }]
        }
      },
      {
        label: '继续发布按钮错误标记为返回确认 data-btm="d21434"',
        opts: {
          footerButtons: [
            { id: 'btn-continue', text: '不修改，继续发布', disabled: false, dataBtm: 'd21434' },
            { id: 'btn-back', text: '返回确认', disabled: false, dataBtm: 'd21434' }
          ]
        }
      },
      {
        label: '继续发布按钮位于非 footer 正文区而 footer 存在',
        opts: {
          extraBodyBtnHtml: '<button id="btn-continue" type="button" class="ecom-g-btn" onclick="window.__continueClicks++">不修改，继续发布</button>',
          footerButtons: [{ id: 'btn-back', text: '返回确认', disabled: false, dataBtm: 'd21434' }]
        }
      }
    ];
    for (const c of envAndButtonCases) {
      currentHtml = buildModalHtml(c.opts);
      await page.goto(url, {waitUntil: 'domcontentloaded'});
      assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: pid})).clicked, true);
      const res = await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: pid});
      assert.equal(res.confirmed, false, `${c.label} 必须拦截`);
      assert.equal(
        await page.evaluate(() => window.__continueClicks + window.__goClicks + window.__backClicks + window.__outsideContinueClicks),
        0,
        `${c.label} 严禁误点弹窗内外任何按钮`
      );
    }

    // 反例 4：C# 状态机与护栏验证（单次上限、关闭宽限期、关后重弹/换型拦停、不把点击当成功、仍走完整结果核验）
    const fnMatch = /async Task RunGuardedAutoPublishAsync[\s\S]*?\n    async Task CompleteTakeoverSubmittedAuto/.exec(cs);
    assert.ok(fnMatch, '未找到 RunGuardedAutoPublishAsync 方法');
    const fnBody = fnMatch[0];
    assert.match(fnBody, /bool discountRiskConfirmAttempted = false;/);
    assert.match(fnBody, /bool discountRiskModalClosedObserved = false;/);
    assert.match(fnBody, /string\? confirmedPriceAlertKind = null;/);
    assert.match(fnBody, /const int DiscountRiskModalClosingGraceMs = 1000;/);
    assert.match(fnBody, /if \(!discountRiskConfirmAttempted\)/);
    assert.match(fnBody, /discountRiskConfirmAttempted = true;/);
    assert.match(fnBody, /if \(confirmRes != null && confirmRes\.Confirmed\)[\s\S]{0,1600}continue;/);
    assert.match(fnBody, /string\.Equals\(inspectRes\.MatchedKind, confirmedPriceAlertKind, StringComparison\.Ordinal\)/);
    assert.match(fnBody, /FallbackManualAsync\(/);
    assert.match(fnBody, /if \(probeState\.TargetProductVerified[\s\S]{0,160}probeState\.StrongResultPage \|\| probeState\.SpaSuccess/);
    assert.match(fnBody, /if \(IsSafeLeftEditPage\(u\)\)/);
    assert.match(fnBody, /CompleteTakeoverSubmittedAuto\(\)/);
    const modalBranchMatch = /if \(probeState\.HasBlockingModal\)[\s\S]*?if \(discountRiskConfirmAttempted && !discountRiskModalClosedObserved\)/.exec(fnBody);
    assert.ok(modalBranchMatch, '未找到 HasBlockingModal 分支');
    assert.doesNotMatch(modalBranchMatch[0], /CompleteTakeoverSubmittedAuto/, '点过弹窗绝不得直接当成发布成功');
  } finally {
    await browser.close();
  }
});

test('主卡 509 独验返修回归：无回执跳回列表不判成功、切错商品成功页严拦、仅目标商品可核实成功页通过', async () => {
  const cs = await readFile(new URL('WorkbenchReader.cs', import.meta.url), 'utf8');
  const extractRawScript = name => {
    const m = new RegExp(`const string ${name}\\s*=\\s*"""\\r?\\n([\\s\\S]*?)\\r?\\n\\s*""";`).exec(cs);
    assert.ok(m, `未能从 WorkbenchReader.cs 提取 ${name}`);
    return m[1];
  };
  const clickOnceScript = extractRawScript('AutoPublishClickOnceScript');
  const confirmModalScript = extractRawScript('AutoPublishConfirmDiscountRiskModalOnceScript');
  const probeScript = extractRawScript('TakeoverPublishStateProbeScript');

  // 完全脱敏合成目标商品 ID 与其他商品 ID（19 位长 ID，严禁出现任何真实 SPU/SKU）
  const targetId = '9900000050900112233';
  const otherId = '9900000050900332211';
  const offByOneId = '9900000050900112234';
  const BODY_LOW_DISCOUNT = '优惠后到手折扣价格（到手价/原价)低于风险折扣价，可能存在资损风险，建议修改后提交';
  const BODY_HIGH_PRICE = '系统识别到商品价格超出近30日最低成交价20%以上，价格过高，将影响商品的曝光转化，建议设置更合理的价格';

  const makeEditWithAlertHtml = body => `<!doctype html><meta charset="utf-8"><title>商品编辑</title>
    <div id="app">
      <div id="skuValue-配置"><input value="示例配置A"></div>
      <button id="main-pub" type="button" class="ecom-btn">发布商品</button>
    </div>
    <div id="modal-slot"></div>
    <script>
      window.__continueClicks = 0;
      const modalHtml = '<div class="ecom-g-modal" role="dialog" aria-labelledby="t509" style="width:480px;min-height:220px">' +
        '<div class="ecom-g-modal-content"><div id="t509" class="ecom-g-modal-title">发布提醒</div>' +
        '<div class="ecom-g-alert"><div>请确认价格</div><button class="ecom-g-btn">去确认</button><div>${body}</div></div>' +
        '<div class="ecom-g-modal-footer"><button id="btn-cont" class="ecom-g-btn" data-btm="d48384">不修改，继续发布</button><button class="ecom-g-btn" data-btm="d21434">返回确认</button></div>' +
        '</div></div>';
      document.getElementById('main-pub').addEventListener('click', () => {
        document.getElementById('modal-slot').innerHTML = modalHtml;
        document.getElementById('btn-cont').addEventListener('click', () => {
          window.__continueClicks++;
          document.getElementById('modal-slot').innerHTML = '';
        });
      });
    </script>`;

  const makeStrongSuccessHtml = ({ extraLinkHtml = '', extraTextHtml = '', dataProductAttr = '' } = {}) =>
    `<!doctype html><meta charset="utf-8"><title>商品提交结果</title>
      <main ${dataProductAttr}>
        <div class="index_title__1">商品提交成功，继续发布商品视频，分享到抖音</div>
        <div class="index_sub__2">商品提交成功，变更商品信息需审核通过后生效，审核周期为1-2个工作日。</div>
        ${extraTextHtml}
        <button class="ecom-btn">继续发布</button>
        <button class="ecom-btn">返回商品列表</button>
        ${extraLinkHtml || '<button class="ecom-btn">编辑商品</button>'}
        <button class="ecom-btn">复制链接</button>
      </main>`;

  const listNoReceiptHtml = `<!doctype html><meta charset="utf-8"><title>商品管理</title>
    <main>
      <h1>商品列表</h1>
      <button type="button">创建商品</button>
      <button type="button">编辑商品</button>
      <div>共 18 个商品</div>
    </main>`;

  let routes = new Map();
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    await context.route('**/*', route => {
      const u = route.request().url();
      if (routes.has(u)) {
        return route.fulfill({body: routes.get(u), contentType: 'text/html; charset=utf-8'});
      }
      return route.fulfill({body: '', contentType: 'text/plain'});
    });
    const page = await context.newPage();

    // 反例 1：自动点 1 次低折扣「不修改，继续发布」后直接跳回商品列表 /ffa/g/list 且无提交回执
    const editUrl = `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`;
    const listUrl = 'https://fxg.jinritemai.com/ffa/g/list';
    routes.set(editUrl, makeEditWithAlertHtml(BODY_LOW_DISCOUNT));
    routes.set(listUrl, listNoReceiptHtml);
    await page.goto(editUrl, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: targetId})).clicked, true);
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: targetId})).confirmed, true);
    assert.equal(await page.evaluate(() => window.__continueClicks), 1);
    await page.goto(listUrl, {waitUntil: 'domcontentloaded'});
    const listProbe = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: targetId});
    assert.equal(listProbe.targetProductVerified, false);
    assert.equal(listProbe.strongResultPage, false);
    assert.equal(listProbe.spaSuccess, false);

    // 反例 2：自动点 1 次高价「不修改，继续发布」后切换到其他合成商品 ID 强成功页，或无商品 ID 泛化结果页 -> 全部严拦
    routes.set(editUrl, makeEditWithAlertHtml(BODY_HIGH_PRICE));
    await page.goto(editUrl, {waitUntil: 'domcontentloaded'});
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: clickOnceScript, id: targetId})).clicked, true);
    assert.equal((await page.evaluate(({s, id}) => eval(s)(id), {s: confirmModalScript, id: targetId})).confirmed, true);

    const wrongResultCases = [
      {
        label: '同路径切到其他商品 ID 强成功页',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${otherId}`,
        html: makeStrongSuccessHtml(),
        expectMismatch: true
      },
      {
        label: '其他路径带其他商品 ID 强成功页',
        url: `https://fxg.jinritemai.com/ffa/g/success?product_id=${otherId}`,
        html: makeStrongSuccessHtml(),
        expectMismatch: true
      },
      {
        label: '无参数结果页但可见链接指向其他商品 ID',
        url: 'https://fxg.jinritemai.com/ffa/g/success',
        html: makeStrongSuccessHtml({ extraLinkHtml: `<a href="/ffa/g/create?product_id=${otherId}">编辑商品</a>` }),
        expectMismatch: true
      },
      {
        label: '无参数结果页但正文与 data-product-id 属于其他商品',
        url: 'https://fxg.jinritemai.com/ffa/g/success',
        html: makeStrongSuccessHtml({ extraTextHtml: `<div>商品ID：${otherId}</div>`, dataProductAttr: `data-product-id="${otherId}"` }),
        expectMismatch: true
      },
      {
        label: 'URL 虽带目标 ID 但结果页链接暴露其他商品 ID（冲突）',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraLinkHtml: `<a href="/ffa/g/create?product_id=${otherId}">编辑商品</a>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '目标 URL 正确但可见正文含半角空格「商品 ID：other」',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<p>商品 ID：${otherId}</p>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '目标 URL 正确但可见正文含全角空格与英文冒号「商品　ID: other」',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<p>商品\u3000ID: ${otherId}</p>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '目标 URL 正确但正文标签与 ID 换行分隔',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<dl><dt>商品 ID</dt><dd>${otherId}</dd></dl>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '目标 URL 正确但标签与 ID 拆在相邻兄弟元素中',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<div><span>商品 ID：</span><strong>${otherId}</strong></div>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '目标 URL 正确但超 260 字可见长段落末尾包含其他商品 ID',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<p>${'平台正在审核您的商品变更记录，请耐心等待审核结果通知。'.repeat(14)} 商品 ID：${otherId}</p>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '19 位长 ID 末位差 1（严防 JS Number 精度丢失误判相等）',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<p>商品 ID：${offByOneId}</p>` }),
        expectMismatch: true,
        expectObserved: offByOneId
      },
      {
        label: '同标签列举冲突多 ID（目标 ID / 另一 ID）',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<p>商品 ID：${targetId} / ${otherId}</p>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '正文两处分别写目标 ID 与另一商品 ID（冲突）',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<div>商品 ID：${targetId}</div><div>SPU 编号：${otherId}</div>` }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '相邻行内节点拆分错商品 ID（应还原完整错 ID 并拦截）',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<p><span>商品 ID：990000005090033</span><span>2211</span></p>' }),
        expectMismatch: true,
        expectObserved: otherId
      },
      {
        label: '真实前缀冲突（独立短数字前缀不得误拼）',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<p>商品 ID：990000005090011</p>' }),
        expectMismatch: true,
        expectObserved: '990000005090011'
      },
      {
        label: '块级分隔的前缀与尾数不得误拼成目标 ID',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<div>商品 ID：990000005090011</div><div>2233</div>' }),
        expectMismatch: true,
        expectObserved: '990000005090011'
      },
      {
        label: '空格分隔的前缀与尾数不得误拼成目标 ID',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<p>商品 ID：990000005090011 2233</p>' }),
        expectMismatch: true,
        expectObserved: '990000005090011'
      },
      {
        label: '隐藏尾数节点不得与可见前缀拼接成目标 ID',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<p><span>商品 ID：990000005090011</span><span style="display:none">2233</span></p>' }),
        expectMismatch: true,
        expectObserved: '990000005090011'
      },
      {
        label: '无商品 ID 的泛化结果页（不可核实归属）',
        url: 'https://fxg.jinritemai.com/ffa/g/success',
        html: makeStrongSuccessHtml(),
        expectMismatch: false
      }
    ];
    for (const c of wrongResultCases) {
      routes.set(c.url, c.html);
      await page.goto(c.url, {waitUntil: 'domcontentloaded'});
      const p = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: targetId});
      assert.equal(p.targetProductVerified, false, `${c.label} 不得判为目标归属已核实`);
      assert.equal(p.targetProductMismatch, c.expectMismatch, `${c.label} mismatch 状态不符`);
      assert.equal(p.strongResultPage, false, `${c.label} 绝不得判为 strongResultPage`);
      assert.equal(p.spaSuccess, false, `${c.label} 绝不得判为 spaSuccess`);
      if (c.expectMismatch) assert.equal(p.observedProductId, c.expectObserved || otherId);
    }

    // 40 位超长 ID 仅末位差 1 反例与完整匹配正例
    const target40 = '9900000050900112233445566778899001122334';
    const other40 = '9900000050900112233445566778899001122335';
    const url40 = `https://fxg.jinritemai.com/ffa/g/create?product_id=${target40}`;
    routes.set(url40, makeStrongSuccessHtml({ extraTextHtml: `<p>商品 ID：${other40}</p>` }));
    await page.goto(url40, {waitUntil: 'domcontentloaded'});
    const p40Mismatch = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: target40});
    assert.equal(p40Mismatch.targetProductVerified, false);
    assert.equal(p40Mismatch.targetProductMismatch, true);
    assert.equal(p40Mismatch.observedProductId, other40);
    assert.equal(p40Mismatch.strongResultPage, false);
    assert.equal(p40Mismatch.spaSuccess, false);

    routes.set(url40, makeStrongSuccessHtml({ extraTextHtml: `<p>商品 ID：${target40}</p>` }));
    await page.goto(url40, {waitUntil: 'domcontentloaded'});
    const p40Ok = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: target40});
    assert.equal(p40Ok.targetProductVerified, true);
    assert.equal(p40Ok.targetProductMismatch, false);
    assert.equal(p40Ok.observedProductId, target40);
    assert.equal(p40Ok.strongResultPage, true);
    assert.equal(p40Ok.spaSuccess, true);

    // 正例：目标商品自身可核实成功页（含相邻行内节点拆分同一目标 ID、带空格同 ID、跳转成功页带目标 ID、无参结果页跨兄弟标签含目标 ID）-> 全部通过核验
    const validTargetSuccessCases = [
      {
        label: '同路径带目标商品 ID 强成功页',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml()
      },
      {
        label: '同路径带目标商品 ID 且正文含带空格同 ID',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: `<p>商品 ID：${targetId}</p>` })
      },
      {
        label: '同路径带目标商品 ID 且相邻两行内节点拆分渲染目标 ID',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<p><span>商品 ID：990000005090011</span><span>2233</span></p>' })
      },
      {
        label: '同路径带目标商品 ID 且标签与拆分数字位于三个相邻行内节点',
        url: `https://fxg.jinritemai.com/ffa/g/create?product_id=${targetId}`,
        html: makeStrongSuccessHtml({ extraTextHtml: '<p><span>商品 ID：</span><span>990000005090011</span><span>2233</span></p>' })
      },
      {
        label: '跳转成功页 URL 带目标商品 ID',
        url: `https://fxg.jinritemai.com/ffa/g/success?product_id=${targetId}`,
        html: makeStrongSuccessHtml()
      },
      {
        label: '无参数结果页跨兄弟元素显式含目标商品 ID',
        url: 'https://fxg.jinritemai.com/ffa/g/success',
        html: makeStrongSuccessHtml({
          extraTextHtml: `<div><span>商品 ID：</span><strong>${targetId}</strong></div>`
        })
      },
      {
        label: '无参数结果页 DOM 链接与正文显式含目标商品 ID',
        url: 'https://fxg.jinritemai.com/ffa/g/success',
        html: makeStrongSuccessHtml({
          extraLinkHtml: `<a href="/ffa/g/create?product_id=${targetId}">编辑商品</a>`,
          extraTextHtml: `<div>商品ID：${targetId}</div>`
        })
      }
    ];
    for (const c of validTargetSuccessCases) {
      routes.set(c.url, c.html);
      await page.goto(c.url, {waitUntil: 'domcontentloaded'});
      const p = await page.evaluate(({s, id}) => eval(s)(id), {s: probeScript, id: targetId});
      assert.equal(p.targetProductVerified, true, `${c.label} 应核实目标归属`);
      assert.equal(p.targetProductMismatch, false, `${c.label} 不应报 mismatch`);
      assert.equal(p.observedProductId, targetId);
      assert.equal(p.strongResultPage, true, `${c.label} 应命中 strongResultPage`);
      assert.equal(p.spaSuccess, true, `${c.label} 应命中 spaSuccess`);
    }

    // C# 状态机与防串扰护栏核查
    const fnMatch = /async Task RunGuardedAutoPublishAsync[\s\S]*?\n    async Task CompleteTakeoverSubmittedAuto/.exec(cs);
    assert.ok(fnMatch, '未找到 RunGuardedAutoPublishAsync');
    const fnBody = fnMatch[0];

    // 1. IsSafeLeftEditPage 分支绝不得调用 CompleteTakeoverSubmittedAuto()，必须转 FallbackManualAsync
    const navAwayMatch = /if \(IsSafeLeftEditPage\(u\)\)[\s\S]*?else\s*\{\s*navAwayFirstUtc = null;/.exec(fnBody);
    assert.ok(navAwayMatch, '未找到 RunGuardedAutoPublishAsync 的 IsSafeLeftEditPage 分支');
    assert.doesNotMatch(navAwayMatch[0], /CompleteTakeoverSubmittedAuto/, '离开编辑页无目标成功回执绝不得自动判完成关窗');
    assert.match(navAwayMatch[0], /FallbackManualAsync\("页面已离开编辑页且未检测到目标商品提交成功证据，请人工核对发布结果"\)/);

    // 2. FallbackManualAsync 转人工前清理旧点击态防串扰（且绝不清理 __ddAutoPublishClickDone 防重发）
    const fallbackMatch = /async Task FallbackManualAsync[\s\S]*?EnterVisibleTakeover/.exec(fnBody);
    assert.ok(fallbackMatch, '未找到 FallbackManualAsync');
    assert.match(fallbackMatch[0], /takeoverAutoPublishFallbackUtc = DateTime\.UtcNow;/);
    assert.match(fallbackMatch[0], /takeoverPublishClickObserved = false;/);
    assert.match(fallbackMatch[0], /window\.__ddTakeoverPublishState = null/);
    assert.doesNotMatch(fallbackMatch[0], /__ddAutoPublishClickDone\s*=\s*null/);

    // 3. 错商品立即停手转人工 + 550ms 稳定后二次实测归属复核
    assert.match(fnBody, /if \(TryGetConflictingUrlProductId\(u, id, out _\)\)[\s\S]{0,180}FallbackManualAsync/);
    assert.match(fnBody, /if \(probeState\.TargetProductMismatch\)[\s\S]{0,180}FallbackManualAsync/);
    assert.match(fnBody, /var confirmProbe = await ProbeTakeoverPublishStateAsync\(core, id\);[\s\S]{0,420}confirmProbe\.TargetProductVerified[\s\S]{0,120}!confirmProbe\.TargetProductMismatch[\s\S]{0,360}CompleteTakeoverSubmittedAuto\(\)/);

    // 4. 人工监听 CheckTakeoverPublishCompletionAsync 同步防御错商品与自动转人工前旧点击态
    const manualWatcherMatch = /async Task CheckTakeoverPublishCompletionAsync[\s\S]*?finally\s*\{\s*takeoverAutoChecking = false;/.exec(cs);
    assert.ok(manualWatcherMatch, '未找到 CheckTakeoverPublishCompletionAsync');
    assert.match(manualWatcherMatch[0], /if \(probeState\.TargetProductMismatch \|\| TryGetConflictingUrlProductId\(u, id, out _\)\)/);
    assert.match(manualWatcherMatch[0], /takeoverAutoPublishFallbackUtc/);
  } finally {
    await browser.close();
  }
});

test('事项 #450 Task 2 回归 · 底部详情图区懒加载滚屏触发等待与高级装修/缺失详情快速 fail-closed', async () => {
  const preflightCode = (await readFile(new URL('./replace-preflight.js', import.meta.url), 'utf8')).trim().replace(/;$/, '');
  const cs = await readFile(new URL('./WorkbenchReader.cs', import.meta.url), 'utf8');
  const nudgeMatch = cs.match(/const string DetailLazyLoadNudgeScript = """([\s\S]*?)""";/);
  assert.ok(nudgeMatch, 'WorkbenchReader.cs 必须定义纯只读滚动推进脚本 DetailLazyLoadNudgeScript');
  const nudgeScript = nudgeMatch[1].trim();
  assert.match(cs, /ShouldContinueDetailLazyLoadWait/);
  // 确保滚动推进脚本严格纯只读：不含 click() / dispatchEvent / value=
  assert.doesNotMatch(nudgeScript, /\.click\s*\(|dispatchEvent|\.value\s*=/);

  const needsDetailLazyWait = (probe, stage) => {
    if (stage === 'editing') return false;
    if (probe.hasAdvancedView || probe.hasMultiNormalViews || probe.detailDisabled) return false;
    const expected = stage === 'post-submit' && (probe.liveDescKeys?.length || 0) > 0
      ? probe.liveDescKeys.length
      : (probe.originDescKeys?.length || 0);
    if (expected <= 0) return false;
    if (!probe.hasNormalView) return true;
    if (!Array.isArray(probe.detailItems) || probe.detailItems.length === 0) return true;
    if (stage === 'initial' && !probe.hasDetailFileInput && !probe.detailFileDisabled) return true;
    return false;
  };

  const runWaitPreflight = async (page, stage, {graceMs = 2000, timeoutMs = 8000} = {}) => {
    const startMs = Date.now();
    let firstReadyAt = null;
    let lastNudgeAt = null;
    let nudges = 0;
    while (Date.now() - startMs < timeoutMs) {
      const p1 = await page.evaluate(({code, st}) => eval('(' + code + ')')(st), {code: preflightCode, st: stage});
      if (p1?.ready) {
        if (firstReadyAt === null) firstReadyAt = Date.now();
        const elapsedReady = Date.now() - firstReadyAt;
        if (needsDetailLazyWait(p1, stage) && elapsedReady < graceMs) {
          if (lastNudgeAt === null || Date.now() - lastNudgeAt >= 400) {
            await page.evaluate(s => eval(s), nudgeScript);
            nudges++;
            lastNudgeAt = Date.now();
          }
          await new Promise(r => setTimeout(r, 150));
          continue;
        }
        await new Promise(r => setTimeout(r, 180));
        const p2 = await page.evaluate(({code, st}) => eval('(' + code + ')')(st), {code: preflightCode, st: stage});
        if (p2?.ready && p2.hasNormalView === p1.hasNormalView && (p2.detailItems?.length || 0) === (p1.detailItems?.length || 0)) {
          return {probe: p2, nudges, elapsedMs: Date.now() - startMs};
        }
      }
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error('WaitReplacePreflight timed out');
  };

  const makeLazyHtml = mode => {
    const pid = '3797540741002166999';
    const shop = '技嘉旗舰店';
    const detailCount = 12;
    return `<!doctype html><meta charset="utf-8"><title>懒加载回归夹具</title>
    <div class="index_shopTitle__x"><span class="index_userName__y" title="${shop}">${shop}</span></div>
    <div attr-field-id="上市时间"><input value="${pid}"></div>
    <section id="spec-section"><div id="skuValue-配置"></div></section>
    <div style="height:2400px"></div>
    <section id="detail-section" attr-field-id="商品详情" style="min-height:240px"></section>
    <script>
    (() => {
      window.__clickCount = 0;
      document.addEventListener('click', () => { window.__clickCount++; }, true);
      const mode = ${JSON.stringify(mode)};
      const pid = ${JSON.stringify(pid)};
      const detail = Array.from({length: ${detailCount}}, (_, i) => ({
        id: '$instance-id$lazy-' + (i + 1),
        url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/lazy_' + (i + 1) + '.png'
      }));
      const descHtml = detail.map(x => '<img src="' + x.url + '">').join('');
      const specs = [{
        id: 'grp_1', name: '配置', is_default: false,
        spec_values: [{id: 'val_1', name: '配置1', img_url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_1.png'}]
      }];
      const skus = [{sku_id: '600000000001', spec_detail_ids: ['val_1']}];
      const editor = {
        originData: { product_id: pid, description: descHtml, spec_detail: specs, sku_detail: skus },
        form: {
          node(name) { return name === 'description' ? { state: { value: descHtml, modified: false, error: null } } : null; },
          nodeArray(name) { return { state: { value: name === 'spec_detail' ? specs : name === 'sku_detail' ? skus : [] } }; },
          getAllChildren() { return [{ field: 'description', state: { modified: false, error: null } }]; }
        }
      };
      const specBox = document.getElementById('skuValue-配置');
      const row = document.createElement('div');
      row.innerHTML = '<input type="text" value="配置1" disabled><input type="file"><div class="styles-module_imgWrapper"><img src="https://p3-aio.ecombdimg.com/ecom-shop-material/sku_1.png"></div>';
      specBox.appendChild(row);
      specBox.__reactFiber$mock = { return: { memoizedState: { memoizedState: [null, [null, editor]], next: null }, return: null } };
      row.querySelector('.styles-module_imgWrapper').__reactFiber$mock = { memoizedProps: { url: specs[0].spec_values[0].img_url, onDelete() {}, imgList: [], disabled: false }, return: null };

      const sec = document.getElementById('detail-section');
      const mountNormal = (withUpload) => {
        if (sec.dataset.mounted) return;
        sec.dataset.mounted = '1';
        const list = document.createElement('div');
        list.className = 'styles_previewInstanceImgSortableList__mock';
        list.__reactFiber$mock = { memoizedProps: { disabled: false, imgList: detail.map(d => d.url) }, return: null };
        for (const item of detail) {
          const card = document.createElement('div');
          card.dataset.instanceId = item.id;
          const img = document.createElement('img');
          img.src = item.url;
          img.__reactFiber$mock = { memoizedProps: { id: item.id, url: item.url }, return: null };
          card.appendChild(img);
          list.appendChild(card);
        }
        sec.appendChild(list);
        if (withUpload) {
          const inp = document.createElement('input');
          inp.type = 'file';
          inp.__reactFiber$mock = { memoizedProps: { maxCount: 50 }, return: null };
          sec.appendChild(inp);
        }
      };

      if (mode === 'advanced') {
        const adv = document.createElement('div');
        adv.className = 'style_root__adv';
        adv.style.width = '375px';
        adv.innerHTML = '<img src="https://p3-aio.ecombdimg.com/ecom-shop-material/adv_1.png">';
        sec.appendChild(adv);
      } else if (mode === 'lazy-scroll') {
        let scheduled = false;
        const onScroll = () => {
          if (scheduled) return;
          if (window.scrollY > 400 || sec.getBoundingClientRect().top < window.innerHeight + 200) {
            scheduled = true;
            setTimeout(() => mountNormal(true), 350);
          }
        };
        window.addEventListener('scroll', onScroll, { passive: true });
      } else if (mode === 'missing-upload') {
        mountNormal(false);
      }
    })();
    </script>`;
  };

  const browser = await chromium.launch({channel: 'msedge', headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();
    let html = '';
    await page.route('https://fixture.invalid/**', route => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: html}));
    await page.route('https://p3-aio.ecombdimg.com/**', route => route.fulfill({status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')}));
    const url = 'https://fixture.invalid/ffa/g/create?product_id=3797540741002166999';

    // 1) 规格先挂载，底部详情区在滚入视口 + 延迟后才挂载：必须等待并滚屏触发，绝不抢跑返回 0 张
    html = makeLazyHtml('lazy-scroll');
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    const lazyRes = await runWaitPreflight(page, 'initial', {graceMs: 3000, timeoutMs: 8000});
    assert.ok(lazyRes.nudges >= 1, '应触发至少 1 次纯只读滚屏推进');
    assert.equal(await page.evaluate(() => window.__clickCount), 0, '只读滚屏推进绝不得触发任何点击');
    assert.equal(lazyRes.probe.hasNormalView, true);
    assert.equal(lazyRes.probe.detailItems.length, 12);
    assert.equal(lazyRes.probe.hasDetailFileInput, true);

    // 2) 真正高级装修画布：0 次宽限等待，快速返回并被硬预检拦截
    html = makeLazyHtml('advanced');
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    const advRes = await runWaitPreflight(page, 'initial', {graceMs: 3000, timeoutMs: 8000});
    assert.equal(advRes.nudges, 0, '高级装修画布不得浪费懒加载宽限等待');
    assert.equal(advRes.probe.hasAdvancedView, true);
    assert.ok(advRes.elapsedMs < 1500, `高级装修应快速拦截返回（实际 ${advRes.elapsedMs}ms）`);

    // 3) 真正缺失详情图上传控件：到达宽限窗口后正常收敛交 fail-closed，绝不拖到总超时
    html = makeLazyHtml('missing-upload');
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    const missRes = await runWaitPreflight(page, 'initial', {graceMs: 900, timeoutMs: 8000});
    assert.equal(missRes.probe.hasNormalView, true);
    assert.equal(missRes.probe.hasDetailFileInput, false);
    assert.ok(missRes.elapsedMs < 4000, `缺失上传控件应在宽限后迅速收敛（实际 ${missRes.elapsedMs}ms）`);
  } finally {
    await browser.close();
  }
});

test('事项 #450 试用反馈回归：A冲榜新链接 ID 一致但上市时间为旧值或空时预检放行（仅提示），链接 ID 不符仍严拦', async () => {
  const preflightJs = await readFile(new URL('replace-preflight.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel: 'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    let html = '';
    await context.route('**/*', route => route.fulfill({
      body: route.request().url().includes('/ffa/g/create') ? html : '',
      contentType: 'text/html; charset=utf-8'
    }));
    const page = await context.newPage();
    const linkId = '3851140657267737075';

    for (const listingSpu of ['3842052044802359563', '']) {
      html = buildFixtureHtml({productId: linkId, detailCount: 28})
        .replace(`<input value="${linkId}">`, `<input value="${listingSpu}">`);
      await page.goto(`https://fixture.invalid/ffa/g/create?product_id=${linkId}`, {waitUntil: 'domcontentloaded'});
      const probe = await page.evaluate(`(${preflightJs})('initial')`);
      assert.equal(probe.ready, true);
      assert.equal(probe.routeId, linkId);
      assert.equal(probe.originProductId, linkId);
      assert.equal(probe.spu, listingSpu);

      const frozenPlan = {
        shop: '英特尔官方旗舰店',
        doudianProductId: linkId,
        expectedSpu: linkId,
        linkedOriginalSpu: '',
        expectedDetailKeys: probe.detailItems.map(x => x.url),
        frozenBasis:orderBasis(probe,[3,4,6]),
        targets:[{configId:'c1',position:3,wantSku:true}]
      };
      const pf = preflightDoudianPage(frozenPlan, probe, {
        detailOps: [{configId: 'c1', name: '配置1', position: 3, expectedOldDetailKey: probe.detailItems[2].url}],
        skuOps: [{configId: 'c1', name: '配置1', position:3,specCount:3,specIndex:0}]
      });
      assert.equal(pf.ok, true, `上市时间为 "${listingSpu}" 时不得阻断换图：${pf.blockers.join('；')}`);
      assert.deepEqual(pf.blockers, []);
      assert.ok(pf.warnings.some(w => w.includes('上市时间')), '上市时间差异或为空应给出温和提示');

      // 链接商品 ID 不符必须严格拦截
      const wrongIdPf = preflightDoudianPage({...frozenPlan, doudianProductId: '3899999999999999999'}, probe, {
        detailOps: [{configId: 'c1', name: '配置1', position: 3, expectedOldDetailKey: probe.detailItems[2].url}],
        skuOps: []
      });
      assert.equal(wrongIdPf.ok, false);
      assert.ok(wrongIdPf.blockers.some(b => b.includes('抖店商品 ID 不符')));
    }
  } finally {
    await browser.close();
  }
});

// 使用实际预检和批写脚本，所有输入事件仅落在内存替身，固定二十个真实规格。
test('规格末尾占位：仅单个可见纯空行可忽略，写前与回读保留原下标', async () => {
 const pre=await readFile(new URL('replace-preflight.js',import.meta.url),'utf8');
 const batch=await readFile(new URL('replace-sku-batch.js',import.meta.url),'utf8');
 const browser=await chromium.launch({channel:'msedge'});
 try{
  const page=await browser.newPage();
  const html=buildFixtureHtml({detailCount:38}).replace('length: 3}', 'length: 20}')
   .replace('const descHtml =', "state.skus=state.specs[0].spec_values.map((v,i)=>({sku_id:String(i+1),spec_detail_ids:[v.id]})); const descHtml =")
   .replace('group.append(row);', "group.append(row); if(val.id==='val_20'&&window.keepTail)group.append(window.tail.cloneNode(true));");
  await page.route('**/*',r=>r.fulfill({body:r.request().url().includes('fixture.invalid/ffa')?html:'',contentType:'text/html; charset=utf-8'}));
  await page.goto('https://fixture.invalid/ffa/g/create?product_id=3797540741002166472');
  const png=await makePngBase64(page,100,100);
  const probe=stage=>page.evaluate(({pre,stage})=>eval(pre)(stage),{pre,stage});
  const plan=async(indices=[0,3,5,7,14,19])=>{
   const p=await probe('initial');
   const ops=indices.map(i=>({configId:'c'+i,specIndex:i,specCount:20,specValueId:'val_'+(i+1),
    specValueName:'配置'+(i+1),domGroupId:'skuValue-配置',fileName:'fixture.png',base64:png,
    expectedOldImgKey:p.formSpecGroups[0].values[i].imgKey}));
   return {p,ops};
  };
  const upload=ops=>page.evaluate(({batch,ops})=>eval(batch)({ops,deadlineMs:4000}),{batch,ops});
  // 宿主对两个阶段各自注入独立脚本，防止判空条件只改一侧。
  const rule=script=>script.match(/const businessRows = [\s\S]*?\n  \};/)[0].replaceAll('\r','');
  assert.equal(rule(pre),rule(batch));
  // 模拟上传时先在 DOM 展示 blob，表单稍后更新并重绘。所有请求仅在替身页面内处理。
  for(const [mode,count,expected] of [['lagPlain',3,true],['lagTail',3,true],['lagReverse',3,true],['lagNever',3,false],['lagWrong',3,false],['noTail',2,true],['preview',2,true],['redraw',4,true],
      ['other',2,false],['unissued',2,false],['tailChange',2,false],['never',2,false]]){
   await page.reload();
   await page.evaluate(mode=>{
    const g=document.getElementById('skuValue-配置');
    window.changes=[];window.keepTail=mode!=='noTail'&&mode!=='lagPlain';
    window.tail=document.createElement('div');window.tail.innerHTML='<input type="text">';
    if(window.keepTail)g.append(window.tail.cloneNode(true));
    g.addEventListener('change',e=>{
     if(e.target.simulated)return;
     e.stopImmediatePropagation();
     const row=e.target.parentNode,idx=[...g.children].indexOf(row);
     window.changes.push(idx);
     // 模拟 HTTPS 图片地址与表单分别先到，变化期间不允许派发下一行。
     if(mode.startsWith('lag')){
      const v=window.__fixtureState.specs[0].spec_values[idx],img=row.querySelector('img');
      const next='https://p3-aio.ecombdimg.com/ecom-shop-material/next_'+idx+'.png';
      if(mode==='lagReverse')v.img_url=next;
      else img.src=next;
      if(mode!=='lagNever')setTimeout(()=>{
       v.img_url=img.src=mode==='lagWrong'?next.replace('next','wrong'):next;
      },80);
      return;
     }
     row.querySelector('img').src=URL.createObjectURL(e.target.files[0]);
     if(mode==='other'||mode==='unissued'){
      const j=mode==='other'?10:1;
      const src='https://p3-aio.ecombdimg.com/ecom-shop-material/drift.png';
      g.children[j].querySelector('img').src=src;
      window.__fixtureState.specs[0].spec_values[j].img_url=src;
     }
     if(mode==='tailChange')g.lastChild.firstChild.value='新规格';
     if(mode==='redraw')g.lastChild.replaceWith(g.lastChild.cloneNode(true));
     if(mode!=='never')setTimeout(()=>{
      e.target.simulated=true;
      e.target.dispatchEvent(new Event('change',{bubbles:true}));
     },120);
    },true);
   },mode);
   const selected=mode.startsWith('lag')?[0,9,19]:[0,1,2,3];
   const {ops}=await plan(selected);
   const result=await upload(ops.slice(0,count));
   const sent=await page.evaluate(()=>window.changes);
   assert.deepEqual(sent,expected||mode==='never'?selected.slice(0,count):[0],mode+' '+result.error);
   assert.equal(result.ok,expected,mode+' '+result.error);
  }
  await page.reload();
  await page.evaluate(()=>{
   window.tail=document.createElement('div');window.tail.innerHTML='<input type="text">';
  });
  const normal=await plan();
  assert.equal(normal.p.domSpecGroups[0].rows.length,20);
  const control=await upload(normal.ops);assert.equal(control.ok,true,control.error);
  await page.evaluate(()=>document.getElementById('skuValue-配置').append(window.tail));
  const blank=await plan(), original=await upload(blank.ops);
  assert.equal(original.ok,true,original.error);
  for(const kind of ['middle','double','hidden','partial','picture','owner','identity','file','missing','swap','hiddenReal','duplicate']){
   await page.reload();
   await page.evaluate(kind=>{
    const g=document.getElementById('skuValue-配置'),r=document.createElement('div');
    r.innerHTML='<input type="text">';g.append(r);window.changes=[];
    g.addEventListener('change',()=>window.changes.push(1),true);
    if(kind==='middle')g.insertBefore(r,g.children[2]);
    if(kind==='double')g.append(r.cloneNode(true));
    if(kind==='hidden')r.style.display='none';
    if(kind==='partial')r.firstChild.value='待填写';
    if(kind==='picture')r.append(document.createElement('img'));
    if(kind==='owner')r.__reactFiber$x={memoizedProps:{url:'',imgList:[],onDelete(){}}};
    if(kind==='identity')r.dataset.specValueId='pending';
    if(kind==='file')r.insertAdjacentHTML('beforeend','<input type="file">');
    if(kind==='missing')g.children[10].remove();
    if(kind==='swap')g.insertBefore(g.children[1],g.children[0]);
    if(kind==='hiddenReal')g.children[10].style.display='none';
    if(kind==='duplicate')r.firstChild.value='配置1';
   },kind);
   const {p,ops}=await plan();
   if(kind==='hiddenReal')assert.equal(p.domSpecGroups[0].rows[10].visible,false);
   else assert.equal(p.domSpecGroups[0].tailPlaceholder,false,kind);
   assert.equal((await upload(ops)).ok,false,kind);
   assert.deepEqual(await page.evaluate(()=>window.changes),[],kind);
  }
  await page.reload();
  await page.evaluate(()=>{
   const g=document.getElementById('skuValue-配置');
   window.tail=document.createElement('div');window.keepTail=true;window.tail.innerHTML='<input type="text">';g.append(window.tail);
   window.changes=[];g.addEventListener('change',e=>window.changes.push([...g.children].indexOf(e.target.parentNode)),true);
  });
  // 业务行迟显时仍保留原位置，由可见性护栏阻断。恢复后无需改变下标。
  await page.evaluate(()=>{document.getElementById('skuValue-配置').children[10].style.display='none';});
  const waiting=await plan();
  assert.equal(waiting.p.domSpecGroups[0].rows[10].visible,false);
  assert.equal((await upload(waiting.ops)).ok,false);
  await page.evaluate(()=>{document.getElementById('skuValue-配置').children[10].style.display='';});
  const {p,ops}=await plan();
  assert.equal(p.domSpecGroups[0].tailPlaceholder,true);
  assert.equal(p.domSpecGroups[0].rawRowCount,21);
  assert.equal(p.domSpecGroups[0].rows.length,20);
  assert.equal(p.skuImagesEnabled,undefined);
  // 解码后、实际派发前，行状态变化必须重新识别，不能复用预检结果。
  await page.evaluate(()=>{
   const decode=window.createImageBitmap;
   window.createImageBitmap=async file=>{
    window.tail.firstChild.value='新规格';
    window.createImageBitmap=decode;
    return decode(file);
   };
  });
  assert.equal((await upload(ops.slice(0,1))).ok,false);
  assert.deepEqual(await page.evaluate(()=>window.changes),[]);
  await page.evaluate(()=>{window.tail.firstChild.value='';});
  const result=await upload(ops);
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(await page.evaluate(()=>window.changes),[0,3,5,7,14,19]);
  for(const stage of ['editing','post-submit'])assert.equal((await probe(stage)).domSpecGroups[0].rows.length,20);
 }finally{await browser.close();}
});
