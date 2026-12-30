import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {test} from 'node:test';

const {chromium} = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))('playwright');

test('识别登录、过期与安全验证，普通编辑页及恢复页继续', async () => {
  const script = await readFile(new URL('session.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel:'msedge'} : {});
  try {
    // 所有 HTTPS 请求都在独立浏览器上下文中用合成内容应答。
    const context = await browser.newContext({serviceWorkers:'block'});
    const page = await context.newPage();
    let body = '';
    await context.route('**/*', route => route.fulfill({
      body: route.request().frame() === page.mainFrame() ? body : '',
      contentType:'text/html; charset=utf-8',
    }));
    const merchant = 'https://fxg.jinritemai.com';
    const editor = `${merchant}/ffa/g/create?product_id=1&tip=verify`;
    // 普通标题只在完整检查识别，明确路由和验证控件也必须在轮询检查识别。
    const cases = [
      [editor, '<h2>您已退出登录，请重新登录</h2>', 'signed-out', null],
      [`${merchant}/login`, '', 'signed-out'],
      [`${merchant}/login/common`, '', 'signed-out'],
      [`${merchant}/ffa/login/common`, '', 'signed-out'],
      [editor, '<div role="alert">登录状态已失效，请重新登录。</div>', 'expired', null],
      [`${merchant}/ffa/session-expired`, '', 'expired'],
      [editor, '<div id="secsdk-captcha-drag-wrapper">拖动滑块完成验证</div>', 'security-verification'],
      [editor, '<dialog open><h2>请先完成安全验证</h2></dialog>', 'security-verification'],
      [editor, '<iframe src="https://verify.zijieapi.com/api" width="200" height="150"></iframe>', 'security-verification'],
      ['https://passport.douyin.com/passport/security/verify', '', 'security-verification'],
      ['https://support.douyin.com/security/verify', '', null],
      ['http://fxg.jinritemai.com/login', '', null],
      ['https://fxg.jinritemai.com:8443/login', '', null],
      [`${merchant}/ffa/g/verify-description`, '<h1>编辑商品</h1>', null],
      [editor, '<h1>编辑商品</h1><div>请先完成安全验证后继续</div><div>扫码登录</div>', null],
      [editor, '<dialog open hidden><h2>安全验证</h2></dialog><h2 style="opacity:0">登录已过期</h2><h2 hidden>已退出登录</h2>', null],
      [editor, '<iframe src="https://verify.zijieapi.com/api" hidden></iframe>', null],
      [editor, '<div id="captcha-verify-container" style="height:90px"></div>', null],
      [editor, '<h1>编辑商品</h1><form><input type="text" value="商品名"></form>', null],
    ];
    for (const [url, markup, expected, fastExpected = expected] of cases) {
      body = markup;
      await page.goto(url, {waitUntil:'domcontentloaded'});
      assert.equal(await page.evaluate(script), expected, `${url} ${markup}`);
      assert.equal(await page.evaluate(`((fastSession)=>(\n${script}\n))(true)`), fastExpected, `${url} ${markup}`);
    }
  } finally {
    await browser.close();
  }
});

test('商品列表仅接受可信顶层可见店名，错店原名、歧义和未知可区分', async () => {
  const script = await readFile(new URL('probe-shop.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel:'msedge'} : {});
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    let body = '';
    await context.route('**/*', route => route.fulfill({body,contentType:'text/html; charset=utf-8'}));
    const page = await context.newPage();
    const list = 'https://fxg.jinritemai.com/ffa/g/list';
    const intel = '<div class="index_shopTitle__a"><span class="index_userName__b" title="英特尔官方旗舰店">英特尔官方旗舰店</span></div>';
    const listTop = '<div class="top_nav__a"><span class="index_userName__b">英特尔官方旗舰店</span></div>';
    const gigabyte = '<header><span data-shop-name="技嘉旗舰店">技嘉旗舰店</span></header>';
    const cases = [
      [list, intel, '英特尔官方旗舰店'],
      [list, listTop, '英特尔官方旗舰店'],
      [list, '<main><span class="index_userName__b">英特尔官方旗舰店</span></main>', null],
      [list, gigabyte, '技嘉旗舰店'],
      [list, '<main><span data-shop-name="技嘉旗舰店">技嘉旗舰店</span></main>', null],
      [list, '<div hidden>'+intel+'</div>'+gigabyte, '技嘉旗舰店'],
      [list, intel+intel.replaceAll('英特尔官方旗舰店','乔思伯官方旗舰店'), null],
      [list, intel.replace('title="英特尔官方旗舰店"','title="乔思伯官方旗舰店"'), null],
      [list, '<header><input value="英特尔官方旗舰店"><span>英特尔官方旗舰店</span></header>', null],
      [list.replace('/list','/create'), intel, null],
      [list.replace('fxg.','other.'), intel, null],
      [list.replace('.com','.com:8443'), intel, null],
      [list.replace('https:','http:'), intel, null],
    ];
    for(const [url,markup,expected] of cases){
      body=markup;
      await page.goto(url,{waitUntil:'domcontentloaded'});
      assert.equal(await page.evaluate(script),expected,`${url} ${markup}`);
    }
  } finally {
    await browser.close();
  }
});

test('100/125/150/175% DPI 逻辑宽 ≥1360 命中顶栏店名，窄视口与错店/冲突/过期边界受控', async () => {
  const probeScript = await readFile(new URL('probe-shop.js', import.meta.url), 'utf8');
  const sessionScript = await readFile(new URL('session.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel:'msedge'} : {});
  try {
    const list = 'https://fxg.jinritemai.com/ffa/g/list';
    const rightAligned = (name, left) =>
      `<div style="position:fixed;top:16px;left:${left}px;width:112px;height:16px" class="index_userName__16Isl" title="${name}">${name}</div>`;
    for (const scale of [1, 1.25, 1.5, 1.75]) {
      const context = await browser.newContext({
        serviceWorkers: 'block',
        viewport: {width: 1400, height: 820},
        deviceScaleFactor: scale,
      });
      let body = rightAligned('英特尔官方旗舰店', 1187);
      await context.route('**/*', route => route.fulfill({body, contentType: 'text/html; charset=utf-8'}));
      const page = await context.newPage();
      await page.goto(list, {waitUntil: 'domcontentloaded'});
      assert.equal(await page.evaluate(probeScript), '英特尔官方旗舰店', `scale=${scale}`);
      body = rightAligned('乔思伯官方旗舰店', 1187);
      await page.goto(list, {waitUntil: 'domcontentloaded'});
      assert.equal(await page.evaluate(probeScript), '乔思伯官方旗舰店', `wrong-shop raw read scale=${scale}`);
      body = rightAligned('英特尔官方旗舰店', 1187) + '<div hidden class="index_userName__16Isl">乔思伯官方旗舰店</div>';
      await page.goto(list, {waitUntil: 'domcontentloaded'});
      assert.equal(await page.evaluate(probeScript), '英特尔官方旗舰店', `hidden-ignored scale=${scale}`);
      body = rightAligned('英特尔官方旗舰店', 1187) + rightAligned('乔思伯官方旗舰店', 900);
      await page.goto(list, {waitUntil: 'domcontentloaded'});
      assert.equal(await page.evaluate(probeScript), null, `visible-conflict scale=${scale}`);
      body = '<div role="alert">登录状态已过期，请重新登录。</div>';
      await page.goto(list, {waitUntil: 'domcontentloaded'});
      assert.equal(await page.evaluate(sessionScript), 'expired', `expired scale=${scale}`);
      await context.close();
    }
    // 复现 125% DPI 下 1066px 窄视口截断左边界 1136px 顶栏店名的原故障边界。
    const narrow = await browser.newContext({
      serviceWorkers: 'block',
      viewport: {width: 1066, height: 628},
      deviceScaleFactor: 1.25,
    });
    await narrow.route('**/*', route => route.fulfill({
      body: rightAligned('英特尔官方旗舰店', 1136),
      contentType: 'text/html; charset=utf-8',
    }));
    const narrowPage = await narrow.newPage();
    await narrowPage.goto(list, {waitUntil: 'domcontentloaded'});
    assert.equal(await narrowPage.evaluate(probeScript), null);
    await narrow.close();
  } finally {
    await browser.close();
  }
});

test('表单直读原型核验同域归一、可加载性与全部回退/阻断边界，progress 定向返回未加载槽位', async () => {
  const formScript = (await readFile(new URL('form-detail.js', import.meta.url), 'utf8')).trim().replace(/;$/, '');
  const skuSwitch = await readFile(new URL('sku-image-switch.js', import.meta.url), 'utf8');
  const progressScript = await readFile(new URL('progress.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(process.platform === 'win32' ? {channel:'msedge'} : {});
  try {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#234"/></svg>';
    const context = await browser.newContext({serviceWorkers: 'block'});
    let pageHtml = '';
    const failUrls = new Set();
    await context.route('**/*', route => {
      const url = route.request().url();
      if (failUrls.has(url)) return route.abort('failed');
      if (url.startsWith('https://p3-aio.ecombdimg.com/')) {
        return route.fulfill({body: svg, contentType: 'image/svg+xml'});
      }
      return route.fulfill({body: pageHtml, contentType: 'text/html; charset=utf-8'});
    });
    const page = await context.newPage();
    const editUrl = 'https://fxg.jinritemai.com/ffa/g/create?product_id=3858180473964593258';
    const makeUrls = n => Array.from({length: n}, (_, i) => `https://p3-aio.ecombdimg.com/obj/ecom-shop-material/hash_${i+1}.jpg`);
    const makeDomUrls = n => Array.from({length: n}, (_, i) => `https://p3-aio.ecombdimg.com/ecom-shop-material/hash_${i+1}.jpg~tplv-abc:q75.webp`);

    async function mount(opts = {}) {
      const {
        shop = '英特尔官方旗舰店', productId = '3858180473964593258', spu = '3797540741002166472',
        descHtml, liveDesc, domCount = 4, domUrls, advanced = false, multi = false, skus = [{sku_id: '1000000001', spec_detail_ids: ['v1']}]
      } = opts;
      const urls = makeUrls(4);
      const html = descHtml ?? urls.map(u => `<p><img src="${u}"></p>`).join('');
      const slots = domUrls ?? makeDomUrls(domCount);
      pageHtml = `<!doctype html><html><body>
        <div class="index_shopTitle__x"><span class="index_userName__y" title="${shop}">${shop}</span></div>
        <div attr-field-id="上市时间"><input value="${spu}"></div>
        <section><div id="skuValue-款式"><div><input type="text" value="配置1"></div></div></section>
        ${advanced ? '<div class="style_root__a" style="width:375px"><img src="'+slots[0]+'"></div>' : ''}
        ${domCount > 0 ? '<div class="styles_previewInstanceImgSortableList__a">' + slots.map((u, i) => i < 2 ? `<img width="40" height="40" src="${u}">` : '<img width="40" height="40">').join('') + '</div>' : ''}
        ${multi ? '<div class="styles_previewInstanceImgSortableList__b"><img width="40" height="40" src="'+slots[0]+'"></div>' : ''}
      </body></html>`;
      await page.goto(editUrl, {waitUntil: 'networkidle'});
      await page.evaluate(({productId, html, liveDesc, skus}) => {
        const el = document.querySelector('#skuValue-款式');
        const editor = {
          originData: {product_id: productId, sku_detail: skus, description: html},
          form: {
            getFieldValue: k => k === 'description' ? (liveDesc ?? html) : undefined,
            nodeArray: name => ({state: {value: name === 'spec_detail'
              ? [{is_default: false, name: '款式', spec_values: [{id: 'v1', name: '配置1', img_url: ''}]}]
              : skus}})
          }
        };
        el.__reactFiber$test = {memoizedState: {memoizedState: [null, [null, editor]], next: null}, return: null};
      }, {productId, html, liveDesc, skus});
    }
    const runForm = () => page.evaluate(`(\n${skuSwitch}\n)((${formScript})("3858180473964593258","英特尔官方旗舰店"))`);

    // 1) 正常同域转码归一 + 全量预加载验证通过 + progress(-999) 仅返回未加载下标 [2,3]
    await mount();
    assert.deepEqual(await page.evaluate(`((detailScrollIndex)=>(\n${progressScript}\n))(-999)`), [2, 3]);
    let res = await runForm();
    for (let i = 0; i < 20 && res.ready && res.preload.loaded < res.preload.total; i++) {
      await new Promise(r => setTimeout(r, 30));
      res = await runForm();
    }
    assert.equal(res.ready, true);
    assert.deepEqual(res.preload, {total: 4, loaded: 4, failed: 0});
    assert.equal(res.data.detailSource, '表单直读');
    assert.equal(res.data.detail.length, 4);
    assert.equal(res.data.skus[0].skuId, '1000000001');
    // 空图不能证明开关状态。整链唯一的显式开关可确认，冲突或无关控件必须回到待核。
    assert.deepEqual(res.data.skus[0].images, []);
    assert.equal(res.data.skuImagesEnabled, undefined);
    await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<input type="checkbox" aria-label="SKU 图">'));
    assert.equal((await runForm()).data.skuImagesEnabled, undefined);
    await page.evaluate(()=>document.querySelector('section').insertAdjacentHTML('afterbegin','<label><input type="checkbox">启用规格图</label>'));
    assert.equal((await runForm()).data.skuImagesEnabled, false);
    await page.evaluate(()=>document.querySelector('section input[type=checkbox]').checked=true);
    assert.equal((await runForm()).data.skuImagesEnabled, true);
    await page.evaluate(()=>document.querySelector('section').insertAdjacentHTML('afterbegin','<button role="switch" aria-checked="false">SKU图</button>'));
    assert.equal((await runForm()).data.skuImagesEnabled, undefined);

    // 2) 各种异常/复杂/不匹配边界必须回退或阻断
    await mount({shop: '乔思伯官方旗舰店'});
    assert.equal((await runForm()).wrongShop, true);
    await mount({productId: '9999999999999999999'});
    assert.equal((await runForm()).fallback, 'product-mismatch');
    await mount({liveDesc: '<img src="https://p3-aio.ecombdimg.com/obj/ecom-shop-material/changed.jpg">'});
    assert.equal((await runForm()).fallback, 'unsaved-draft');
    await mount({advanced: true});
    assert.equal((await runForm()).fallback, 'advanced-decoration');
    await mount({multi: true});
    assert.equal((await runForm()).fallback, 'multi-view');
    await mount({domCount: 3});
    assert.equal((await runForm()).fallback, 'count-mismatch');
    await mount({domUrls: ['https://p3-aio.ecombdimg.com/ecom-shop-material/OTHER.jpg', ...makeDomUrls(4).slice(1)]});
    assert.equal((await runForm()).fallback, 'dom-url-mismatch');
    await mount({descHtml: '<img src="https://evil.example.com/a.jpg">'});
    assert.equal((await runForm()).fallback, 'invalid-img');
    await mount({descHtml: '<table><tr><td><img src="https://p3-aio.ecombdimg.com/obj/ecom-shop-material/hash_1.jpg"></td></tr></table>'});
    assert.equal((await runForm()).fallback, 'complex-decoration');
    await mount({skus: []});
    assert.equal((await runForm()).fallback, 'no-skus');

    // 3) 表单图片实际不可加载时必须回退
    failUrls.add('https://p3-aio.ecombdimg.com/obj/ecom-shop-material/hash_4.jpg');
    await mount();
    res = await runForm();
    for (let i = 0; i < 20 && !res.fallback; i++) {
      await new Promise(r => setTimeout(r, 30));
      res = await runForm();
    }
    assert.equal(res.fallback, 'image-load-failed');
  } finally {
    await browser.close();
  }
});
