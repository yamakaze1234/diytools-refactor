// 事项 #369：异常行「一键重新定位」（纯前端闭环：双路径抓图、锚点推算、手工绑定安全重映射、CAS 保存重建冻结计划、外部文件夹隔离、开启批量改件关联与双主题验收）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {plan as planDetailSlots,products,validate,inspectDetailShift} from '../public/workbench/detail-map-model.js';
import {
 analyzeRelocateDrift,classifyDetailBaselineDrift,AUTO_LINK_BATCH_EDIT_TASKS,buildRelocatedRecordDraft,classifyRelocateItems,
 computeRecordVersion,replaceImageKey
} from '../public/workbench/detail-replace-model.js';

const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};

function makeLinkFixture({
 pid='wb-x400',
 name='X400CG 3836915120076881001',
 spu='3836915120076881001',
 v1=10,
 v2=0,
 start=9,
 total=37,
 manualBindings=[]
}={}){
 const rows=[];
 const totalCfgs=v1+v2;
 for(let i=0;i<totalCfgs;i++){
  const isV2=i>=v1;
  const idxInVer=isV2?(i-v1+1):(i+1);
  rows.push({
   id:`${pid}-c${i+1}`,
   shopId:'intel',
   productId:pid,
   product:name,
   spu,
   skuId:`${spu.slice(-8)}${String(i+1).padStart(2,'0')}`,
   name:`配置${idxInVer}`,
   version:isV2?'进阶版32G+1T':'进阶版',
   shortName:`配置${idxInVer}：12490F | 4060 ${isV2?'进阶版32G+1T':'进阶版'}`,
   price:3999+i*200,
   nasVersion:3,
   workspaceOrder:i+1,
   parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'},{slot:'显卡',name:'RTX 4060',qty:1,goodsId:'202'}]
  });
 }
 const [p]=products(rows,SHOP_INTEL);
 const rawDetail=Array.from({length:total},(_,i)=>({
  position:i+1,
  url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_orig_${i+1}.png`,
  pending:false
 }));
 const slotted=planDetailSlots(rawDetail,start,[v1,v2]).map((s,i)=>({...rawDetail[i],...s}));
 const baseRecord={
  schema:'doudian.detail-map.v1',
  shopId:'intel',
  shop:SHOP_INTEL.name,
  workbenchProductId:pid,
  doudianProductId:spu,
  productId:spu,
  spu,
  actualSpu:spu,
  detected:{productId:spu,shop:SHOP_INTEL.name,spu},
  source:'表单',
  skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${c.skuId}.png`]})),
  specs:[],
  shared:[],
  warnings:[],
  loaded:total,
  pending:false,
  start,
  counts:[v1,v2],
  skippedConfigIds:[],
  detail:slotted,
  version:'v-init',
  updatedAt:'2026-12-23T00:00:00.000Z',
  confirmedAt:'2026-12-23T00:00:00.000Z',
  reviewedDifferences:true
 };
 const record=manualBindings.length
  ? buildRelocatedRecordDraft({
     savedRecord:baseRecord,
     product:p,
     liveSnapshot:{liveDetailItems:rawDetail},
     start,
     counts:[v1,v2],
     skippedConfigIds:[],
     manualBindings
    })
  : baseRecord;
 const validated=validate(p,record,baseRecord);
 return {spu,rows,product:{...p,record:validated},record:validated};
}

test('整段位移 · CR680 合成图序、间隔、手绑保护、断点与回读体检',()=>{
 // 用合成图键与配置 ID 验证几何关系，不依赖店铺或生产记录。
 for(const manualBindings of [[],[{position:9,mode:'config',configId:'demo-c1'},{position:32,mode:'protect'}]]){
  const {product:p,record:saved}=makeLinkFixture({pid:'demo',name:'CR680',v1:10,v2:10,total:42,manualBindings});
  const extra=Array.from({length:7},(_,i)=>({url:'https://p3-aio.ecombdimg.com/ecom-shop-material/add'+i}));
  const rows=[saved.detail[0],...extra,...saved.detail.slice(1)];
  const capture=list=>({...saved,detail:list.map(({url},i)=>({position:i+1,url})),loaded:list.length});
  const live=capture(rows),check=list=>inspectDetailShift(p,saved,capture(list));
  const result=check(rows);
  assert.equal(result.pure,true,result.summary);
  assert.equal(result.start,16);
  assert.match(result.summary,/净增7/);
  assert.equal(check(rows.slice(0,-7)).shift,7);
  assert.equal(check([...saved.detail.slice(2),...extra]).shift,-2);
  const draft=buildRelocatedRecordDraft({savedRecord:saved,product:p,liveSnapshot:{fullCapture:live},
   start:result.start,layoutBands:result.bands,manualBindings:result.bindings});
  const read=validate(p,structuredClone(draft),saved);
  assert.ok(inspectDetailShift(p,saved,live,[],read).pure);
  assert.equal(read.detail[25].role,'gap');
  assert.equal(read.manualBindings?.length||0,manualBindings.length);
  assert.equal(!!read.detail[38].protected,!!manualBindings.length);
  assert.deepEqual(read.detail.filter(r=>r.configId).map(r=>r.configId),p.configs.map(c=>c.id));
  assert.equal(classifyDetailBaselineDrift(read,live.detail).kind,'exact');
  assert.equal(classifyDetailBaselineDrift(saved,live.detail).kind,'shifted_or_count_changed');
  for(const bad of [rows.toSpliced(25,1),rows.toSpliced(19,0,{url:extra[0].url+'new'}),
   rows.toSpliced(25,1,{url:extra[0].url+'new'}),[...rows,rows[25]],saved.detail])assert.equal(check(bad).pure,false);
  assert.match(check(rows.toSpliced(19,1,{url:extra[0].url+'new'})).summary,/原第 13 张未找到/);
  for(const bad of [{loaded:48},{pending:true},{productId:'123'},{shopId:'other'}])
   assert.equal(inspectDetailShift(p,saved,{...live,...bad}).pure,false);
  assert.equal(inspectDetailShift(p,saved,live,['demo-c1']).pure,false);
  assert.equal(inspectDetailShift({...p,configs:p.configs.slice(1)},saved,live).pure,false);
  assert.equal(inspectDetailShift(p,saved,live,[],{...read,start:15}).pure,false);
 }
});

test('单元 ① · 集中开关 AUTO_LINK_BATCH_EDIT_TASKS 开启已确认批次关联',()=>{
 assert.equal(AUTO_LINK_BATCH_EDIT_TASKS,true);
});

test('单元 ② · analyzeRelocateDrift 与 buildRelocatedRecordDraft：同总数多图单改、删头/删尾、顶部插图与手工绑定安全重映射',()=>{
 // 1. X400CG 场景：37→37，头尾原图全部吻合，10 张配置图同时被替换
 const x400=makeLinkFixture({pid:'wb-x400',v1:10,v2:0,start:9,total:37});
 const liveSameCount=x400.record.detail.map((r,i)=>{
  const pos=i+1;
  const changed=pos>=9&&pos<=18;
  const url=changed?`https://p6-aio.ecombdimg.com/ecom-shop-material/wb-x400_new_${pos}.png`:r.url;
  return {position:pos,url,key:replaceImageKey(url),pending:false};
 });
 const driftSame=analyzeRelocateDrift(x400.record,liveSameCount,x400.product);
 assert.equal(driftSame.countDelta,0);
 assert.equal(driftSame.headTailAllExact,true);
 assert.equal(driftSame.suggestedStart,9);
 assert.equal(driftSame.changedPositions.length,10);
 assert.deepEqual(driftSame.changedPositions,[9,10,11,12,13,14,15,16,17,18]);
 const draftSame=buildRelocatedRecordDraft({
  savedRecord:x400.record,
  product:x400.product,
  liveSnapshot:{source:'preflight',liveDetailItems:liveSameCount},
  start:driftSame.suggestedStart,
  counts:driftSame.counts
 });
 const validatedSame=validate(x400.product,draftSame,x400.record);
 assert.equal(validatedSame.start,9);
 assert.equal(validatedSame.detail.length,37);
 assert.ok(draftSame.previousSnapshot?.version,'应留存旧定位 previousSnapshot');
 assert.equal(draftSame.previousSnapshot.detail.length,37);

 // 2. Z20 场景：37→36，删除 1 张头图（#1）→ 推算新首图 #8；删除 1 张尾图（#37）→ 保持首图 #9
 const liveDropHead=x400.record.detail.slice(1).map((r,i)=>({position:i+1,url:r.url,key:replaceImageKey(r.url),pending:false}));
 const driftDropHead=analyzeRelocateDrift(x400.record,liveDropHead,x400.product);
 assert.equal(driftDropHead.countDelta,-1);
 assert.equal(driftDropHead.suggestedStart,8,'删除 1 张头图后应按锚点推算首图为 #8');

 const liveDropTail=x400.record.detail.slice(0,-1).map((r,i)=>({position:i+1,url:r.url,key:replaceImageKey(r.url),pending:false}));
 const driftDropTail=analyzeRelocateDrift(x400.record,liveDropTail,x400.product);
 assert.equal(driftDropTail.countDelta,-1);
 assert.equal(driftDropTail.suggestedStart,9,'删除 1 张尾图后应保持首图为 #9');

 // 3. 顶部插入 1 张活动头图（37→38）→ 推算新首图 #10，#1 标记为 inserted，全部配置槽位标记为 shifted
 const liveInsertTop=[
  {position:1,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/promo_top_banner.png',pending:false},
  ...x400.record.detail.map((r,i)=>({position:i+2,url:r.url,pending:false}))
 ];
 const driftInsert=analyzeRelocateDrift(x400.record,liveInsertTop,x400.product);
 assert.equal(driftInsert.countDelta,1);
 assert.equal(driftInsert.suggestedStart,10,'顶部插 1 张头图后应推算新首图为 #10');
 assert.deepEqual(driftInsert.insertedPositions,[1]);
 assert.equal(driftInsert.mappings.every(m=>m.shifted&&m.oldPosition===m.position-1),true);

 // 4. 手工绑定安全指纹重映射：原图存在且唯一时跟图迁移，原图消失或重复时标失配且绝不盲沿用旧位置号
 const mbFix=makeLinkFixture({
  pid:'wb-mb',
  spu:'3836915120076881099',
  v1:4,v2:0,start:5,total:12,
  manualBindings:[
   {position:3,mode:'protect'},
   {position:10,mode:'config',configId:'wb-mb-c1'}
  ]
 });
 // 顶部插入 1 张新图（#3 原图移到 #4），同时删掉原 #10 的图（换成全新 URL）
 const liveMb=[
  {position:1,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/mb_top_new.png',pending:false},
  ...mbFix.record.detail.map((r,i)=>{
   const oldPos=i+1;
   const url=oldPos===10?'https://p6-aio.ecombdimg.com/ecom-shop-material/mb_completely_replaced.png':r.url;
   return {position:i+2,url,pending:false};
  })
 ];
 const driftMb=analyzeRelocateDrift(mbFix.record,liveMb,mbFix.product);
 assert.equal(driftMb.suggestedStart,6);
 assert.equal(driftMb.remappedManualBindings.length,1,'唯一匹配的 protect 绑定应安全跟图移位到 #4');
 assert.equal(driftMb.remappedManualBindings[0].position,4);
 assert.equal(driftMb.remappedManualBindings[0].mode,'protect');
 assert.equal(driftMb.unmatchedManualBindings.length,1,'消失的 config 手工绑定必须进入失配清单，绝不沿用旧号 #10');
 assert.equal(driftMb.unmatchedManualBindings[0].oldPosition,10);

 // 清除失配绑定后保存，必须通过 detail-map-model.js:validate() 且不含失效绑定
 const draftMb=buildRelocatedRecordDraft({
  savedRecord:mbFix.record,
  product:mbFix.product,
  liveSnapshot:{source:'background',liveDetailItems:liveMb},
  start:driftMb.suggestedStart,
  counts:driftMb.counts,
  manualBindings:driftMb.remappedManualBindings
 });
 const validatedMb=validate(mbFix.product,draftMb,mbFix.record);
 assert.equal(validatedMb.manualBindings.length,1);
 assert.equal(validatedMb.manualBindings[0].position,4);

 // 全部清除手工绑定后，baseRecord.manualBindings 不得残留
 const draftNoMb=buildRelocatedRecordDraft({
  savedRecord:mbFix.record,
  product:mbFix.product,
  liveSnapshot:{source:'background',liveDetailItems:liveMb},
  start:driftMb.suggestedStart,
  counts:driftMb.counts,
  manualBindings:[]
 });
 const validatedNoMb=validate(mbFix.product,draftNoMb,mbFix.record);
 assert.equal(validatedNoMb.manualBindings,undefined);
 assert.ok(classifyRelocateItems(mbFix.record,liveMb,6,[4,0],[],mbFix.product,[]).canPlan);
});

test('实机 Playwright · 全闭环：0秒直开/实时拉图、缩略图点选首图、手工绑定失配确认、确认更新+单条重换、外部文件夹隔离、锁死态防误开、批量改件自动关联与双主题对比度>=4.5',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body style="margin:0;background:#F4F4F2"><div id="host"></div></body></html>'});
    return;
   }
   const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  // 拦截缩略图 URL 避免外网依赖，返回 1×1 PNG
  const TINY_PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64');
  await page.route('https://p3-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
  await page.route('https://p6-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
  await page.goto('https://test.invalid/');

  // 1. 场景 A & B & D & E：同总数多图单改（0秒直开）、总张数变化（自动 background 拉图）+ 手工绑定失配确认 + 确认更新定位 & 更新定位并立即重换 + 普通重试自动重建 + 锁死态防误开 + 双主题审计
  const coreRes=await page.evaluate(async()=>{
   const {plan:planSlots,products,validate}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {
    buildFrozenLinkPlan,buildRelocatedRecordDraft,computeRecordVersion,createReplaceJob,replaceImageKey
   }=await import('https://test.invalid/detail-replace-model.js');

   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="https://test.invalid/detail-map.css">';
   await new Promise(resolve=>{const l=root.querySelector('link');l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const buildProd=(pid,name,spu,v1,start,total,manualBindings=[])=>{
    const rows=Array.from({length:v1},(_,i)=>({
     id:`${pid}-c${i+1}`,shopId:'intel',productId:pid,product:name,spu,
     skuId:`${spu.slice(-8)}${String(i+1).padStart(2,'0')}`,
     name:`配置${i+1}`,version:'进阶版',shortName:`配置${i+1}：12490F | 无卡 进阶版`,
     price:2999+i*100,nasVersion:3,workspaceOrder:i+1,
     parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'}]
    }));
    const [p]=products(rows,shop);
    const rawDetail=Array.from({length:total},(_,i)=>({
     position:i+1,
     url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_orig_${i+1}.png`,
     pending:false
    }));
    const slotted=planSlots(rawDetail,start,[v1,0]).map((s,i)=>({...rawDetail[i],...s}));
    const baseRec={
     schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:pid,
     doudianProductId:spu,productId:spu,spu,actualSpu:spu,
     detected:{productId:spu,shop:shop.name,spu},source:'表单',
     skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${c.skuId}.png`]})),
     specs:[],shared:[],warnings:[],loaded:total,pending:false,start,counts:[v1,0],skippedConfigIds:[],
     detail:slotted,version:'v1',updatedAt:'2026-12-23T00:00:00.000Z',confirmedAt:'2026-12-23T00:00:00.000Z',reviewedDifferences:true
    };
    const rec=manualBindings.length
     ? buildRelocatedRecordDraft({savedRecord:baseRec,product:p,liveSnapshot:{liveDetailItems:rawDetail},start,counts:[v1,0],manualBindings})
     : baseRec;
    return {p,rows,rec:validate(p,rec,baseRec)};
   };

   const x400=buildProd('wb-x400','X400CG','3836915120076881001',10,9,37);
   const z20=buildProd('wb-z20','Z20主机','3836915120076881002',6,5,18,[
    {position:2,mode:'protect'},
    {position:15,mode:'config',configId:'wb-z20-c1'}
   ]);
   const extRetry=buildProd('wb-ext-retry','外部重定位商品','3836915120076881003',4,3,12);
   const lockedP=buildProd('wb-locked','待确认发布商品','3836915120076881004',4,3,12);

   const allRows=[...x400.rows,...z20.rows,...extRetry.rows,...lockedP.rows];
   const prodById=new Map([
    [x400.p.workbenchProductId,x400.p],
    [z20.p.workbenchProductId,z20.p],
    [extRetry.p.workbenchProductId,extRetry.p],
    [lockedP.p.workbenchProductId,lockedP.p]
   ]);
   const savedRecords=new Map([
    [x400.p.workbenchProductId,x400.rec],
    [z20.p.workbenchProductId,z20.rec],
    [extRetry.p.workbenchProductId,extRetry.rec],
    [lockedP.p.workbenchProductId,lockedP.rec]
   ]);
   const store=createMemoryReplaceStore();

   // 构造 X400CG 线上 37→37 全部 10 张配置图同时变动（会触发不可自动原地同步，附带 liveDetailItems）
   const x400LiveItems=x400.rec.detail.map((r,i)=>{
    const pos=i+1;
    const u=(pos>=9&&pos<=18)?`https://p6-aio.ecombdimg.com/ecom-shop-material/x400_manual_${pos}.png`:r.url;
    return {position:pos,url:u,key:replaceImageKey(u),sourceConflict:false};
   });
   // 构造 Z20 线上 18→17（删掉 #1 头图，同时把原 #15 手工绑定图替换为全新图触发失配）
   const z20LiveDetail=z20.rec.detail.slice(1).map((r,i)=>{
    const oldPos=i+2;
    const u=oldPos===15?'https://p6-aio.ecombdimg.com/ecom-shop-material/z20_replaced_mb.png':r.url;
    return {position:i+1,url:u,pending:false};
   });

   const bgCalls=[];
   const takeoverHistory=[];
   const saveCalls=[];
   const toasts=[];
   let failX400First=true;
   let failZ20First=true;

   // 用真实的 detail-map-model.js:validate() 校验保存，确保草稿 100% 满足正式保存契约
   const realSaveRecord=async(link,nextRecord,{expectedRecordVersion=''}={})=>{
    const cur=savedRecords.get(link.workbenchProductId);
    const prod=prodById.get(link.workbenchProductId);
    if(expectedRecordVersion&&computeRecordVersion(cur)!==expectedRecordVersion){
     throw Error('CAS 版本冲突');
    }
    const validated=validate(prod,{...nextRecord,reviewedDifferences:true},cur);
    validated.reviewedDifferences=true;
    savedRecords.set(link.workbenchProductId,structuredClone(validated));
    saveCalls.push({pid:link.workbenchProductId,start:validated.start,count:validated.detail.length,hasPrev:Boolean(nextRecord.previousSnapshot)});
    return structuredClone(validated);
   };

   const makeReconcile=(pid,detailOps,skuOps)=>{
    const rec=savedRecords.get(pid);
    const items=rec.detail.map((d,i)=>{
     const hit=detailOps.find(op=>op.position===i+1);
     const u=hit?`https://p6-aio.ecombdimg.com/ecom-shop-material/${pid}_done_${hit.position}.png`:d.url;
     return {index:i,instanceId:`$instance-id$s-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
    });
    const vals=skuOps.map(op=>{
     const u=`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_done_sku_${op.skuId}.png`;
     return {id:'v-'+op.skuId,name:op.skuId,hasImg:true,imgUrl:u,imgKey:replaceImageKey(u),referencedSkuIds:[op.skuId],referencedSkuCount:1};
    });
    const skus=skuOps.map(op=>({skuId:op.skuId,specDetailIds:['v-'+op.skuId]}));
    return {
     ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
     shop:shop.name,spu:rec.spu,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
     liveDescEqualsOrigin:true,maxUploadCount:46,detailItems:items,liveDescReadable:true,
     originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
     originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
     formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
     originSkus:skus,formSkus:skus,auditStatus:'normal',
     formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
    };
   };

   const lastOpsByPid=new Map();
   const ctrl=createReplaceTaskController({
    mountRoot:root,
    shop:()=>shop,
    // 保存定位后只剩编辑文档，NAS 版本必须来自实时索引。
    readFullConfigs:()=>saveCalls.length?allRows.map(({nasVersion,...doc})=>doc):allRows,
    readRelocationIndex:async()=>prodById,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(savedRecords.get(link.workbenchProductId)),
    saveDetailMapRecord:realSaveRecord,
    readLiveSnapshot:async link=>{
     const prod=prodById.get(link.workbenchProductId);
     const rec=savedRecords.get(link.workbenchProductId);
     const rebuilt=buildFrozenLinkPlan({
      product:prod,fullConfigs:allRows,savedRecord:rec,
      candidate:{shopId:'intel',workbenchProductId:prod.workbenchProductId,allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false,fullConfigs:allRows};
    },
    renderReplaceAssets:async link=>{
     const map=new Map();
     const sha='a'.repeat(64);
     for(const t of link.targets){
      map.set('detail:'+t.configId,{
       kind:'detail',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:sha,
       fileName:`detail_${t.configId}.png`,base64:'iVBORw0KGgo='
      });
      map.set('sku:'+t.configId,{
       kind:'sku',width:1400,height:1400,bytes:260000,mime:'image/png',sha256:sha,
       fileName:`sku_${t.configId}.png`,base64:'iVBORw0KGgo='
      });
     }
     return map;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='background'){
      // 与 Rust detail_lab.rs:read_product / request_shop / validate_manual_context 保持 100% 严格字段校验
      if(!['intel','gigabyte','jonsbo'].includes(req.shopId))throw Error('缺少店铺');
      if(typeof req.workbenchProductId!=='string'||!req.workbenchProductId.trim()||req.workbenchProductId.length>=256){
       throw Error('缺少工作台链接键');
      }
      if(typeof req.doudianProductId!=='string'||!/^\d{1,40}$/.test(req.doudianProductId)){
       throw Error('请核对抖店商品 ID');
      }
      if(['workbenchName','expectedSkuIds','skippedBlankCount','takenProducts'].some(k=>k in req)){
       throw Error('校验上下文仅用于手动抖店窗口');
      }
      bgCalls.push(req.doudianProductId);
       if(req.doudianProductId===x400.rec.doudianProductId&&req.workbenchProductId===x400.p.workbenchProductId){
        // 同一窗口连续刷新，分别模拟规格图信息齐全、开关不明和明确关闭。
        const mode=window.__relocTest.specMode;
        const skus=mode==='missing'?[]:structuredClone(x400.rec.skus);
        if(mode==='off')for(const row of skus)row.images=[];
        return {...x400.rec,detail:x400LiveItems,skus,source:mode==='unknown'?'':x400.rec.source,skuImagesEnabled:mode==='unknown'?undefined:mode==='on',
         specs:skus.map((v,i)=>({id:'x'+i,group:'配置',name:v.names[0],image:v.images[0]||''}))};
       }
      if(req.doudianProductId===z20.rec.doudianProductId&&req.workbenchProductId===z20.p.workbenchProductId){
       return {
        productId:z20.rec.doudianProductId,shop:shop.name,spu:z20.rec.spu,actualSpu:z20.rec.spu,
        detected:{productId:z20.rec.doudianProductId,shop:shop.name,spu:z20.rec.spu},
        source:'表单',skus:z20.rec.skus,skuImagesEnabled:true,shared:[],warnings:[],
        specs:z20.rec.skus.map((v,i)=>({id:'s'+i,group:'配置',name:v.names[0],image:v.images[0]})),
        loaded:z20LiveDetail.length,pending:false,detail:z20LiveDetail
       };
      }
      return {error:'未预期抓取'};
     }
     if(req.action==='replace-takeover'){
      takeoverHistory.push({pid:req.workbenchProductId,positions:req.detailOps.map(o=>o.position),specCount:req.skuOps.length,expectedKeys0:req.expectedDetailKeys[0],expectedCount:req.expectedDetailKeys.length});
      if(req.workbenchProductId==='wb-x400'&&failX400First){
       failX400First=false;
       return {
        status:'blocked',
        blockers:['10 张配置图均已变化，超出单改自动覆盖阈值'],
        driftCandidate:{liveDetailItems:x400LiveItems}
       };
      }
      if(req.workbenchProductId==='wb-z20'&&failZ20First){
       failZ20First=false;
       // 无 driftCandidate：模拟总张数变化时直接阻断，触发弹窗自动拉取 action:'background'
       return {
        status:'blocked',
        blockers:['详情图总数已变更（原 18 张，现 17 张），请先重新定位']
       };
      }
      const rec=savedRecords.get(req.workbenchProductId);
      // 模拟原生端从整链实际规格表读取行，不能拿选中子集的次序充当规格序号。
      const ops=req.skuOps.map(op=>({...op,skuId:rec.skus[op.specIndex].skuId}));
      lastOpsByPid.set(req.workbenchProductId,{detailOps:req.detailOps,skuOps:ops});
      const afterKeys=rec.detail.map((d,i)=>{
       const hit=req.detailOps.find(op=>op.position===i+1);
       return hit?replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_${hit.position}.png`):replaceImageKey(d.url);
      });
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:afterKeys,
       detailReplaced:req.detailOps.map(op=>({position:op.position,newUrl:`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_${op.position}.png`,newKey:replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_${op.position}.png`)})),
       skuReplaced:ops.map(op=>({skuId:op.skuId,specValueId:'v-'+op.skuId,oldImgKey:'old',newImgKey:replaceImageKey(`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_sku_${op.skuId}.png`)})),
       expectedSkuIds:ops.map(op=>op.skuId),
       expectedSkus:ops.map(op=>({skuId:op.skuId,specDetailIds:['v-'+op.skuId]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const ops=lastOpsByPid.get(req.workbenchProductId)||{detailOps:[],skuOps:[]};
      return makeReconcile(req.workbenchProductId,ops.detailOps,ops.skuOps);
     }
     return {};
    },
    toast:msg=>toasts.push(msg),
    storeFactory:()=>store
   });

   await ctrl.openDialog({
    productsList:[
     {...x400.p,record:x400.rec},
     {...z20.p,record:z20.rec},
     {...extRetry.p,record:extRetry.rec},
     {...lockedP.p,record:lockedP.rec}
    ],
    selectedProductIds:['wb-x400','wb-z20','wb-ext-retry','wb-locked'],
    fullConfigs:allRows
   });

   // 人为把 wb-ext-retry 设为被 position_changed 阻断（且外部定位稍后更新），把 wb-locked 设为带 commitIntent 的 unknown_outcome
   const job=ctrl.getCurrentJob();
   const idxExt=job.links.findIndex(l=>l.workbenchProductId==='wb-ext-retry');
   job.links[idxExt]={...job.links[idxExt],status:'blocked',blockers:['详情图顺序已变更，请先重新定位']};
   const idxLocked=job.links.findIndex(l=>l.workbenchProductId==='wb-locked');
   job.links[idxLocked]={
    ...job.links[idxLocked],
    status:'unknown_outcome',
    blockers:['详情图顺序已变更且尚未确认是否已发布'],
    commitIntent:{operationId:'op-lock-1',exposedAt:Date.now(),beforeDetailKeys:[],afterDetailKeys:[]}
   };
   // 预置状态要与已保存任务一致，行级 CAS 不接受仅在旧窗口里改写的夹具。
   await store.saveJob(job);
   // 先运行队列：X400CG 触发带 liveDetailItems 的 position_changed，Z20 触发无缓存的 position_changed
   const dlg=root.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,30));

   const rowFor=pid=>[...dlg.querySelectorAll('#ddr-list > li.dd-replace-row')].find(li=>li.dataset.pid===pid);
   const x400HasBtn=Boolean(rowFor('wb-x400')?.querySelector('.dd-replace-relocate-btn'));
   const z20HasBtn=Boolean(rowFor('wb-z20')?.querySelector('.dd-replace-relocate-btn'));
   const lockedHasBtn=Boolean(rowFor('wb-locked')?.querySelector('.dd-replace-relocate-btn'));

   // 暴露给后续 Playwright 对比度检查与交互步骤
   window.__relocTest={host,root,dlg,ctrl,store,bgCalls,takeoverHistory,saveCalls,toasts,savedRecords,prodById,rowFor,validate,buildRelocatedRecordDraft,computeRecordVersion};
   return {
    x400HasBtn,z20HasBtn,lockedHasBtn,
    x400Status:job.links.find(l=>l.workbenchProductId==='wb-x400')?.status,
    z20Status:job.links.find(l=>l.workbenchProductId==='wb-z20')?.status,
    bgCallsBeforeModal:bgCalls.length
   };
  });

  assert.equal(coreRes.x400HasBtn,true,'X400CG position_changed 异常行应露出「一键重新定位」');
  assert.equal(coreRes.z20HasBtn,true,'Z20 position_changed 异常行应露出「一键重新定位」');
  assert.equal(coreRes.lockedHasBtn,false,'含 commitIntent 的 unknown_outcome 锁死行严禁露出「一键重新定位」');
  assert.equal(coreRes.bgCallsBeforeModal,0);

  // 2. 点击 X400CG「一键重新定位」：验证 0 秒直开（0 次 background 调用）+ 双主题双分辨率对比度 >= 4.5 & 0 溢出
  const x400ModalInfo=await page.evaluate(async()=>{
   const {rowFor,root,bgCalls}=window.__relocTest;
   rowFor('wb-x400').querySelector('.dd-replace-relocate-btn').click();
   await new Promise(r=>setTimeout(r,40));
   const md=root.getElementById('dd-relocate-dialog');
   return {
    open:Boolean(md?.open),
    bgCallsAfterOpen:bgCalls.length,
    cardCount:md.querySelectorAll('.dd-relocate-card').length,
    startVal:md.querySelector('#dd-relocate-start')?.value,
    changedCards:md.querySelectorAll('.dd-relocate-card.is-changed').length,
    bannerText:md.querySelector('.dd-relocate-banner')?.textContent||''
   };
  });
  assert.equal(x400ModalInfo.open,true);
  assert.equal(x400ModalInfo.bgCallsAfterOpen,0,'有 liveDriftSnapshot 时必须 0 秒直开，不额外调用 action:background');
  assert.equal(x400ModalInfo.cardCount,37);
  assert.equal(x400ModalInfo.startVal,'9');
  assert.equal(x400ModalInfo.changedCards,10);
  assert.match(x400ModalInfo.bannerText,/总张数未变（37 张）.*头尾原图全部吻合/);

  // 单条预检只有详情图时，浏览和误点均不能写入。还要防止旧回调绕过禁用属性。
  const cacheGuard=await page.evaluate(async()=>{
   const {root,ctrl,saveCalls,takeoverHistory}=window.__relocTest;
   const md=root.getElementById('dd-relocate-dialog');
   const run=md.querySelector('#dd-relocate-save-run'),save=md.querySelector('#dd-relocate-save');
   const before=[saveCalls.length,takeoverHistory.length];
   const state={disabled:run.disabled,saveOnly:save.textContent,saveEnabled:!save.disabled,
    reason:md.querySelector('.dd-relocate-banners').textContent};
   run.click();
   if(state.disabled)await run.onclick();
   const link=ctrl.getCurrentJob().links.find(l=>l.workbenchProductId==='wb-x400');
   return {...state,open:md.open,saves:saveCalls.length-before[0],takeovers:takeoverHistory.length-before[1],
    wantDetail:link.wantDetail,wantSku:link.wantSku};
  });
  t.diagnostic('仅详情缓存双图入口 '+JSON.stringify(cacheGuard));
  assert.equal(cacheGuard.disabled,true);
  assert.equal(cacheGuard.saveOnly,'仅更新定位');
  assert.equal(cacheGuard.saveEnabled,true);
  assert.match(cacheGuard.reason,/未读取 SKU 图.*刷新最新线上图/);
  assert.deepEqual([cacheGuard.open,cacheGuard.saves,cacheGuard.takeovers,cacheGuard.wantDetail,cacheGuard.wantSku],[true,0,0,true,true]);

  // 双主题 + 双分辨率 WCAG 对比度与横向溢出审计
  const auditRelocateModal=async(theme,vp)=>{
   await page.setViewportSize(vp);
   await page.evaluate(async th=>{
    document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
    window.__relocTest.host.dataset.workbenchTheme=th;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
   },theme);
   await page.waitForTimeout(60);
   return page.evaluate(()=>{
    const parse=str=>{
     const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
     return m?[Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])]:null;
    };
    const blend=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
    const effectiveBg=el=>{
     const chain=[];let cur=el;
     while(cur&&cur.nodeType===1){chain.push(cur);cur=cur.parentElement||cur.getRootNode()?.host||null;}
     let bg=window.__relocTest.host.dataset.workbenchTheme==='dark'?[25,25,25,1]:[244,244,242,1];
     for(let i=chain.length-1;i>=0;i--){const c=parse(getComputedStyle(chain[i]).backgroundColor);if(c&&c[3]>0)bg=blend(c,bg);}
     return bg;
    };
    const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const md=window.__relocTest.root.getElementById('dd-relocate-dialog');
    const targets=[
     ['title',md.querySelector('.dd-relocate-title')],
     ['spu',md.querySelector('.dd-relocate-spu')],
     ['src-badge',md.querySelector('.dd-relocate-head .dd-tag-soft')],
     ['refresh-btn',md.querySelector('#dd-relocate-refresh')],
     ['script-btn',md.querySelector('#dd-relocate-open-doudian')],
     ['banner',md.querySelector('.dd-relocate-banner')],
     ['pos-tag',md.querySelector('.dd-relocate-pos')],
     ['start-flag',md.querySelector('.dd-relocate-flag.is-start')],
     ['changed-flag',md.querySelector('.dd-relocate-flag.is-changed')],
     ['cap-v1',md.querySelector('.dd-relocate-card.is-v1 .dd-relocate-cap')],
     ['cap-orig',md.querySelector('.dd-relocate-card .dd-relocate-cap')],
     ['map-row-changed',md.querySelector('.dd-relocate-map-row.is-changed')],
     ['foot-msg',md.querySelector('.dd-relocate-foot-msg')],
     ['save-btn',md.querySelector('#dd-relocate-save')],
     ['save-run-btn',md.querySelector('#dd-relocate-save-run')]
    ].filter(([,el])=>el&&!el.hidden).map(([label,el])=>{
     const bg=effectiveBg(el),fg=parse(getComputedStyle(el).color);
     const l1=lum(blend(fg,bg)),l2=lum(bg);
     return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
    });
    const overflows=[
     ['relocate-dialog',md],
     ['grid-pane',md.querySelector('.dd-relocate-grid-pane')],
     ['side',md.querySelector('.dd-relocate-side')]
    ].filter(([,el])=>el).map(([name,el])=>({name,overflow:Math.max(0,el.scrollWidth-el.clientWidth)}));
    return {
     minRatio:Math.min(...targets.map(x=>x.ratio)),
     worst:targets.reduce((a,b)=>a.ratio<=b.ratio?a:b),
     all:targets,
     maxOverflow:Math.max(...overflows.map(x=>x.overflow)),
     overflows
    };
   });
  };
  for(const vp of [{width:1440,height:880},{width:1280,height:760}]){
   for(const theme of ['light','dark']){
    const res=await auditRelocateModal(theme,vp);
    assert.ok(res.minRatio>=4.5,`relocate@${theme}@${vp.width}x${vp.height} 最低对比度不达标：${res.worst.label}=${res.minRatio.toFixed(2)} (${JSON.stringify(res.all.filter(x=>x.ratio<4.5))})`);
    assert.ok(res.maxOverflow<=1,`relocate@${theme}@${vp.width}x${vp.height} 横向溢出：${JSON.stringify(res.overflows)}`);
    t.diagnostic(`relocate@${theme}@${vp.width}x${vp.height} 最低对比度=${res.minRatio.toFixed(2)} (${res.worst.label}) · 溢出=${res.maxOverflow}px`);
   }
  }

  // 刷新过程中禁止两种写入。返回后立即按最新结果切换，不保留旧按钮的授权状态。
  const refreshed=await page.evaluate(async()=>{
   const x=window.__relocTest,md=x.root.getElementById('dd-relocate-dialog');
   const run=()=>md.querySelector('#dd-relocate-save-run'),save=()=>md.querySelector('#dd-relocate-save');
   const writes=[x.saveCalls.length,x.takeoverHistory.length];
   const states=[];
   let oldRun;
   for(const mode of ['on','unknown','off','missing','on']){
    x.specMode=mode;
    const pending=md.querySelector('#dd-relocate-refresh').onclick();
    const busy=run().disabled&&save().disabled;
    await pending;
    if(mode==='on')oldRun=run().onclick;
    if(mode==='unknown')await oldRun();
    states.push({mode,busy,canRun:!run().disabled,canSave:!save().disabled,reason:run().title});
   }
   // 关闭后重新打开缓存样本，验证仍能显式选择只更新定位。
   const closed=new Promise(resolve=>md.addEventListener('close',()=>resolve(),{once:true}));
   md.querySelector('#dd-relocate-close').click();
   await closed;
   await x.rowFor('wb-x400').querySelector('.dd-replace-relocate-btn').onclick();
   return {states,backToCache:run().disabled,saves:x.saveCalls.length-writes[0],takeovers:x.takeoverHistory.length-writes[1]};
  });
  t.diagnostic('刷新核对 '+JSON.stringify(refreshed));
  assert.ok(refreshed.states.every(s=>s.busy));
  assert.deepEqual(refreshed.states.map(s=>s.canRun),[true,false,false,false,true]);
  assert.deepEqual(refreshed.states.map(s=>s.canSave),[true,true,true,false,true],'整份规格列表丢失仍须拦截定位保存');
  assert.match(refreshed.states[1].reason,/开关状态待核/);
  assert.match(refreshed.states[2].reason,/未开启 SKU 图/);
  assert.equal(refreshed.states.at(-1).reason,'');
  assert.deepEqual([refreshed.backToCache,refreshed.saves,refreshed.takeovers],[true,0,0]);

  // 3. 缓存仅含详情图时先保存定位、保留原图种并暂停，显式重试才交原生端重新预检。
  const x400SaveRetry=await page.evaluate(async()=>{
   const {root,rowFor,ctrl,saveCalls,takeoverHistory}=window.__relocTest;
   const md=root.getElementById('dd-relocate-dialog');
   const beforeOnly=takeoverHistory.length;
   await md.querySelector('#dd-relocate-save').onclick();
   const job=ctrl.getCurrentJob();
   const x400Link=job.links.find(l=>l.workbenchProductId==='wb-x400');
   const readyNoteText=x400Link.blockers.join('；');
   const retryBtn=[...rowFor('wb-x400').querySelectorAll('button')].find(b=>b.textContent==='重试');
   const beforeTakeoverLen=takeoverHistory.length;
   const savedOnly={writes:saveCalls.length,takeovers:beforeTakeoverLen-beforeOnly,
    wantSku:x400Link.wantSku,wantDetail:x400Link.wantDetail};
   retryBtn.click();
   while(ctrl.isRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,50));
   return {
    modalClosed:!md.open,
    statusAfterSave:x400Link.status,
    readyNoteText,
    savedOnly,
    lastSave:saveCalls[saveCalls.length-1],
    finalX400Status:job.links.find(l=>l.workbenchProductId==='wb-x400').status,
    z20StillBlocked:job.links.find(l=>l.workbenchProductId==='wb-z20').status==='blocked',
    newTakeovers:takeoverHistory.slice(beforeTakeoverLen)
   };
  });
  assert.equal(x400SaveRetry.modalClosed,true);
  t.diagnostic('显式仅更新定位 '+JSON.stringify(x400SaveRetry.savedOnly));
  assert.equal(x400SaveRetry.statusAfterSave,'blocked');
  assert.deepEqual(x400SaveRetry.savedOnly,{writes:1,takeovers:0,wantSku:true,wantDetail:true});
  assert.match(x400SaveRetry.readyNoteText,/未读取 SKU 图.*保留所选图种.*暂停/);
  assert.equal(x400SaveRetry.lastSave.hasPrev,true,'保存新定位应保留 previousSnapshot');
  assert.equal(x400SaveRetry.finalX400Status,'committed','点击「重试」应按新定位单条换图成功');
  assert.equal(x400SaveRetry.z20StillBlocked,true,'单条重试不得连带执行其他链接');
  assert.equal(x400SaveRetry.newTakeovers.length,1);

  // 4. 点击 Z20「一键重新定位」（无缓存，18→17）：验证自动调用 action:'background'、自动推算首图 #4、点击缩略图改首图、手工绑定失配确认后「更新定位并立即重换」单条跑通
  const z20Flow=await page.evaluate(async()=>{
   const {rowFor,root,bgCalls,ctrl,takeoverHistory}=window.__relocTest;
   const readsBefore=bgCalls.length;
   rowFor('wb-z20').querySelector('.dd-replace-relocate-btn').click();
   await new Promise(r=>setTimeout(r,80));
   const md=root.getElementById('dd-relocate-dialog');
   const suggestedStart=md.querySelector('#dd-relocate-start')?.value;
   const saveDisabledBeforeAck=md.querySelector('#dd-relocate-save-run')?.disabled;
   // 点选缩略图 #5 测试交互更新首图，再点回 #4
   md.querySelector('.dd-relocate-card[data-pos="5"]').click();
   const afterClickPos5=md.querySelector('#dd-relocate-start')?.value;
   md.querySelector('.dd-relocate-card[data-pos="4"]').click();
   const afterClickPos4=md.querySelector('#dd-relocate-start')?.value;
   // 勾选确认清除失配手工绑定，点击「更新定位并立即重换」
   md.querySelector('#dd-relocate-ack-mismatch').click();
   const saveDisabledAfterAck=md.querySelector('#dd-relocate-save-run')?.disabled;
   const beforeLen=takeoverHistory.length;
   md.querySelector('#dd-relocate-save-run').click();
   while(ctrl.isRunning()||md.open)await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,60));
   const job=ctrl.getCurrentJob();
   return {
    bgCalls:bgCalls.slice(readsBefore),
    suggestedStart,afterClickPos5,afterClickPos4,
    saveDisabledBeforeAck,saveDisabledAfterAck,
    z20FinalStatus:job.links.find(l=>l.workbenchProductId==='wb-z20').status,
    extRetryStillBlocked:job.links.find(l=>l.workbenchProductId==='wb-ext-retry').status==='blocked',
    newTakeover:takeoverHistory.slice(beforeLen)
   };
  });
  assert.deepEqual(z20Flow.bgCalls,['3836915120076881002'],'无缓存异常行必须自动调用 action:background 抓图');
  assert.equal(z20Flow.suggestedStart,'4','删掉 1 张头图后应自动推算新首图 #4');
  assert.equal(z20Flow.afterClickPos5,'5');
  assert.equal(z20Flow.afterClickPos4,'4');
  assert.equal(z20Flow.saveDisabledBeforeAck,true,'存在失配手工绑定未确认前必须禁用保存');
  assert.equal(z20Flow.saveDisabledAfterAck,false);
  assert.equal(z20Flow.newTakeover[0].specCount,6);
  t.diagnostic('完整双图重换 '+JSON.stringify(z20Flow.newTakeover));
  assert.equal(z20Flow.z20FinalStatus,'committed','「更新定位并立即重换」应直接单条换图发布成功');
  assert.equal(z20Flow.extRetryStillBlocked,true,'单条重换不得触发其他商品');
  assert.deepEqual(z20Flow.newTakeover[0].positions,[4,5,6,7,8,9],'应按新首图 #4 下发 6 套配置槽位');

  // 5. 普通「重试」加固验证：模拟外部（油猴脚本/详情图定位）更新了 wb-ext-retry 的本地定位后，直接点行内「重试」自动按新定位重建计划并提交
  const extRetryRes=await page.evaluate(async()=>{
   const {rowFor,ctrl,savedRecords,prodById,validate,buildRelocatedRecordDraft,takeoverHistory}=window.__relocTest;
   const cur=savedRecords.get('wb-ext-retry');
   const prod=prodById.get('wb-ext-retry');
   const shiftedDetail=[
    {position:1,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/ext_new_top.png',pending:false},
    ...cur.detail.map((r,i)=>({position:i+2,url:r.url,pending:false}))
   ];
   const updated=validate(prod,buildRelocatedRecordDraft({
    savedRecord:cur,product:prod,liveSnapshot:{liveDetailItems:shiftedDetail},start:4,counts:[4,0]
   }),cur);
   savedRecords.set('wb-ext-retry',updated);
   const beforeLen=takeoverHistory.length;
   const retryBtn=[...rowFor('wb-ext-retry').querySelectorAll('button')].find(b=>b.textContent==='重试');
   retryBtn.click();
   while(ctrl.isRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,50));
   return {
    status:ctrl.getCurrentJob().links.find(l=>l.workbenchProductId==='wb-ext-retry').status,
    blocker:rowFor('wb-ext-retry')?.textContent,
    takeover:takeoverHistory.slice(beforeLen)[0]
   };
  });
  assert.equal(extRetryRes.status,'committed',extRetryRes.blocker);
  assert.deepEqual(extRetryRes.takeover.positions,[4,5,6,7],'普通重试重建计划后应使用新首图 #4 对应的槽位');
  assert.equal(extRetryRes.takeover.expectedCount,13,'普通重试重建计划后应使用新总张数 13');
 }finally{
  await browser.close();
 }
});

test('实机 Playwright · 外部导出文件夹任务中「一键重新定位 → 更新定位并立即重换」严格隔离（0 内置出图、0 污染最近 3 次内置任务）与 batch 自动关联开关开启验证',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body style="margin:0;background:#F4F4F2"><div id="host"></div></body></html>'});
    return;
   }
   const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  const TINY_PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64');
  await page.route('https://p3-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
  await page.route('https://p6-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
  await page.goto('https://test.invalid/');

  const extIsolation=await page.evaluate(async()=>{
   const {plan:planSlots,products,validate}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {buildFrozenLinkPlan,computeRecordVersion,createReplaceJob,replaceImageKey}=await import('https://test.invalid/detail-replace-model.js');
   const {buildExportManifest,buildExportManifestMeta}=await import('https://test.invalid/image-export-manifest.js');
   const {install}=await import('https://test.invalid/detail-map-ui.js');

   // 1. 验证 detail-map-ui.js install() 在 AUTO_LINK_BATCH_EDIT_TASKS=true 时暴露 window.openDoudianReplaceTasks
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const editAnchor=document.createElement('button');
   editAnchor.id='edit-product';
   const heading=document.createElement('div');
   heading.className='product-heading';
   document.body.append(editAnchor,heading);
   install({
    allowed:()=>true,shop:()=>shop,product:()=>'',
    readIndex:async()=>({summaries:[]}),
    invoke:async()=>({}),
    toast:()=>{}
   });
   const openHookExposed=typeof window.openDoudianReplaceTasks==='function';
   const autoLinkFlag=window.detailReplaceAutoLinkBatchTasks?.();

   // 2. 外部导出文件夹任务中触发 position_changed → 一键重新定位 → 更新定位并立即重换
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="https://test.invalid/detail-map.css">';
   await new Promise(resolve=>{const l=root.querySelector('link');l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

   const spu='3836915120076881888';
   const rows=[
    {id:'ext-c1',shopId:'intel',productId:'wb-ext',product:'外部图主机'+spu,spu,skuId:'383688801',name:'配置1',version:'进阶版',shortName:'配置1：12490F',price:2999,nasVersion:3,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'1'}]},
    {id:'ext-c2',shopId:'intel',productId:'wb-ext',product:'外部图主机'+spu,spu,skuId:'383688802',name:'配置2',version:'进阶版',shortName:'配置2：14490F',price:3399,nasVersion:3,workspaceOrder:2,parts:[{slot:'CPU',name:'i5-14490F',qty:1,goodsId:'2'}]}
   ];
   const [p]=products(rows,shop);
   const rawDetail=Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/ext_${i+1}.png`,pending:false}));
   let savedRec=validate(p,{
    schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:'wb-ext',
    doudianProductId:spu,productId:spu,spu,actualSpu:spu,
    detected:{productId:spu,shop:shop.name,spu},source:'表单',
    skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/ext_sku_${c.skuId}.png`]})),
    specs:[],shared:[],warnings:[],loaded:8,pending:false,start:3,counts:[2,0],skippedConfigIds:[],
    detail:planSlots(rawDetail,3,[2,0]).map((s,i)=>({...rawDetail[i],...s})),
    version:'v1',updatedAt:'2026-12-23T00:00:00.000Z',confirmedAt:'2026-12-23T00:00:00.000Z',reviewedDifferences:true
   });

   const store=createMemoryReplaceStore();
   const basePlan=buildFrozenLinkPlan({
    product:p,fullConfigs:rows,savedRecord:savedRec,
    candidate:{shopId:'intel',workbenchProductId:'wb-ext',allConfigs:true,configIds:[]},
    wantDetail:true,wantSku:false
   });
   for(let k=3;k>=1;k--){
    await store.saveJob(createReplaceJob({
     shopId:'intel',shop:shop.name,mode:'phase2-grayscale',submitMode:'manual-takeover',
     plans:[structuredClone(basePlan)],source:'batch-parts',title:`内置历史 #${k}`,
     jobId:`hist-task-${k}`,createdAt:1700000000000+k*1000
    }));
   }

   // 仅提供配置 1 的配置图（故意缺配置 2 与全部 SKU 图，验证重建后仍严格不回退内置出图）
   const h1='a'.repeat(64);
   const mf=buildExportManifest({
    report:{shopId:'intel',shop:shop.name},
    deliveredItems:[
     {name:'外部图主机_配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'外部图主机_配置图/1_配置1.png',config:{...rows[0],layout:'long'}},{sha256:h1})}
    ]
   });

   const liveItemsShifted=[
    {position:1,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/ext_inserted_head.png',key:replaceImageKey('https://p6-aio.ecombdimg.com/ecom-shop-material/ext_inserted_head.png'),sourceConflict:false},
    ...savedRec.detail.map((r,i)=>({position:i+2,url:r.url,key:replaceImageKey(r.url),sourceConflict:false}))
   ];

   let builtinRenderCalls=0;
   let firstTakeover=true;
   const stagedExternalCalls=[];
   const ctrl=createReplaceTaskController({
    mountRoot:root,shop:()=>shop,
    readFullConfigs:()=>rows,readDirtyDraftIds:()=>[],
    // 外部图校验使用与图位版本同次读取的完整记录。
    readLiveSnapshot:async l=>({...buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord:savedRec,
     candidate:{allConfigs:true},wantDetail:l.wantDetail,wantSku:l.wantSku}),fullConfigs:rows}),
    readSavedRecord:async()=>structuredClone(savedRec),
    saveDetailMapRecord:async(_l,next,{expectedRecordVersion=''}={})=>{
     if(expectedRecordVersion&&computeRecordVersion(savedRec)!==expectedRecordVersion)throw Error('CAS 冲突');
     savedRec=validate(p,{...next,reviewedDifferences:true},savedRec);
     return structuredClone(savedRec);
    },
    renderReplaceAssets:async()=>{builtinRenderCalls++;return new Map();},
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-pick-external-folder'){
      return {
       cancelled:false,selectionId:'sel-ext-reloc-1',folderToken:'tok-ext-1',
       folderName:'导出文件夹_仅配置1',folderPath:'D:\\out\\导出文件夹_仅配置1',
       manifests:[{relPath:'导出清单.json',data:mf}],
       images:[{relPath:'外部图主机_配置图/1_配置1.png',assetId:'ast-ext-c1',width:1000,height:1396,bytes:220000,mime:'image/png',sha256:h1}]
      };
     }
     if(req.action==='replace-stage-external-asset'){
      stagedExternalCalls.push({selectionId:req.selectionId,assetId:req.assetId});
      return {ok:true,fileName:req.fileName,sha256:req.expectedSha256,bytes:220000};
     }
     if(req.action==='replace-takeover'){
      if(firstTakeover){
       firstTakeover=false;
       return {status:'blocked',blockers:['详情图总数已变更（原 8 张，现 9 张）'],driftCandidate:{liveDetailItems:liveItemsShifted}};
      }
      const afterKeys=savedRec.detail.map((d,i)=>i===3?replaceImageKey('https://p6-aio.ecombdimg.com/ecom-shop-material/ext_final_4.png'):replaceImageKey(d.url));
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:savedRec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:afterKeys,
       detailReplaced:[{position:4,newUrl:'https://p6-aio.ecombdimg.com/ecom-shop-material/ext_final_4.png',newKey:afterKeys[3]}],
       skuReplaced:[],expectedSkuIds:['383688801'],expectedSkus:[{skuId:'383688801',specDetailIds:['v-1']}]
      };
     }
     if(req.action==='replace-reconcile'){
      const items=savedRec.detail.map((d,i)=>{
       const u=i===3?'https://p6-aio.ecombdimg.com/ecom-shop-material/ext_final_4.png':d.url;
       return {index:i,instanceId:`$instance-id$e-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const skus=[{skuId:'383688801',specDetailIds:['v-1']}];
      return {
       ready:true,stage:'post-submit',routeId:spu,originProductId:spu,shop:shop.name,spu,
       hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
       liveDescEqualsOrigin:true,maxUploadCount:46,detailItems:items,liveDescReadable:true,
       originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[],formSpecGroups:[],originSkus:skus,formSkus:skus,auditStatus:'normal',
       formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:()=>{},
    storeFactory:()=>store
   });

   await ctrl.openDialog({productsList:[{...p,record:savedRec}],fullConfigs:rows});
   const dlg=root.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-new-task').click();
   dlg.querySelector('#ddr-pick-folder').click();
   await new Promise(r=>setTimeout(r,60));
   dlg.querySelector('#ddr-ext-confirm').click();
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,40));

   // 此时外部文件夹任务中该商品被 position_changed 阻断，点击「一键重新定位 → 更新定位并立即重换」
   const relocBtn=dlg.querySelector('.dd-replace-relocate-btn');
   relocBtn.click();
   await new Promise(r=>setTimeout(r,40));
   const md=root.getElementById('dd-relocate-dialog');
   const suggestedStart=md.querySelector('#dd-relocate-start')?.value;
   const run=md.querySelector('#dd-relocate-save-run');
   if(run.disabled)throw Error('仅详情图任务不应因缺规格缓存暂停，'+run.title);
   run.click();
   while(ctrl.isRunning()||md.open)await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,50));

   const storedList=await store.listJobs('intel');
   const storedAfter=storedList.map(t=>t.jobId);
   const finalLink=ctrl.getCurrentJob().links[0];
   return {
    openHookExposed,autoLinkFlag,suggestedStart,
    finalStatus:finalLink.status,
    targetCount:finalLink.targets.length,
    wantSku:finalLink.wantSku,
    builtinRenderCalls,
    stagedExternalCalls,
    storedAfter,
    latestSource:storedList[0]?.source||''
   };
  });

  assert.equal(extIsolation.openHookExposed,true,'批量改件保存后应提供任务入口');
  assert.equal(extIsolation.autoLinkFlag,true);
  assert.equal(extIsolation.suggestedStart,'4','顶部插 1 张头图后应推算新首图 #4');
  assert.equal(extIsolation.finalStatus,'committed');
  t.diagnostic('仅详情图重换 '+JSON.stringify({status:extIsolation.finalStatus,targets:extIsolation.targetCount,wantSku:extIsolation.wantSku}));
  assert.equal(extIsolation.targetCount,1,'重建外部文件夹任务后仅保留外部文件夹实际提供的 1 套配置');
  assert.equal(extIsolation.wantSku,false,'外部文件夹无 SKU 图时绝不补换 SKU 图');
  assert.equal(extIsolation.builtinRenderCalls,0,'外部文件夹重定位重换严禁调用内置出图');
  assert.ok(extIsolation.stagedExternalCalls.length>=1&&extIsolation.stagedExternalCalls.every(c=>c.assetId==='ast-ext-c1'));
  assert.equal(extIsolation.latestSource,'external-folder','外部文件夹重定位重换应自动写入本店换图记录');
  assert.deepEqual(extIsolation.storedAfter.slice(1),['hist-task-3','hist-task-2','hist-task-1'],'原有 3 条内置历史任务须完整保留');
 }finally{
  await browser.close();
 }
});

test('事项 #450 · 3 版本多间隔商品头部插图一键重定位滑窗推荐与手工绑定预览修复',()=>{
 const shop={id:'gigabyte',name:'技嘉旗舰店'};
 const spu='3888999900001111222';
 const spec=[['基础版',4],['高级版',5],['豪华版',3]];
 const rows=[];
 let idx=0;
 for(const [ver,cnt] of spec){
  for(let k=0;k<cnt;k++){
   idx++;
   rows.push({
    id:`rel3-c${idx}`,shopId:shop.id,productId:'wb-rel3',product:'HAFII500 白',spu,
    skuId:`770000000${String(idx).padStart(2,'0')}`,name:`配置${idx}`,version:ver,
    shortName:`配置${idx}（${ver}）`,nasVersion:1,workspaceOrder:idx
   });
  }
 }
 const [prod]=products(rows,shop);
 const rawDetail=Array.from({length:20},(_,i)=>({
  position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/rel3_${i+1}.png`,pending:false
 }));
 const bands=[{count:4,gapAfter:1},{count:5,gapAfter:1},{count:3,gapAfter:0}];
 const slotted=planDetailSlots(rawDetail,3,bands).map(s=>({...s,configId:s.number!==null?rows[s.number-1].id:null}));
 const savedRecord=validate(prod,{
  schema:'doudian.detail-map.v1',shop:shop.name,productId:spu,spu,
  detected:{shop:shop.name,productId:spu,spu},specs:[],shared:[],warnings:[],
  skus:rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:3,counts:[12,0],layoutBands:bands,detail:slotted,confirmedAt:'2026-12-25T03:00:00Z'
 });

 // 顶部插入 2 张新活动头图，且把全部配置图也换成新图，仅靠头/多间隔/尾锚点滑窗精准推荐新首图 #5
 const liveInserted=[
  {position:1,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/promo_1.png',pending:false},
  {position:2,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/promo_2.png',pending:false},
  ...savedRecord.detail.map((r,i)=>({
   position:i+3,
   url:r.role==='v1'?`https://p6-aio.ecombdimg.com/ecom-shop-material/rel3_replaced_${i+1}.png`:r.url,
   pending:false
  }))
 ];
 const drift=analyzeRelocateDrift(savedRecord,liveInserted,prod);
 assert.equal(drift.countDelta,2);
 assert.equal(drift.suggestedStart,5,'3 版本多间隔商品顶部插 2 图后应利用全部间隔与头尾锚点推荐首图 #5');
 assert.deepEqual(drift.layoutBands,bands);

 // 构造新定位草稿并通过 validate() 校验（counts=[12,0], role='v1', configId 齐全）
 const draft=buildRelocatedRecordDraft({
  savedRecord,product:prod,liveSnapshot:{source:'background',liveDetailItems:liveInserted},
  start:drift.suggestedStart,counts:drift.counts,layoutBands:drift.layoutBands
 });
 const validated=validate(prod,draft,savedRecord);
 assert.equal(validated.start,5);
 assert.deepEqual(validated.counts,[12,0]);
 assert.deepEqual(validated.layoutBands,bands);
 assert.equal(validated.detail[8].role,'gap');
 assert.equal(validated.detail[14].role,'gap');
 assert.equal(validated.detail[4].configId,'rel3-c1');
 assert.equal(validated.detail[17].configId,'rel3-c12');

 // 验证 classifyRelocateItems 修复后的手工绑定签名：保护槽与手工改绑槽正确渲染
 const mbPreview=classifyRelocateItems(savedRecord,liveInserted,5,bands,[
  {position:3,mode:'protect'},
  {position:20,mode:'config',configId:'rel3-c1',number:1}
 ],prod,[]);
 assert.equal(mbPreview.items[2].role,'protected');
 assert.equal(mbPreview.items[2].manualBinding?.mode,'protect');
 assert.equal(mbPreview.items[19].manualBinding?.mode,'config');
 assert.equal(mbPreview.items[19].configId,'rel3-c1');
});

test('包豪斯白混排夹具，40 图中 19 个原配置素材无法对应时保留具体差异并拦截自动同步',()=>{
 const id='3801278326744678775';
 const configs=Array.from({length:30},(_,i)=>({id:'bau-'+i,name:'配置'+(i+1),version:'标准版'}));
 const detail=Array.from({length:40},(_,i)=>{
  const configId=configs[i-5]?.id||null;
  return {position:i+1,url:'https://fixture.invalid/ecom-shop-material/old'+i+'.png',
   role:configId?'v1':'original',number:configId?i-4:null,configId};
 });
 const saved={productId:id,start:6,counts:[30,0],layoutBands:[{count:30,gapAfter:0}],detail};
 const live=detail.map((r,i)=>i>=5&&i<24?{...r,url:r.url.replace('old','remodeled')}:r);
 const preview=analyzeRelocateDrift(saved,live,{configs,versions:['标准版']});
 assert.equal(preview.newCount,40);
 assert.equal(preview.unmatchedSlots.length,19);
 assert.match(preview.summaryText,/19 张无法唯一匹配/);
 assert.equal(classifyDetailBaselineDrift(saved,live).canInPlaceRefresh,false);
});
