import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const USERSCRIPT_PATH = process.env.DETAIL_USER_SCRIPT || 'D:\\orca\\抖店运营自动化\\numbfish\\详情图定位\\抖店详情图定位.user.js';

test('外置油猴脚本 v0.3.x 元数据、语法与双向账号/版本握手协议离线验证', async t => {
  if (!fs.existsSync(USERSCRIPT_PATH)) {
    t.skip('本机未放置外置油猴脚本，跳过');
    return;
  }
  const source = fs.readFileSync(USERSCRIPT_PATH, 'utf8');
  assert.match(source, /@version\s+0\.3\.\d+/);
  assert.match(source, /@connect\s+127\.0\.0\.1/);
  assert.match(source, /url\('handshake'\)/);
  assert.match(source, /url\('ingest'\)/);
  assert.match(source, /confirmedAccountUid/);
  assert.match(source, /confirmedWorkbenchVersion/);
  // 语法解析校验
  new vm.Script(source, { filename: '抖店详情图定位.user.js' });

  // 启动真实 127.0.0.1 模拟桥接服务，校验脚本内握手+确认+入站协议契约
  const token = '0123456789abcdef0123456789abcdef';
  let handshakeMode = 'ok';
  const receivedEnvelopes = [];
  const server = http.createServer((req, res) => {
    const sendJson = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === 'GET' && req.url === `/bridge/handshake/${token}`) {
      if (handshakeMode === 'old-wb') {
        return sendJson(200, {
          ok: true, protocolVersion: 2,
          workbench: { appName: 'DIY 配置工作台', appVersion: '0.2.83', mode: 'formal-local-beta' },
          account: { uid: 'op-1', displayName: '测试运营', role: 'operations', activeShopId: 'intel', activeShopName: '英特尔官方旗舰店', writableShops: ['intel'] },
          acceptedSchemas: ['doudian.detail-map.v1'],
          minScriptVersions: { 'doudian.detail-map': '0.3.0' }
        });
      }
      if (handshakeMode === 'wrong-shop') {
        return sendJson(200, {
          ok: true, protocolVersion: 2,
          workbench: { appName: 'DIY 配置工作台', appVersion: '0.2.90', mode: 'formal-local-beta' },
          account: { uid: 'op-1', displayName: '测试运营', role: 'operations', activeShopId: 'gigabyte', activeShopName: '技嘉旗舰店', writableShops: ['gigabyte'] },
          acceptedSchemas: ['doudian.detail-map.v1'],
          minScriptVersions: { 'doudian.detail-map': '0.3.0' }
        });
      }
      return sendJson(200, {
        ok: true, protocolVersion: 2,
        workbench: { appName: 'DIY 配置工作台', appVersion: '0.2.90', mode: 'formal-local-beta', deploymentId: 'intel-production-r8151' },
        account: { uid: 'op-1', displayName: '测试运营', role: 'operations', activeShopId: 'intel', activeShopName: '英特尔官方旗舰店', writableShops: ['intel'] },
        acceptedSchemas: ['doudian.detail-map.v1'],
        minScriptVersions: { 'doudian.detail-map': '0.3.0' }
      });
    }
    if (req.method === 'POST' && req.url === `/bridge/ingest/${token}`) {
      let raw = '';
      req.on('data', chunk => raw += chunk);
      req.on('end', () => {
        const body = JSON.parse(raw);
        receivedEnvelopes.push(body);
        return sendJson(200, {
          status:'saved',storage:'nas',productId:body.payload.productId,shopName:body.payload.shop,imageCount:1,matchedProductName:'样本',configCount:1,accountDisplayName:'测试运营',
          ok: true,
          receivedAt: new Date().toISOString(),
          workbenchVersion: '0.2.90',
          account: { uid: 'op-1', displayName: '测试运营', role: 'operations', activeShopId: 'intel', activeShopName: '英特尔官方旗舰店' },
          script: { id: body.scriptId, name: body.scriptName, version: body.scriptVersion }
        });
      });
      return;
    }
    sendJson(403, { ok: false, error: 'FORBIDDEN' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  // 构造最小执行环境直接运行脚本的 send 逻辑：抽取 compareSemver 与 GM_xmlhttpRequest 闭环
  const runFlow = async ({ confirmAccept }) => {
    const messages = [];
    const confirmTexts = [];
    const gmRequest = opts => {
      const u = new URL(opts.url);
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: opts.method, headers: opts.headers || {} }, res => {
        let text = '';
        res.on('data', d => text += d);
        res.on('end', () => opts.onload?.({ status: res.statusCode, responseText: text }));
      });
      req.on('error', () => opts.onerror?.());
      if (opts.data) req.write(opts.data);
      req.end();
    };
    const sendStart = source.indexOf('const parseJsonSafe =');
    const sendEnd = source.indexOf("$('export').onclick");
    assert.ok(sendStart > 0 && sendEnd > sendStart);
    const snippet = source.slice(sendStart, sendEnd);
    const compareStart = source.indexOf('const compareSemver =');
    const compareEnd = source.indexOf('const all =');
    const compareSnippet = source.slice(compareStart, compareEnd);

    const buttons = { send: {},bound:{},'change-pair':{} };
    const payload = {
      schema: 'doudian.detail-map.v1',
      shop: '英特尔官方旗舰店',
      productId: '3834829632184647903',
      spu: '3834829632184647903',
      detail: [{ position: 1, url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/a.png' }],
      skus: [{ skuId: '1001', names: ['配置1'], images: ['https://p3-aio.ecombdimg.com/ecom-shop-material/s.png'] }]
    };
    const ctx = {
      SCRIPT_ID: 'doudian.detail-map',
      SCRIPT_NAME: '抖店详情图定位',
      SCRIPT_VERSION: '0.3.1',
      MIN_WORKBENCH_VERSION: '0.2.90',
      BRIDGE_PROTOCOL_VERSION: 2,
      GM_xmlhttpRequest: gmRequest,
      $: id => buttons[id],
      checked: fn => fn,
      GM_setValue:()=>{},GM_getValue:()=>null,json:JSON.stringify,snapshot:()=>payload,
      prompt: () => `${port}:${token}`,
      confirm: text => { confirmTexts.push(text); return confirmAccept; },
      say: msg => messages.push(msg)
    };
    vm.runInNewContext(`${compareSnippet}\n${snippet}`, ctx);
    await buttons.send.onclick();
    await new Promise(r => setTimeout(r, 120));
    return { messages, confirmTexts };
  };

  // 场景 1：工作台版本过低 -> 拒绝且不弹确认、不发 ingest
  handshakeMode = 'old-wb';
  const oldWb = await runFlow({ confirmAccept: true });
  assert.equal(oldWb.confirmTexts.length, 0);
  assert.match(oldWb.messages.at(-1), /工作台版本过低/);
  assert.equal(receivedEnvelopes.length, 0);

  // 场景 2：店铺不匹配 -> 拒绝且不发 ingest
  handshakeMode = 'wrong-shop';
  const wrongShop = await runFlow({ confirmAccept: true });
  assert.equal(wrongShop.confirmTexts.length, 0);
  assert.match(wrongShop.messages.at(-1), /无目标店铺写权限/);
  assert.equal(receivedEnvelopes.length, 0);

  // 场景 3：握手通过但用户取消确认 -> 不发 ingest
  handshakeMode = 'ok';
  const cancelled = await runFlow({ confirmAccept: false });
  assert.equal(cancelled.confirmTexts.length, 1);
  assert.match(cancelled.confirmTexts[0], /v0\.2\.90/);
  assert.match(cancelled.confirmTexts[0], /测试运营/);
  assert.match(cancelled.confirmTexts[0], /op-1/);
  assert.match(cancelled.confirmTexts[0], /抖店详情图定位 v0\.3\.1/);
  assert.equal(receivedEnvelopes.length, 0);

  // 场景 4：握手通过且用户确认 -> 发送 v2 信封并收到核验回执
  const accepted = await runFlow({ confirmAccept: true });
  assert.equal(receivedEnvelopes.length, 1);
  assert.equal(receivedEnvelopes[0].protocolVersion, 2);
  assert.equal(receivedEnvelopes[0].scriptVersion, '0.3.1');
  assert.equal(receivedEnvelopes[0].confirmedAccountUid, 'op-1');
  assert.equal(receivedEnvelopes[0].confirmedWorkbenchVersion, '0.2.90');
  assert.match(accepted.messages.at(-1), source.includes('工作台正式保存成功')?/工作台正式保存成功/:/已保存.*v0\.2\.90/);
});

test('正式工作台测试版 UI：无黄色隔离标签、标注「测试版」、一级「脚本持久配对码」与核验横幅展示', async t => {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());

  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.origin !== 'https://fixture.invalid') return route.abort();
    if (u.pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: '<header class="topbar"><span class="brand">DIY 配置工作台</span></header><div class="product-heading"><button id="edit-product"></button></div><section id="workspace-tools"><div class="tool-group"><h3>批量维护</h3><div class="nav"><button id="global-batch-open">批量修改配件</button></div></div></section>'
      });
    }
    if (/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)) {
      return route.fulfill({ path: fileURLToPath(new URL('../public' + u.pathname, import.meta.url)) });
    }
    return route.abort();
  });

  await page.goto('https://fixture.invalid/');
  const result = await page.evaluate(async () => {
    window.detailLabThumbUrl = raw => 'http://detail-lab-img.localhost/thumb?url=' + encodeURIComponent(raw);
    const { install } = await import('/workbench/detail-map-ui.js');
    const shop = { id: 'intel', name: '英特尔官方旗舰店' };
    const rows = [
      { id: 'c1', productId: 'wb-1', shopId: 'intel', product: 'O11M黑', skuId: '10001', spu: '3834829632184647903', version: '进阶版', name: '配置1' }
    ];

    const samplePayload = {
      schema: 'doudian.detail-map.v1',
      shop: '英特尔官方旗舰店',
      productId: '3834829632184647903',
      spu: '3834829632184647903',
      detected: { shop: '英特尔官方旗舰店', productId: '3834829632184647903', spu: '3834829632184647903' },
      specs: [{ name: '配置', values: ['配置1'] }],
      skus: [{ skuId: '10001', names: ['配置1'], images: ['https://p3-aio.ecombdimg.com/ecom-shop-material/s1.png'] }],
      shared: [],
      detailSource: 'DOM',
      start: 1,
      counts: [1, 0],
      manual: false,
      detail: [{ position: 1, url: 'https://p3-aio.ecombdimg.com/ecom-shop-material/d1.png', role: 'v1', number: 1 }],
      warnings: [],
      confirmedAt: '2026-12-22T12:00:00.000Z'
    };
    install({
      product: () => 'wb-1',
      account: () => 'op-1',
      shop: () => shop,
      readIndex: async () => ({ summaries: rows }),
      allowed: () => true,
      toast: () => {},
      invoke: async req => {
        if (req.action === 'runtime-info') {
          return { mode: 'formal-local-beta', storage: 'local', acceptance: false, appVersion: '0.2.90' };
        }
        if (req.action === 'relations') return [];
        if (req.action === 'read' || req.action === 'read-preset') return null;
        if (req.action === 'probe-login') return { logged: true, hasProfile: true, shop: shop.name };
        if(req.action==='bridge-info')return {code:'本机模拟',displayName:'测试运营',version:'0.2.90'};
        if(req.action==='bridge-pending')return [{uid:'op-1',shop:shop.id,id:'wb-1',payload:samplePayload,reason:'需核对图序'}];
        if (req.action === 'cancel') return null;
        return null;
      }
    });
    await new Promise(r => setTimeout(r, 80));
    const topbarText = document.querySelector('.topbar').textContent;
    const entryTag = document.querySelector('#doudian-detail-map-open .dd-entry-tag').textContent;
    const sidebarTag = document.querySelector('#doudian-detail-replace-sidebar-open .dd-entry-tag').textContent;
    document.querySelector('#doudian-detail-map-open').click();
    await new Promise(r => setTimeout(r, 120));
    const sr = [...document.querySelectorAll('div')].find(d => d.shadowRoot).shadowRoot;
    const modePill = sr.getElementById('dd-mode-pill').textContent;
    const savedCardTitle = sr.getElementById('dd-saved-card-title').textContent;
    const pairBtn = sr.getElementById('btn-pair');
    const pairBtnText = pairBtn.textContent;
    const pairInTopMore = pairBtn.parentElement === sr.querySelector('#dd-more > div');
    pairBtn.click();
    await new Promise(r => setTimeout(r, 480));
    const alertAfterBridge = sr.getElementById('bridge-state').textContent;
    // 按真实主题计算文字和背景的对比度。
    const luminance=color=>color.match(/\d+/g).slice(0,3).map(v=>Number(v)/255)
      .map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    const ratios=[];
    for(const theme of ['light','dark']){
      sr.host.dataset.workbenchTheme=theme;
      await new Promise(r=>setTimeout(r,250));
      for(const id of ['bridge-state','bridge-code','bridge-copy','bridge-close','bridge-reset']){
        const css=getComputedStyle(sr.getElementById(id));
        const a=luminance(css.color),b=luminance(css.backgroundColor);
        ratios.push((Math.max(a,b)+.05)/(Math.min(a,b)+.05));
      }
    }
    sr.getElementById('bridge-close').click();
    sr.getElementById('bridge-load').click();
    await new Promise(r=>setTimeout(r,150));
    const footMsg = sr.getElementById('dd-foot-msg').textContent;
    const thumbImgSrc = sr.querySelector('#dd-grid img')?.getAttribute('src') || '';
    return { ratios,topbarText, entryTag, sidebarTag, modePill, savedCardTitle, pairBtnText, pairInTopMore, alertAfterBridge, footMsg, thumbImgSrc };
  });

  assert.ok(Math.min(...result.ratios)>=4.5);
  t.diagnostic('配对控件最小对比度 '+Math.min(...result.ratios).toFixed(2));
  assert.doesNotMatch(result.topbarText, /隔离测试版/, '正式工作台不得显示顶栏黄色「隔离测试版」');
  assert.equal(result.entryTag, '测试版');
  assert.equal(result.sidebarTag, '测试版');
  assert.equal(result.modePill, '测试版');
  assert.equal(result.savedCardTitle, '本机已存定位');
  assert.equal(result.pairBtnText, '脚本持久配对码');
  assert.equal(result.pairInTopMore, true, '「脚本持久配对码」必须在一级「更多」菜单中');
  assert.match(result.alertAfterBridge,/本机监听中.*测试运营.*0\.2\.90/);
  assert.equal(
    result.thumbImgSrc,
    'http://detail-lab-img.localhost/thumb?url=' + encodeURIComponent('https://p3-aio.ecombdimg.com/ecom-shop-material/d1.png'),
    '正式工作台缩略图必须走受限原生 detail-lab-img 协议代理'
  );
});

// 同店精确匹配和旧记录保护：以链接商品 ID 为准，上市时间差异或空值仅提示不拦截，链接/图序/数量差异仍严格拦截。
test('持久配对仅接受无冲突的已核验商品',async()=>{
 const {bridgeDecision,plan}=await import('../public/workbench/detail-map-model.js');
 const shop='英特尔官方旗舰店',shopId='intel',productId='3851140657267737075',spu='3851140657267737075';
 const row={shopId,productId:'internal',product:'A冲榜新',spu,skuId:'123',id:'cfg',name:'配置',version:'标准版',productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${productId}`};
 const counts=[1,0],detail=plan([{url:'https://img.test/one'},{url:'https://img.test/two'}],1,counts);
 const payload={shop,productId,spu,schema:'doudian.detail-map.v1',detected:{shop,productId,spu},skus:[{skuId:'123',images:[],names:[]}],specs:[],shared:[],warnings:[],start:1,detail,counts};
 const run=(changes={},records={},rows=[row])=>bridgeDecision({shopId,payload:{...payload,...changes},records},rows);
 const first=run();assert.equal(first.status,'saved');
 assert.equal(run({},{internal:first.map}).status,'saved');
 // 页面上市时间为旧值或空值时，只要链接商品 ID 与工作台 SPU 一致，照常自动保存且仅写入温和提示。
 for(const oldListing of ['3842052044802359563','']){
  const res=run({spu:oldListing,detected:{shop,productId,spu:oldListing}});
  assert.equal(res.status,'saved',res.reason);
  assert.equal(res.map.spu,spu);
  assert.equal(res.map.detected.spu,oldListing);
  assert.deepEqual(res.map.differences,[]);
  assert.ok(res.map.warnings.some(w=>w.includes('上市时间')));
  assert.equal(run({spu:oldListing,detected:{shop,productId,spu:oldListing}},{internal:{...first.map,spu:'3842052044802359563'}}).status,'saved');
 }
 assert.equal(run({}, {},[{...row,shopId:'jonsbo'}]).status,'unmatched');
 assert.equal(run({}, {},[row,{...row,productId:'another'}]).status,'pending_review');
 assert.equal(run({}, {other:{productId}}).status,'pending_review');
 for(const patch of [{pending:true},{start:0},{counts:[2,0]},{productId:''},{spu:'x'},{detail:plan([...detail].reverse(),1,counts)}])
  assert.equal(run(patch,{internal:first.map}).status,'pending_review');
});
