// 事项 #423 方案 A Step 2 回归测试：
// 1) NAS expectedVersion / sourceKind 契约、元信息刷新、409/503 明文化与一键刷新、预设 includeNasMeta；
// 2) 全店总览「去抖店重定」与换图重定位弹窗复用白名单安全外链；
// 3) 精简「更多 ▾」菜单：不含已移除的 4 项入口与悬空分割线，保留项在浅/深双主题下可见、无 console error 且可正常开合；
// 4) 保留「测试版」标注与 AUTO_LINK_BATCH_EDIT_TASKS === true；
// 5) 价格/SKU 表整链粘贴自动跳过无 SKU 颜值/升级包 3 场景实机验证；
// 6) 浅/深双主题对比度 >= 4.5 且 0 横向溢出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {
 analyzeLocalImportScan,
 bridgeDecision,
 bridgeLookup,
 buildDoudianEditUrl,
 createPendingReviewStore,
 extractNasVersion,
 formatDetailLabError,
 gapOffsetsFromLayoutBands,
 layoutBandsFromGapOffsets,
 parseDetailLabError,
 plan,
 products,
 stripNasMeta,
 validate
} from '../public/workbench/detail-map-model.js';
import {canonicalJson} from '../public/workbench/detail-map-ui.js';
import {AUTO_LINK_BATCH_EDIT_TASKS} from '../public/workbench/detail-replace-model.js';

const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};
const TINY_PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64');

/** 严格模拟 PostgreSQL jsonb 递归重排所有对象键（短键优先，同长按字典序）。 */
function pgJsonbReorder(v){
 if(v===null||typeof v!=='object')return v;
 if(Array.isArray(v))return v.map(pgJsonbReorder);
 const out={};
 for(const k of Object.keys(v).sort((a,b)=>(a.length-b.length)||(a<b?-1:a>b?1:0))){
  if(v[k]!==undefined)out[k]=pgJsonbReorder(v[k]);
 }
 return out;
}

function makeDetail(count,prefix='img'){
 return Array.from({length:count},(_,i)=>({
  position:i+1,
  url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${prefix}-${i+1}.png`,
  pending:false
 }));
}

function makeFullMap({shop=SHOP_INTEL.name,shopId='intel',workbenchProductId='wb-1',productId='3836000001',spu='888001',start=2,counts=[2,0],detailCount=5,skuIds=['10001','10002'],extra={}}={}){
 const raw=makeDetail(detailCount,`m-${workbenchProductId}`);
 const slotted=plan(raw,start,counts);
 return {
  schema:'doudian.detail-map.v1',
  shop,
  shopId,
  workbenchProductId,
  productId,
  doudianProductId:productId,
  spu,
  actualSpu:spu,
  detected:{shop,productId,spu},
  specs:[{name:'配置',values:skuIds.map((_,i)=>'配置'+(i+1))}],
  skus:skuIds.map((skuId,i)=>({skuId,names:['配置'+(i+1)],images:[raw[0].url]})),
  shared:[],
  warnings:[],
  source:'表单',
  loaded:detailCount,
  pending:false,
  start,
  counts,
  detail:slotted,
  confirmedAt:'2026-12-24T07:00:00Z',
  ...extra
 };
}

test('单元 ① · parseDetailLabError 与 formatDetailLabError 严格覆盖 409/503 契约错误码',()=>{
 const versionConflictObj={
  status:409,
  code:'VERSION_CONFLICT',
  details:{current:{version:'2',updated_by_name:'合成运营',updated_at:'2026-12-24T08:16:42.163Z'}},
  current:{version:'2',updated_by_name:'合成运营',updated_at:'2026-12-24T08:16:42.163Z'},
  internalId:null
 };
 for(const input of [versionConflictObj,JSON.stringify(versionConflictObj),new Error(JSON.stringify(versionConflictObj))]){
  const parsed=parseDetailLabError(input);
  assert.equal(parsed.code,'VERSION_CONFLICT');
  assert.equal(parsed.status,409);
  assert.equal(parsed.current.updated_by_name,'合成运营');
  const text=formatDetailLabError(input);
  assert.match(text,/该商品定位刚被 合成运营 于 2026-12-24 \d{2}:\d{2} 更新，为防覆盖已拦截本次保存/);
 }

 const deletedConflict={status:409,code:'VERSION_CONFLICT',details:{current:null},current:null,internalId:null};
 assert.match(formatDetailLabError(JSON.stringify(deletedConflict)),/版本已变化或已被删除/);

 const extConflict={status:409,code:'EXTERNAL_ID_CONFLICT',details:{internal_id:'a'},current:null,internalId:'a'};
 assert.equal(parseDetailLabError(JSON.stringify(extConflict)).internalId,'a');
 assert.equal(formatDetailLabError(JSON.stringify(extConflict)),'该抖店商品编号已被本店另一条链接占用（a），请核对后再试');

 const extMismatch={status:409,code:'EXTERNAL_ID_MISMATCH',details:{},current:null,internalId:null};
 assert.equal(formatDetailLabError(JSON.stringify(extMismatch)),'当前链接已绑定原有抖店商品编号，不可直接跨商品编号覆盖');

 const notInstalled={status:503,code:'NAS_DETAIL_MAPS_NOT_INSTALLED',details:{},current:null,internalId:null};
 assert.equal(formatDetailLabError(JSON.stringify(notInstalled)),'部门 NAS 服务端尚未安装详情图定位表，请先完成服务端迁移后再保存');

 assert.equal(AUTO_LINK_BATCH_EDIT_TASKS,true,'必须保持开启批量改件关联');
 assert.equal(buildDoudianEditUrl('3836915120076881935'),'https://fxg.jinritemai.com/ffa/g/create?product_id=3836915120076881935');
 assert.equal(buildDoudianEditUrl('abc'),'');
});

test('单元 ② · analyzeLocalImportScan 严格按 workbenchProductId 匹配（支持同店同 SPU 两链共存）并准确输出 4 分类与预设',()=>{
 const summaries=[
  // 同店同 SPU=888001 的两条不同工作台链接 wb-spu-a 与 wb-spu-b
  {id:'c-a1',shopId:'intel',productId:'wb-spu-a',product:'同SPU主链A',spu:'888001',skuId:'11001',name:'配置1',version:'进阶版',shortName:'配置1'},
  {id:'c-a2',shopId:'intel',productId:'wb-spu-a',product:'同SPU主链A',spu:'888001',skuId:'11002',name:'配置2',version:'进阶版',shortName:'配置2'},
  {id:'c-b1',shopId:'intel',productId:'wb-spu-b',product:'同SPU备链B',spu:'888001',skuId:'12001',name:'配置1',version:'进阶版',shortName:'配置1'},
  {id:'c-b2',shopId:'intel',productId:'wb-spu-b',product:'同SPU备链B',spu:'888001',skuId:'12002',name:'配置2',version:'进阶版',shortName:'配置2'},
  // 完全一致链接 wb-same
  {id:'c-s1',shopId:'intel',productId:'wb-same',product:'一致商品',spu:'888002',skuId:'13001',name:'配置1',version:'进阶版',shortName:'配置1'},
  {id:'c-s2',shopId:'intel',productId:'wb-same',product:'一致商品',spu:'888002',skuId:'13002',name:'配置2',version:'进阶版',shortName:'配置2'},
  // 存在差异链接 wb-diff
  {id:'c-d1',shopId:'intel',productId:'wb-diff',product:'差异商品',spu:'888003',skuId:'14001',name:'配置1',version:'进阶版',shortName:'配置1'},
  {id:'c-d2',shopId:'intel',productId:'wb-diff',product:'差异商品',spu:'888003',skuId:'14002',name:'配置2',version:'进阶版',shortName:'配置2'},
  // 抖店编号被另一条 NAS 链接占用的链接 wb-ext-conflict
  {id:'c-e1',shopId:'intel',productId:'wb-ext-conflict',product:'外部ID冲突商品',spu:'888004',skuId:'15001',name:'配置1',version:'进阶版',shortName:'配置1'},
  {id:'c-e2',shopId:'intel',productId:'wb-ext-conflict',product:'外部ID冲突商品',spu:'888004',skuId:'15002',name:'配置2',version:'进阶版',shortName:'配置2'}
 ];
 const prods=products(summaries,SHOP_INTEL);
 const nasSame=makeFullMap({
  workbenchProductId:'wb-same',productId:'3836000003',spu:'888002',start:2,counts:[2,0],
  skuIds:['13001','13002'],
  extra:{nasVersion:'4',version:'4',updatedByName:'测试运营',updatedAt:'2026-12-24T08:00:00Z'}
 });
 // 本地同图带转码后缀与 /obj/ 前缀，归一化后应判定为完全一致
 const localSame={
  ...stripNasMeta(nasSame),
  detail:nasSame.detail.map(s=>({...s,url:s.url.replace('/ecom-shop-material/','/obj/ecom-shop-material/')+'~tplv-noop.image'}))
 };
 const nasDiff=makeFullMap({
  workbenchProductId:'wb-diff',productId:'3836000004',spu:'888003',start:1,counts:[2,0],
  skuIds:['14001','14002'],
  extra:{nasVersion:'5',version:'5',updatedByName:'历史运营',updatedAt:'2026-12-24T07:30:00Z'}
 });
 const localDiff=makeFullMap({
  workbenchProductId:'wb-diff',productId:'3836000004',spu:'888003',start:3,counts:[2,0],
  skuIds:['14001','14002']
 });

 const scanResult={
  cancelled:false,
  rootDir:'D:\\sample-old-maps',
  maps:[
   {path:'D:\\sample-old-maps\\intel\\maps\\wb-spu-a.json',shopId:'intel',workbenchProductId:'wb-spu-a',body:makeFullMap({workbenchProductId:'wb-spu-a',productId:'3836000001',spu:'888001',skuIds:['11001','11002']})},
   {path:'D:\\sample-old-maps\\intel\\maps\\wb-spu-b.json',shopId:'intel',workbenchProductId:'wb-spu-b',body:makeFullMap({workbenchProductId:'wb-spu-b',productId:'3836000002',spu:'888001',skuIds:['12001','12002']})},
   {path:'D:\\sample-old-maps\\intel\\maps\\wb-same.json',shopId:'intel',workbenchProductId:'wb-same',body:localSame},
   {path:'D:\\sample-old-maps\\intel\\maps\\wb-diff.json',shopId:'intel',workbenchProductId:'wb-diff',body:localDiff},
   // 故意使用已被 wb-same 占用的 3836000003
   {path:'D:\\sample-old-maps\\intel\\maps\\wb-ext-conflict.json',shopId:'intel',workbenchProductId:'wb-ext-conflict',body:makeFullMap({workbenchProductId:'wb-ext-conflict',productId:'3836000003',spu:'888004',skuIds:['15001','15002']})},
   // 已归档/未匹配链接
   {path:'D:\\sample-old-maps\\intel\\maps\\wb-archived.json',shopId:'intel',workbenchProductId:'wb-archived',body:makeFullMap({workbenchProductId:'wb-archived',productId:'3836000099',spu:'888099'})}
  ],
  presets:[
   {path:'D:\\sample-old-maps\\intel\\presets\\wb-spu-a.json',shopId:'intel',workbenchProductId:'wb-spu-a',body:{counts:[2,0],skippedConfigIds:[]}},
   {path:'D:\\sample-old-maps\\intel\\presets\\wb-same.json',shopId:'intel',workbenchProductId:'wb-same',body:{counts:[2,0],skippedConfigIds:[]}},
   {path:'D:\\sample-old-maps\\intel\\presets\\wb-diff.json',shopId:'intel',workbenchProductId:'wb-diff',body:{counts:[1,0],skippedConfigIds:['c-d2']}}
  ],
  invalidFiles:[
   {path:'D:\\sample-old-maps\\intel\\maps\\broken.json',reason:'JSON 无效'}
  ]
 };

 const analysis=analyzeLocalImportScan({
  shopId:'intel',
  scanResult,
  productsList:prods,
  nasRecords:{'wb-same':nasSame,'wb-diff':nasDiff},
  nasPresets:{
   'wb-same':{counts:[2,0],skippedConfigIds:[],nasVersion:'1'},
   'wb-diff':{counts:[2,0],skippedConfigIds:[],nasVersion:'3',updatedByName:'预设运营',updatedAt:'2026-12-24T06:00:00Z'}
  }
 });

 // 同店同 SPU 两条链必须共存且都在「直接新增」默认勾选
 assert.deepEqual(analysis.maps.create.map(x=>x.workbenchProductId),['wb-spu-a','wb-spu-b']);
 assert.ok(analysis.maps.create.every(x=>x.selected&&x.selectable&&x.nasVersion===null));

 // 完全一致自动跳过
 assert.deepEqual(analysis.maps.same.map(x=>x.workbenchProductId),['wb-same']);
 assert.equal(analysis.maps.same[0].selectable,false);

 // 存在差异：wb-diff 可选覆盖默认不勾；wb-ext-conflict 标红拦截不可勾选
 assert.equal(analysis.maps.diff.length,2);
 const diffItem=analysis.maps.diff.find(x=>x.workbenchProductId==='wb-diff');
 assert.equal(diffItem.selected,false);
 assert.equal(diffItem.selectable,true);
 assert.equal(diffItem.blocked,false);
 assert.equal(diffItem.nasVersion,'5');
 assert.equal(diffItem.nasSummary.updatedByName,'历史运营');

 const conflictItem=analysis.maps.diff.find(x=>x.workbenchProductId==='wb-ext-conflict');
 assert.equal(conflictItem.blocked,true);
 assert.equal(conflictItem.selectable,false);
 assert.equal(conflictItem.selected,false);
 assert.equal(conflictItem.blockCode,'EXTERNAL_ID_CONFLICT');
 assert.match(conflictItem.blockReason,/3836000003.*一致商品/);

 // 未匹配与无效文件完整保留
 assert.equal(analysis.unmatchedOrInvalid.length,2);
 assert.ok(analysis.unmatchedOrInvalid.some(x=>x.fileName==='broken.json'));
 assert.ok(analysis.unmatchedOrInvalid.some(x=>x.workbenchProductId==='wb-archived'));

 // 预设 3 类准确
 assert.deepEqual(analysis.presets.create.map(x=>x.workbenchProductId),['wb-spu-a']);
 assert.deepEqual(analysis.presets.same.map(x=>x.workbenchProductId),['wb-same']);
 assert.deepEqual(analysis.presets.diff.map(x=>[x.workbenchProductId,x.nasVersion,x.selected]),[['wb-diff','3',false]]);

 // pendingStore 保留 conflict 详情
 const store=createPendingReviewStore();
 store.recordResult('op-1',{
  status:'pending_review',
  reason:'定位记录或商品绑定已变化，请重新核对',
  conflict:{status:409,code:'VERSION_CONFLICT',current:{version:'2',updated_by_name:'合成运营',updated_at:'2026-12-24T08:16:42.163Z'}},
  local:{shopId:'intel',id:'wb-diff',payload:localDiff}
 });
 assert.equal(store.list('op-1','intel')[0].conflict.code,'VERSION_CONFLICT');
});

async function measureContrastAndOverflow(page,theme,getRootAndSelectors){
 return page.evaluate(async({th,fnBody})=>{
  document.documentElement.dataset.workbenchTheme=th;
  document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
  const host=[...document.body.children].find(el=>el.shadowRoot);
  if(host)host.dataset.workbenchTheme=th;
  await new Promise(r=>setTimeout(r,140));
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const parse=str=>{
   const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
   return m?[Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])]:null;
  };
  const blend=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
  const effectiveBg=el=>{
   const chain=[];let cur=el;
   while(cur&&cur.nodeType===1){chain.push(cur);cur=cur.parentElement||cur.getRootNode()?.host||null;}
   let bg=th==='dark'?[25,25,25,1]:[244,244,242,1];
   for(let i=chain.length-1;i>=0;i--){const c=parse(getComputedStyle(chain[i]).backgroundColor);if(c&&c[3]>0)bg=blend(c,bg);}
   return bg;
  };
  const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
  const {container,targets}=new Function('sr','doc',fnBody)(host?.shadowRoot,document);
  const results=targets.filter(t=>t.el&&!t.el.hidden&&t.el.offsetParent!==null).map(({label,el})=>{
   const bg=effectiveBg(el),fg=parse(getComputedStyle(el).color);
   const l1=lum(blend(fg,bg)),l2=lum(bg);
   return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
  });
  return {
   minRatio:results.length?Math.min(...results.map(x=>x.ratio)):21,
   worst:results.length?results.reduce((a,b)=>a.ratio<=b.ratio?a:b):null,
   overflow:container?Math.max(0,container.scrollWidth-container.clientWidth):0
  };
 },{th:theme,fnBody:getRootAndSelectors});
}

test('实机 Playwright ① · NAS CAS 契约、409/503 明文化与刷新、预设 includeNasMeta、待核对冲突、去抖店重定外链与双主题对比度',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:880}});
 const page=await context.newPage();
 const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
 await page.route('https://test.invalid/**',async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/'){
   await route.fulfill({
    status:200,
    contentType:'text/html; charset=utf-8',
    body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
     <div class="product-heading"></div>
     <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
     <button id="edit-product">编辑</button>
    </body></html>`
   });
   return;
  }
  const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
  const file=path.join(rootDir,rel);
  const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
 });
 await page.route('https://p3-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
 await page.goto('https://test.invalid/');

 const init=await page.evaluate(async reorderSrc=>{
  const pgJsonbReorder=new Function('return ('+reorderSrc+')')();
  const {install}=await import('https://test.invalid/detail-map-ui.js');
  const {plan}=await import('https://test.invalid/detail-map-model.js');
  const shop={id:'intel',name:'英特尔官方旗舰店'};
  const spu1='3836915120076881935';
  const spu2='3836915120076881936';
  const summaries=[
   {id:'c1',shopId:'intel',productId:'wb-1',product:'主推主机A',spu:spu1,skuId:'383610001',name:'配置1',version:'进阶版',shortName:'配置1',price:3999,nasVersion:1,workspaceOrder:1},
   {id:'c2',shopId:'intel',productId:'wb-1',product:'主推主机A',spu:spu1,skuId:'383610002',name:'配置2',version:'进阶版',shortName:'配置2',price:4299,nasVersion:1,workspaceOrder:2},
   {id:'c3',shopId:'intel',productId:'wb-2',product:'主推主机B',spu:spu2,skuId:'383620001',name:'配置1',version:'进阶版',shortName:'配置1',price:4999,nasVersion:1,workspaceOrder:1},
   {id:'c4',shopId:'intel',productId:'wb-2',product:'主推主机B',spu:spu2,skuId:'',name:'颜值升级包',version:'进阶版',shortName:'升级包',price:0,nasVersion:1,workspaceOrder:2}
  ];
  const nasDb=new Map();
  const nasPresets=new Map();
  const calls=[];
  const openedUrls=[];
  const toasts=[];
  let bridgeRequestCb=null,bridgeResultCb=null;
  let nextSaveError=null;

  window.detailLabOpenDoudianEdit=async url=>{openedUrls.push(url);return {ok:true,url};};
  window.detailLabBridgeEvents=async(reqCb,resCb)=>{bridgeRequestCb=reqCb;bridgeResultCb=resCb;};

  install({
   allowed:()=>true,
   shop:()=>shop,
   product:()=>'wb-1',
   account:()=>'op-nas-1',
   readIndex:async()=>({summaries}),
   invoke:async req=>{
    calls.push(structuredClone(req));
    if(req.action==='bridge-pending'&&req.all)return [];
    if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'nas',acceptance:false,appVersion:'0.2.92'};
    if(req.action==='relations')return [];
    if(req.action==='probe-login')return {logged:true,hasProfile:true,shop:shop.name};
    if(req.action==='read-many'){
     const records={};
     for(const id of req.workbenchProductIds)if(nasDb.has(id))records[id]=pgJsonbReorder(structuredClone(nasDb.get(id)));
     return {records};
    }
    if(req.action==='read'){
     return nasDb.has(req.workbenchProductId)?pgJsonbReorder(structuredClone(nasDb.get(req.workbenchProductId))):null;
    }
    if(req.action==='read-preset'){
     return nasPresets.has(req.workbenchProductId)?pgJsonbReorder(structuredClone(nasPresets.get(req.workbenchProductId))):null;
    }
    if(req.action==='save-preset'){
     const cur=nasPresets.get(req.workbenchProductId)||null;
     const nextVer=cur?String(Number(cur.nasVersion)+1):'1';
     const stored=pgJsonbReorder({
      ...structuredClone(req.preset),
      nasVersion:nextVer,
      version:nextVer,
      updatedByName:'合成运营',
      updatedAt:'2026-12-24T08:16:42.177Z',
      previousSnapshot:null
     });
     nasPresets.set(req.workbenchProductId,stored);
     return structuredClone(stored);
    }
    if(req.action==='save'){
     if(nextSaveError){
      const err=nextSaveError;nextSaveError=null;
      throw err;
     }
     const cur=nasDb.get(req.workbenchProductId)||null;
     const curVer=cur?String(cur.nasVersion):null;
     const expVer=req.expectedVersion==null?null:String(req.expectedVersion);
     if(curVer!==expVer){
      throw JSON.stringify({
       status:409,
       code:'VERSION_CONFLICT',
       details:{current:cur?{version:cur.nasVersion,updated_by_name:cur.updatedByName,updated_at:cur.updatedAt}:null},
       current:cur?{version:cur.nasVersion,updated_by_name:cur.updatedByName,updated_at:cur.updatedAt}:null,
       internalId:null
      });
     }
     const nextVer=cur?String(Number(cur.nasVersion)+1):'1';
     const stored=pgJsonbReorder({
      ...structuredClone(req.map),
      nasVersion:nextVer,
      version:nextVer,
      updatedByName:'合成运营',
      updatedAt:'2026-12-24T08:16:42.163Z',
      previousSnapshot:cur?pgJsonbReorder(structuredClone(cur)):null
     });
     nasDb.set(req.workbenchProductId,stored);
     if(req.includeBackfill){
      return {stored:structuredClone(stored),backfill:{urlUpdated:false,spuUpdated:false,urlSkipped:'local-only',spuSkipped:'local-only'}};
     }
     return structuredClone(stored);
    }
    if(req.action==='background'){
     const pid=req.doudianProductId||spu1;
     return {
      schema:'doudian.detail-map.v1',
      productId:pid,shop:shop.name,spu:pid,actualSpu:pid,
      detected:{productId:pid,shop:shop.name,spu:pid},
      source:'表单',
      skus:[
       {skuId:'383610001',names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/s1.png']},
       {skuId:'383610002',names:['配置2'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/s2.png']}
      ],
      specs:[],shared:[],warnings:[],loaded:5,pending:false,
      detail:[1,2,3,4,5].map(n=>({position:n,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/d-${n}.png`,pending:false}))
     };
    }
    return {};
   },
   toast:msg=>toasts.push(msg)
  });

  const host=[...document.body.children].find(el=>el.shadowRoot);
  const sr=host.shadowRoot;
  await new Promise(resolve=>{const l=sr.querySelector('link');if(!l)return resolve();l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});
  await new Promise(r=>setTimeout(r,40));

  window.__step2={
   sr,calls,nasDb,nasPresets,openedUrls,toasts,
   setNextSaveError:e=>{nextSaveError=e;},
   emitBridgeResult:res=>bridgeResultCb?.(res),
   simulateExternalUpdate:wbId=>{
    const cur=nasDb.get(wbId);
    const nextDetail=plan(cur.detail.map(r=>({url:r.url})),3,cur.counts);
    nasDb.set(wbId,pgJsonbReorder({
     ...structuredClone(cur),
     start:3,
     detail:nextDetail,
     nasVersion:String(Number(cur.nasVersion)+1),
     version:String(Number(cur.nasVersion)+1),
     updatedByName:'同事李四',
     updatedAt:'2026-12-24T09:05:00.000Z'
    }));
   }
  };

  return {
   entryTag:document.querySelector('#doudian-detail-map-open .dd-entry-tag')?.textContent,
   sidebarTag:document.querySelector('#doudian-detail-map-sidebar-open .dd-entry-tag')?.textContent,
   replaceTag:document.querySelector('#doudian-detail-replace-sidebar-open .dd-entry-tag')?.textContent,
   dialogPill:sr.getElementById('dd-mode-pill')?.textContent,
   autoLink:window.detailReplaceAutoLinkBatchTasks()
  };
 },pgJsonbReorder.toString());

 assert.equal(init.entryTag,'测试版');
 assert.equal(init.sidebarTag,'测试版');
 assert.equal(init.replaceTag,'测试版');
 assert.equal(init.dialogPill,'测试版');
 assert.equal(init.autoLink,true);

 // 1) 打开单品定位：新建保存（expectedVersion: null, sourceKind: 'manual_ui'），核验 NAS 共享库标注与最后更新人/时间
 const stepCreate=await page.evaluate(async()=>{
  const {sr,calls}=window.__step2;
  document.getElementById('doudian-detail-map-open').click();
  await new Promise(r=>setTimeout(r,120));
  sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
  await new Promise(r=>setTimeout(r,40));
  const cb=sr.getElementById('dd-confirm-ok');
  if(!cb.checked)cb.click();
  const backfillNoteBeforeSave=sr.getElementById('dd-url-backfill').textContent;
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,120));
  const saveCall=calls.find(c=>c.action==='save');
  const readPresetCall=calls.find(c=>c.action==='read-preset');
  return {
   backfillNoteBeforeSave,
   expectedVersion:saveCall.expectedVersion,
   sourceKind:saveCall.sourceKind,
   hasNasMetaInMap:'nasVersion' in saveCall.map,
   includeNasMeta:readPresetCall?.includeNasMeta,
   savedCardTitle:sr.getElementById('dd-saved-card-title').textContent,
   savedSummary:sr.getElementById('dd-saved-summary').textContent,
   previewMeta:sr.getElementById('dd-preview-meta').textContent,
   footMsg:sr.getElementById('dd-foot-msg').textContent
  };
 });

 assert.match(stepCreate.backfillNoteBeforeSave,/部门 NAS 共享库 · 全员同步/);
 assert.doesNotMatch(stepCreate.backfillNoteBeforeSave,/仅本机/);
 assert.equal(stepCreate.expectedVersion,null,'新建保存必须显式传 expectedVersion: null');
 assert.equal(stepCreate.sourceKind,'manual_ui');
 assert.equal(stepCreate.hasNasMetaInMap,false);
 assert.equal(stepCreate.includeNasMeta,true,'read-preset 必须显式携带 includeNasMeta: true');
 assert.match(stepCreate.savedCardTitle,/部门 NAS 共享库 · 全员同步/);
 assert.match(stepCreate.savedSummary,/合成运营/);
 assert.match(stepCreate.previewMeta,/部门 NAS 共享库 · 全员同步/);
 assert.match(stepCreate.previewMeta,/合成运营.*2026-12-24/);
 assert.match(stepCreate.footMsg,/部门 NAS 共享库 · 全员同步/);

 // 2) 模拟同事并发更新到 v2 -> 再次保存携带 v1 触发 409 VERSION_CONFLICT -> 显示中文提示与「刷新读取最新定位」按钮 -> 刷新后再保存成功
 const stepConflict=await page.evaluate(async()=>{
  const {sr,calls,simulateExternalUpdate}=window.__step2;
  simulateExternalUpdate('wb-1');
  sr.querySelectorAll('#dd-grid .dd-thumb')[0].click();
  await new Promise(r=>setTimeout(r,40));
  const cb=sr.getElementById('dd-confirm-ok');
  if(!cb.checked)cb.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,100));
  const alertText=sr.getElementById('dd-alerts').textContent;
  const refreshBtnExists=Boolean(sr.getElementById('dd-conflict-refresh'));
  const firstUpdateCall=calls.filter(c=>c.action==='save').at(-1);
  return {
   alertText,
   refreshBtnExists,
   attemptedExpectedVersion:firstUpdateCall.expectedVersion
  };
 });

 assert.equal(stepConflict.attemptedExpectedVersion,'1');
 assert.match(stepConflict.alertText,/该商品定位刚被 同事李四 于 2026-12-24 \d{2}:\d{2} 更新，为防覆盖已拦截本次保存/);
 assert.equal(stepConflict.refreshBtnExists,true);

 // 双主题对比度 >= 4.5 与 0 溢出检查（409 冲突提示条与刷新按钮）
 for(const theme of ['light','dark']){
  const m=await measureContrastAndOverflow(page,theme,`
   return {
    container: sr.getElementById('doudian-detail-dialog'),
    targets: [
     {label:'alert', el: sr.getElementById('dd-alerts')},
     {label:'refreshBtn', el: sr.getElementById('dd-conflict-refresh')}
    ]
   };
  `);
  assert.ok(m.minRatio>=4.5,`conflict@${theme} 对比度不足：${m.worst?.label}=${m.minRatio.toFixed(2)}`);
  assert.ok(m.overflow<=1,`conflict@${theme} 横向溢出=${m.overflow}`);
 }

 // 点击「刷新读取最新定位」-> 读回 v2 -> 再保存应发 expectedVersion: '2' 并升到 v3
 const stepAfterRefresh=await page.evaluate(async()=>{
  const {sr,calls}=window.__step2;
  sr.getElementById('dd-conflict-refresh').click();
  await new Promise(r=>setTimeout(r,100));
  // 刷新只切换已存基线，当前采集仍留在预览中。
  const afterRefreshMeta=sr.getElementById('dd-saved-summary').textContent;
  sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
  await new Promise(r=>setTimeout(r,40));
  const cb=sr.getElementById('dd-confirm-ok');
  if(!cb.checked)cb.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,120));
  const lastSave=calls.filter(c=>c.action==='save').at(-1);
  return {
   afterRefreshMeta,
   nextExpectedVersion:lastSave.expectedVersion,
   finalMeta:sr.getElementById('dd-preview-meta').textContent
  };
 });
 assert.match(stepAfterRefresh.afterRefreshMeta,/同事李四.*v2/);
 assert.equal(stepAfterRefresh.nextExpectedVersion,'2');
 assert.match(stepAfterRefresh.finalMeta,/合成运营.*v3/);

 // 3) 验证 503 NAS_DETAIL_MAPS_NOT_INSTALLED 与 409 EXTERNAL_ID_CONFLICT / EXTERNAL_ID_MISMATCH 清晰中文提示
 const stepErrors=await page.evaluate(async()=>{
  const {sr,setNextSaveError}=window.__step2;
  const out={};
  for(const [k,payload] of [
   ['notInstalled',JSON.stringify({status:503,code:'NAS_DETAIL_MAPS_NOT_INSTALLED',details:{},current:null,internalId:null})],
   ['extConflict',JSON.stringify({status:409,code:'EXTERNAL_ID_CONFLICT',details:{internal_id:'wb-2'},current:null,internalId:'wb-2'})],
   ['extMismatch',JSON.stringify({status:409,code:'EXTERNAL_ID_MISMATCH',details:{},current:null,internalId:null})]
  ]){
   setNextSaveError(payload);
   sr.querySelectorAll('#dd-grid .dd-thumb')[0].click();
   await new Promise(r=>setTimeout(r,30));
   const cb=sr.getElementById('dd-confirm-ok');
   if(!cb.checked)cb.click();
   sr.getElementById('btn-save-db').click();
   await new Promise(r=>setTimeout(r,80));
   out[k]=sr.getElementById('dd-alerts').textContent;
  }
  return out;
 });
 assert.match(stepErrors.notInstalled,/部门 NAS 服务端尚未安装详情图定位表，请先完成服务端迁移后再保存/);
 assert.match(stepErrors.extConflict,/该抖店商品编号已被本店另一条链接占用（wb-2），请核对后再试/);
 assert.match(stepErrors.extMismatch,/当前链接已绑定原有抖店商品编号，不可直接跨商品编号覆盖/);

 // 4) 切到上新定位测试未保存商品 wb-2 的预设保存：首次 expectedVersion: null，第二次 expectedVersion: '1'
 const stepPreset=await page.evaluate(async()=>{
  const {sr,calls}=window.__step2;
  sr.getElementById('dd-compact-prod-select').value='wb-2';
  sr.getElementById('dd-compact-prod-select').dispatchEvent(new Event('change'));
  await new Promise(r=>setTimeout(r,40));
  const discard=sr.getElementById('dd-discard');
  if(sr.getElementById('dd-guard').open)discard.click();
  await new Promise(r=>setTimeout(r,80));
  sr.getElementById('tab-publish').click();
  await new Promise(r=>setTimeout(r,80));
  sr.getElementById('dd-skip-toggle').click();
  const cbs=[...sr.querySelectorAll('#dd-skip-list input[type="checkbox"]')];
  // 取消跳过升级包 -> 触发首次 save-preset (expectedVersion: null)
  cbs.find(x=>x.value==='c4').click();
  await new Promise(r=>setTimeout(r,80));
  // 再次跳过升级包 -> 触发二次 save-preset (expectedVersion: '1')
  cbs.find(x=>x.value==='c4').click();
  await new Promise(r=>setTimeout(r,80));
  return calls.filter(c=>c.action==='save-preset').map(c=>({
   expectedVersion:c.expectedVersion,
   sourceKind:c.sourceKind,
   preset:c.preset
  }));
 });
 assert.equal(stepPreset.length,2);
 assert.equal(stepPreset[0].expectedVersion,null);
 assert.equal(stepPreset[0].sourceKind,'manual_ui');
 assert.equal(stepPreset[1].expectedVersion,'1');
 assert.equal(stepPreset[1].sourceKind,'manual_ui');

 // 5) 脚本待核对（带 409 conflict）展示对方更新人/时间，并按最新 nasVersion + sourceKind: 'script_bridge' 保存
 const stepPending=await page.evaluate(async()=>{
  const {sr,calls,emitBridgeResult,nasDb}=window.__step2;
  const cur=nasDb.get('wb-1');
  emitBridgeResult({
   status:'pending_review',
   reason:'定位记录或商品绑定已变化，请重新核对',
   conflict:{
    status:409,
    code:'VERSION_CONFLICT',
    current:{version:cur.nasVersion,updated_by_name:'合成运营',updated_at:'2026-12-24T08:16:42.163Z'}
   },
   matchedProductName:'主推主机A',
   shopName:'英特尔官方旗舰店',
   imageCount:5,
   local:{
    shopId:'intel',
    id:'wb-1',
    payload:{...cur,start:1}
   }
  });
  await new Promise(r=>setTimeout(r,60));
  sr.getElementById('tab-pending').click();
  await new Promise(r=>setTimeout(r,100));
  const conflictBoxText=sr.getElementById('dd-pending-banner-conflict').textContent;
  const cb=sr.getElementById('dd-confirm-ok');
  if(!cb.checked)cb.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,120));
  const lastSave=calls.filter(c=>c.action==='save').at(-1);
  return {
   conflictBoxText,
   expectedVersion:lastSave.expectedVersion,
   sourceKind:lastSave.sourceKind
  };
 });
 assert.match(stepPending.conflictBoxText,/冲突详情：该商品定位刚被 合成运营 于 2026-12-24/);
 assert.equal(stepPending.expectedVersion,'3');
 assert.equal(stepPending.sourceKind,'script_bridge');

 // 6) 全店总览「去抖店重定」按钮调用白名单安全外链 + 双主题对比度与 0 溢出
 const stepOverview=await page.evaluate(async()=>{
  const {sr,openedUrls}=window.__step2;
  sr.getElementById('tab-overview').click();
  await new Promise(r=>setTimeout(r,80));
  const btn=sr.querySelector('.dd-overview-redetect-btn');
  const note=sr.getElementById('dd-overview-note').textContent;
  const rowText=sr.querySelector('.dd-overview-row').textContent;
  btn.click();
  await new Promise(r=>setTimeout(r,40));
  return {
   btnText:btn?.textContent,
   openedUrls:[...openedUrls],
   note,
   rowText
  };
 });
 assert.equal(stepOverview.btnText,'去抖店重定');
 assert.deepEqual(stepOverview.openedUrls,['https://fxg.jinritemai.com/ffa/g/create?product_id=3836915120076881935']);
 assert.match(stepOverview.note,/部门 NAS 共享库 · 全员同步/);
 assert.match(stepOverview.rowText,/更新：合成运营/);

 for(const theme of ['light','dark']){
  const m=await measureContrastAndOverflow(page,theme,`
   return {
    container: sr.getElementById('dd-overview'),
    targets: [
     {label:'redetect', el: sr.querySelector('.dd-overview-redetect-btn')},
     {label:'note', el: sr.getElementById('dd-overview-note')}
    ]
   };
  `);
  assert.ok(m.minRatio>=4.5,`overview@${theme} 对比度不足：${m.worst?.label}=${m.minRatio.toFixed(2)}`);
  assert.ok(m.overflow<=1,`overview@${theme} 横向溢出=${m.overflow}`);
 }
});

test('实机 Playwright ② · 精简「更多 ▾」下拉菜单（不含已移除 4 项与尾部悬空分割线，保留项可正常开合且双主题 0 报错）',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:880}});
 const page=await context.newPage();
 const consoleErrors=[];
 const pageErrors=[];
 page.on('console',msg=>{if(msg.type()==='error')consoleErrors.push(msg.text());});
 page.on('pageerror',err=>pageErrors.push(String(err)));
 const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
 await page.route('https://test.invalid/**',async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/'){
   await route.fulfill({
    status:200,
    contentType:'text/html; charset=utf-8',
    body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
     <div class="product-heading"></div>
     <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
     <button id="edit-product">编辑</button>
    </body></html>`
   });
   return;
  }
  const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
  const file=path.join(rootDir,rel);
  const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
 });
 await page.goto('https://test.invalid/');

 const res=await page.evaluate(async()=>{
  const {install}=await import('https://test.invalid/detail-map-ui.js');
  const {plan}=await import('https://test.invalid/detail-map-model.js');
  const shop={id:'intel',name:'英特尔官方旗舰店'};
  const summaries=[
   {id:'a1',shopId:'intel',productId:'wb-spu-a',product:'主力测试商品A',spu:'888001',skuId:'11001',name:'配置1',version:'进阶版',shortName:'配置1'}
  ];
  const record={
   schema:'doudian.detail-map.v1',shop:shop.name,shopId:'intel',workbenchProductId:'wb-spu-a',
   productId:'3836000001',doudianProductId:'3836000001',spu:'888001',
   detected:{shop:shop.name,productId:'3836000001',spu:'888001'},
   specs:[],skus:[{skuId:'11001',names:['配置1'],images:[]}],shared:[],warnings:[],
   start:1,counts:[1,0],detail:plan([{url:'https://fixture.invalid/a-1'},{url:'https://fixture.invalid/a-2'}],1,[1,0]),
   confirmedAt:'2026-12-24T07:00:00Z',nasVersion:'2',version:'2',updatedByName:'运营小李',updatedAt:'2026-12-24T07:00:00Z'
  };

  install({
   allowed:()=>true,
   shop:()=>shop,
   product:()=>'wb-spu-a',
   account:()=>'op-1',
   readIndex:async()=>({summaries}),
   invoke:async req=>{
    if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'nas',acceptance:false,appVersion:'0.2.93'};
    if(req.action==='relations')return [];
    if(req.action==='probe-login')return {logged:true,hasProfile:true,shop:shop.name};
    if(req.action==='read-many')return {records:{'wb-spu-a':structuredClone(record)}};
    if(req.action==='read')return structuredClone(record);
    if(req.action==='read-preset')return null;
    if(req.action==='bridge-info')return {code:'PAIR-1234',displayName:'测试运营',version:'0.2.93'};
    return {};
   },
   toast:()=>{}
  });

  const host=[...document.body.children].find(el=>el.shadowRoot);
  const sr=host.shadowRoot;
  await new Promise(resolve=>{const l=sr.querySelector('link');if(!l)return resolve();l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

  const inspectMenu=()=>{
   const more=sr.getElementById('dd-more');
   const menuBox=more.querySelector(':scope > div');
   const allChildren=[...menuBox.children];
   const visibleChildren=allChildren.filter(el=>!el.hidden);
   const lastVisible=visibleChildren.at(-1);
   const lastStyle=lastVisible?getComputedStyle(lastVisible):null;
   return {
    allTags:allChildren.map(el=>el.tagName),
    visibleLabels:visibleChildren.map(el=>el.textContent.trim()),
    hasNestedDetails:menuBox.querySelectorAll('details').length,
    hasHr:menuBox.querySelectorAll('hr').length,
    menuText:menuBox.textContent,
    lastVisibleBorderBottom:lastStyle?.borderBottomWidth||'0px',
    hasRemovedDialogs:Boolean(sr.getElementById('dd-local-import')||sr.getElementById('dd-json')||sr.getElementById('dd-manual-drawer'))
   };
  };

  // 1. 全店总览模式：打开「更多 ▾」检查菜单项
  document.getElementById('doudian-detail-map-sidebar-open').click();
  await new Promise(r=>setTimeout(r,80));
  sr.querySelector('#dd-more > summary').click();
  await new Promise(r=>setTimeout(r,30));
  const overviewMenu=inspectMenu();

  // 2. 切到维护补全模式：打开「更多 ▾」检查菜单项与保留项开合
  sr.getElementById('tab-single').click();
  await new Promise(r=>setTimeout(r,100));
  sr.querySelector('#dd-more > summary').click();
  await new Promise(r=>setTimeout(r,30));
  const singleMenu=inspectMenu();

  // 点击「身份、SKU 与共用图明细」验证打开与关闭
  sr.getElementById('dd-details').click();
  await new Promise(r=>setTimeout(r,40));
  const extraOpened=sr.getElementById('extra').open;
  const inspectOpened=sr.getElementById('dd-inspect').open;
  const moreClosedAfterClick=!sr.getElementById('dd-more').open;
  sr.getElementById('back').click();
  await new Promise(r=>setTimeout(r,30));
  const extraClosed=!sr.getElementById('extra').open;

  // 重新打开「更多 ▾」供双主题对比度与溢出检测
  sr.querySelector('#dd-more > summary').click();
  await new Promise(r=>setTimeout(r,30));
  return {overviewMenu,singleMenu,extraOpened,inspectOpened,moreClosedAfterClick,extraClosed};
 });

 // 验证全店总览与维护补全模式的精简菜单项清单
 assert.deepEqual(res.overviewMenu.visibleLabels,['脚本持久配对码','查看脚本待核对']);
 assert.deepEqual(res.singleMenu.visibleLabels,['手动打开抖店页','脚本持久配对码','查看脚本待核对','身份、SKU 与共用图明细']);
 for(const menu of [res.overviewMenu,res.singleMenu]){
  assert.equal(menu.hasNestedDetails,0,'不应残留任何子菜单浮层');
  assert.equal(menu.hasHr,0,'不应残留任何 hr 分割线');
  assert.equal(menu.hasRemovedDialogs,false,'不应残留旧导入/JSON/手工校正弹窗或抽屉');
  for(const forbidden of ['导入本机测试版定位目录','手工校正图片链接','导入 / 导出 JSON','测试与调试']){
   assert.equal(menu.menuText.includes(forbidden),false,`不应包含已移除菜单项：${forbidden}`);
  }
 }
 assert.equal(res.extraOpened,true,'「身份、SKU 与共用图明细」弹窗应正常打开');
 assert.equal(res.inspectOpened,true,'打开明细时核对详情应默认展开');
 assert.equal(res.moreClosedAfterClick,true,'点击菜单项后「更多 ▾」下拉应自动收起');
 assert.equal(res.extraClosed,true,'点击返回画廊后明细弹窗应正常关闭');

 // 浅色与深色双主题对比度 >= 4.5、无横向溢出、且无多余尾部边框
 for(const theme of ['light','dark']){
  const m=await measureContrastAndOverflow(page,theme,`
   const moreBox=sr.querySelector('#dd-more > div');
   return {
    container: moreBox,
    targets: [
     {label:'manualOpen', el: sr.getElementById('dd-browser-capsule')},
     {label:'pair', el: sr.getElementById('btn-pair')},
     {label:'pending', el: sr.getElementById('bridge-load')},
     {label:'details', el: sr.getElementById('dd-details')}
    ]
   };
  `);
  assert.ok(m.minRatio>=4.5,`more-menu@${theme} 对比度不足：${m.worst?.label}=${m.minRatio.toFixed(2)}`);
  assert.ok(m.overflow<=1,`more-menu@${theme} 横向溢出=${m.overflow}`);
 }

 // 确认深色模式下再次打开/关闭「身份、SKU 与共用图明细」也无报错
 const darkToggle=await page.evaluate(async()=>{
  const sr=[...document.body.children].find(el=>el.shadowRoot).shadowRoot;
  sr.getElementById('dd-details').click();
  await new Promise(r=>setTimeout(r,30));
  const open=sr.getElementById('extra').open;
  sr.getElementById('back').click();
  await new Promise(r=>setTimeout(r,30));
  return {open,closed:!sr.getElementById('extra').open};
 });
 assert.deepEqual(darkToggle,{open:true,closed:true});
 assert.deepEqual(consoleErrors,[],'浅/深双主题下不得出现 console error');
 assert.deepEqual(pageErrors,[],'浅/深双主题下不得出现 pageerror');
});

test('实机 Playwright ③ · 价格/SKU 表整链粘贴自动跳过中间无 SKU 颜值/升级包并显示绿色成功提示',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:880}});
 const page=await context.newPage();
 const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
 await page.route('https://test.invalid/**',async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/'){
   await route.fulfill({
    status:200,
    contentType:'text/html; charset=utf-8',
    body:`<!doctype html><html data-workbench-theme="light"><head>
     <link rel="stylesheet" href="https://test.invalid/style.css">
     <link rel="stylesheet" href="https://test.invalid/price-profit.css">
    </head><body>
     <div class="workspace" style="height:100vh"><div id="price-profit-page"></div></div>
     <div id="toast" class="toast hidden"></div>
    </body></html>`
   });
   return;
  }
  const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
  const file=path.join(rootDir,rel);
  const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
 });
 await page.goto('https://test.invalid/');

 await page.evaluate(async()=>{
  const {mountPriceProfit}=await import('https://test.invalid/price-profit-ui.js');
  const {DEFAULT_PRICING_RULE}=await import('https://test.invalid/pricing.js');
  const configs=[];
  for(let i=1;i<=12;i++){
   if(i===6){
    configs.push({
     id:'cfg-upgrade',shopId:'intel',productId:'link-1',product:'主机链接A',
     name:'颜值升级包',shortName:'升级包',spu:'888001',skuId:'',price:0,installment:6,
     actualParts:[{slot:'CPU',name:'展示',goodsId:'1',qty:1,erp:0,tax:0}],
     parts:[{slot:'CPU',name:'展示',goodsId:'1',qty:1}],
     modules:[{type:'parts',visible:true}],
     workspaceOrder:i-0.5
    });
   }
   configs.push({
    id:`cfg-${i}`,shopId:'intel',productId:'link-1',product:'主机链接A',
    name:`配置${i}`,shortName:`配置${i}`,spu:'888001',skuId:'',price:3000+i*100,installment:6,
    actualParts:[{slot:'CPU',name:'i5',goodsId:'1',qty:1,erp:2000,tax:2100}],
    parts:[{slot:'CPU',name:'i5',goodsId:'1',qty:1}],
    modules:[{type:'parts',visible:true}],
    workspaceOrder:i
   });
  }
  const toasts=[];
  const settings={coupon:0,pricingRule:DEFAULT_PRICING_RULE};
  const view=mountPriceProfit(document.getElementById('price-profit-page'),{
   shops:[{id:'intel',name:'英特尔官方旗舰店'}],
   activeShop:()=>'intel',
   rows:()=>configs,
   links:()=>configs,
   allConfigs:()=>configs,
   rowById:id=>configs.find(c=>c.id===id)||null,
   indexedRows:()=>configs,
   loadedIds:()=>new Set(configs.map(c=>c.id)),
   loadDetails:async()=>{},
   currentConfig:()=>configs[0],
   costs:()=>[],
   stockCosts:()=>[],
   history:()=>[false,false],
   settings:()=>settings,
   apply:async fn=>{
    const changes=fn(configs);
    for(const ch of changes){
     const row=configs.find(c=>c.id===ch.id);
     if(row)Object.assign(row,ch.fields);
    }
    return changes;
   },
   toast:(msg,opts)=>{
    toasts.push({msg,opts:opts||null});
    const el=document.getElementById('toast');
    el.textContent=msg;
    if(opts?.tone)el.dataset.tone=opts.tone;else delete el.dataset.tone;
    el.classList.remove('hidden');
   },
   openDialog:()=>{},
   closeDialog:()=>{},
   back:()=>{},
   editShop:()=>{},
   editLink:()=>{},
   newLink:()=>{},
   locate:()=>{},
   save:async()=>{},
   undo:()=>{},
   redo:()=>{},
   switchShop:()=>{},
   setAlert:()=>{},
   prepareEdit:async()=>{},
   onClose:()=>{},
   onDetailControls:()=>{},
   onErpSelection:()=>{},
   openComparison:()=>{},
   openErpMatching:()=>{},
   openStockCheck:()=>{},
   refreshStock:async()=>{},
   renderCard:()=>{},
   releaseCard:()=>{},
   restoreTaxes:async()=>{},
   batchProfit:async()=>{},
   download:()=>{},
   clearAcceptedCache:()=>{},
   accepted:()=>null,
   acceptedById:()=>null,
   acceptedRaw:()=>null,
   acceptedLinkInstallment:()=>null,
   liteMaintenance:{isBlocked:()=>false,indicator:async()=>null}
  });
  view.show('intel');
  await new Promise(r=>setTimeout(r,80));

  window.__ppTest={configs,toasts};
  return true;
 });

 const pasteIntoFirstSku=async text=>{
  const firstSku=page.locator('[data-pp-row="cfg-1"] [data-pp-cell="sku"]');
  await firstSku.click();
  await firstSku.evaluate((el,clip)=>{
   const evt=new Event('paste',{bubbles:true,cancelable:true});
   Object.defineProperty(evt,'clipboardData',{value:{getData:()=>clip}});
   el.dispatchEvent(evt);
  },text);
  await page.waitForTimeout(80);
 };

 // 场景 1：粘贴 10 行 -> 严格拦截不写入
 await pasteIntoFirstSku(Array.from({length:10},(_,i)=>String(900001+i)).join('\n'));
 const after10=await page.evaluate(()=>({
  toast:window.__ppTest.toasts.at(-1),
  nonEmptyCount:window.__ppTest.configs.filter(c=>c.skuId).length
 }));

 // 场景 2：粘贴 12 行 -> 跳过中间颜值升级包，精准落位 12 条常规配置，显示绿色提示
 await pasteIntoFirstSku(Array.from({length:12},(_,i)=>String(910001+i)).join('\n'));
 const after12=await page.evaluate(()=>{
  const toastEl=document.getElementById('toast');
  return {
   toast:window.__ppTest.toasts.at(-1),
   toastTone:toastEl.dataset.tone,
   toastBg:getComputedStyle(toastEl).backgroundColor,
   upgradeSku:window.__ppTest.configs.find(c=>c.id==='cfg-upgrade').skuId,
   regularSkus:Array.from({length:12},(_,i)=>window.__ppTest.configs.find(c=>c.id===`cfg-${i+1}`).skuId)
  };
 });

 // 场景 3：粘贴 13 行 -> 兼容显式贴满全部 13 行
 await pasteIntoFirstSku(Array.from({length:13},(_,i)=>String(920001+i)).join('\n'));
 const after13=await page.evaluate(()=>({
  toast:window.__ppTest.toasts.at(-1),
  upgradeSku:window.__ppTest.configs.find(c=>c.id==='cfg-upgrade').skuId,
  allCount:window.__ppTest.configs.filter(c=>c.skuId).length
 }));
 const result={after10,after12,after13};

 assert.equal(result.after10.nonEmptyCount,0,'错行数必须严格拦截不写入');
 assert.equal(result.after10.toast.msg,'该链接共 13 套（含 1 条颜值/升级包），常规配置应填 12 行 SKU，实际粘贴 10 行。');

 assert.equal(result.after12.toast.msg,'已跳过 1 条颜值/升级包，成功粘贴 12 行 SKU');
 assert.equal(result.after12.toastTone,'success');
 assert.equal(result.after12.upgradeSku,'','中间的颜值升级包必须跳过保持为空');
 assert.deepEqual(result.after12.regularSkus,Array.from({length:12},(_,i)=>String(910001+i)),'12 条常规配置必须按顺序精准填入不错行');

 assert.equal(result.after13.allCount,13,'显式粘贴全部 13 行时应沿用原逻辑全量填入');
 assert.equal(result.after13.upgradeSku,'920006');
});

test('实机 Playwright ④ · detail-replace-ui 换图重定位弹窗复用白名单外链并传递 sourceKind=auto_realign 与 expectedVersion',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:880}});
 const page=await context.newPage();
 const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
 await page.route('https://test.invalid/**',async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/'){
   await route.fulfill({
    status:200,
    contentType:'text/html; charset=utf-8',
    body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
     <div class="product-heading"></div>
     <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
     <button id="edit-product">编辑</button>
    </body></html>`
   });
   return;
  }
  const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
  const file=path.join(rootDir,rel);
  const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
 });
 await page.route('https://p3-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
 await page.goto('https://test.invalid/');

 const res=await page.evaluate(async()=>{
  const {install}=await import('https://test.invalid/detail-map-ui.js');
  const {plan}=await import('https://test.invalid/detail-map-model.js');
  const shop={id:'intel',name:'英特尔官方旗舰店'};
  const spu='3836915120076881999';
  const summaries=[
   {id:'c1',shopId:'intel',productId:'wb-r1',product:'换图重定位商品',spu,skuId:'383690001',name:'配置1',version:'进阶版',shortName:'配置1',price:3999,nasVersion:1,workspaceOrder:1}
  ];
  const oldDetail=plan([
   {url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-1.png'},
   {url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-2.png'},
   {url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-3.png'}
  ],2,[1,0]);
  let storedRecord={
   schema:'doudian.detail-map.v1',shop:shop.name,shopId:'intel',workbenchProductId:'wb-r1',
   productId:spu,doudianProductId:spu,spu,actualSpu:spu,
   detected:{shop:shop.name,productId:spu,spu},source:'表单',
   skus:[{skuId:'383690001',names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/r-1.png']}],
   specs:[],shared:[],warnings:[],loaded:3,pending:false,start:2,counts:[1,0],skippedConfigIds:[],
   bindingConfigs:summaries.map(({id,skuId})=>({id,skuId})),
   detail:oldDetail.map(r=>({...r,configId:r.number?'c1':null})),confirmedAt:'2026-12-24T07:00:00Z',
   nasVersion:'7',version:'7',updatedByName:'合成运营',updatedAt:'2026-12-24T08:00:00Z',previousSnapshot:null
  };
  const openedUrls=[];
  const saveCalls=[];
  window.detailLabOpenDoudianEdit=async url=>{openedUrls.push(url);return {ok:true,url};};

  install({
   allowed:()=>true,
   shop:()=>shop,
   product:()=>'wb-r1',
   account:()=>'op-1',
   readIndex:async()=>({summaries}),
   invoke:async req=>{
    if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'nas',acceptance:false,appVersion:'0.2.92'};
    if(req.action==='relations')return [];
    if(req.action==='replace-read-intents')return {intents:[]};
    if(req.action==='read-many')return {records:{'wb-r1':structuredClone(storedRecord)}};
    if(req.action==='read')return structuredClone(storedRecord);
    if(req.action==='save'){
     saveCalls.push(structuredClone(req));
     storedRecord={...structuredClone(req.map),nasVersion:'8',version:'8',updatedByName:'合成运营',updatedAt:'2026-12-24T09:00:00Z',previousSnapshot:structuredClone(storedRecord)};
     return structuredClone(storedRecord);
    }
    if(req.action==='background'){
     // 模拟线上开头新插入 1 张图，使配置图由 #2 移位到 #3
     return {
      schema:'doudian.detail-map.v1',productId:spu,shop:shop.name,spu,actualSpu:spu,
      detected:{productId:spu,shop:shop.name,spu},source:'表单',
      skus:[{skuId:'383690001',names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/r-1.png']}],
      specs:[],shared:[],warnings:[],loaded:4,pending:false,
      detail:[
       {position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-new-head.png',pending:false},
       {position:2,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-1.png',pending:false},
       {position:3,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-2.png',pending:false},
       {position:4,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-3.png',pending:false}
      ]
     };
    }
    if(req.action==='replace-execute'){
     return {
      status:'blocked',
      blockers:['详情图总数与原定位不一致'],
      driftCandidate:{
       liveDetailItems:[
        {position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-new-head.png',pending:false},
        {position:2,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-1.png',pending:false},
        {position:3,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-2.png',pending:false},
        {position:4,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-3.png',pending:false}
       ]
      }
     };
    }
    return {};
   },
   toast:()=>{}
  });

  const host=[...document.body.children].find(el=>el.shadowRoot);
  const sr=host.shadowRoot;
  await new Promise(resolve=>{const l=sr.querySelector('link');if(!l)return resolve();l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

  // 从全店总览勾选 wb-r1 并打开换图弹窗，验证「测试版」徽标与重定位外链/保存契约
  document.getElementById('doudian-detail-map-sidebar-open').click();
  await new Promise(r=>setTimeout(r,100));
  sr.querySelector('#dd-overview-list input[type="checkbox"]').click();
  await new Promise(r=>setTimeout(r,30));
  sr.getElementById('dd-overview-replace').click();
  await new Promise(r=>setTimeout(r,120));
  const replaceTitle=sr.querySelector('.dd-replace-title')?.textContent;
  const replacePill=sr.querySelector('#dd-replace-dialog .dd-test-pill')?.textContent;

  // 在当前任务中为 wb-r1 触发阻塞漂移，打开「快速审核并重新定位」弹窗
  const ctrl=window.detailReplaceTasks;
  const job=ctrl.getCurrentJob();
  job.links[0].status='blocked';
  job.links[0].blockers=['详情图总数与原定位不一致'];
  job.links[0].liveDriftSnapshot={
   source:'preflight',
   capturedAt:Date.now(),
   liveDetailItems:[
    {position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-new-head.png',pending:false},
    {position:2,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-1.png',pending:false},
    {position:3,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-2.png',pending:false},
    {position:4,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/r-3.png',pending:false}
   ]
  };
  ctrl.reopenDialog();
  await new Promise(r=>setTimeout(r,80));
  const relocateBtn=sr.querySelector('.dd-replace-relocate-btn');
  relocateBtn.click();
  await new Promise(r=>setTimeout(r,100));

  // 点击右上角「去抖店页用脚本重定 ↗」-> 应复用 window.detailLabOpenDoudianEdit
  sr.getElementById('dd-relocate-open-doudian').click();
  await new Promise(r=>setTimeout(r,40));

  // 点击「确认更新定位」-> 应携带 expectedVersion: '7' 与 sourceKind: 'auto_realign'
  sr.getElementById('dd-relocate-save').click();
  await new Promise(r=>setTimeout(r,120));

  return {
   replaceTitle,
   replacePill,
   openedUrls,
   saveCalls:saveCalls.map(c=>({expectedVersion:c.expectedVersion,sourceKind:c.sourceKind,hasNasMeta:'nasVersion' in c.map}))
  };
 });

 assert.equal(res.replaceTitle,'抖店自动换图任务');
 assert.equal(res.replacePill,'测试版');
 assert.deepEqual(res.openedUrls,['https://fxg.jinritemai.com/ffa/g/create?product_id=3836915120076881999']);
 assert.equal(res.saveCalls.length,1);
 assert.equal(res.saveCalls[0].expectedVersion,'7');
 assert.equal(res.saveCalls[0].sourceKind,'auto_realign');
 assert.equal(res.saveCalls[0].hasNasMeta,false);
});

test('单元 ③ · canonicalJson 与 JSON.stringify 语义严格一致且忽略 PG jsonb 对象键重排',()=>{
 // 1. 嵌套对象经 PG jsonb 重排后键序与原对象不同，但 canonicalJson 严格一致
 const sample={
  workbenchProductId:'wb-1',
  schema:'doudian.detail-map.v1',
  spu:'888001',
  detected:{productId:'3836000001',shop:'英特尔官方旗舰店',spu:'888001'},
  skus:[{skuId:'10001',names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/s1.png']}],
  specs:[{name:'配置',values:['配置1']}],
  shared:[{url:'https://p3-aio.ecombdimg.com/ecom-shop-material/s1.png',skuIds:['10001']}],
  timing:{totalMs:321,extractMs:120,navigateMs:201},
  skippedConfigIds:['c3'],
  manualBindings:[{position:4,mode:'config',configId:'c2',number:2},{position:5,mode:'protect'}],
  mappedConfigs:[{id:'c1',name:'配置1',position:2,role:'v1',number:1}],
  detail:[{position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/d-1.png',role:'original',number:null}]
 };
 const reordered=pgJsonbReorder(sample);
 assert.notEqual(JSON.stringify(sample),JSON.stringify(reordered),'PG jsonb 重排必须真实改变序列化键序');
 assert.equal(canonicalJson(sample),canonicalJson(reordered));

 // 2. 支持 toJSON()（含嵌套对象键归一与返回 undefined 时的跳过/数组 null 语义）
 const customDate=new Date('2026-12-24T08:30:00.000Z');
 assert.equal(canonicalJson(customDate),JSON.stringify(customDate));
 const withToJson={toJSON(){return {zeta:2,alpha:1};}};
 assert.equal(canonicalJson(withToJson),'{"alpha":1,"zeta":2}');
 const toJsonUndef={a:1,drop:{toJSON(){return undefined;}}};
 assert.equal(canonicalJson(toJsonUndef),JSON.stringify(toJsonUndef));
 assert.equal(canonicalJson([{toJSON(){return undefined;}}]),'[null]');

 // 3. undefined / function / symbol 在顶层、数组、对象中的 JSON.stringify 规则
 assert.equal(canonicalJson(undefined),undefined);
 assert.equal(canonicalJson(()=>{}),undefined);
 assert.equal(canonicalJson(Symbol('x')),undefined);
 assert.notEqual(canonicalJson(undefined),canonicalJson(null));
 const sparse=[];
 sparse[2]=7;
 assert.equal(canonicalJson(sparse),'[null,null,7]');
 assert.equal(canonicalJson([1,undefined,()=>{},Symbol('s'),null]),'[1,null,null,null,null]');
 assert.equal(canonicalJson({b:2,skip1:undefined,skip2:()=>{},skip3:Symbol('k'),a:1}),'{"a":1,"b":2}');

 // 4. 严格区分原始值类型与数组顺序
 assert.notEqual(canonicalJson(1),canonicalJson('1'));
 assert.notEqual(canonicalJson(true),canonicalJson('true'));
 assert.notEqual(canonicalJson({v:1}),canonicalJson({v:'1'}));
 assert.notEqual(canonicalJson([1,2]),canonicalJson([2,1]));
});

test('实机 Playwright ⑤ · PG jsonb 键序重排下 confirmMap 保存回读与重进编辑不误报，真实篡改值或图序严格拦截',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:880}});
 const page=await context.newPage();
 const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
 await page.route('https://test.invalid/**',async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/'){
   await route.fulfill({
    status:200,
    contentType:'text/html; charset=utf-8',
    body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
     <div class="product-heading"></div>
     <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
     <button id="edit-product">编辑</button>
    </body></html>`
   });
   return;
  }
  const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
  const file=path.join(rootDir,rel);
  const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
 });
 await page.route('https://p3-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
 await page.goto('https://test.invalid/');

 const result=await page.evaluate(async()=>{
  const {install}=await import('https://test.invalid/detail-map-ui.js');
  const {stripNasMeta}=await import('https://test.invalid/detail-map-model.js');
  const pgJsonbReorder=v=>{
   if(v===null||typeof v!=='object')return v;
   if(Array.isArray(v))return v.map(pgJsonbReorder);
   const out={};
   for(const k of Object.keys(v).sort((a,b)=>(a.length-b.length)||(a<b?-1:a>b?1:0))){
    if(v[k]!==undefined)out[k]=pgJsonbReorder(v[k]);
   }
   return out;
  };

  const shop={id:'intel',name:'英特尔官方旗舰店'};
  const spu1='3836915120076882001';
  const summaries=[
   {id:'c1',shopId:'intel',productId:'wb-jsonb',product:'JSONB键序回归商品',spu:spu1,skuId:'383630001',name:'配置1',version:'进阶版',shortName:'配置1',price:3999,nasVersion:1,workspaceOrder:1},
   {id:'c2',shopId:'intel',productId:'wb-jsonb',product:'JSONB键序回归商品',spu:spu1,skuId:'383630002',name:'配置2',version:'进阶版',shortName:'配置2',price:4299,nasVersion:1,workspaceOrder:2},
   {id:'c3',shopId:'intel',productId:'wb-jsonb',product:'JSONB键序回归商品',spu:spu1,skuId:'',name:'颜值升级包',version:'进阶版',shortName:'升级包',price:0,nasVersion:1,workspaceOrder:3}
  ];
  const nasDb=new Map();
  let lastSavedPayload=null;
  let lastReadRecord=null;
  let readTamper=null;
  let storedTamper=null;

  install({
   allowed:()=>true,
   shop:()=>shop,
   product:()=>'wb-jsonb',
   account:()=>'op-jsonb',
   readIndex:async()=>({summaries}),
   invoke:async req=>{
    if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'nas',acceptance:false,appVersion:'0.2.93'};
    if(req.action==='relations')return [];
    if(req.action==='probe-login')return {logged:true,hasProfile:true,shop:shop.name};
    if(req.action==='read-many'){
     const records={};
     for(const id of req.workbenchProductIds){
      if(nasDb.has(id))records[id]=pgJsonbReorder(structuredClone(nasDb.get(id)));
     }
     return {records};
    }
    if(req.action==='read'){
     if(!nasDb.has(req.workbenchProductId))return null;
     let rec=pgJsonbReorder(structuredClone(nasDb.get(req.workbenchProductId)));
     if(readTamper){
      const fn=readTamper;readTamper=null;
      rec=pgJsonbReorder(fn(rec));
     }
     lastReadRecord=structuredClone(rec);
     return rec;
    }
    if(req.action==='read-preset')return null;
    if(req.action==='save'){
     lastSavedPayload=structuredClone(req.map);
     const cur=nasDb.get(req.workbenchProductId)||null;
     const nextVer=cur?String(Number(cur.nasVersion)+1):'1';
     let rawStored={
      ...structuredClone(req.map),
      nasVersion:nextVer,
      version:nextVer,
      updatedByName:'合成运营',
      updatedAt:'2026-12-24T10:00:00.000Z',
      previousSnapshot:cur?pgJsonbReorder(structuredClone(cur)):null
     };
     if(storedTamper){
      const fn=storedTamper;storedTamper=null;
      rawStored=fn(rawStored);
     }
     const stored=pgJsonbReorder(rawStored);
     nasDb.set(req.workbenchProductId,stored);
     if(req.includeBackfill){
      return {
       stored:structuredClone(stored),
       backfill:{urlUpdated:false,spuUpdated:false,urlSkipped:'local-only',spuSkipped:'local-only'}
      };
     }
     return structuredClone(stored);
    }
    if(req.action==='background'){
     const pid=req.doudianProductId||spu1;
     return {
      schema:'doudian.detail-map.v1',
      productId:pid,shop:shop.name,spu:pid,actualSpu:pid,
      detected:{productId:pid,shop:shop.name,spu:pid},
      source:'表单',
      specs:[{name:'配置',values:['配置1','配置2']}],
      skus:[
       {skuId:'383630001',names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/j-s1.png']},
       {skuId:'383630002',names:['配置2'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/j-s2.png']}
      ],
      shared:[{url:'https://p3-aio.ecombdimg.com/ecom-shop-material/j-shared.png',skuIds:['383630001','383630002']}],
      timing:{totalMs:412,navigateMs:180,extractMs:232},
      warnings:[],loaded:6,pending:false,
      detail:[1,2,3,4,5,6].map(n=>({position:n,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/j-d-${n}.png`,pending:false}))
     };
    }
    return {};
   },
   toast:()=>{}
  });

  const host=[...document.body.children].find(el=>el.shadowRoot);
  const sr=host.shadowRoot;
  await new Promise(resolve=>{const l=sr.querySelector('link');if(!l)return resolve();l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});
  await new Promise(r=>setTimeout(r,40));

  // 用例 1：首次打开 -> 选首图 #2 -> 开启手工绑定（#4 改绑 c2，#5 设为保护不换）-> 保存经过 PG jsonb 重排并回读
  document.getElementById('doudian-detail-map-open').click();
  await new Promise(r=>setTimeout(r,120));
  sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
  await new Promise(r=>setTimeout(r,40));
  sr.getElementById('dd-manual-bind-toggle').click();
  await new Promise(r=>setTimeout(r,40));
  const selects=[...sr.querySelectorAll('#dd-grid .dd-bind-select')];
  selects[3].value='config:c2';
  selects[3].dispatchEvent(new Event('change'));
  await new Promise(r=>setTimeout(r,40));
  const selects2=[...sr.querySelectorAll('#dd-grid .dd-bind-select')];
  selects2[4].value='protect';
  selects2[4].dispatchEvent(new Event('change'));
  await new Promise(r=>setTimeout(r,40));
  const cb1=sr.getElementById('dd-confirm-ok');
  if(!cb1.checked)cb1.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,140));

  const save1={
   alerts:sr.getElementById('dd-alerts').textContent,
   footPill:sr.getElementById('dd-foot-pill').textContent,
   footMsg:sr.getElementById('dd-foot-msg').textContent,
   sentCleanStr:JSON.stringify(stripNasMeta(lastSavedPayload)),
   readCleanStr:JSON.stringify(stripNasMeta(lastReadRecord)),
   hasAllRealFields:Boolean(
    lastSavedPayload?.detail?.length===6&&
    lastSavedPayload?.detected?.productId===spu1&&
    lastSavedPayload?.skus?.length===2&&
    lastSavedPayload?.specs?.length===1&&
    lastSavedPayload?.shared?.length===1&&
    lastSavedPayload?.timing?.totalMs===412&&
    lastSavedPayload?.skippedConfigIds?.length===1&&
    lastSavedPayload?.manualBindings?.length===2&&
    lastSavedPayload?.mappedConfigs?.length===2
   ),
   hasNasMetaOnRead:Boolean(lastReadRecord?.nasVersion==='1'&&lastReadRecord?.updatedByName==='合成运营')
  };

  // 关闭弹窗并再次进入（模拟刷新后从 PG jsonb 读回）：核验绝不误判 manualBindings 变更，且二次编辑保存依然成功
  sr.getElementById('dd-close-x').click();
  await new Promise(r=>setTimeout(r,80));
  document.getElementById('doudian-detail-map-open').click();
  await new Promise(r=>setTimeout(r,120));
  const reopenState={
   riskText:sr.getElementById('risk').textContent,
   confirmHidden:sr.getElementById('dd-confirm-label').hidden,
   alerts:sr.getElementById('dd-alerts').textContent,
   saveBtnDisabled:sr.getElementById('btn-save-db').disabled,
   reopenedManualBindingsKeys:Object.keys(lastReadRecord.manualBindings[0])
  };
  // 再次进入后点击首图（不改 manualBindings）并保存，核验依然不误判 manualBindings 变更且二次保存成功
  sr.querySelectorAll('#dd-grid .dd-thumb')[0].click();
  await new Promise(r=>setTimeout(r,40));
  const riskAfterStartEdit=sr.getElementById('risk').textContent;
  const cbReopen=sr.getElementById('dd-confirm-ok');
  if(!cbReopen.hidden&&!cbReopen.disabled&&!cbReopen.checked)cbReopen.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,140));
  const save2={
   riskAfterStartEdit,
   alerts:sr.getElementById('dd-alerts').textContent,
   footPill:sr.getElementById('dd-foot-pill').textContent,
   footMsg:sr.getElementById('dd-foot-msg').textContent
  };

  // 用例 2a：回读篡改任一业务字段值（如 timing.totalMs 被改成 999），必须严格抛出「部门 NAS 共享库回读与预览不一致」
  readTamper=rec=>({...rec,timing:{...rec.timing,totalMs:999}});
  sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
  await new Promise(r=>setTimeout(r,40));
  const cb2a=sr.getElementById('dd-confirm-ok');
  if(!cb2a.hidden&&!cb2a.disabled&&!cb2a.checked)cb2a.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,140));
  const tamperField={
   alerts:sr.getElementById('dd-alerts').textContent,
   footPill:sr.getElementById('dd-foot-pill').textContent
  };

  // 恢复已保存版本（因为 2a 的 save 在 mock 中写入了 v3，但前端因回读失败未推进 saved，先同步回读最新记录再测 2b）
  // 模拟先刷新一致状态，再测 2b：readTamper 交换 detail 数组元素顺序
  nasDb.set('wb-jsonb',pgJsonbReorder({...nasDb.get('wb-jsonb'),nasVersion:'2',version:'2'}));
  readTamper=rec=>{
   const swapped=[...rec.detail];
   const tmp=swapped[0];swapped[0]=swapped[1];swapped[1]=tmp;
   return {...rec,detail:swapped};
  };
  sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
  await new Promise(r=>setTimeout(r,40));
  const cb2b=sr.getElementById('dd-confirm-ok');
  if(!cb2b.hidden&&!cb2b.disabled&&!cb2b.checked)cb2b.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,140));
  const tamperOrder={
   alerts:sr.getElementById('dd-alerts').textContent,
   footPill:sr.getElementById('dd-foot-pill').textContent
  };

  // 用例 2c：save 返回的 stored 与 read 同时把 specs[0].name 篡改（使 stored===read，但 expected!==stored），仍严格拦截
  nasDb.set('wb-jsonb',pgJsonbReorder({...nasDb.get('wb-jsonb'),nasVersion:'2',version:'2'}));
  storedTamper=rec=>({...rec,specs:[{...rec.specs[0],name:'被篡改规格名'}]});
  sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
  await new Promise(r=>setTimeout(r,40));
  const cb2c=sr.getElementById('dd-confirm-ok');
  if(!cb2c.hidden&&!cb2c.disabled&&!cb2c.checked)cb2c.click();
  sr.getElementById('btn-save-db').click();
  await new Promise(r=>setTimeout(r,140));
  const tamperStored={
   alerts:sr.getElementById('dd-alerts').textContent,
   footPill:sr.getElementById('dd-foot-pill').textContent
  };

  return {save1,reopenState,save2,tamperField,tamperOrder,tamperStored};
 });

 // 用例 1 断言：PG jsonb 真实重排了键序，但保存与回读 100% 通过且重进编辑不误判 manualBindings 变更
 assert.equal(result.save1.hasAllRealFields,true,'payload 必须覆盖全部真实结构字段');
 assert.equal(result.save1.hasNasMetaOnRead,true,'回读应含 NAS 元信息并在比对前剥离');
 assert.notEqual(result.save1.sentCleanStr,result.save1.readCleanStr,'PG jsonb 重排必须真实改变键序');
 assert.equal(result.save1.alerts,'');
 assert.equal(result.save1.footPill,'已保存');
 assert.match(result.save1.footMsg,/保存成功，完整序列和编号回读一致/);

 assert.deepEqual(result.reopenState.reopenedManualBindingsKeys,['mode','number','configId','position'],'PG jsonb 应按长度优先重排 manualBindings 键序');
 assert.equal(result.reopenState.alerts,'');
 assert.equal(result.reopenState.confirmHidden,true,'重进已存记录不得误判差异而弹出强制确认');
 assert.equal(result.reopenState.riskText,'确认以上编号无误','重进已存记录不得误判 manualBindings 变更');
 assert.notEqual(result.save2.riskAfterStartEdit,'手工指定绑定已调整，请确认每张配置图归属','未改 manualBindings 编辑时不得误判手工绑定变更');
 assert.equal(result.save2.alerts,'');
 assert.equal(result.save2.footPill,'已保存');

 // 用例 2 断言：真实篡改字段值、detail 数组顺序或 stored 相对 expected 偏差时，均严格抛出回读不一致错误
 assert.equal(result.tamperField.alerts,'旧定位保存后版本或对应记录回读不一致，请核对最新定位');
 assert.equal(result.tamperField.footPill,'已拦截');
 assert.equal(result.tamperOrder.alerts,'旧定位保存后版本或对应记录回读不一致，请核对最新定位');
 assert.equal(result.tamperOrder.footPill,'已拦截');
 assert.equal(result.tamperStored.alerts,'旧定位保存后版本或对应记录回读不一致，请核对最新定位');
 assert.equal(result.tamperStored.footPill,'已拦截');
});

test('事项 #450 · 真实 NAS services/nas-api/src/detail-maps.mjs 零改服务端契约验收（1/2/3/4 版、0 间隔、多间隔、纯手工绑定全通过）',async t=>{
 const {PGlite}=await import('../../../services/nas-api/node_modules/@electric-sql/pglite/dist/index.js');
 const {detailMaps,detailRoute}=await import('../../../services/nas-api/src/detail-maps.mjs');
 const {applyManualBindings,validate}=await import('../public/workbench/detail-map-model.js');
 const db=new PGlite();
 t.after(()=>db.close());
 await db.exec(`
  CREATE SCHEMA intel_live;
  -- 同店有效定位依赖真实在用成员和冻结判断。
  CREATE TABLE intel_live.configurations(shop_id text,product_id text,configuration_id text PRIMARY KEY,sku text,
    spu text,version bigint,fields jsonb DEFAULT '{}',workspace_order int,archived_at timestamptz);
  CREATE TABLE intel_live.sales_link_freezes(shop_id text,product_id text);
  CREATE TABLE intel_live.detail_maps(
   shop_id text NOT NULL,internal_id text NOT NULL,external_id text NOT NULL,spu text NOT NULL DEFAULT '',
   record_version text NOT NULL DEFAULT '',detail_count int NOT NULL DEFAULT 0,start_pos int NOT NULL DEFAULT 0,
   counts jsonb NOT NULL DEFAULT '[1,0]',image_keys jsonb NOT NULL DEFAULT '[]',anchor_keys jsonb NOT NULL DEFAULT '{}',
   source_kind text NOT NULL DEFAULT 'manual_ui',version bigint NOT NULL DEFAULT 1,
   updated_by_uid text NOT NULL DEFAULT '',updated_by_name text NOT NULL DEFAULT '',
   body jsonb NOT NULL DEFAULT '{}',previous_snapshot jsonb,
   created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY(shop_id,internal_id)
  );
  CREATE TABLE intel_live.detail_map_presets(
   shop_id text NOT NULL,internal_id text NOT NULL,version bigint NOT NULL DEFAULT 1,
   updated_by_uid text NOT NULL DEFAULT '',updated_by_name text NOT NULL DEFAULT '',
   body jsonb NOT NULL DEFAULT '{}',
   created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY(shop_id,internal_id)
  );
 `);
 const store={
  shopId:'intel',
  workspaceWritable:true,
  catalog:{bind:async()=>{}},
  tx:async(_w,fn)=>fn({query:(sql,args)=>db.query(sql,args)})
 };
 const member={uid:'op-450',name:'联调测试员'};
 const putAndGet=async(internalId,body,sourceKind='manual_ui')=>{
  const match=detailRoute.exec(`/api/v1/operations/workspace/detail-maps/${internalId}`);
  const params=new URLSearchParams({shop_id:'intel'});
  await db.query("INSERT INTO intel_live.configurations(shop_id,product_id,configuration_id,sku,spu,version) VALUES ('intel',$1,$1,'1',$2,1) ON CONFLICT DO NOTHING",[internalId,body.spu]);
  const putRes=await detailMaps(store,member,'intel',match,'PUT',params,async()=>({
   expected_version:null,
   record_version:'v1',
   source_kind:sourceKind,
   body
  }));
  const getRes=await detailMaps(store,member,'intel',match,'GET',params,async()=>null);
  return {putRes,getRes};
 };

 const scenarios=[
  {id:'wb-1v',spu:'3890000001',spec:[['标准版',4]],bands:[{count:4,gapAfter:0}],start:2,detailLen:10},
  {id:'wb-2v-cont',spu:'3890000002',spec:[['高级版',6],['豪华版',5]],bands:[{count:11,gapAfter:0}],start:3,detailLen:18},
  {id:'wb-3v-gaps',spu:'3890000003',spec:[['基础版',4],['高级版',5],['豪华版',3]],bands:[{count:4,gapAfter:1},{count:5,gapAfter:1},{count:3,gapAfter:0}],start:3,detailLen:20},
  {id:'wb-4v-mix',spu:'3890000004',spec:[['入门版',2],['进阶版',3],['豪华版',2],['旗舰版',2]],bands:[{count:2,gapAfter:1},{count:5,gapAfter:1},{count:2,gapAfter:0}],start:2,detailLen:16}
 ];

 for(const sc of scenarios){
  const rows=[];
  let n=0;
  for(const [ver,cnt] of sc.spec){
   for(let k=0;k<cnt;k++){
    n++;
    rows.push({
     id:`${sc.id}-c${n}`,shopId:'intel',productId:sc.id,product:sc.id,spu:sc.spu,
     skuId:`${sc.spu.slice(-6)}${String(n).padStart(2,'0')}`,name:`配置${n}`,version:ver
    });
   }
  }
  const [prod]=products(rows,SHOP_INTEL);
  const raw=makeDetail(sc.detailLen,sc.id);
  const slotted=plan(raw,sc.bands?sc.start:1,sc.bands).map(s=>({...s,configId:s.number!==null?rows[s.number-1].id:null}));
  const validMap=validate(prod,{
   schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,shopId:'intel',workbenchProductId:sc.id,
   productId:sc.spu,doudianProductId:sc.spu,spu:sc.spu,actualSpu:sc.spu,
   detected:{shop:SHOP_INTEL.name,productId:sc.spu,spu:sc.spu},
   specs:[],shared:[],warnings:[],source:'表单',loaded:sc.detailLen,pending:false,
   skus:rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
   start:sc.start,counts:[n,0],layoutBands:sc.bands,detail:slotted,confirmedAt:'2026-12-25T03:00:00Z'
  });
  const {putRes,getRes}=await putAndGet(sc.id,validMap);
  assert.equal(putRes.external_id,sc.spu,`${sc.id} 应通过真实 NAS detailMaps PUT 校验`);
  assert.deepEqual(getRes.counts,[n,0]);
  assert.deepEqual(getRes.body.layoutBands,sc.bands);
  assert.ok(getRes.body.detail.filter(r=>r.number!==null).every(r=>r.role==='v1'&&r.configId));
 }

 // 纯手工绑定（start === 0）：counts 存 [mappedCount, 0]，必须通过真实 NAS detailMaps projection
 const manRows=[1,2,3].map(n=>({id:`man-c${n}`,shopId:'intel',productId:'wb-man',product:'纯手工商品',spu:'3890000005',skuId:`900050${n}`,name:`配置${n}`,version:n===1?'A版':n===2?'B版':'C版'}));
 const [manProd]=products(manRows,SHOP_INTEL);
 const manRaw=makeDetail(8,'wb-man');
 const applied=applyManualBindings(manProd,manRaw,0,[1,0],[],[
  {position:2,mode:'config',configId:'man-c1'},
  {position:5,mode:'protect'},
  {position:7,mode:'config',configId:'man-c3'}
 ]);
 const validManual=validate(manProd,{
  schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,shopId:'intel',workbenchProductId:'wb-man',
  productId:'3890000005',doudianProductId:'3890000005',spu:'3890000005',actualSpu:'3890000005',
  detected:{shop:SHOP_INTEL.name,productId:'3890000005',spu:'3890000005'},
  specs:[],shared:[],warnings:[],source:'表单',loaded:8,pending:false,
  skus:manRows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:0,counts:[2,0],detail:applied.detail,manualBindings:applied.manualBindings,confirmedAt:'2026-12-25T03:00:00Z'
 });
 const {putRes:manPut}=await putAndGet('wb-man',validManual);
 assert.equal(manPut.external_id,'3890000005','纯手工绑定 start=0 + counts=[2,0] 应通过真实 NAS detailMaps 校验');
 assert.deepEqual(manPut.counts,[2,0]);
});

test('事项 #450 P2 回归 · v0.3.7 回传 11 套无间隔新版定位补齐 layoutBands 与 11/11 configId 并过真实 NAS PGlite 落库，三/四版带间隔旧回传转 pending_review，v0.3.8 三例全保留',async t=>{
 const {PGlite}=await import('../../../services/nas-api/node_modules/@electric-sql/pglite/dist/index.js');
 const {detailMaps,detailRoute}=await import('../../../services/nas-api/src/detail-maps.mjs');
 const {validate}=await import('../public/workbench/detail-map-model.js');
 const db=new PGlite();
 t.after(()=>db.close());
 await db.exec(`
  CREATE SCHEMA intel_live;
  -- 同店有效定位依赖真实在用成员和冻结判断。
  CREATE TABLE intel_live.configurations(shop_id text,product_id text,configuration_id text PRIMARY KEY,sku text,
    spu text,version bigint,fields jsonb DEFAULT '{}',workspace_order int,archived_at timestamptz);
  CREATE TABLE intel_live.sales_link_freezes(shop_id text,product_id text);
  CREATE TABLE intel_live.detail_maps(
   shop_id text NOT NULL,internal_id text NOT NULL,external_id text NOT NULL,spu text NOT NULL DEFAULT '',
   record_version text NOT NULL DEFAULT '',detail_count int NOT NULL DEFAULT 0,start_pos int NOT NULL DEFAULT 0,
   counts jsonb NOT NULL DEFAULT '[1,0]',image_keys jsonb NOT NULL DEFAULT '[]',anchor_keys jsonb NOT NULL DEFAULT '{}',
   source_kind text NOT NULL DEFAULT 'manual_ui',version bigint NOT NULL DEFAULT 1,
   updated_by_uid text NOT NULL DEFAULT '',updated_by_name text NOT NULL DEFAULT '',
   body jsonb NOT NULL DEFAULT '{}',previous_snapshot jsonb,
   created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY(shop_id,internal_id)
  );
  CREATE TABLE intel_live.detail_map_presets(
   shop_id text NOT NULL,internal_id text NOT NULL,version bigint NOT NULL DEFAULT 1,
   updated_by_uid text NOT NULL DEFAULT '',updated_by_name text NOT NULL DEFAULT '',
   body jsonb NOT NULL DEFAULT '{}',
   created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY(shop_id,internal_id)
  );
 `);
 const store={
  shopId:'intel',
  workspaceWritable:true,
  catalog:{bind:async()=>{}},
  tx:async(_w,fn)=>fn({query:(sql,args)=>db.query(sql,args)})
 };
 const member={uid:'op-450-p2',name:'桥接验收员'};
 const putAndGet=async(internalId,body,expectedVersion=null,sourceKind='script_bridge')=>{
  const match=detailRoute.exec(`/api/v1/operations/workspace/detail-maps/${internalId}`);
  const params=new URLSearchParams({shop_id:'intel'});
  await db.query("INSERT INTO intel_live.configurations(shop_id,product_id,configuration_id,sku,spu,version) VALUES ('intel',$1,$1,'1',$2,1) ON CONFLICT DO NOTHING",[internalId,body.spu]);
  const putRes=await detailMaps(store,member,'intel',match,'PUT',params,async()=>({
   expected_version:expectedVersion,
   record_version:'v1',
   source_kind:sourceKind,
   body
  }));
  const getRes=await detailMaps(store,member,'intel',match,'GET',params,async()=>null);
  return {putRes,getRes};
 };
 const mkRows=(wbId,spu,spec)=>{
  const rows=[];
  let n=0;
  for(const [ver,cnt] of spec){
   for(let k=0;k<cnt;k++){
    n++;
    rows.push({
     id:`${wbId}-c${n}`,shopId:'intel',productId:wbId,product:wbId,spu,
     productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`,
     skuId:`${spu.slice(-6)}${String(n).padStart(2,'0')}`,name:`配置${n}`,version:ver
    });
   }
  }
  return rows;
 };

 // 1) v0.3.7 查到已存的 11 套无间隔新版定位并原样回传（无 layoutBands、无 configId）
 // -> 必须返回 saved 且补齐 layoutBands=[{count:11,gapAfter:0}]、counts=[11,0]、11/11 configId、role='v1'，并可过真实 NAS PGlite 落库
 const rows11=mkRows('wb-cr680','3891000011',[['高级版',6],['豪华版',5]]);
 const [prod11]=products(rows11,SHOP_INTEL);
 const raw11=makeDetail(18,'cr680');
 const bands11=[{count:11,gapAfter:0}];
 const slotted11=plan(raw11,3,bands11).map(s=>({...s,configId:s.number!==null?rows11[s.number-1].id:null}));
 const savedV0295=validate(prod11,{
  schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,shopId:'intel',workbenchProductId:'wb-cr680',
  productId:'3891000011',doudianProductId:'3891000011',spu:'3891000011',actualSpu:'3891000011',
  detected:{shop:SHOP_INTEL.name,productId:'3891000011',spu:'3891000011'},
  specs:[],shared:[],warnings:[],source:'表单',loaded:18,pending:false,
  skus:rows11.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:3,counts:[11,0],layoutBands:bands11,detail:slotted11,confirmedAt:'2026-12-25T03:00:00Z'
 });
 const {putRes:initPut}=await putAndGet('wb-cr680',savedV0295,null,'manual_ui');
 const lookup11=bridgeLookup({shopId:'intel',payload:{shop:SHOP_INTEL.name,productId:'3891000011',spu:'3891000011'},records:{'wb-cr680':savedV0295}},rows11);
 assert.equal(lookup11.status,'unique');
 assert.deepEqual(lookup11.savedMap.counts,[11,0]);
 assert.deepEqual(lookup11.savedMap.layoutBands,bands11);

 // 模拟旧脚本 v0.3.7 原样回传（无 layoutBands、detail 无 configId）
 const legacyPayload11={
  schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,productId:'3891000011',spu:'3891000011',
  detected:{shop:SHOP_INTEL.name,productId:'3891000011',spu:'3891000011'},
  specs:[],shared:[],warnings:[],
  skus:rows11.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:3,counts:[11,0],detail:plan(raw11,3,[11,0])
 };
 const decLegacy11=bridgeDecision({shopId:'intel',payload:legacyPayload11,records:{'wb-cr680':savedV0295}},rows11);
 assert.equal(decLegacy11.status,'saved',decLegacy11.reason);
 assert.deepEqual(decLegacy11.map.counts,[11,0]);
 assert.deepEqual(decLegacy11.map.layoutBands,bands11,'旧脚本 v0.3.7 回传 11 套无间隔定位必须补齐 layoutBands');
 const legacyMappedSlots=decLegacy11.map.detail.filter(s=>s.number!==null);
 assert.equal(legacyMappedSlots.length,11);
 assert.equal(legacyMappedSlots.filter(s=>s.configId).length,11,'旧脚本 v0.3.7 回传必须完整保留 11/11 configId');
 assert.deepEqual(legacyMappedSlots.map(s=>s.configId),rows11.map(r=>r.id));
 assert.ok(legacyMappedSlots.every(s=>s.role==='v1'));
 const {getRes:afterLegacyPut}=await putAndGet('wb-cr680',decLegacy11.map,String(initPut.version),'script_bridge');
 assert.deepEqual(afterLegacyPut.counts,[11,0]);
 assert.deepEqual(afterLegacyPut.body.layoutBands,bands11);
 assert.equal(afterLegacyPut.body.detail.filter(s=>s.number!==null&&s.configId).length,11);

 // 2) 旧脚本 v0.3.7 双版带间隔 [6, 5] 回传（含 v1/gap/v2，无 layoutBands/configId）-> 同样规范化为版本无关 + 11/11 configId
 const rows2Gap=mkRows('wb-2gap','3891000012',[['高级版',6],['豪华版',5]]);
 const raw2Gap=makeDetail(18,'2gap');
 const decLegacy2Gap=bridgeDecision({
  shopId:'intel',
  payload:{
   schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,productId:'3891000012',spu:'3891000012',
   detected:{shop:SHOP_INTEL.name,productId:'3891000012',spu:'3891000012'},
   specs:[],shared:[],warnings:[],
   skus:rows2Gap.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
   start:2,counts:[6,5],detail:plan(raw2Gap,2,[6,5])
  },
  records:{}
 },rows2Gap);
 assert.equal(decLegacy2Gap.status,'saved',decLegacy2Gap.reason);
 assert.deepEqual(decLegacy2Gap.map.counts,[11,0]);
 assert.deepEqual(decLegacy2Gap.map.layoutBands,[{count:6,gapAfter:1},{count:5,gapAfter:0}]);
 assert.equal(decLegacy2Gap.map.detail.filter(s=>s.number!==null&&s.configId).length,11);
 assert.ok(decLegacy2Gap.map.detail.filter(s=>s.number!==null).every(s=>s.role==='v1'));
 const {getRes:after2GapPut}=await putAndGet('wb-2gap',decLegacy2Gap.map,null,'script_bridge');
 assert.deepEqual(after2GapPut.body.layoutBands,[{count:6,gapAfter:1},{count:5,gapAfter:0}]);

 // 3) 三版/四版带间隔旧定位被 v0.3.7 无间隔回传 -> 必须保持转 pending_review，绝不静默覆盖
 for(const [wbId,spu,spec,savedBands] of [
  ['wb-3v-guard','3891000013',[['基础版',4],['高级版',5],['豪华版',3]],[{count:4,gapAfter:1},{count:5,gapAfter:1},{count:3,gapAfter:0}]],
  ['wb-4v-guard','3891000014',[['一版',2],['二版',2],['三版',2],['四版',2]],[{count:2,gapAfter:1},{count:2,gapAfter:1},{count:2,gapAfter:1},{count:2,gapAfter:0}]]
 ]){
  const rows=mkRows(wbId,spu,spec);
  const [prod]=products(rows,SHOP_INTEL);
  const raw=makeDetail(22,wbId);
  const savedMulti=validate(prod,{
   schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,shopId:'intel',workbenchProductId:wbId,
   productId:spu,doudianProductId:spu,spu,actualSpu:spu,
   detected:{shop:SHOP_INTEL.name,productId:spu,spu},
   specs:[],shared:[],warnings:[],source:'表单',loaded:22,pending:false,
   skus:rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
   start:2,counts:[rows.length,0],layoutBands:savedBands,
   detail:plan(raw,2,savedBands).map(s=>({...s,configId:s.number!==null?rows[s.number-1].id:null})),
   confirmedAt:'2026-12-25T03:00:00Z'
  });
  const legacyMismatch=bridgeDecision({
   shopId:'intel',
   payload:{
    schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,productId:spu,spu,
    detected:{shop:SHOP_INTEL.name,productId:spu,spu},
    specs:[],shared:[],warnings:[],
    skus:rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
    start:2,counts:[rows.length,0],detail:plan(raw,2,[rows.length,0])
   },
   records:{[wbId]:savedMulti}
  },rows);
  assert.equal(legacyMismatch.status,'pending_review',`${wbId} 带间隔旧定位被 v0.3.7 无间隔回传必须转 pending_review`);
 }

 // 4) v0.3.8 三例（1 段连续、2 段带间隔、3 段带间隔）全部返回 saved 且完整保留全部 configId 与 layoutBands 并过真实 NAS 落库
 const v038Cases=[
  ['wb-v038-1','3891000021',[['高级版',6],['豪华版',5]],[{count:11,gapAfter:0}]],
  ['wb-v038-2','3891000022',[['高级版',6],['豪华版',5]],[{count:6,gapAfter:1},{count:5,gapAfter:0}]],
  ['wb-v038-3','3891000023',[['基础版',4],['高级版',5],['豪华版',3]],[{count:4,gapAfter:1},{count:5,gapAfter:1},{count:3,gapAfter:0}]]
 ];
 for(const [wbId,spu,spec,bands] of v038Cases){
  const rows=mkRows(wbId,spu,spec);
  const raw=makeDetail(22,wbId);
  const dec=bridgeDecision({
   shopId:'intel',
   payload:{
    schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,productId:spu,spu,
    detected:{shop:SHOP_INTEL.name,productId:spu,spu},
    specs:[],shared:[],warnings:[],
    skus:rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
    start:3,counts:[rows.length,0],layoutBands:bands,detail:plan(raw,3,bands)
   },
   records:{}
  },rows);
  assert.equal(dec.status,'saved',`${wbId}: ${dec.reason}`);
  assert.deepEqual(dec.map.layoutBands,bands);
  assert.deepEqual(dec.map.counts,[rows.length,0]);
  assert.deepEqual(dec.map.detail.filter(s=>s.number!==null).map(s=>s.configId),rows.map(r=>r.id));
  const {getRes}=await putAndGet(wbId,dec.map,null,'script_bridge');
  assert.deepEqual(getRes.body.layoutBands,bands);
  assert.equal(getRes.body.detail.filter(s=>s.number!==null&&s.configId).length,rows.length);
 }

 // 5) A冲榜新（3851140657267737075）穿插版本（配置1..8标准版 + 配置9标准版主播推荐 + 配置10..22标准版 + 配置23进阶版主播推荐）
 //    + 旧上市时间（3842052044802359563）或空上市时间 + 中间点选间隔图自动顺移，全链路通过真实 NAS detail-maps.mjs PGlite 落盘！
 const aSpu='3851140657267737075';
 const oldListingSpu='3842052044802359563';
 const acbRows=Array.from({length:23},(_,i)=>{
  const n=i+1;
  const version=n===9?'标准版主播推荐':n===23?'进阶版主播推荐':'标准版';
  return {
   id:`acb-c${n}`,shopId:'intel',productId:'wb-acb-nas',product:`A冲榜新 ${aSpu} A`,spu:aSpu,
   productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${aSpu}`,
   skuId:`38511400000${String(n).padStart(2,'0')}`,name:`配置${n}`,version,
   shortName:`配置${n}（${version}）`,nasVersion:1,workspaceOrder:n
  };
 });
 // 同店另有一条旧链接 SPU 恰好等于 A冲榜新页面上的旧「上市时间」，验证 bridgeLookup/bridgeDecision 优先按链接 ID 精确命中不冲突！
 const oldRows=mkRows('wb-old-link',oldListingSpu,[['标准版',2]]);
 const allShopRows=[...acbRows,...oldRows];
 const lookupAcb=bridgeLookup({shopId:'intel',payload:{shop:SHOP_INTEL.name,productId:aSpu,spu:oldListingSpu},records:{}},allShopRows);
 assert.equal(lookupAcb.status,'unique','链接 ID 唯一命中 A冲榜新，绝不受同店旧链接上市时间串扰');
 assert.equal(lookupAcb.productName,`A冲榜新 ${aSpu} A`);
 assert.equal(lookupAcb.configs[8].id,'acb-c9','bridgeLookup configs[8] 必须保持工作台原顺序为配置9（标准版主播推荐）');
 assert.equal(lookupAcb.configs[8].version,'标准版主播推荐');
 assert.deepEqual(lookupAcb.versionRuns,[
  {name:'标准版',count:8},{name:'标准版主播推荐',count:1},{name:'标准版',count:13},{name:'进阶版主播推荐',count:1}
 ]);

 const rawAcb=makeDetail(28,'acb');
 const decAcb=bridgeDecision({
  shopId:'intel',
  payload:{
   schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,productId:aSpu,spu:oldListingSpu,
   detected:{shop:SHOP_INTEL.name,productId:aSpu,spu:oldListingSpu},
   specs:[],shared:[],warnings:[],
   skus:acbRows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
   start:3,counts:[23,0],layoutBands:[{count:23,gapAfter:0}],detail:plan(rawAcb,3,[{count:23,gapAfter:0}])
  },
  records:{}
 },allShopRows);
 assert.equal(decAcb.status,'saved',decAcb.reason);
 assert.equal(decAcb.map.spu,aSpu);
 assert.equal(decAcb.map.detected.spu,oldListingSpu);
 assert.deepEqual(decAcb.map.differences,[]);
 assert.equal(decAcb.map.detail[9].configId,'acb-c8','#10 = 配置8');
 assert.equal(decAcb.map.detail[10].configId,'acb-c9','#11 = 配置9（标准版主播推荐）');
 assert.equal(decAcb.map.detail[11].configId,'acb-c10','#12 = 配置10');
 assert.equal(decAcb.map.detail[23].configId,'acb-c22','#24 = 配置22');
 assert.equal(decAcb.map.detail[24].configId,'acb-c23','#25 = 配置23（进阶版主播推荐）');
 const {putRes:acbPut1,getRes:acbGet1}=await putAndGet('wb-acb-nas',decAcb.map,null,'script_bridge');
 assert.equal(acbGet1.spu,aSpu);
 assert.equal(acbGet1.body.detail[10].configId,'acb-c9');

 // 点选第 #11 张（相对首图 #3 偏移 8）跳过设为间隔原图 -> 自动顺移生成 [{count:8,gapAfter:1},{count:15,gapAfter:0}] 并落真实 NAS 库
 const gapBands=layoutBandsFromGapOffsets(23,[8]);
 assert.deepEqual(gapBands,[{count:8,gapAfter:1},{count:15,gapAfter:0}]);
 assert.deepEqual(gapOffsetsFromLayoutBands(gapBands),[8]);
 const [acbProd]=products(acbRows,SHOP_INTEL);
 const gapSlotted=plan(rawAcb,3,gapBands).map(s=>({...s,configId:s.number!==null?acbRows[s.number-1].id:null}));
 const gapValidated=validate(acbProd,{
  schema:'doudian.detail-map.v1',shop:SHOP_INTEL.name,shopId:'intel',workbenchProductId:'wb-acb-nas',
  productId:aSpu,doudianProductId:aSpu,spu:'',
  detected:{shop:SHOP_INTEL.name,productId:aSpu,spu:''},
  specs:[],shared:[],warnings:[],source:'表单',loaded:28,pending:false,
  skus:acbRows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:3,counts:[23,0],layoutBands:gapBands,detail:gapSlotted,confirmedAt:'2026-12-25T07:30:00Z'
 });
 assert.deepEqual(gapValidated.differences,[]);
 assert.equal(gapValidated.detail[10].role,'gap','#11 为间隔原图');
 assert.equal(gapValidated.detail[11].configId,'acb-c9','#12 自动顺移为配置9（标准版主播推荐）');
 assert.equal(gapValidated.detail[25].configId,'acb-c23','#26 自动顺移为配置23（进阶版主播推荐）');
 const {getRes:acbGet2}=await putAndGet('wb-acb-nas',gapValidated,String(acbPut1.version),'manual_ui');
 assert.deepEqual(acbGet2.body.layoutBands,gapBands);
 assert.equal(acbGet2.body.detail[10].role,'gap');
 assert.equal(acbGet2.body.detail[11].configId,'acb-c9');
});
