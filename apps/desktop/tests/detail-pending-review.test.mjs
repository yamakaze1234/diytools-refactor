// 样式 A（顶部「脚本待核对」醒目页签 + 左侧栏实时红点）单测与 Playwright 实机双主题回归。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {bridgeLookup,applyManualBindings,bridgeDecision,createPendingReviewStore,plan,products} from '../public/workbench/detail-map-model.js';
import {buildFrozenLinkPlan} from '../public/workbench/detail-replace-model.js';

const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};
const SHOP_GIGA={id:'gigabyte',name:'技嘉旗舰店'};

function makeDetailImages(count,seed='img'){
 return Array.from({length:count},(_,i)=>({
  position:i+1,
  url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${seed}-${i+1}.png`
 }));
}

function makePayload({shop=SHOP_INTEL.name,productId,spu,totalImages=24,start=5,counts=[4,0],skuIds=['10001','10002','10003','10004']}){
 const rawDetail=makeDetailImages(totalImages,`p-${productId.slice(-4)}`);
 const planned=start>0&&counts[0]>0?plan(rawDetail,start,counts):rawDetail.map(r=>({...r,role:'original',number:null}));
 return {
  schema:'doudian.detail-map.v1',
  shop,
  productId,
  spu,
  detected:{shop,productId,spu},
  specs:[{name:'配置',values:skuIds.map((_,i)=>'配置'+(i+1))}],
  skus:skuIds.map((skuId,i)=>({skuId,names:['配置'+(i+1)],images:[rawDetail[0].url]})),
  shared:[],
  detailSource:'DOM',
  start,
  counts,
  manual:false,
  detail:planned,
  warnings:[]
 };
}

test('createPendingReviewStore：账号+店铺严格隔离、去重、忽略不复活、保存后自动切下一条',()=>{
 const store=createPendingReviewStore();
 const p1=makePayload({productId:'3847091342731771957',spu:'3847091342731771957',totalImages:43,start:9,counts:[14,5]});
 const p2=makePayload({productId:'3835579511915806861',spu:'3835579511915806861',totalImages:38,start:7,counts:[11,5]});
 const p3=makePayload({productId:'3859112233445566778',spu:'',totalImages:34,start:4,counts:[10,5]});

 // 写入账号 op-1 的 intel 店铺 3 条（2 条待核对 + 1 条未匹配）
 store.recordResult('op-1',{
  status:'pending_review',
  reason:'脚本传入 14+5=19 套配置图（第 9 张起，共 43 张），工作台当前 20 套（含 1 套未跳过升级包）',
  matchedProductName:'新24期X400CG白',
  shopName:SHOP_INTEL.name,
  imageCount:43,configCount:20,workbenchVersion:'0.2.90',accountDisplayName:'运营甲',
  local:{shopId:'intel',id:'wb-1',payload:p1}
 },new Date(2026,11,23,12,48));
 store.recordResult('op-1',{
  status:'pending_review',
  reason:'该商品已有旧定位，首图位置由 #6 变为 #7',
  matchedProductName:'X400CG竖装',
  shopName:SHOP_INTEL.name,
  imageCount:38,configCount:16,workbenchVersion:'0.2.90',accountDisplayName:'运营甲',
  local:{shopId:'intel',id:'wb-2',payload:p2}
 },new Date(2026,11,23,12,49));
 store.recordResult('op-1',{
  status:'unmatched',
  reason:'工作台未找到该抖店 ID，可手动指定对应商品',
  shopName:SHOP_INTEL.name,
  imageCount:34,workbenchVersion:'0.2.90',accountDisplayName:'运营甲',
  local:{shopId:'intel',id:null,payload:p3}
 },new Date(2026,11,23,12,50));

 assert.equal(store.count('op-1','intel'),3);
 assert.equal(store.count('op-1','gigabyte'),0,'切店不得串显示');
 assert.equal(store.count('op-2','intel'),0,'切账号不得串显示');
 assert.deepEqual(store.list('op-1','intel').map(x=>[x.status,x.imageCount,x.setCount,x.receivedTimeText]),[
  ['pending_review',43,19,'12:48'],
  ['pending_review',38,16,'12:49'],
  ['unmatched',34,15,'12:50']
 ]);

 // 重复回传同商品原地更新，不重复追加
 store.recordResult('op-1',{
  status:'pending_review',
  reason:'新原因：首图位置由 #6 变为 #8',
  matchedProductName:'X400CG竖装',
  shopName:SHOP_INTEL.name,
  local:{shopId:'intel',id:'wb-2',payload:p2}
 });
 assert.equal(store.count('op-1','intel'),3);
 assert.equal(store.get('op-1','intel',p2.productId).reason,'新原因：首图位置由 #6 变为 #8');

 // 忽略中间一条：仅删除该条，自动给下一条 key，且不被旧桥接同步复活
 const dismissed=store.dismiss('op-1','intel',p2.productId);
 assert.equal(dismissed.removed,true);
 assert.equal(dismissed.nextKey,p3.productId);
 assert.equal(dismissed.remaining,2);
 const resurr=store.upsertLegacyPending('op-1','intel',{id:'wb-2',payload:p2,reason:'旧理由'});
 assert.equal(resurr.added,false);
 assert.equal(resurr.dismissed,true);

 // 保存回读成功后移除第一条，自动切到未匹配项
 const resolved=store.resolveSaved('op-1','intel',{key:p1.productId,productId:p1.productId,workbenchProductId:'wb-1'});
 assert.equal(resolved.removed,true);
 assert.equal(resolved.nextKey,p3.productId);
 assert.equal(resolved.remaining,1);

 // 无冲突自动保存计数递增
 store.recordResult('op-1',{status:'saved',matchedProductName:'自动保存商品',local:{shopId:'intel',id:'wb-ok',payload:{productId:'999'}}});
 assert.equal(store.autoSavedCount('op-1','intel'),1);
 assert.equal(store.autoSavedCount('op-2','intel'),0);
});

test('方案 1 · bridgeDecision：首次单版 16+0 命中双版自动保存、自动跳过无 SKU 升级包、严格保护旧定位与消灭笼统兜底文案',()=>{
 const spu='3833562956193464799';
 const skuIds16=Array.from({length:16},(_,i)=>String(200000000001+i));
 const rowsTwoVer=skuIds16.map((skuId,i)=>({
  id:'cfg-'+(i+1),productId:'wb-217',shopId:'intel',product:'217木纹白'+spu,
  skuId,spu,version:i<10?'进阶版':'尊享版',name:'配置'+(i+1),shortName:'配置'+(i+1),nasVersion:1
 }));
 const payload16Single=makePayload({
  productId:spu,spu,totalImages:36,start:9,counts:[16,0],skuIds:skuIds16
 });

 // 1. 首次新增：工作台双版 10+6=16，脚本选单版 16+0（#9–#24）-> 自动保存且原样保留 counts=[16,0] 与槽位
 const firstSingle=bridgeDecision({shopId:'intel',payload:payload16Single,records:{}},rowsTwoVer);
 assert.equal(firstSingle.status,'saved','首次新增单版 16+0 命中工作台双版应直接自动保存');
 assert.deepEqual(firstSingle.map.counts,[16,0]);
 assert.equal(firstSingle.map.start,9);
 assert.deepEqual(firstSingle.map.skippedConfigIds,[]);
 assert.equal(firstSingle.map.detail.filter(s=>s.number!==null).length,16);
 assert.equal(firstSingle.map.detail[8].number,1);
 assert.equal(firstSingle.map.detail[23].number,16);

 // 兼容检查：自动保存的单版 16+0 记录喂给 detail-replace-model 换图规划，16 套全部精准映射无阻塞
 const prod217=products(rowsTwoVer,SHOP_INTEL)[0];
 const frozen16=buildFrozenLinkPlan({
  product:prod217,fullConfigs:rowsTwoVer,savedRecord:firstSingle.map,
  candidate:{shopId:'intel',workbenchProductId:'wb-217',allConfigs:true,configIds:[]},
  wantDetail:true,wantSku:true
 });
 assert.deepEqual(frozen16.blockedReasons,[]);
 assert.equal(frozen16.targets.length,16);
 assert.deepEqual(frozen16.targets.map(it=>it.position),Array.from({length:16},(_,i)=>9+i));

 // 2. 首次新增带 1 套无 SKU 颜值升级包（工作台 17 套 vs 抖店 16 套）-> 自动跳过升级包并自动保存
 const rowsWithUpgrade=[
  ...rowsTwoVer,
  {id:'cfg-up',productId:'wb-217',shopId:'intel',product:'217木纹白'+spu,skuId:'',spu,version:'尊享版',name:'颜值升级包',shortName:'升级包',nasVersion:1}
 ];
 const firstAutoSkip=bridgeDecision({shopId:'intel',payload:payload16Single,records:{}},rowsWithUpgrade);
 assert.equal(firstAutoSkip.status,'saved','首次新增带无 SKU 颜值升级包应自动跳过并直接保存');
 assert.deepEqual(firstAutoSkip.map.skippedConfigIds,['cfg-up']);
 assert.deepEqual(firstAutoSkip.map.counts,[16,0]);
 const prodWithUpgrade=products(rowsWithUpgrade,SHOP_INTEL)[0];
 const frozenUpgrade=buildFrozenLinkPlan({
  product:prodWithUpgrade,fullConfigs:rowsWithUpgrade,savedRecord:firstAutoSkip.map,
  candidate:{shopId:'intel',workbenchProductId:'wb-217',allConfigs:true,configIds:[]},
  wantDetail:true,wantSku:true
 });
 assert.deepEqual(frozenUpgrade.blockedReasons,[]);
 assert.equal(frozenUpgrade.targets.length,16);
 assert.deepEqual(frozenUpgrade.skippedItems.map(s=>s.configId),['cfg-up']);

 // 2b. 自动跳过升级包后总套数仍不等（工作台 17 跳 1 剩 16，脚本传 15 套）-> 继续拦待核对并给明晰原因
 const payload15=makePayload({productId:spu,spu,totalImages:36,start:9,counts:[15,0],skuIds:skuIds16.slice(0,15)});
 const stillMismatch=bridgeDecision({shopId:'intel',payload:payload15,records:{}},rowsWithUpgrade);
 assert.equal(stillMismatch.status,'pending_review');
 assert.match(stillMismatch.reason,/15 套配置图.*工作台当前 17 套.*自动跳过 1 套无 SKU 升级包后为 16 套/);

 // 3. 已有旧定位保护：分版变化（10+6 -> 16+0）、首图变化、图序变化、手工绑定、跳过集合变化均严格拦截且给具体原因
 const payload10_6=makePayload({productId:spu,spu,totalImages:36,start:9,counts:[10,6],skuIds:skuIds16});
 const savedDouble=bridgeDecision({shopId:'intel',payload:payload10_6,records:{}},rowsTwoVer);
 assert.equal(savedDouble.status,'saved');

 const verChanged=bridgeDecision({shopId:'intel',payload:payload16Single,records:{'wb-217':savedDouble.map}},rowsTwoVer);
 assert.equal(verChanged.status,'pending_review');
 assert.match(verChanged.reason,/已有旧定位.*新传版本张数（16\+0）与原定位（10\+6）不一致/);

 const shifted=bridgeDecision({
  shopId:'intel',
  payload:makePayload({productId:spu,spu,totalImages:36,start:10,counts:[10,6],skuIds:skuIds16}),
  records:{'wb-217':savedDouble.map}
 },rowsTwoVer);
 assert.equal(shifted.status,'pending_review');
 assert.match(shifted.reason,/已有旧定位.*首图位置由 #9 变为 #10/);

 const reorderedDetail=makePayload({productId:spu,spu,totalImages:36,start:9,counts:[10,6],skuIds:skuIds16});
 reorderedDetail.detail=[...reorderedDetail.detail].map((slot,i)=>i===0?{...slot,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/new-head.png'}:slot);
 const imgChanged=bridgeDecision({shopId:'intel',payload:reorderedDetail,records:{'wb-217':savedDouble.map}},rowsTwoVer);
 assert.equal(imgChanged.status,'pending_review');
 assert.match(imgChanged.reason,/已有旧定位.*素材变化第.*张/);

 const savedWithManual={...savedDouble.map,manualBindings:[{position:1,mode:'protect'}]};
 const manualChanged=bridgeDecision({shopId:'intel',payload:payload10_6,records:{'wb-217':savedWithManual}},rowsTwoVer);
 assert.equal(manualChanged.status,'pending_review');
 assert.match(manualChanged.reason,/已有旧定位包含手工绑定/);

 // 已有旧定位原跳过集合为 []（例如历史无跳过），本次触发自动跳过升级包 -> 不得静默改写旧跳过集合
 const skipChanged=bridgeDecision({
  shopId:'intel',payload:payload16Single,records:{'wb-217':{...firstAutoSkip.map,skippedConfigIds:[]}}
 },rowsWithUpgrade);
 assert.equal(skipChanged.status,'pending_review');
 assert.match(skipChanged.reason,/已有旧定位包含跳过配置变更/);

 // 4. manual: true / simulated: true / 未匹配 -> 严格拦截且具体大白话原因
 const manualRes=bridgeDecision({shopId:'intel',payload:{...payload16Single,manual:true},records:{}},rowsTwoVer);
 assert.equal(manualRes.status,'pending_review');
 assert.match(manualRes.reason,/人工校正或补录图片链接/);

 const simRes=bridgeDecision({shopId:'intel',payload:{...payload16Single,simulated:true},records:{}},rowsTwoVer);
 assert.equal(simRes.status,'pending_review');
 assert.match(simRes.reason,/模拟测试数据/);

 const unmatchedRes=bridgeDecision({shopId:'intel',payload:{...payload16Single,productId:'3859112233445566778',spu:''},records:{}},rowsTwoVer);
 assert.equal(unmatchedRes.status,'unmatched');
 assert.match(unmatchedRes.reason,/工作台未找到该抖店 ID/);

 // 禁止任何笼统兜底文案与英文开发黑话
 for(const r of [stillMismatch,verChanged,shifted,imgChanged,manualChanged,skipChanged,manualRes,simRes,unmatchedRes]){
  assert.doesNotMatch(r.reason,/图序、配置或商品身份存在差异/);
  assert.doesNotMatch(r.reason,/HTTP|JSON|payload|schema|loopback|SPU mismatch/i);
 }
});

test('纯正式构建隔离：共用 reui-layout.css 不含详情图待核对红点规则',()=>{
 const cssPath=fileURLToPath(new URL('../public/workbench/reui-layout.css',import.meta.url));
 const css=fs.readFileSync(cssPath,'utf8');
 assert.doesNotMatch(css,/rail-detail-pending|detail-lab-pending/i,'共用正式 CSS 不得残留详情图红点规则');
});

// 复用部署同款定位界面与隔离原生调用，不加载真实账号或商品。
async function pendingPage(t){
 const browser=await chromium.launch({headless:true,channel:'msedge'});
 t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:880}});
 t.after(()=>page.close());

 await page.route('**/*',route=>{
  const u=new URL(route.request().url());
  if(u.origin!=='https://fixture.invalid')return route.abort();
  if(u.pathname==='/'){
   return route.fulfill({
    contentType:'text/html',
    body:`<!doctype html><html lang="zh-CN" data-workbench-theme="light"><head><meta charset="utf-8"><style>
     *{box-sizing:border-box}
     body{margin:0;font:13px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;background:#F4F4F2;color:#161616;display:grid;grid-template-columns:224px 1fr;min-height:100vh}
     html[data-workbench-theme="dark"] body{background:#161616;color:#EDEDED}
     .mock-sidebar{background:#1F1F1F;color:#EDEDED;padding:16px 12px;border-right:1px solid #353535;display:flex;flex-direction:column;gap:10px}
     .mock-sidebar h3{margin:0 0 6px;font-size:12px;color:#A3A3A3}
     #workspace-tools .nav{display:flex;flex-direction:column;gap:8px}
     #workspace-tools .nav button{width:100%;padding:9px 10px;border:1px solid #3A3A3A;background:#2A2A2A;color:#F5F5F5;text-align:left;cursor:pointer;font-size:12.5px}
     .mock-main{padding:16px}
    </style></head><body>
     <aside class="mock-sidebar">
      <h3>工作台左侧栏</h3>
      <section id="workspace-tools"><div class="nav"><button id="global-batch-open">批量修改配件 / 导图</button></div></section>
     </aside>
     <main class="mock-main">
      <header class="topbar"><span class="brand">DIY 配置工作台</span></header>
      <div class="product-heading"><strong id="heading-title">英特尔官方旗舰店</strong><button id="edit-product">编辑链接</button></div>
     </main>
    </body></html>`
   });
  }
  if(/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
   return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
  }
  return route.abort();
 });

 await page.goto('https://fixture.invalid/');

 // 注入测试夹具与事件发射器（构造贴近例图的 3 条待核对记录与 1 家独立分店）
 await page.evaluate(async()=>{
  const makeThumbSvg=(label,accent='#1966FF')=>'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(
   `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 160 120"><rect width="160" height="120" rx="8" fill="#EEF4FF"/><rect x="14" y="14" width="132" height="16" rx="4" fill="${accent}" opacity="0.18"/><rect x="14" y="40" width="96" height="10" rx="3" fill="${accent}" opacity="0.32"/><rect x="14" y="58" width="120" height="44" rx="6" fill="#FFFFFF" stroke="${accent}" stroke-opacity="0.28"/><text x="80" y="85" text-anchor="middle" font-family="Segoe UI,sans-serif" font-size="13" font-weight="700" fill="#1E3A5F">${label}</text></svg>`
  );
  window.detailLabThumbUrl=raw=>{
   const m=/(\d+)\.png$/.exec(raw);
   return makeThumbSvg('详情图 #'+(m?m[1]:'1'));
  };

  let bridgeReqHandler=null,bridgeResHandler=null;
  window.detailLabBridgeEvents=async(onReq,onRes)=>{bridgeReqHandler=onReq;bridgeResHandler=onRes;};

  const {install}=await import('/workbench/detail-map-ui.js');
  const {plan}=await import('/workbench/detail-map-model.js');

  const mkRows=(shopId,wbId,name,spu,v1Count,v2Count,withUpgrade=false)=>{
   const list=[];
   for(let i=0;i<v1Count;i++)list.push({id:`${wbId}-a-${i}`,productId:wbId,shopId,product:name,skuId:`${wbId.replace(/\D/g,'')||'1'}100${String(i+1).padStart(2,'0')}`,spu,version:'一版',name:`配置${i+1}`,shortName:`一版${i+1}`});
   for(let i=0;i<v2Count;i++)list.push({id:`${wbId}-b-${i}`,productId:wbId,shopId,product:name,skuId:`${wbId.replace(/\D/g,'')||'1'}200${String(i+1).padStart(2,'0')}`,spu,version:'二版',name:`配置${v1Count+i+1}`,shortName:`二版${i+1}`});
   if(withUpgrade)list.push({id:`${wbId}-up`,productId:wbId,shopId,product:name,skuId:'',spu,version:'二版',name:'颜值升级包',shortName:'升级包'});
   return list;
  };

  // 双版分块商品 s960无卡黑（10 套「进阶版」+ 10 套「进阶版32G+1T」连续成块，验证零请求补全 shortName、整版跳过与分组交互）
  const s960Cpus=['i5-12490F','i5-14490F','i5-13400F','i5-14600KF','i7-14700KF','U5 230F','U7 265K','R5 7500F','R7 7700','R7 9700X'];
  const s960Rows=[];
  for(let i=0;i<10;i++){
   const cpu=s960Cpus[i];
   s960Rows.push({
    id:`s960-v1-${i}`,productId:'wb-s960',shopId:'intel',product:'s960无卡黑3836915120076881935',
    skuId:`3836100${String(i+1).padStart(2,'0')}`,spu:'3836915120076881935',
    version:'进阶版',name:`配置${i+1}`,shortName:'',workspaceOrder:i,
    parts:[{slot:'CPU',name:cpu,qty:1},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'},{slot:'内存',name:'16G DDR4',qty:1},{slot:'硬盘',name:'500G NVMe',qty:1}]
   });
  }
  for(let i=0;i<10;i++){
   const cpu=s960Cpus[i];
   s960Rows.push({
    id:`s960-v2-${i}`,productId:'wb-s960',shopId:'intel',product:'s960无卡黑3836915120076881935',
    skuId:`3836200${String(i+1).padStart(2,'0')}`,spu:'3836915120076881935',
    version:'进阶版32G+1T',name:`配置${i+1}`,shortName:'',workspaceOrder:10+i,
    parts:[{slot:'CPU',name:cpu,qty:1},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'},{slot:'内存',name:'32G DDR4',qty:1},{slot:'硬盘',name:'1T NVMe',qty:1}]
   });
  }

  const summariesByShop={
   intel:[
    ...mkRows('intel','wb-1','新24期X400CG白','3847091342731771957',14,5,true),
    ...mkRows('intel','wb-2','X400CG竖装','3835579511915806861',11,5,false),
    ...mkRows('intel','wb-3','新24期M300海景房','',10,5,false),
    ...mkRows('intel','wb-4','测试补充款A','3899000011112222333',4,0,false),
    ...mkRows('intel','wb-517','GT502白','9700000000000000517',15,0),
    ...s960Rows
   ],
   gigabyte:[
    ...mkRows('gigabyte','wb-g1','技嘉雕妹主机','4800000011112222333',4,0,false)
   ]
  };

  const mkDetail=(n,seed)=>Array.from({length:n},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${seed}-${i+1}.png`}));
  const oldWb2Detail=plan(mkDetail(38,'p2'),6,[11,5]);
  const oldS960Detail=plan(mkDetail(30,'s960'),4,[10,10]);
  const savedStore=new Map([
   ['intel|wb-2',{
    schema:'doudian.detail-map.v1',shop:'英特尔官方旗舰店',shopId:'intel',workbenchProductId:'wb-2',
    productId:'3835579511915806861',doudianProductId:'3835579511915806861',spu:'3835579511915806861',
    detected:{shop:'英特尔官方旗舰店',productId:'3835579511915806861',spu:'3835579511915806861'},
    specs:[],shared:[],warnings:[],
    skus:summariesByShop.intel.filter(r=>r.productId==='wb-2').map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
    start:6,counts:[11,5],manual:false,detail:oldWb2Detail,confirmedAt:'2026-12-20T08:00:00.000Z'
   }],
   ['intel|wb-s960',{
    schema:'doudian.detail-map.v1',shop:'英特尔官方旗舰店',shopId:'intel',workbenchProductId:'wb-s960',
    productId:'3836915120076881935',doudianProductId:'3836915120076881935',spu:'3836915120076881935',
    detected:{shop:'英特尔官方旗舰店',productId:'3836915120076881935',spu:'3836915120076881935'},
    specs:[],shared:[],warnings:[],
    skus:s960Rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
    start:4,counts:[10,10],manual:false,detail:oldS960Detail,confirmedAt:'2026-12-21T08:00:00.000Z'
   }]
  ]);

  const harness=window.pendingTest={
   shop:{id:'intel',name:'英特尔官方旗舰店'},
   account:'op-1',
   product:'wb-1',
   toasts:[],
   calls:[],
   nextSaveError:null,
   nextReadMismatch:false,
   savedStore,summariesByShop,
   emitResult(res){bridgeResHandler?.(res);},
   realBridgeRequest(req){return bridgeReqHandler(req);},
   switchShop(nextShop){
    harness.shop=nextShop;
    document.getElementById('heading-title').textContent=nextShop.name;
    window.detailMapSyncPendingBadge?.();
   },
   switchAccount(nextAccount){
    harness.account=nextAccount;
    window.detailMapSyncPendingBadge?.();
   },
   sr(){return [...document.querySelectorAll('div')].find(d=>d.shadowRoot).shadowRoot;},
   makeBridgePayload({shop='英特尔官方旗舰店',productId,spu,totalImages,start,counts,wbId,seed}){
    const raw=mkDetail(totalImages,seed);
    const skus=(wbId?summariesByShop[shop==='技嘉旗舰店'?'gigabyte':'intel'].filter(r=>r.productId===wbId&&r.skuId):[])
     .map(r=>({skuId:r.skuId,names:[r.name],images:[]}));
    const det=start>0?plan(raw,start,counts):raw.map(r=>({...r,role:'original',number:null}));
    return {
     schema:'doudian.detail-map.v1',shop,productId,spu,
     detected:{shop,productId,spu},
     specs:[],shared:[],warnings:[],skus,
     detailSource:'DOM',start,counts,manual:false,detail:det
    };
   }
  };

  install({
   product:()=>harness.product,
   shop:()=>harness.shop,
   account:()=>harness.account,
   readIndex:async id=>({summaries:summariesByShop[id||harness.shop.id]||[]}),
   allowed:()=>true,
   toast:msg=>harness.toasts.push(msg),
   invoke:async req=>{
    harness.calls.push(req);
    if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'local',acceptance:false,appVersion:'0.2.90'};
    if(req.action==='relations')return [];
    if(req.action==='read-preset')return null;
    if(req.action==='probe-login')return {logged:true,hasProfile:true,shop:harness.shop.name};
    if(req.action==='read'){
     const rec=savedStore.get(req.shopId+'|'+req.workbenchProductId)||null;
     if(harness.nextReadMismatch&&rec){
      harness.nextReadMismatch=false;
      return {...rec,start:rec.start+1};
     }
     return rec?structuredClone(rec):null;
    }
    if(req.action==='replace-read-intents')return {intents:harness.intents||[]};
    if(req.action==='transfer-inspect')return {shop:'intel',old:harness.owner||'former-517',target:'wb-517',
     external:req.map.productId,count:15,fingerprint:'test'};
    if(req.action==='transfer-approve')return {grant:'fixture',fingerprint:'test'};
    if(req.action==='transfer-takeover'){
     savedStore.set(req.shopId+'|'+req.workbenchProductId,structuredClone(req.map));
     return structuredClone(req.map);
    }
    if(req.action==='save'){
     if(harness.nextSaveError){
      const err=harness.nextSaveError;
      harness.nextSaveError=null;
      throw Error(err);
     }
     savedStore.set(req.shopId+'|'+req.workbenchProductId,structuredClone(req.map));
     return {stored:structuredClone(req.map),backfill:{urlSkipped:'local-only'}};
    }
    if(req.action==='bridge-pending'){
     if(harness.pullError)throw Error('模拟队列读取失败');
     if(harness.pausePull)await new Promise(resolve=>{harness.resumePull=resolve;});
     return harness.snapshot||[];
    }
    return null;
   }
  });
 });

 return page;
}

test('定位只排除明确模板，保留同名未绑定普通链接，模板待核不计数也不删除',async t=>{
 const page=await pendingPage(t);
 page.setDefaultTimeout(5000);
 await page.evaluate(()=>{
  const h=window.pendingTest,base={shopId:'intel',product:'白色ATX',spu:'',skuId:'',name:'配置1'};
  h.summariesByShop.intel=[
   {...base,id:'a',productId:'tpl-a',productCategory:'主机模板'},
   {...base,id:'b',productId:'tpl-b',product:'黑色ATX',isTemplate:true,spu:'12345'},
   {...base,id:'c',productId:'normal'}
  ];
  h.emitResult({status:'pending_review',local:{shopId:'intel',id:'tpl-b',payload:{productId:'12345'}}});
 });
 await page.click('#doudian-detail-map-sidebar-open');
 const rows=page.locator('.dd-overview-row');
 await rows.first().waitFor();
 assert.equal(await rows.count(),1);
 assert.match(await rows.innerText(),/白色ATX[\s\S]*抖店 ID — · SPU —/);
 for(const id of ['dd-filter-all','dd-filter-missing','dd-overview-batch'])assert.match(await page.locator('#'+id).innerText(),/\(1\)/);
 assert.equal(await page.evaluate(()=>document.body.dataset.detailLabPendingCount),'0');
 await page.locator('#dd-overview-search').fill('黑色ATX');
 assert.equal(await rows.count(),0);
 await page.locator('#dd-overview-search').fill('白色ATX');
 assert.equal(await rows.count(),1);
 assert.equal(await page.evaluate(()=>window.pendingTest.calls.some(r=>r.workbenchProductId?.startsWith('tpl-'))),false);
 // 改变夹具类型后，原先被隐藏的待核项仍可恢复。
 await page.locator('#dd-close-x').click();
 await page.evaluate(()=>{window.pendingTest.summariesByShop.intel[1].isTemplate=false;});
 await page.click('#doudian-detail-map-sidebar-open');
 await page.locator('.dd-pending-card').first().waitFor();
 assert.equal(await page.evaluate(()=>document.body.dataset.detailLabPendingCount),'1');
});

test('脚本定位不匹配模板，空编号不作为判断条件',()=>{
 const shop=SHOP_INTEL,row={id:'a',shopId:shop.id,productId:'white',product:'白色ATX',spu:'12345',skuId:'8123'};
 const request={shopId:shop.id,payload:{shop:shop.name,productId:row.spu,spu:row.spu}};
 for(const marker of [{productCategory:'主机模板'},{isTemplate:true}]){
  const templates=[{...row,...marker}];
  assert.equal(bridgeLookup(request,templates).status,'unmatched');
  assert.equal(products([...templates,{...row,id:'b',spu:'',skuId:''}],shop)[0].configs.length,1);
 }
});

test('归档定位 · 脚本待核对复用当前预览，取消不写，确认一次且回读一致才清除',async t=>{
 const page=await pendingPage(t);
 page.setDefaultTimeout(5000);
 await page.evaluate(()=>{
  const h=window.pendingTest,spu='9700000000000000517';
  const payload=h.makeBridgePayload({productId:spu,spu,totalImages:36,start:10,counts:[15,0],wbId:'wb-517',seed:'gt'});
  h.emitResult({status:'pending_review',matchedProductName:'GT502白',configCount:15,
   conflict:{status:409,code:'EXTERNAL_ID_CONFLICT',details:{internal_id:'former-517',pending_review:true}},
   local:{shopId:'intel',id:'wb-517',payload}});
 });
 await page.click('#doudian-detail-map-sidebar-open');
 const open=page.locator('#btn-save-db'),dialog=page.locator('#dd-transfer');
 await page.getByRole('button',{name:'复核定位',exact:true}).waitFor();
 assert.equal(await page.locator('#dd-confirm-label').isVisible(),false);
 const writes=()=>page.evaluate(()=>window.pendingTest.calls.filter(r=>['save','transfer-approve','transfer-takeover'].includes(r.action)));
 await open.click();
 await dialog.waitFor();
 assert.deepEqual(await dialog.locator('button').allTextContents(),['取消','确认并更新定位']);
 assert.equal(await dialog.locator('input').count(),0);
 assert.match(await dialog.innerText(),/第 10–24 张，共 15 套/);
 assert.doesNotMatch(await dialog.innerText(),/签发|former-517|wb-517|逐台/);
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>{window.pendingTest.sr().host.dataset.workbenchTheme=theme;},theme);
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.scrollHeight<=el.clientHeight));
  if(process.env.REVIEW_SCREENSHOT)await page.screenshot({path:process.env.REVIEW_SCREENSHOT.replace('.png','-'+theme+'.png')});
 }
 await dialog.getByText('取消').click();
 assert.deepEqual(await writes(),[]);
 const count=()=>page.evaluate(()=>document.body.dataset.detailLabPendingCount);
 assert.equal(await count(),'1');
 // 归属变化、本机新增在途凭证或确认时切号，均不得发起批准。
 await page.evaluate(()=>{window.pendingTest.owner='other';});
 await open.click();
 await page.locator('#dd-alerts').getByText(/定位归属或图序已变化/).waitFor();
 await page.evaluate(()=>{window.pendingTest.owner=null;});
 await open.click();
 await dialog.waitFor();
 await page.evaluate(()=>{window.pendingTest.intents=[{shopId:'intel',workbenchProductId:'wb-517',doudianProductId:'9700000000000000517'}];});
 await dialog.getByText('确认并更新定位').click();
 await page.locator('#dd-alerts').getByText(/本机仍有未结/).waitFor();
 await page.evaluate(()=>{window.pendingTest.intents=[];});
 await open.click();
 await dialog.waitFor();
 await page.evaluate(()=>{window.pendingTest.account='op-2';});
 await dialog.getByText('确认并更新定位').click();
 await page.locator('#dd-alerts').getByText(/账号或预览已变化/).waitFor();
 // 账号切换后旧视图已失效，回原账号重新进入时待核仍然存在。
 await page.locator('#dd-close-x').click();
 await page.evaluate(()=>window.pendingTest.switchAccount('op-1'));
 await page.click('#doudian-detail-map-sidebar-open');
 await page.getByRole('button',{name:'复核定位',exact:true}).waitFor();
 assert.deepEqual(await writes(),[]);
 // 模拟回读不同，用户未看到成功回读时必须保留原待核项。
 await page.evaluate(()=>{window.pendingTest.nextReadMismatch=true;});
 await open.click();
 await dialog.getByText('确认并更新定位').click();
 await page.locator('#dd-alerts').getByText(/回读与预览不一致/).waitFor();
 assert.equal(await count(),'1');
 const calls=await writes();
 assert.deepEqual(calls.map(r=>r.action),['transfer-approve','transfer-takeover']);
 assert.deepEqual(calls[0].review,{method:'manual_v1',manualReviewed:true,fingerprint:'test'});
 assert.equal(calls[1].map.reviewedDifferences,true);
 // 独立模拟另一轮成功响应，不对已写入的真实记录重试。
 await page.evaluate(()=>{window.pendingTest.savedStore.clear();});
 await open.click();
 await dialog.getByText('确认并更新定位').click();
 await page.waitForFunction(()=>document.body.dataset.detailLabPendingCount==='0');
 assert.equal(await page.locator('#tab-pending').getAttribute('aria-selected'),'true');
 assert.deepEqual(await page.evaluate(()=>window.pendingTest.calls.filter(r=>r.action==='save'||r.action==='background')),[]);
});

test('样式 A 全流程实机 Playwright 验收：红点隔离、直选核对、忽略/保存闭环、未匹配手绑、双主题对比度>=4.5与零溢出',async t=>{
 const page=await pendingPage(t);
 // 1. 初始 N === 0：红点隐藏，绝不显示 0
 const initBadge=await page.evaluate(()=>{
  const b=document.getElementById('doudian-detail-map-pending-badge');
  return {hidden:b.hidden,text:b.textContent,dataset:document.body.dataset.detailLabPendingCount};
 });
 assert.equal(initBadge.hidden,true);
 assert.equal(initBadge.text,'');
 assert.equal(initBadge.dataset,'0');

 // 2. 注入 3 条待核对（2 条冲突 + 1 条未匹配）+ 12 条自动保存记录
 await page.evaluate(()=>{
  const h=window.pendingTest;
  for(let i=0;i<12;i++){
   h.emitResult({status:'saved',matchedProductName:'自动保存款'+i,local:{shopId:'intel',id:'auto-'+i,payload:{productId:'8800'+i}}});
  }
  const p1=h.makeBridgePayload({productId:'3847091342731771957',spu:'3847091342731771957',totalImages:43,start:9,counts:[14,5],wbId:'wb-1',seed:'p1'});
  const p2=h.makeBridgePayload({productId:'3835579511915806861',spu:'3835579511915806861',totalImages:38,start:7,counts:[11,5],wbId:'wb-2',seed:'p2'});
  const p3=h.makeBridgePayload({productId:'3859112233445566778',spu:'',totalImages:34,start:4,counts:[10,5],wbId:'wb-3',seed:'p3'});
  h.emitResult({
   status:'pending_review',
   reason:'脚本传入 14+5=19 套配置图（第 9 张起，共 43 张），工作台当前 20 套（含 1 套未跳过升级包）',
   matchedProductName:'新24期X400CG白',shopName:'英特尔官方旗舰店',imageCount:43,configCount:20,
   scriptVersion:'0.3.0',workbenchVersion:'0.2.90',accountDisplayName:'运营甲',
   local:{shopId:'intel',id:'wb-1',payload:p1}
  });
  h.emitResult({
   status:'pending_review',
   reason:'该商品已有旧定位，新传首图位置由 #6 变为 #7',
   matchedProductName:'X400CG竖装',shopName:'英特尔官方旗舰店',imageCount:38,configCount:16,
   scriptVersion:'0.3.0',workbenchVersion:'0.2.90',accountDisplayName:'运营甲',
   local:{shopId:'intel',id:'wb-2',payload:p2}
  });
  h.emitResult({
   status:'unmatched',
   reason:'工作台未找到该抖店 ID，可手动指定对应商品',
   shopName:'英特尔官方旗舰店',imageCount:34,
   scriptVersion:'0.3.0',workbenchVersion:'0.2.90',accountDisplayName:'运营甲',
   local:{shopId:'intel',id:null,payload:p3}
  });
 });

 // 验证红点为 3、非阻塞提示含引导文案、以及切店/切账号严格隔离
 const isolation=await page.evaluate(()=>{
  const h=window.pendingTest;
  const readBadge=()=>{
   const b=document.getElementById('doudian-detail-map-pending-badge');
   return {hidden:b.hidden,text:b.textContent,dataset:document.body.dataset.detailLabPendingCount};
  };
  const intelOp1=readBadge();
  const lastToast=h.toasts.at(-1)||'';
  h.switchShop({id:'gigabyte',name:'技嘉旗舰店'});
  const gigaOp1=readBadge();
  h.switchShop({id:'intel',name:'英特尔官方旗舰店'});
  h.switchAccount('op-2');
  const intelOp2=readBadge();
  h.switchAccount('op-1');
  const backIntelOp1=readBadge();
  return {intelOp1,gigaOp1,intelOp2,backIntelOp1,lastToast};
 });
 assert.deepEqual(isolation.intelOp1,{hidden:false,text:'3',dataset:'3'});
 assert.deepEqual(isolation.gigaOp1,{hidden:true,text:'',dataset:'0'});
 assert.deepEqual(isolation.intelOp2,{hidden:true,text:'',dataset:'0'});
 assert.deepEqual(isolation.backIntelOp1,{hidden:false,text:'3',dataset:'3'});
 assert.match(isolation.lastToast,/详情图定位 → 脚本待核对/);

 // 3. 点击左侧栏「详情图定位」：存在待核对时自动落到「脚本待核对」页签
 await page.click('#doudian-detail-map-sidebar-open');
 await page.waitForFunction(()=>window.pendingTest.sr().getElementById('doudian-detail-dialog').open);
 await page.waitForTimeout(160);

 const openedState=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const cards=[...sr.querySelectorAll('.dd-pending-card')].map(c=>({
   key:c.dataset.pendingKey,
   active:c.classList.contains('is-active'),
   text:c.textContent
  }));
  return {
   tabSelected:sr.getElementById('tab-pending').getAttribute('aria-selected'),
   tabHasPending:sr.getElementById('tab-pending').dataset.hasPending,
   tabBadge:sr.getElementById('dd-tab-pending-badge').textContent,
   railTitle:sr.getElementById('dd-pending-rail-title').textContent,
   railFoot:sr.getElementById('dd-pending-rail-foot').textContent,
   bannerReason:sr.getElementById('dd-pending-banner-reason').textContent,
   bannerSource:sr.getElementById('dd-pending-banner-source').textContent,
   saveText:sr.getElementById('btn-save-db').textContent,
   saveDisabled:sr.getElementById('btn-save-db').disabled,
   confirmRisk:sr.getElementById('risk').textContent,
   startChips:sr.querySelectorAll('.dd-start-chip').length,
   cfgThumbs:sr.querySelectorAll('.dd-thumb.seg-0').length,
   gapThumbs:sr.querySelectorAll('.dd-thumb.role-gap').length,
   cards,
   allVisibleText:sr.getElementById('doudian-detail-dialog').innerText
  };
 });
 assert.equal(openedState.tabSelected,'true','左侧栏进入且 N>0 时应自动落在脚本待核对页签');
 assert.equal(openedState.tabHasPending,'true');
 assert.equal(openedState.tabBadge,'3');
 assert.equal(openedState.railTitle,'待核对队列 (3 条)');
 assert.match(openedState.railFoot,/无冲突的 12 条已自动保存/);
 assert.match(openedState.bannerReason,/14\+5=19 套配置图.*第 9 张起.*工作台当前 20 套/);
 assert.match(openedState.bannerSource,/抖店详情图定位 v0\.3\.0.*工作台 v0\.2\.90/);
 assert.equal(openedState.saveText,'确认并保存（下一条 2/3）');
 assert.equal(openedState.saveDisabled,true,'未勾选差异确认前禁止保存');
 assert.equal(openedState.confirmRisk,'已核对以上图序与张数差异，确认保存本次定位');
 assert.equal(openedState.startChips,1,'脚本自带首图应自动选中');
 assert.equal(openedState.cfgThumbs,19,'最极简高亮：全部 19 张配置图统一高亮');
 assert.equal(openedState.gapThumbs,1,'原 14+5 带间隔布局自动还原 1 张间隔原图');
 assert.equal(openedState.cards.length,3);
 assert.doesNotMatch(openedState.allVisibleText,/HTTP|payload|schema|loopback|SPU mismatch/i,'用户可见文案禁止开发黑话');

 // 4. 双主题对比度 >= 4.5 与 1440x880 / 1280x760 零横向溢出审计 + 实测截图
 const auditContrastAndLayout=async(theme,viewport)=>{
  await page.setViewportSize(viewport);
  await page.evaluate(async th=>{
   document.documentElement.dataset.workbenchTheme=th;
   window.pendingTest.sr().host.dataset.workbenchTheme=th;
   await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  },theme);
  await page.waitForTimeout(160);
  return page.evaluate(()=>{
   const parseRgba=str=>{
    const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
    if(!m)return null;
    return [Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])];
   };
   const blend=(fg,bg)=>{
    const a=fg[3];
    return [fg[0]*a+bg[0]*(1-a),fg[1]*a+bg[1]*(1-a),fg[2]*a+bg[2]*(1-a),1];
   };
   const effectiveBg=el=>{
    const chain=[];
    let cur=el;
    while(cur&&cur.nodeType===1){
     chain.push(cur);
     cur=cur.parentElement||cur.getRootNode()?.host||null;
    }
    let bg=document.documentElement.dataset.workbenchTheme==='dark'?[25,25,25,1]:[244,244,242,1];
    for(let i=chain.length-1;i>=0;i--){
     const c=parseRgba(getComputedStyle(chain[i]).backgroundColor);
     if(c&&c[3]>0)bg=blend(c,bg);
    }
    return bg;
   };
   const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
    .reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
   const ratio=(el,label)=>{
    if(!el||el.hidden)return null;
    const rect=el.getBoundingClientRect();
    if(rect.width===0||rect.height===0)return null;
    const fg=parseRgba(getComputedStyle(el).color);
    if(!fg)return null;
    const bg=effectiveBg(el);
    const l1=lum(blend(fg,bg)),l2=lum(bg);
    return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
   };
   const sr=window.pendingTest.sr();
   const checks=[
    [document.getElementById('doudian-detail-map-pending-badge'),'sidebar-red-badge'],
    [sr.getElementById('tab-pending'),'tab-pending'],
    [sr.getElementById('dd-tab-pending-badge'),'tab-pending-badge'],
    [sr.getElementById('dd-pending-rail-title'),'rail-title'],
    [sr.getElementById('dd-pending-rail-foot'),'rail-foot'],
    [sr.querySelector('.dd-pending-card.is-active .dd-pending-pill.is-current'),'pill-current'],
    [sr.querySelector('.dd-pending-card.is-active .dd-pending-card-title'),'active-card-title'],
    [sr.querySelector('.dd-pending-card.is-active .dd-pending-card-meta'),'active-card-meta'],
    [sr.querySelector('.dd-pending-card.is-active .dd-pending-card-reason'),'active-card-reason'],
    [sr.querySelector('.dd-pending-pill.is-wait'),'pill-wait'],
    [sr.querySelector('.dd-pending-pill.is-unmatched'),'pill-unmatched'],
    [sr.querySelector('.dd-pending-card-reason.is-unmatched'),'unmatched-card-reason'],
    [sr.getElementById('dd-pending-banner-reason'),'banner-reason'],
    [sr.getElementById('dd-pending-banner-source'),'banner-source'],
    [sr.getElementById('dd-pending-preview-title'),'preview-title'],
    [sr.getElementById('dd-preview-badge'),'checklist-badge'],
    [sr.getElementById('risk'),'confirm-checkbox-text'],
    [sr.getElementById('btn-pending-ignore'),'btn-ignore'],
    [sr.getElementById('btn-save-db'),'btn-save']
   ];
   const results=checks.map(([el,label])=>ratio(el,label)).filter(Boolean);
   const overflowTargets=[
    ['viewport',document.documentElement],
    ['dialog',sr.getElementById('doudian-detail-dialog')],
    ['body',sr.getElementById('dd-body')],
    ['rail',sr.getElementById('dd-pending-rail')],
    ['center',sr.querySelector('.dd-center')],
    ['right',sr.querySelector('.dd-right')]
   ].map(([name,el])=>({name,overflow:Math.max(0,el.scrollWidth-el.clientWidth)}));
   return {
    minRatio:Math.min(...results.map(r=>r.ratio)),
    worst:results.reduce((a,b)=>a.ratio<=b.ratio?a:b),
    results,
    maxOverflow:Math.max(...overflowTargets.map(x=>x.overflow)),
    overflowTargets
   };
  });
 };

 const audits={};
 for(const vp of [{width:1440,height:880},{width:1280,height:760}]){
  for(const theme of ['light','dark']){
   const key=`${theme}@${vp.width}x${vp.height}`;
   const res=await auditContrastAndLayout(theme,vp);
   audits[key]=res;
   assert.ok(res.minRatio>=4.5,`${key} 最低对比度不达标：${res.worst.label}=${res.minRatio.toFixed(2)}`);
   assert.ok(res.maxOverflow<=1,`${key} 存在横向溢出：${JSON.stringify(res.overflowTargets)}`);
   t.diagnostic(`${key} 最低对比度=${res.minRatio.toFixed(2)} (${res.worst.label}) · 最大横向溢出=${res.maxOverflow}px`);
  }
 }

 // 如显式指定保存实测截图，在 1440x880 分别保存浅色与深色实机截图
 if(process.env.SAVE_VERIFY_SCREENSHOTS==='1'){
  const dir=process.env.VERIFY_SCREENSHOT_DIR||'C:\\Users\\d1832\\AppData\\Roaming\\orca\\agy-sessions\\13d95696a470606fb194446c7d1a306b\\brain\\b16a281f-1995-4aef-bded-869918df02a1\\scratch';
  fs.mkdirSync(dir,{recursive:true});
  await page.setViewportSize({width:1440,height:880});
  for(const theme of ['light','dark']){
   await page.evaluate(th=>{
    document.documentElement.dataset.workbenchTheme=th;
    window.pendingTest.sr().host.dataset.workbenchTheme=th;
    // 截图前勾选确认框，完整呈现可点击态的蓝色确认按钮
    const sr=window.pendingTest.sr();
    const cb=sr.getElementById('dd-confirm-ok');
    if(!cb.checked)cb.click();
   },theme);
   await page.waitForTimeout(180);
   await page.screenshot({path:path.join(dir,`verify-pending-A-${theme}.png`)});
  }
  // 取消勾选恢复测试态
  await page.evaluate(()=>{
   const cb=window.pendingTest.sr().getElementById('dd-confirm-ok');
   if(cb.checked)cb.click();
   document.documentElement.dataset.workbenchTheme='light';
   window.pendingTest.sr().host.dataset.workbenchTheme='light';
  });
 }

 // 5. 非盲轮转：直接点击第 2 张卡片与第 1 张卡片，具体原因保留不被覆盖
 await page.evaluate(()=>window.pendingTest.sr().querySelectorAll('.dd-pending-card')[1].click());
 await page.waitForTimeout(100);
 const card2State=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  return {
   reason:sr.getElementById('dd-pending-banner-reason').textContent,
   saveText:sr.getElementById('btn-save-db').textContent,
   activeKey:sr.querySelector('.dd-pending-card.is-active')?.dataset.pendingKey
  };
 });
 assert.match(card2State.reason,/该商品已有旧定位，新传首图位置由 #6 变为 #7/);
 assert.equal(card2State.saveText,'确认并保存（下一条 3/3）');
 assert.equal(card2State.activeKey,'3835579511915806861');

 // 6. 弹窗已打开时在其他页签收到新待核对项：非阻塞提示条点击直达「脚本待核对」
 await page.evaluate(()=>window.pendingTest.sr().getElementById('tab-overview').click());
 await page.waitForTimeout(80);
 await page.evaluate(()=>{
  const h=window.pendingTest;
  const p4=h.makeBridgePayload({productId:'3899000011112222333',spu:'3899000011112222333',totalImages:12,start:2,counts:[4,0],wbId:'wb-4',seed:'p4'});
  h.emitResult({
   status:'pending_review',
   reason:'新传图序较旧定位减少 2 张，请人工确认',
   matchedProductName:'测试补充款A',shopName:'英特尔官方旗舰店',imageCount:12,configCount:4,
   scriptVersion:'0.3.0',workbenchVersion:'0.2.90',
   local:{shopId:'intel',id:'wb-4',payload:p4}
  });
 });
 await page.waitForTimeout(80);
 const noticeVisible=await page.evaluate(()=>!window.pendingTest.sr().getElementById('dd-pending-notice').hidden);
 assert.equal(noticeVisible,true,'弹窗已打开收到新项时应弹出非阻塞提示条');
 await page.evaluate(()=>window.pendingTest.sr().getElementById('dd-pending-notice-go').click());
 await page.waitForTimeout(100);
 const jumpedTo4=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  return {
   tabSelected:sr.getElementById('tab-pending').getAttribute('aria-selected'),
   activeKey:sr.querySelector('.dd-pending-card.is-active')?.dataset.pendingKey,
   reason:sr.getElementById('dd-pending-banner-reason').textContent,
   badge:sr.getElementById('dd-tab-pending-badge').textContent
  };
 });
 assert.equal(jumpedTo4.tabSelected,'true');
 assert.equal(jumpedTo4.activeKey,'3899000011112222333');
 assert.match(jumpedTo4.reason,/减少 2 张/);
 assert.equal(jumpedTo4.badge,'4');

 // 7. 「忽略此条」：仅删当前选中项（第 4 条），绝不改动已保存定位
 const savesBeforeIgnore=await page.evaluate(()=>window.pendingTest.calls.filter(c=>c.action==='save').length);
 await page.evaluate(()=>window.pendingTest.sr().getElementById('btn-pending-ignore').click());
 await page.waitForTimeout(100);
 const afterIgnore=await page.evaluate(()=>({
  saves:window.pendingTest.calls.filter(c=>c.action==='save').length,
  count:window.pendingTest.sr().querySelectorAll('.dd-pending-card').length,
  sidebarBadge:document.getElementById('doudian-detail-map-pending-badge').textContent,
  stillHasWb2Record:window.pendingTest.savedStore.has('intel|wb-2')
 }));
 assert.equal(afterIgnore.saves,savesBeforeIgnore,'忽略此条绝不得触发保存');
 assert.equal(afterIgnore.count,3);
 assert.equal(afterIgnore.sidebarBadge,'3');
 assert.equal(afterIgnore.stillHasWb2Record,true);

 // 8. 切回第 1 条：「确认并保存」失败留队 + 回读不一致留队 + 成功后移除并自动跳下一条
 await page.evaluate(()=>window.pendingTest.sr().querySelectorAll('.dd-pending-card')[0].click());
 await page.waitForTimeout(100);
 // 8a. 保存异常 -> 留在当前条
 await page.evaluate(()=>{
  window.pendingTest.nextSaveError='磁盘写入失败，请重试';
  const sr=window.pendingTest.sr();
  sr.getElementById('dd-confirm-ok').click();
  sr.getElementById('btn-save-db').click();
 });
 await page.waitForTimeout(120);
 const afterSaveErr=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  return {
   alert:sr.getElementById('dd-alerts').textContent,
   count:sr.querySelectorAll('.dd-pending-card').length,
   activeKey:sr.querySelector('.dd-pending-card.is-active')?.dataset.pendingKey,
   bannerReason:sr.getElementById('dd-pending-banner-reason').textContent
  };
 });
 assert.match(afterSaveErr.alert,/磁盘写入失败/);
 assert.equal(afterSaveErr.count,3,'保存失败必须保留队列项');
 assert.equal(afterSaveErr.activeKey,'3847091342731771957');
 assert.match(afterSaveErr.bannerReason,/14\+5=19 套配置图/);

 // 8b. 回读不一致 -> 留在当前条
 await page.evaluate(()=>{
  window.pendingTest.nextReadMismatch=true;
  window.pendingTest.sr().getElementById('btn-save-db').click();
 });
 await page.waitForTimeout(120);
 const afterMismatch=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  return {
   alert:sr.getElementById('dd-alerts').textContent,
   count:sr.querySelectorAll('.dd-pending-card').length,
   activeKey:sr.querySelector('.dd-pending-card.is-active')?.dataset.pendingKey
  };
 });
 assert.match(afterMismatch.alert,/回读与预览不一致/);
 assert.equal(afterMismatch.count,3,'回读不一致必须保留队列项');
 assert.equal(afterMismatch.activeKey,'3847091342731771957');

 // 8c. 正常保存+回读一致 -> 移除第 1 条并自动跳到第 2 条
 await page.evaluate(()=>window.pendingTest.sr().getElementById('btn-save-db').click());
 await page.waitForTimeout(140);
 const afterSaveOk=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  return {
   count:sr.querySelectorAll('.dd-pending-card').length,
   activeKey:sr.querySelector('.dd-pending-card.is-active')?.dataset.pendingKey,
   sidebarBadge:document.getElementById('doudian-detail-map-pending-badge').textContent,
   savedWb1:window.pendingTest.savedStore.get('intel|wb-1')?.start
  };
 });
 assert.equal(afterSaveOk.count,2);
 assert.equal(afterSaveOk.activeKey,'3835579511915806861','保存成功后应自动跳下一条');
 assert.equal(afterSaveOk.sidebarBadge,'2');
 assert.equal(afterSaveOk.savedWb1,9);

 // 9. 「未匹配」项：手动指定本店商品（仅含本店，无他店）-> 预览 -> 勾选确认 -> 保存成功
 await page.evaluate(()=>window.pendingTest.sr().querySelectorAll('.dd-pending-card')[1].click());
 await page.waitForTimeout(100);
 const unmatchedBefore=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const options=[...sr.getElementById('dd-pending-bind-select').options].map(o=>o.textContent);
  return {
   bindVisible:!sr.getElementById('dd-pending-bind-box').hidden,
   saveDisabled:sr.getElementById('btn-save-db').disabled,
   thumbCount:sr.querySelectorAll('.dd-thumb').length,
   options
  };
 });
 assert.equal(unmatchedBefore.bindVisible,true);
 assert.equal(unmatchedBefore.saveDisabled,true);
 assert.equal(unmatchedBefore.thumbCount,34,'未匹配项也应先展示原图缩略图便于辨认商品');
 assert.ok(unmatchedBefore.options.some(o=>o.includes('新24期M300海景房')));
 assert.ok(unmatchedBefore.options.every(o=>!o.includes('技嘉雕妹主机')),'手动指定下拉仅限当前店铺商品');

 // 搜索并指定「新24期M300海景房」，在深色和浅色下核验未匹配横幅及输入框/下拉框对比度，然后保存
 for(const theme of ['light','dark']){
  await page.evaluate(th=>{
   document.documentElement.dataset.workbenchTheme=th;
   window.pendingTest.sr().host.dataset.workbenchTheme=th;
  },theme);
  await page.waitForTimeout(80);
  const unmatchedAudit=await page.evaluate(()=>{
   const parseRgba=str=>{
    const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
    return m?[Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])]:null;
   };
   const blend=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
   const effectiveBg=el=>{
    const chain=[];let cur=el;
    while(cur&&cur.nodeType===1){chain.push(cur);cur=cur.parentElement||cur.getRootNode()?.host||null;}
    let bg=document.documentElement.dataset.workbenchTheme==='dark'?[25,25,25,1]:[244,244,242,1];
    for(let i=chain.length-1;i>=0;i--){const c=parseRgba(getComputedStyle(chain[i]).backgroundColor);if(c&&c[3]>0)bg=blend(c,bg);}
    return bg;
   };
   const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
   const sr=window.pendingTest.sr();
   const items=[
    ['unmatched-banner-reason',sr.getElementById('dd-pending-banner-reason')],
    ['unmatched-banner-source',sr.getElementById('dd-pending-banner-source')],
    ['unmatched-bind-search',sr.getElementById('dd-pending-bind-search')],
    ['unmatched-bind-select',sr.getElementById('dd-pending-bind-select')]
   ].map(([label,el])=>{
    const bg=effectiveBg(el),fg=parseRgba(getComputedStyle(el).color);
    const l1=lum(blend(fg,bg)),l2=lum(bg);
    return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
   });
   return {minRatio:Math.min(...items.map(x=>x.ratio)),worst:items.reduce((a,b)=>a.ratio<=b.ratio?a:b)};
  });
  assert.ok(unmatchedAudit.minRatio>=4.5,`未匹配区 ${theme} 最低对比度不达标：${unmatchedAudit.worst.label}=${unmatchedAudit.minRatio.toFixed(2)}`);
  t.diagnostic(`unmatched@${theme} 最低对比度=${unmatchedAudit.minRatio.toFixed(2)} (${unmatchedAudit.worst.label})`);
 }
 await page.evaluate(()=>{
  document.documentElement.dataset.workbenchTheme='light';
  window.pendingTest.sr().host.dataset.workbenchTheme='light';
  const sr=window.pendingTest.sr();
  const search=sr.getElementById('dd-pending-bind-search');
  search.value='M300';
  search.dispatchEvent(new Event('input'));
  const sel=sr.getElementById('dd-pending-bind-select');
  sel.value='wb-3';
  sel.dispatchEvent(new Event('change'));
 });
 await page.waitForTimeout(140);
 // 补填有效 SPU 并确认保存
 await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const spuInput=sr.getElementById('manual-spu');
  spuInput.value='3859112233445566778';
  spuInput.dispatchEvent(new Event('input'));
  sr.getElementById('dd-confirm-ok').click();
  sr.getElementById('btn-save-db').click();
 });
 await page.waitForTimeout(140);
 const afterUnmatchedSave=await page.evaluate(()=>({
  count:window.pendingTest.sr().querySelectorAll('.dd-pending-card').length,
  savedWb3:window.pendingTest.savedStore.get('intel|wb-3')?.productId,
  sidebarBadge:document.getElementById('doudian-detail-map-pending-badge').textContent
 }));
 assert.equal(afterUnmatchedSave.count,1);
 assert.equal(afterUnmatchedSave.savedWb3,'3859112233445566778');
 assert.equal(afterUnmatchedSave.sidebarBadge,'1');

 // 10. 忽略最后一条 -> 展示空态、红点隐藏、页签恢复常规低亮态
 await page.evaluate(()=>window.pendingTest.sr().getElementById('btn-pending-ignore').click());
 await page.waitForTimeout(100);
 const emptyState=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const badge=document.getElementById('doudian-detail-map-pending-badge');
  return {
   emptyHidden:sr.getElementById('dd-pending-empty').hidden,
   emptyText:sr.getElementById('dd-pending-empty').textContent,
   tabHasPending:sr.getElementById('tab-pending').dataset.hasPending,
   tabBadgeHidden:sr.getElementById('dd-tab-pending-badge').hidden,
   sidebarBadgeHidden:badge.hidden,
   sidebarBadgeText:badge.textContent
  };
 });
 assert.equal(emptyState.emptyHidden,false);
 assert.match(emptyState.emptyText,/当前没有需要人工核对的脚本回传项/);
 assert.equal(emptyState.tabHasPending,'false');
 assert.equal(emptyState.tabBadgeHidden,true);
 assert.equal(emptyState.sidebarBadgeHidden,true);
 assert.equal(emptyState.sidebarBadgeText,'');

 // 11. 回归：跳过「配置1」后，缩略图与手工绑定标签按真实原始编号显示（配置2..配置N），杜绝机械重编为配置1
 // 11a. 「脚本待核对」页签：脚本回传跳过 wb-4-a-0（配置1），第 1 个高亮格应显示「一版 · 配置2」
 await page.evaluate(()=>{
  const h=window.pendingTest;
  const pSkip=h.makeBridgePayload({productId:'3899000011112222333',spu:'3899000011112222333',totalImages:10,start:3,counts:[3,0],wbId:'wb-4',seed:'p-skip'});
  pSkip.skippedConfigIds=['wb-4-a-0'];
  h.emitResult({
   status:'pending_review',
   reason:'跳过配置变更，请核对编号顺序后保存',
   matchedProductName:'测试补充款A',shopName:'英特尔官方旗舰店',imageCount:10,configCount:4,
   scriptVersion:'0.3.4',workbenchVersion:'0.2.90',
   local:{shopId:'intel',id:'wb-4',payload:pSkip}
  });
 });
 await page.waitForTimeout(140);
 const pendingSkipCaps=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const caps=[...sr.querySelectorAll('.dd-thumb')].map(el=>el.querySelector('.dd-thumb-cap')?.textContent||'');
  const skipChecked=sr.querySelector('#dd-skip-list input[value="wb-4-a-0"]')?.checked??false;
  return {caps,skipChecked};
 });
 assert.equal(pendingSkipCaps.skipChecked,true,'脚本回传的跳过配置应在待核对页签自动勾选');
 assert.equal(pendingSkipCaps.caps[2],'配置2','跳过配置1后，第 1 个高亮缩略图必须显示真实配置2而非机械配置1');
 assert.equal(pendingSkipCaps.caps[3],'配置3');
 assert.equal(pendingSkipCaps.caps[4],'配置4');

 // 11b. 「手工绑定」下拉与底标在跳过配置1后也显示真实配置2..配置4，绑定后显示「手工绑定 · 配置2」
 await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  sr.getElementById('dd-manual-bind-toggle').click();
 });
 await page.waitForTimeout(80);
 const manualBindAfterSkip=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const firstSel=sr.querySelectorAll('.dd-bind-select')[1];
  const optionTexts=[...firstSel.options].map(o=>o.textContent);
  firstSel.value='config:wb-4-a-1';
  firstSel.dispatchEvent(new Event('change'));
  const boundCap=sr.querySelectorAll('.dd-thumb')[1].querySelector('.dd-thumb-cap')?.textContent||'';
  return {optionTexts,boundCap};
 });
 assert.ok(manualBindAfterSkip.optionTexts.some(t=>t.startsWith('配置2')),'手工绑定下拉应显示真实配置2');
 assert.ok(manualBindAfterSkip.optionTexts.every(t=>!t.startsWith('配置1')),'已跳过的配置1不得再作为顺位1出现在手工绑定下拉中');
 assert.equal(manualBindAfterSkip.boundCap,'手工绑定 · 配置2');
 await page.evaluate(()=>window.pendingTest.sr().getElementById('btn-pending-ignore').click());
 await page.waitForTimeout(100);

 // 11c. 「维护补全」页签：加载双版商品 wb-2（16 套配置：一版11 + 二版5），勾选跳过配置1后核验两版真实编号
 await page.evaluate(()=>window.pendingTest.sr().getElementById('tab-single').click());
 await page.waitForTimeout(120);
 await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const sel=sr.getElementById('dd-compact-prod-select');
  sel.value='wb-2';
  sel.dispatchEvent(new Event('change'));
 });
 await page.waitForTimeout(160);
 await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  sr.getElementById('dd-skip-toggle').click();
  const cb=sr.querySelector('#dd-skip-list input[value="wb-2-a-0"]');
  cb.checked=true;
  cb.dispatchEvent(new Event('change'));
 });
 await page.waitForTimeout(120);
 const maintainSkipCaps=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const caps=[...sr.querySelectorAll('.dd-thumb')].map(el=>el.querySelector('.dd-thumb-cap')?.textContent||'');
  return {
   firstV1:caps[5],  // #6 首图：原配置2
   lastV1:caps[14],  // #15 一版末张：原配置11
   gap:caps[15],     // #16 中间分隔：固定保留
   firstV2:caps[16], // #17 二版首张：原配置12
   lastV2:caps[20]   // #21 二版末张：原配置16
  };
 });
 assert.deepEqual(maintainSkipCaps,{
  firstV1:'配置2 · 一版',
  lastV1:'配置11 · 一版',
  gap:'配置12 · 二版',
  firstV2:'间隔原图',
  lastV2:'配置16 · 二版'
 });

 // 12. 方式 A 回归：交替双版商品 s960无卡黑（10 套进阶版 + 10 套进阶版32G+1T）按版本分组跳过/整版跳过、手工绑定 <optgroup> 分组与双主题审计
 // 11c 勾选过跳过配置，切商品时点击弹窗内「放弃」确认按钮切换到 wb-s960
 await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const sel=sr.getElementById('dd-compact-prod-select');
  sel.value='wb-s960';
  sel.dispatchEvent(new Event('change'));
 });
 await page.waitForTimeout(60);
 await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  if(sr.getElementById('dd-guard').open)sr.getElementById('dd-discard').click();
 });
 await page.waitForTimeout(160);
 await page.evaluate(()=>window.pendingTest.sr().getElementById('dd-skip-toggle').click());
 await page.waitForTimeout(80);
 const s960SkipView=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const groups=[...sr.querySelectorAll('#dd-skip-list .dd-skip-group')].map(g=>({
   title:g.querySelector('.dd-skip-group-title')?.textContent||'',
   btnText:g.querySelector('.dd-skip-group-btn')?.textContent||'',
   options:[...g.querySelectorAll('.dd-skip-option span')].map(s=>s.textContent)
  }));
  const previewItems=[...sr.querySelectorAll('#dd-preview-list li')].map(li=>li.textContent);
  return {groups,previewItems};
 });
 assert.equal(s960SkipView.groups.length,2,'双版商品跳过配置应按版本分成 2 组');
 assert.equal(s960SkipView.groups[0].title,'一版 · 进阶版（10 套）');
 assert.equal(s960SkipView.groups[0].btnText,'跳过整版');
 assert.equal(s960SkipView.groups[1].title,'二版 · 进阶版32G+1T（10 套）');
 assert.equal(s960SkipView.groups[1].btnText,'跳过整版');
 assert.match(s960SkipView.groups[0].options[0],/配置1.*12490F.*无卡.*进阶版/);
 assert.match(s960SkipView.groups[1].options[0],/配置1.*12490F.*无卡.*进阶版32G\+1T/);
 assert.ok(s960SkipView.groups.flatMap(g=>g.options).every(t=>!/^配置\s*1[1-9]|^配置\s*20/.test(t)),'跳过配置选项不得出现假顺位前缀（如配置 11）');
 assert.ok(s960SkipView.previewItems.some(t=>t.includes('12490F')&&t.includes('进阶版32G+1T')),'右侧核对清单应清晰展示完整规格简称');

 // 一键跳过二版整版 -> 二版按钮变「恢复整版」、一版「跳过整版」自动禁用、总张数变为 10
 await page.evaluate(()=>window.pendingTest.sr().querySelector('.dd-skip-group-btn[data-skip-version="1"]').click());
 await page.waitForTimeout(100);
 const afterSkipV2=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  return {
   totalCount:sr.getElementById('dd-total-count').valueAsNumber,
   v1BtnDisabled:sr.querySelector('.dd-skip-group-btn[data-skip-version="0"]').disabled,
   v2BtnText:sr.querySelector('.dd-skip-group-btn[data-skip-version="1"]').textContent,
   v2BtnPressed:sr.querySelector('.dd-skip-group-btn[data-skip-version="1"]').getAttribute('aria-pressed'),
   v2Title:sr.querySelector('.dd-skip-group[data-version-index="1"] .dd-skip-group-title').textContent,
   summary:sr.getElementById('dd-skip-summary').textContent
  };
 });
 assert.equal(afterSkipV2.totalCount,10);
 assert.equal(afterSkipV2.v1BtnDisabled,true,'不可把最后剩余版本也整版跳过');
 assert.equal(afterSkipV2.v2BtnText,'恢复整版');
 assert.equal(afterSkipV2.v2BtnPressed,'true');
 assert.equal(afterSkipV2.v2Title,'二版 · 进阶版32G+1T（已跳过 10/10）');
 assert.match(afterSkipV2.summary,/整版「进阶版32G\+1T」（10 套）/);

 // 浅色 + 深色双主题对比度 >= 4.5 与 0 横向溢出审计（含分组标题、整版跳过按钮、跳过选项与核对清单）
 for(const vp of [{width:1440,height:880},{width:1280,height:760}]){
  await page.setViewportSize(vp);
  for(const theme of ['light','dark']){
   await page.evaluate(async th=>{
    document.documentElement.dataset.workbenchTheme=th;
    window.pendingTest.sr().host.dataset.workbenchTheme=th;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
   },theme);
   await page.waitForTimeout(80);
   const skipAudit=await page.evaluate(()=>{
    const parseRgba=str=>{
     const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
     return m?[Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])]:null;
    };
    const blend=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
    const effectiveBg=el=>{
     const chain=[];let cur=el;
     while(cur&&cur.nodeType===1){chain.push(cur);cur=cur.parentElement||cur.getRootNode()?.host||null;}
     let bg=document.documentElement.dataset.workbenchTheme==='dark'?[25,25,25,1]:[244,244,242,1];
     for(let i=chain.length-1;i>=0;i--){const c=parseRgba(getComputedStyle(chain[i]).backgroundColor);if(c&&c[3]>0)bg=blend(c,bg);}
     return bg;
    };
    const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const sr=window.pendingTest.sr();
    const checks=[
     ['group-title',sr.querySelector('.dd-skip-group-title')],
     ['group-btn-pressed',sr.querySelector('.dd-skip-group-btn[aria-pressed="true"]')],
     ['skip-option-normal',sr.querySelector('.dd-skip-option:not(:has(input:checked))')],
     ['skip-option-checked',sr.querySelector('.dd-skip-option:has(input:checked)')]
    ].map(([label,el])=>{
     const bg=effectiveBg(el),fg=parseRgba(getComputedStyle(el).color);
     const l1=lum(blend(fg,bg)),l2=lum(bg);
     return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
    });
    const overflows=[
     ['dialog',sr.getElementById('doudian-detail-dialog')],
     ['skip-list',sr.getElementById('dd-skip-list')],
     ['right',sr.querySelector('.dd-right')]
    ].map(([name,el])=>({name,overflow:Math.max(0,el.scrollWidth-el.clientWidth)}));
    return {minRatio:Math.min(...checks.map(c=>c.ratio)),worst:checks.reduce((a,b)=>a.ratio<=b.ratio?a:b),maxOverflow:Math.max(...overflows.map(x=>x.overflow)),overflows};
   });
   assert.ok(skipAudit.minRatio>=4.5,`方式A分组跳过 ${theme}@${vp.width}x${vp.height} 对比度不足：${skipAudit.worst.label}=${skipAudit.minRatio.toFixed(2)}`);
   assert.ok(skipAudit.maxOverflow<=1,`方式A分组跳过 ${theme}@${vp.width}x${vp.height} 横向溢出：${JSON.stringify(skipAudit.overflows)}`);
   t.diagnostic(`skip-groups@${theme}@${vp.width}x${vp.height} 最低对比度=${skipAudit.minRatio.toFixed(2)} (${skipAudit.worst.label}) · 溢出=${skipAudit.maxOverflow}px`);
  }
 }

 // 恢复二版整版，并验证「手工绑定」下拉使用 <optgroup> 按版本分组且无假顺位前缀
 await page.evaluate(()=>{
  document.documentElement.dataset.workbenchTheme='light';
  window.pendingTest.sr().host.dataset.workbenchTheme='light';
  window.pendingTest.sr().querySelector('.dd-skip-group-btn[data-skip-version="1"]').click();
 });
 await page.waitForTimeout(100);
 await page.evaluate(()=>window.pendingTest.sr().getElementById('dd-manual-bind-toggle').click());
 await page.waitForTimeout(100);
 const s960BindDropdown=await page.evaluate(()=>{
  const sr=window.pendingTest.sr();
  const sel=sr.querySelector('.dd-bind-select');
  const groups=[...sel.querySelectorAll('optgroup')].map(og=>({
   label:og.label,
   options:[...og.querySelectorAll('option')].map(o=>o.textContent)
  }));
  return {
   totalCount:sr.getElementById('dd-total-count').valueAsNumber,
   groups
  };
 });
 assert.equal(s960BindDropdown.totalCount,20);
 assert.equal(s960BindDropdown.groups.length,2,'手工绑定下拉应按版本分成 2 个 optgroup');
 assert.equal(s960BindDropdown.groups[0].label,'一版 · 进阶版');
 assert.equal(s960BindDropdown.groups[1].label,'二版 · 进阶版32G+1T');
 assert.equal(s960BindDropdown.groups[0].options.length,10);
 assert.equal(s960BindDropdown.groups[1].options.length,10);
 assert.match(s960BindDropdown.groups[0].options[0],/配置1.*12490F.*无卡.*进阶版/);
 assert.match(s960BindDropdown.groups[1].options[0],/配置1.*12490F.*无卡.*进阶版32G\+1T/);
 assert.ok(s960BindDropdown.groups.flatMap(g=>g.options).every(t=>!/^配置\s*1[1-9]|^配置\s*20/.test(t)),'手工绑定下拉选项不得出现假顺位前缀');
});

test('同店查询保留 SPU 原串、预设与旧定位优先，冲突不泄露商品',()=>{
 const spu='000123',payload={shop:SHOP_INTEL.name,productId:'123',spu};
 const rows=Array.from({length:21},(_,i)=>({id:'c'+i,shopId:'intel',productId:'wb',product:'样品',spu,
  skuId:i===20?'':String(i+1),name:i===20?'颜值升级包':'款式'+i,version:i<16?'一版':'二版',
  productUrl:'https://fxg.jinritemai.com/ffa/g/create?product_id=123'}));
 const request={shopId:'intel',payload};
 const result=bridgeLookup(request,[...rows,{...rows[0],shopId:'gigabyte',productId:'other'}]);
 assert.deepEqual(result.counts,[16,4]);assert.equal(result.spu,spu);assert.equal(result.configs.length,21);
 assert.equal(result.configs[16].versionIndex,1);assert.equal(result.configs[20].hasSku,false);
 assert.deepEqual(result.autoSkippedConfigIds,['c20']);
 // 链接商品 ID 唯一命中时，上市时间（m.spu）与工作台不同也必须放行返回 unique，绝不因上市时间差异拒收！
 assert.equal(bridgeLookup({...request,payload:{...payload,spu:'123'}},rows).status,'unique');
 assert.equal(bridgeLookup({...request,payload:{...payload,spu:''}},rows).status,'unique');
 assert.deepEqual(bridgeLookup({...request,payload:{...payload,productId:'999'}},rows),{status:'ambiguous'});
 assert.deepEqual(bridgeLookup(request,[...rows,{...rows[0],productId:'other'}]),{status:'ambiguous'});
 assert.deepEqual(bridgeLookup({...request,shopId:'gigabyte'},rows),{status:'unmatched'});
 assert.equal(bridgeLookup({...request,payload:{shop:payload.shop,spu}},rows).status,'unique');
 const presets={wb:{counts:[16,5],skippedConfigIds:[]}};
 assert.deepEqual(bridgeLookup({...request,presets},rows).counts,[16,5]);
 const saved={start:3,counts:[20,0],skippedConfigIds:['c20'],manualBindings:[{position:2,mode:'protect'}]};
 assert.deepEqual(bridgeLookup({...request,presets,records:{wb:saved}},rows).savedMap,{exists:true,layoutBands:[{count:20,gapAfter:0}],...saved});
});

test('首次显式跳过和手工保护经完整校验，冻结目标跟随手工绑定，已有差异不覆盖',()=>{
 const spu='100',rows=['11','22',''].map((skuId,i)=>({id:'c'+i,productId:'wb',shopId:'intel',product:'样品',skuId,spu,name:'配置'+i}));
 const product=products(rows,SHOP_INTEL)[0],m=makePayload({productId:spu,spu,skuIds:['11','22'],start:1,counts:[2,0]});
 m.skippedConfigIds=['c2'];m.manualBindings=[{position:1,mode:'protect'},{position:4,mode:'config',configId:'c0'}];
 m.detail=applyManualBindings(product,m.detail,m.start,m.counts,m.skippedConfigIds,m.manualBindings).detail;
 const decide=(payload,records={})=>bridgeDecision({shopId:'intel',payload,records},rows);
 const d=decide(m);assert.equal(d.status,'saved',d.reason);
 const frozen=buildFrozenLinkPlan({product,fullConfigs:rows,savedRecord:d.map,candidate:{shopId:'intel',workbenchProductId:'wb',allConfigs:true,configIds:[]},wantDetail:true,wantSku:true});
 assert.deepEqual(frozen.blockedReasons,[]);
 assert.deepEqual(frozen.targets.map(x=>[x.configId,x.position]).sort(),[['c0',4],['c1',2]]);
 assert.deepEqual(frozen.skippedItems.map(x=>x.configId),['c2']);
 assert.equal(decide(m,{wb:d.map}).status,'saved');
 for(const patch of [{manualBindings:[]},{skippedConfigIds:[]},{manual:true},{simulated:true},{skus:[{...m.skus[0],skuId:'777'}]}]){
  assert.equal(decide({...m,...patch},{wb:d.map}).status,'pending_review');
 }
 for(const patch of [{manualBindings:[{position:25,mode:'protect'}]},{skippedConfigIds:['c0']},{manualBindings:[{position:1,mode:'config',configId:'other'}]}]){
  assert.equal(decide({...m,...patch}).status,'pending_review');
 }
});

test('方式 A · bridgeLookup：交替双版商品透传完整规格简称、硬件摘要、版本名与工作台原序且不泄露裸 skuId',()=>{
 const spu='3836915120076881935';
 const cpus=['i5-12490F','i5-14490F','i5-13400F','i5-14600KF','i7-14700KF','U5 230F','U7 265K','R5 7500F','R7 7700','R7 9700X'];
 const rows=[];
 for(let i=0;i<10;i++){
  rows.push({
   id:`v1-${i}`,shopId:'intel',productId:'wb-s960',product:'s960无卡黑'+spu,spu,
   skuId:`900100${i}`,name:`配置${i+1}`,version:'进阶版',shortName:i===0?'配置1：12490F | 无卡 进阶版':'',
   workspaceOrder:i*2,
   parts:[{slot:'CPU',name:cpus[i],qty:1},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'},{slot:'内存',name:'16G DDR4',qty:1},{slot:'硬盘',name:'500G NVMe',qty:1}]
  });
  rows.push({
   id:`v2-${i}`,shopId:'intel',productId:'wb-s960',product:'s960无卡黑'+spu,spu,
   skuId:`900200${i}`,name:`配置${i+1}`,version:'进阶版32G+1T',shortName:'',
   workspaceOrder:i*2+1,
   parts:[{slot:'CPU',name:cpus[i],qty:1},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'},{slot:'内存',name:'32G DDR4',qty:1},{slot:'硬盘',name:'1T NVMe',qty:1}]
  });
 }
 const res=bridgeLookup({shopId:'intel',payload:{shop:SHOP_INTEL.name,productId:spu,spu}},rows);
 assert.equal(res.status,'unique');
 assert.deepEqual(res.versions,['进阶版','进阶版32G+1T']);
 assert.deepEqual(res.counts,[10,10]);
 assert.equal(res.configs.length,20);
 // 严格保持工作台原顺序（交替行绝不按版本名重排！），全部具备完整 shortName / hardwareSummary / version 且绝不泄露裸 skuId
 assert.equal(res.configs[0].number,1);
 assert.equal(res.configs[0].version,'进阶版');
 assert.equal(res.configs[0].versionIndex,0);
 assert.equal(res.configs[0].workspaceOrder,0);
 assert.equal(res.configs[0].shortName,'配置1：12490F | 无卡 进阶版');
 assert.match(res.configs[0].hardwareSummary,/12490F.*无卡/);
 assert.equal(res.configs[1].number,2);
 assert.equal(res.configs[1].version,'进阶版32G+1T');
 assert.equal(res.configs[1].versionIndex,1);
 assert.equal(res.configs[1].workspaceOrder,1);
 assert.match(res.configs[1].shortName,/配置1.*12490F.*无卡.*进阶版32G\+1T/);
 assert.match(res.configs[1].hardwareSummary,/12490F.*无卡/);
 assert.equal(res.configs[2].shortName.includes('14490F')&&res.configs[2].shortName.includes('进阶版'),true);
 assert.equal(res.versionRuns.length,20);
 assert.ok(res.configs.every(c=>c.hasSku===true&&!('skuId' in c)),'configs 不得泄露裸 skuId');
});

test('脚本桥双向回传：两种模板无内部键也不入队，真正未匹配仍可绑定',async t=>{
 const page=await pendingPage(t);
 page.setDefaultTimeout(5500);
 const result=await page.evaluate(async()=>{
  const h=window.pendingTest;
  const a='9070000000000000511',b='9070000000000000512',unknown='9070000000000000513';
  h.summariesByShop.intel=[
   {shopId:'intel',id:'qa-517-a',productId:'qa-tpl-a',product:'白色ATX',name:'模板配置A',spu:a,skuId:'7001',productCategory:'主机模板'},
   {shopId:'intel',id:'qa-517-b',productId:'qa-tpl-b',product:'黑色ATX',name:'模板配置B',spu:b,skuId:'7002',isTemplate:true},
   {shopId:'intel',id:'qa-517-c',productId:'qa-ordinary',product:'白色ATX',name:'普通配置',spu:'',skuId:''}
  ];
  const send=async(productId,wbId)=>{
   const payload=h.makeBridgePayload({productId,spu:productId,totalImages:2,start:1,counts:[1,0],wbId,seed:'qa'});
   // 伪造的页面标记、同名和空键都不能阻止普通商品进入待核。
   if(productId===unknown)Object.assign(payload,{isTemplate:true,productCategory:'主机模板',reason:'主机模板不参与详情图定位'});
   const requestId='roundtrip-'+productId;
   await h.realBridgeRequest({shopId:'intel',payload,requestId,records:{},lookup:false});
   const decision=h.calls.find(r=>r.action==='bridge-reply'&&r.requestId===requestId).decision;
   // 模拟 detail_bridge.rs 实际透传字段，不把自定义决策属性直接展开到回执中。
   h.emitResult({status:decision.status,reason:decision.reason,ok:false,
    local:{shopId:'intel',id:decision.id??null,payload,map:decision.map??null}});
   return {productId,status:decision.status,id:decision.id??null,reason:decision.reason};
  };
  const templates=[await send(a,'qa-tpl-a'),await send(b,'qa-tpl-b')];
  const templatePending=Number(document.body.dataset.detailLabPendingCount),templateToasts=h.toasts.slice();
  const ordinary=await send(unknown,'qa-ordinary');
  return {templates,templatePending,templateToasts,ordinary};
 });
 assert.equal(result.templatePending,0);
 assert.deepEqual(result.templateToasts,[]);
 assert.ok(result.templates.every(d=>d.status==='unmatched'&&d.id===null&&d.reason==='主机模板不参与详情图定位'));
 assert.equal(result.ordinary.status,'unmatched');
 assert.match(result.ordinary.reason,/手动指定/);
 await page.locator('#doudian-detail-map-sidebar-open').click();
 await page.locator('.dd-pending-card').first().waitFor();
 const evidence=await page.evaluate(()=>({
  pendingCount:Number(document.body.dataset.detailLabPendingCount),
  cards:[...window.pendingTest.sr().querySelectorAll('.dd-pending-card')].map(v=>v.textContent.trim()),
  writes:window.pendingTest.calls.filter(r=>['save','transfer-approve','transfer-takeover'].includes(r.action)).length
 }));
 assert.equal(evidence.pendingCount,1);
 assert.equal(evidence.cards.length,1);
 assert.ok(evidence.cards[0].includes(result.ordinary.productId));
 assert.equal(evidence.writes,0);
 assert.deepEqual(await page.locator('#dd-pending-bind-select option').evaluateAll(options=>options.map(o=>o.value)),['','qa-ordinary']);
 if(process.env.QA517_DIR){
  fs.writeFileSync(path.join(process.env.QA517_DIR,'mixed.json'),JSON.stringify({...result,...evidence},null,2));
  await page.screenshot({path:path.join(process.env.QA517_DIR,'mixed.png')});
 }
});

test('同号普通商品优先，模板按本店编辑链接和外部编号识别，不按上市时间猜测',()=>{
 const shopId='intel',payload={shop:SHOP_INTEL.name,productId:'00321',spu:'987',start:0};
 const request={shopId,payload,lookup:false,records:{}};
 const template={shopId,id:'a',productId:'template',isTemplate:true,spu:'',productUrl:'https://fxg.jinritemai.com/ffa/g/create?product_id=00321'};
 const ordinary={shopId,id:'b',productId:'ordinary',product:'白色ATX',name:'普通配置',spu:'987',skuId:'123'};
 assert.equal(bridgeDecision(request,[template,ordinary]).reason,'主机模板不参与详情图定位');
 assert.equal(bridgeLookup(request,[template,ordinary]).status,'unmatched');
 assert.equal(bridgeDecision(request,[template,{...ordinary,spu:'00321'}]).id,'ordinary');
 const onlyTemplate={...request,records:{template:{productId:'00321'}}};
 assert.equal(bridgeDecision(onlyTemplate,[template,ordinary]).reason,'主机模板不参与详情图定位');
 assert.equal(bridgeDecision(onlyTemplate,[ordinary]).status,'pending_review');
 assert.equal(bridgeDecision({...request,uncertain:[{external:'00321'}]},[template]).status,'pending_review');
 assert.equal(bridgeDecision(onlyTemplate,[template,{...ordinary,productId:'template'}]).status,'pending_review');
 for(const row of [{...template,shopId:'gigabyte'},{...template,productUrl:'',spu:'987'},{...template,productUrl:'',spu:''}]){
  assert.match(bridgeDecision(request,[row]).reason,/手动指定/);
 }
});

test('补拉只读本店快照，区分失败、空列表和补入，重试保留草稿，切店丢弃迟到回包',async t=>{
 const page=await pendingPage(t);
 page.setDefaultTimeout(5500);
 await page.click('#doudian-detail-map-sidebar-open');
 const tab=page.locator('#tab-pending'),retry=page.locator('#dd-pending-retry');
 await page.evaluate(()=>{window.pendingTest.pullError=true;});
 await tab.click();
 await retry.waitFor();
 assert.equal(await page.locator('#dd-pending-empty').isVisible(),false);
 assert.equal(await tab.getAttribute('aria-selected'),'false');
 await page.evaluate(()=>{window.pendingTest.pullError=false;});
 await retry.click();
 await page.locator('#dd-pending-empty').waitFor();
 assert.match(await page.locator('#dd-pending-empty').innerText(),/退出工作台/);
 await page.evaluate(()=>{
  const h=window.pendingTest,spu='3899000011112222333';
  const payload=h.makeBridgePayload({productId:spu,spu,totalImages:12,start:2,counts:[4,0],wbId:'wb-4',seed:'pull'});
  h.snapshot=[{uid:h.account,shop:h.shop.id,payload,id:'wb-4',receivedAtMs:new Date(2026,11,31,11,10).getTime(),
   reason:'定位版本已变化',scriptVersion:'0.3.9',conflict:{code:'VERSION_CONFLICT',status:409}}];
 });
 await tab.click();
 await page.locator('.dd-pending-card').waitFor();
 assert.match(await page.locator('#dd-pending-rail-time').innerText(),/11:10/);
 assert.match(await page.locator('#dd-pending-banner-reason').innerText(),/定位版本/);
 await page.locator('.dd-thumb').nth(3).click();
 const range=await page.locator('#dd-range-badge').innerText();
 assert.match(range,/4/);
 await page.evaluate(()=>{window.pendingTest.pullError=true;});
 await tab.click();await retry.waitFor();
 await page.evaluate(()=>{window.pendingTest.pullError=false;});
 await retry.click();await retry.waitFor({state:'hidden'});
 assert.equal(await page.locator('#dd-range-badge').innerText(),range);
 assert.equal(await page.locator('.dd-pending-card').count(),1);
 const request=await page.evaluate(()=>window.pendingTest.calls.find(c=>c.action==='bridge-pending'));
 assert.deepEqual([request.accountUid,request.shopId,request.all],['op-1','intel',true]);
 await page.evaluate(()=>{window.pendingTest.pausePull=true;});
 await tab.click();
 await page.waitForFunction(()=>!!window.pendingTest.resumePull);
 await page.evaluate(()=>{
  const h=window.pendingTest;
  h.switchShop({id:'gigabyte',name:'技嘉旗舰店'});h.resumePull();
 });
 assert.equal(await page.evaluate(()=>document.body.dataset.detailLabPendingCount),'0');
 assert.equal(await page.evaluate(()=>window.pendingTest.calls.some(c=>['save','transfer-takeover'].includes(c.action))),false);
});

test('重启不从本地存储复活待核对，原接收时间不会被补拉覆盖',()=>{
 const queue=createPendingReviewStore();
 const entry={id:'x',payload:{productId:'123'},receivedAtMs:1798686600000};
 queue.upsertLegacyPending('a','intel',entry);
 assert.equal(queue.list('a','intel')[0].receivedAt,new Date(entry.receivedAtMs).toISOString());
 assert.equal(createPendingReviewStore().count('a','intel'),0);
});
