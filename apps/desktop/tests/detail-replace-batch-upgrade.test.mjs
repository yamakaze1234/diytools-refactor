// 事项 #369 体验升级回归（需求 1 + 2 + 3 + 4）：
// 1) 独立「定位/图序已变 · 批量重新定位」勾选区与一屏总览确认弹窗（串行补抓、手工绑定失配拦截、缩略图微调、批量 CAS 更新并连续重试、外部文件夹隔离）；
// 2) 外部导出文件夹按链接独立自动发布闸门（未匹配目录/旧目录回退/局部覆盖不锁死无异常商品自动发布，仅单链冲突降级人工核对）；
// 3) 导出人工替换图片支持系统文件夹选择（取消静默中止、成功展示保存路径）且导出后按钮切为「确认已完成」，点击后标绿「已人工完成」不碰本地定位；
// 4) 浅色/深色双主题对比度 >= 4.5 与 0px 横向溢出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {plan as planDetailSlots,products,validate} from '../public/workbench/detail-map-model.js';
import {
 buildFrozenLinkPlan,buildRelocatedRecordDraft,collectManualExportTargets,createReplaceJob,
 evaluateExternalAutoPublishPolicy,LINK_STATES,matchExternalExportFolder,replaceImageKey,summarizeTaskCard
} from '../public/workbench/detail-replace-model.js';

const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};

function makeProduct(pid,name,spu,v1=2,start=3,total=8){
 const rows=Array.from({length:v1},(_,i)=>({
  id:`${pid}-c${i+1}`,shopId:'intel',productId:pid,product:name+spu,spu,
  skuId:`${spu.slice(-7)}${String(i+1).padStart(2,'0')}`,
  name:`配置${i+1}`,version:'进阶版',shortName:`配置${i+1}：12490F | 无卡`,
  price:2999+i*200,nasVersion:3,workspaceOrder:i+1,
  parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'}]
 }));
 const [p]=products(rows,SHOP_INTEL);
 const rawDetail=Array.from({length:total},(_,i)=>({
  position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_orig_${i+1}.png`,pending:false
 }));
 const rec=validate(p,{
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,workbenchProductId:pid,
  doudianProductId:spu,productId:spu,spu,actualSpu:spu,
  detected:{productId:spu,shop:SHOP_INTEL.name,spu},source:'表单',
  skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${c.skuId}.png`]})),
  specs:[],shared:[],warnings:[],loaded:total,pending:false,start,counts:[v1,0],skippedConfigIds:[],
  detail:planDetailSlots(rawDetail,start,[v1,0]).map((s,i)=>({...rawDetail[i],...s})),
  version:'v1',updatedAt:'2026-12-24T00:00:00.000Z',confirmedAt:'2026-12-24T00:00:00.000Z',reviewedDifferences:true
 });
 return {p:{...p,record:rec},rows,rec};
}

test('单元 ① · 外部文件夹 Per-Link 自动发布策略（19 未匹配目录 + 旧目录回退 + 局部覆盖 + 单链冲突）与 manual_done 汇总规则',()=>{
 const cleanA=makeProduct('wb-a','主机A','3836915120076881101',2);
 const cleanB=makeProduct('wb-b','主机B','3836915120076881102',2);
 const confC=makeProduct('wb-c','主机C','3836915120076881103',2);
 const allProds=[cleanA.p,cleanB.p,confC.p];
 const allRows=[...cleanA.rows,...cleanB.rows,...confC.rows];
 const unmatchedImages=Array.from({length:19},(_,i)=>({
  relPath:`未定位主机${i+1}_配置图/1_配置1.png`,
  assetId:`unm-${i}`,width:1000,height:1396,bytes:220000,mime:'image/png',sha256:String(i+1).padStart(64,'1')
 }));

 // 场景 A：仅含 19 个未匹配目录 + 旧目录回退 + 局部覆盖（主机A 1/2 套、主机B 2/2 套），0 本链冲突
 const matchedNoConflict=matchExternalExportFolder({
  shopId:'intel',products:allProds,fullConfigs:allRows,folderName:'本店输出源更新图片_1797989647570',manifests:[],
  images:[
   ...unmatchedImages,
   {relPath:`主机A${cleanA.p.spu}_配置图/1_配置1.png`,assetId:'a1',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'a'.repeat(64)},
   {relPath:`主机B${cleanB.p.spu}_配置图/1_配置1.png`,assetId:'b1',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'b'.repeat(64)},
   {relPath:`主机B${cleanB.p.spu}_配置图/2_配置2.png`,assetId:'b2',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'c'.repeat(64)}
  ]
 });
 assert.equal(matchedNoConflict.ok,true);
 assert.equal(matchedNoConflict.unmatchedFolders.length,19);
 assert.equal(matchedNoConflict.totals.links,2);
 const polBefore=evaluateExternalAutoPublishPolicy(matchedNoConflict,null,{scopeConfirmed:false});
 assert.equal(polBefore.canToggleAutoPublish,false,'未勾选范围确认前暂不允许开启自动发布');
 assert.equal(polBefore.waitingScopeConfirm,true);
 const polAfter=evaluateExternalAutoPublishPolicy(matchedNoConflict,null,{scopeConfirmed:true});
 assert.equal(polAfter.canToggleAutoPublish,true,'勾选范围确认后必须放行无异常商品开启自动发布');
 assert.equal(polAfter.cleanCount,2);
 assert.equal(polAfter.conflictedCount,0);
 assert.equal(polAfter.perLinkAllowed.get('wb-a'),true);
 assert.equal(polAfter.perLinkAllowed.get('wb-b'),true);
 assert.match(polAfter.noticeText,/已跳过 19 个未匹配目录/);

 // 场景 B：主机C 含重复槽位冲突（slot_conflict），主机A/B 依然干净 → 仅主机C 降级人工，不连坐主机A/B
 const matchedWithOneConflict=matchExternalExportFolder({
  shopId:'intel',products:allProds,fullConfigs:allRows,folderName:'本店输出源更新图片_mixed',manifests:[],
  images:[
   ...unmatchedImages,
   {relPath:`主机A${cleanA.p.spu}_配置图/1_配置1.png`,assetId:'a1',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'a'.repeat(64)},
   {relPath:`主机C${confC.p.spu}_配置图/1_配置1.png`,assetId:'c1a',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'d'.repeat(64)},
   {relPath:`主机C${confC.p.spu}_配置图/01_配置1.png`,assetId:'c1b',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'e'.repeat(64)},
   {relPath:`主机C${confC.p.spu}_配置图/2_配置2.png`,assetId:'c2',width:1400,height:1912,bytes:300000,mime:'image/png',sha256:'f'.repeat(64)}
  ]
 });
 const polMixed=evaluateExternalAutoPublishPolicy(matchedWithOneConflict,null,{scopeConfirmed:true});
 assert.equal(polMixed.canToggleAutoPublish,true);
 assert.equal(polMixed.cleanCount,1);
 assert.equal(polMixed.conflictedCount,1);
 assert.equal(polMixed.perLinkAllowed.get('wb-a'),true,'干净商品主机A 必须允许自动发布');
 assert.equal(polMixed.perLinkAllowed.get('wb-c'),false,'自身含 slot_conflict 的主机C 必须降级为人工核对');
 assert.match(polMixed.noticeText,/其中 1 条已匹配商品含冲突或校验拦截.*其余 1 条无异常商品/);

 // 场景 C：manual_done 汇总不计入异常也不混淆 committed，且不进入人工导出目标
 const planA=buildFrozenLinkPlan({product:cleanA.p,fullConfigs:cleanA.rows,savedRecord:cleanA.rec,wantDetail:true,wantSku:false});
 const planB=buildFrozenLinkPlan({product:cleanB.p,fullConfigs:cleanB.rows,savedRecord:cleanB.rec,wantDetail:true,wantSku:false});
 const job=createReplaceJob({shopId:'intel',shop:SHOP_INTEL.name,mode:'phase2-grayscale',plans:[planA,planB]});
 job.links[0].status=LINK_STATES.committed;
 job.links[1].status=LINK_STATES.manualDone;
 const card=summarizeTaskCard(job);
 assert.equal(card.committed,1);
 assert.equal(card.manualDone,1);
 assert.equal(card.exceptions,0);
 assert.equal(card.badge.label,'全部完成');
 assert.match(card.summaryText,/已发 1 · 已人工完成 1/);
 assert.equal(collectManualExportTargets(job).totalLinks,0,'已人工完成项不得再进入待导出异常清单');
});

test('实机 Playwright · 需求 1：独立异常批量重新定位区、全选/反选、一屏总览串行补抓、手工绑定失配阻断+缩略图微调、一键批量保存并连续重试与双主题对比度',async t=>{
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

  const setupInfo=await page.evaluate(async()=>{
   const {plan:planSlots,products,validate}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {buildFrozenLinkPlan,buildRelocatedRecordDraft,computeRecordVersion,createReplaceJob,replaceImageKey}=await import('https://test.invalid/detail-replace-model.js');
   const {buildExportManifest,buildExportManifestMeta}=await import('https://test.invalid/image-export-manifest.js');

   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="https://test.invalid/detail-map.css">';
   await new Promise(resolve=>{const l=root.querySelector('link');l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mk=(pid,name,spu,v1,start,total,manualBindings=[])=>{
    const rows=Array.from({length:v1},(_,i)=>({
     id:`${pid}-c${i+1}`,shopId:'intel',productId:pid,product:name,spu,
     skuId:`${spu.slice(-7)}${String(i+1).padStart(2,'0')}`,
     name:`配置${i+1}`,version:'进阶版',shortName:`配置${i+1}：12490F`,
     price:2999+i*100,nasVersion:3,workspaceOrder:i+1,parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'}]
    }));
    const [p]=products(rows,shop);
    const rawDetail=Array.from({length:total},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_orig_${i+1}.png`,pending:false}));
    const baseRec={
     schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:pid,
     doudianProductId:spu,productId:spu,spu,actualSpu:spu,
     detected:{productId:spu,shop:shop.name,spu},source:'表单',
     skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${c.skuId}.png`]})),
     specs:[],shared:[],warnings:[],loaded:total,pending:false,start,counts:[v1,0],skippedConfigIds:[],
     detail:planSlots(rawDetail,start,[v1,0]).map((s,i)=>({...rawDetail[i],...s})),
     version:'v1',updatedAt:'2026-12-24T00:00:00.000Z',confirmedAt:'2026-12-24T00:00:00.000Z',reviewedDifferences:true
    };
    const rec=manualBindings.length
     ? buildRelocatedRecordDraft({savedRecord:baseRec,product:p,liveSnapshot:{liveDetailItems:rawDetail},start,counts:[v1,0],manualBindings})
     : baseRec;
    return {p,rows,rec:validate(p,rec,baseRec)};
   };

   const p0=mk('wb-x400','X400CG','3836915120076882001',4,3,10);
   const p1=mk('wb-z20','Z20主机','3836915120076882002',4,4,11);
   const p2=mk('wb-mb','手工绑定主机','3836915120076882003',4,4,11,[{position:2,mode:'protect'},{position:10,mode:'config',configId:'wb-mb-c1'}]);
   const p3=mk('wb-locked','待确认发布锁死','3836915120076882004',2,3,8);
   const allRows=[...p0.rows,...p1.rows,...p2.rows,...p3.rows];
   const prodById=new Map([[p0.p.workbenchProductId,p0.p],[p1.p.workbenchProductId,p1.p],[p2.p.workbenchProductId,p2.p],[p3.p.workbenchProductId,p3.p]]);
   const savedRecords=new Map([[p0.p.workbenchProductId,p0.rec],[p1.p.workbenchProductId,p1.rec],[p2.p.workbenchProductId,p2.rec],[p3.p.workbenchProductId,p3.rec]]);

   // 预置 3 条历史内置任务，验证外部文件夹批量重定位绝不污染历史
   const store=createMemoryReplaceStore();
   const basePlan=buildFrozenLinkPlan({product:p0.p,fullConfigs:p0.rows,savedRecord:p0.rec,wantDetail:true,wantSku:false});
   for(let k=3;k>=1;k--){
    await store.saveJob(createReplaceJob({
     shopId:'intel',shop:shop.name,mode:'phase2-grayscale',submitMode:'manual-takeover',
     plans:[structuredClone(basePlan)],source:'batch-parts',title:`内置历史 #${k}`,
     jobId:`hist-task-${k}`,createdAt:1700000000000+k*1000
    }));
   }

   // 外部导出文件夹覆盖前 3 条商品各 1 套配置图
   const h0='1'.repeat(64),h1='2'.repeat(64),h2='3'.repeat(64);
   const mf=buildExportManifest({
    report:{shopId:'intel',shop:shop.name},
    deliveredItems:[
     {name:'X400CG_配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'X400CG_配置图/1_配置1.png',config:{...p0.rows[0],layout:'long'}},{sha256:h0})},
     {name:'Z20主机_配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'Z20主机_配置图/1_配置1.png',config:{...p1.rows[0],layout:'long'}},{sha256:h1})},
     {name:'手工绑定主机_配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'手工绑定主机_配置图/1_配置1.png',config:{...p2.rows[0],layout:'long'}},{sha256:h2})}
    ]
   });

   // p0 带 liveDriftSnapshot（3..6 全变动），p1/p2 无缓存（通过 serial background 抓取，p1 删掉 #1 头图，p2 删掉 #1 且替换原 #10 手工绑定图触发失配）
   const p0LiveItems=p0.rec.detail.map((r,i)=>{
    const pos=i+1;
    const u=(pos>=3&&pos<=6)?`https://p6-aio.ecombdimg.com/ecom-shop-material/p0_chg_${pos}.png`:r.url;
    return {position:pos,url:u,key:replaceImageKey(u),sourceConflict:false};
   });
   const p1LiveDetail=p1.rec.detail.slice(1).map((r,i)=>({position:i+1,url:r.url,pending:false}));
   const p2LiveDetail=p2.rec.detail.slice(1).map((r,i)=>{
    const oldPos=i+2;
    const u=oldPos===10?'https://p6-aio.ecombdimg.com/ecom-shop-material/p2_replaced_mb.png':r.url;
    return {position:i+1,url:u,pending:false};
   });

   let builtinRenderCalls=0;
   let inFlightBg=0,maxInFlightBg=0;
   const bgOrder=[];
   const savedMeta=[];
   const retriedPids=[];
   const lastOpsByPid=new Map();
   const blockedFirst=new Set(['wb-x400','wb-z20','wb-mb']);

   const ctrl=createReplaceTaskController({
    mountRoot:root,shop:()=>shop,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    // 外部导出任务同样需要从夹具最新状态重算定位归属。
    // 外部图校验使用与图位版本同次读取的完整记录。
    readLiveSnapshot:async l=>({...buildFrozenLinkPlan({product:prodById.get(l.workbenchProductId),fullConfigs:allRows,
     savedRecord:savedRecords.get(l.workbenchProductId),candidate:{allConfigs:true},wantDetail:l.wantDetail,wantSku:l.wantSku}),fullConfigs:allRows}),
    readSavedRecord:async link=>structuredClone(savedRecords.get(link.workbenchProductId)),
    saveDetailMapRecord:async(link,next,{expectedRecordVersion=''}={})=>{
     const cur=savedRecords.get(link.workbenchProductId);
     const prod=prodById.get(link.workbenchProductId);
     if(expectedRecordVersion&&computeRecordVersion(cur)!==expectedRecordVersion)throw Error('CAS 冲突');
     const validated=validate(prod,{...next,reviewedDifferences:true},cur);
     savedRecords.set(link.workbenchProductId,structuredClone(validated));
     savedMeta.push({pid:link.workbenchProductId,start:validated.start,hasPrev:Boolean(next.previousSnapshot)});
     return structuredClone(validated);
    },
    renderReplaceAssets:async()=>{builtinRenderCalls++;return new Map();},
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-pick-external-folder'){
      return {
       cancelled:false,selectionId:'sel-batch-reloc',folderToken:'tok-br-1',
       folderName:'批量重定位外部文件夹',folderPath:'D:\\out\\批量重定位外部文件夹',
       manifests:[{relPath:'导出清单.json',data:mf}],
       images:[
        {relPath:'X400CG_配置图/1_配置1.png',assetId:'ast-0',width:1000,height:1396,bytes:220000,mime:'image/png',sha256:h0},
        {relPath:'Z20主机_配置图/1_配置1.png',assetId:'ast-1',width:1000,height:1396,bytes:220000,mime:'image/png',sha256:h1},
        {relPath:'手工绑定主机_配置图/1_配置1.png',assetId:'ast-2',width:1000,height:1396,bytes:220000,mime:'image/png',sha256:h2}
       ]
      };
     }
     if(req.action==='replace-stage-external-asset'){
      return {ok:true,fileName:req.fileName,sha256:req.expectedSha256,bytes:220000};
     }
     // 与实际批次接口一致，缺快照行必须共享本次打开的读取器。
     if(req.action==='open-reader-batch')return {batchId:'batch-relocate-test'};
     if(req.action==='close-reader-batch')return {closed:req.batchId==='batch-relocate-test'};
     if(req.action==='background'){
      if(req.batchId!=='batch-relocate-test')throw Error('批次身份不符');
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
      inFlightBg++;
      if(inFlightBg>maxInFlightBg)maxInFlightBg=inFlightBg;
      bgOrder.push(req.doudianProductId);
      await new Promise(r=>setTimeout(r,20));
      inFlightBg--;
      if(req.doudianProductId===p1.rec.doudianProductId&&req.workbenchProductId===p1.p.workbenchProductId){
       return {productId:p1.rec.doudianProductId,shop:shop.name,spu:p1.rec.spu,actualSpu:p1.rec.spu,detected:{productId:p1.rec.doudianProductId,shop:shop.name,spu:p1.rec.spu},source:'表单',skus:p1.rec.skus,specs:[],shared:[],warnings:[],loaded:p1LiveDetail.length,pending:false,detail:p1LiveDetail};
      }
      if(req.doudianProductId===p2.rec.doudianProductId&&req.workbenchProductId===p2.p.workbenchProductId){
       return {productId:p2.rec.doudianProductId,shop:shop.name,spu:p2.rec.spu,actualSpu:p2.rec.spu,detected:{productId:p2.rec.doudianProductId,shop:shop.name,spu:p2.rec.spu},source:'表单',skus:p2.rec.skus,specs:[],shared:[],warnings:[],loaded:p2LiveDetail.length,pending:false,detail:p2LiveDetail};
      }
      return {error:'未预期抓取'};
     }
     if(req.action==='replace-takeover'){
      if(blockedFirst.has(req.workbenchProductId)){
       blockedFirst.delete(req.workbenchProductId);
       if(req.workbenchProductId==='wb-x400'){
        return {status:'blocked',blockers:['4 张配置图同时变动'],driftCandidate:{liveDetailItems:p0LiveItems}};
       }
       return {status:'blocked',blockers:['详情图总数已变更（原 11 张，现 10 张），请先重新定位']};
      }
      retriedPids.push(req.workbenchProductId);
      lastOpsByPid.set(req.workbenchProductId,{detailOps:req.detailOps,skuOps:req.skuOps,expectedSkuIds:req.expectedSkuIds||[]});
      const rec=savedRecords.get(req.workbenchProductId);
      const afterKeys=rec.detail.map((d,i)=>{
       const hit=req.detailOps.find(o=>o.position===i+1);
       return hit?replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_${hit.position}.png`):replaceImageKey(d.url);
      });
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),afterDetailKeys:afterKeys,
       detailReplaced:req.detailOps.map(o=>({position:o.position,newUrl:`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_${o.position}.png`,newKey:afterKeys[o.position-1]})),
       skuReplaced:[],expectedSkuIds:req.expectedSkuIds||[],expectedSkus:(req.expectedSkuIds||[]).map(id=>({skuId:id,specDetailIds:['v-'+id]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const rec=savedRecords.get(req.workbenchProductId);
      const ops=lastOpsByPid.get(req.workbenchProductId)||{detailOps:[],skuOps:[],expectedSkuIds:[]};
      const items=rec.detail.map((d,i)=>{
       const hit=ops.detailOps.find(o=>o.position===i+1);
       const u=hit?`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_done_${hit.position}.png`:d.url;
       return {index:i,instanceId:`$instance-id$b-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const skuIds=ops.expectedSkuIds.length?ops.expectedSkuIds:rec.skus.map(s=>s.skuId);
      const skus=skuIds.map(id=>({skuId:id,specDetailIds:['v-'+id]}));
      return {
       ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
       shop:shop.name,spu:rec.spu,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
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

   await ctrl.openDialog({
    productsList:[{...p0.p,record:p0.rec},{...p1.p,record:p1.rec},{...p2.p,record:p2.rec},{...p3.p,record:p3.rec}],
    fullConfigs:allRows
   });
   const dlg=root.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-new-task').click();
   dlg.querySelector('#ddr-pick-folder').click();
   await new Promise(r=>setTimeout(r,50));
   dlg.querySelector('#ddr-ext-confirm').click();
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,40));

   // 额外追加 1 条带 commitIntent 的锁死链接，验证绝不进入批量勾选
   const job=ctrl.getCurrentJob();
   job.links.push({
    ...buildFrozenLinkPlan({product:p3.p,fullConfigs:p3.rows,savedRecord:p3.rec,wantDetail:true,wantSku:false}),
    status:'unknown_outcome',
    blockers:['详情图顺序已变更且尚未确认是否已发布'],
    commitIntent:{operationId:'lock-op',exposedAt:Date.now(),beforeDetailKeys:[],afterDetailKeys:[]}
   });
   // 触发重绘
   dlg.querySelector('#ddr-reloc-select-all').click();
   dlg.querySelector('#ddr-reloc-clear-all').click();

   const barText=dlg.querySelector('#ddr-batch-relocate-bar')?.textContent||'';
   const cbs=[...dlg.querySelectorAll('.dd-relocate-row-cb')].map(el=>el.dataset.relocPid);
   dlg.querySelector('#ddr-reloc-select-all').click();
   const selectedBarText=dlg.querySelector('#ddr-batch-relocate-bar')?.textContent||'';

   // 点「批量重新定位并重试」打开一屏总览弹窗，等待串行 background 补抓完成
   dlg.querySelector('#ddr-reloc-batch-retry').click();
   {
    const end=Date.now()+4000;
    while(Date.now()<end){
     const curMd=root.getElementById('dd-batch-relocate-dialog');
     if(curMd?.open&&curMd.querySelector('.dd-batch-reloc-prog')?.hidden&&bgOrder.length===2)break;
     await new Promise(r=>setTimeout(r,15));
    }
   }
   const bmd=root.getElementById('dd-batch-relocate-dialog');

   window.__batchRelocTest={
    host,root,dlg,bmd,ctrl,store,savedMeta,retriedPids,bgOrder,
    getMaxInFlightBg:()=>maxInFlightBg,
    getBuiltinRenderCalls:()=>builtinRenderCalls
   };
   return {
    barVisible:!dlg.querySelector('#ddr-batch-relocate-bar').hidden,
    barText,selectedBarText,cbs,
    modalOpen:Boolean(bmd?.open),
    bgOrder:[...bgOrder],
    maxInFlightBg,
    x400Checked:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-x400"] .dd-batch-reloc-cb')?.checked,
    z20Checked:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-z20"] .dd-batch-reloc-cb')?.checked,
    mbChecked:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] .dd-batch-reloc-cb')?.checked,
    mbDisabled:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] .dd-batch-reloc-cb')?.disabled,
    mbBadge:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] .dd-tag-soft')?.textContent
   };
  });

  assert.equal(setupInfo.barVisible,true,'存在 position_changed 异常时应显示独立批量重新定位区');
  assert.match(setupInfo.barText,/可重新定位异常 3 条 · 已选 0 条/);
  assert.match(setupInfo.selectedBarText,/可重新定位异常 3 条 · 已选 3 条/);
  assert.deepEqual(setupInfo.cbs,['wb-x400','wb-z20','wb-mb'],'锁死项 wb-locked 严禁出现批量重定位勾选框');
  assert.equal(setupInfo.modalOpen,true);
  assert.deepEqual(setupInfo.bgOrder,['3836915120076882002','3836915120076882003'],'仅对缺快照的 2 条串行补抓 background，缓存项 X400CG 0 秒直开');
  assert.equal(setupInfo.maxInFlightBg,1,'补抓 background 必须严格串行（并发 <= 1）');
  assert.equal(setupInfo.x400Checked,false,'配置区已换图，需本人核对后勾选');
  assert.equal(setupInfo.z20Checked,true);
  assert.equal(setupInfo.mbChecked,false,'存在手工绑定失配的商品默认不得勾选');
  assert.equal(setupInfo.mbDisabled,true,'失配商品在微调确认前禁止静默勾选');
  assert.equal(setupInfo.mbBadge,'需人工微调');

  // 双主题对比度 >= 4.5 与 0px 横向溢出审计（批量弹窗 + 批量条）
  for(const theme of ['light','dark']){
   const metrics=await page.evaluate(async th=>{
    document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
    window.__batchRelocTest.host.dataset.workbenchTheme=th;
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
    const {dlg,bmd}=window.__batchRelocTest;
    const targets=[
     ['bar-title',dlg.querySelector('.dd-replace-batch-reloc-title')],
     ['bar-count',dlg.querySelector('.dd-replace-batch-reloc-count')],
     ['modal-name',bmd.querySelector('.dd-batch-reloc-name')],
     ['modal-summary-ok',bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-x400"] .dd-batch-reloc-summary')],
     ['modal-summary-warn',bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] .dd-batch-reloc-summary')],
     ['modal-save-run',bmd.querySelector('#dd-batch-reloc-save-run')]
    ].filter(([,el])=>el).map(([label,el])=>{
     const bg=effectiveBg(el),fg=parse(getComputedStyle(el).color);
     const l1=lum(blend(fg,bg)),l2=lum(bg);
     return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
    });
    return {
     minRatio:Math.min(...targets.map(x=>x.ratio)),
     worst:targets.reduce((a,b)=>a.ratio<=b.ratio?a:b),
     overflow:Math.max(0,bmd.scrollWidth-bmd.clientWidth,dlg.scrollWidth-dlg.clientWidth)
    };
   },theme);
   assert.ok(metrics.minRatio>=4.5,`batch-relocate@${theme} 最低对比度不达标：${metrics.worst.label}=${metrics.minRatio.toFixed(2)}`);
   assert.ok(metrics.overflow<=1,`batch-relocate@${theme} 横向溢出=${metrics.overflow}px`);
   t.diagnostic(`batch-relocate@${theme} 最低对比度=${metrics.minRatio.toFixed(2)} (${metrics.worst.label}) · 溢出=${metrics.overflow}px`);
  }

  // 对标黄的 wb-mb 点击「微调/看缩略图」→ 勾选失配确认 → 点击「确认并返回批量清单」→ 变为绿标「已人工确认」并一键批量保存 + 连续重试 3 条
  const batchFinish=await page.evaluate(async()=>{
   const {root,bmd,ctrl,store,savedMeta,retriedPids,getBuiltinRenderCalls}=window.__batchRelocTest;
   bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] button[data-action="batch-tune-one"]').click();
   await new Promise(r=>setTimeout(r,40));
   const singleMd=root.getElementById('dd-relocate-dialog');
   singleMd.querySelector('#dd-relocate-ack-mismatch').click();
   singleMd.querySelector('#dd-relocate-batch-confirm').click();
   await new Promise(r=>setTimeout(r,40));
   // 真实换图和失配行即使已微调，也须本人明确勾选。头尾顺移的另一行仍默认选中。
   for(const pid of ['wb-x400','wb-mb']){
    const cb=bmd.querySelector('[data-pid="'+pid+'"] .dd-batch-reloc-cb');
    if(cb.checked||cb.disabled)throw Error(pid+' 未保留人工勾选权');
    cb.click();
   }
   const mbAfterTune={
    badge:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] .dd-tag-soft')?.textContent,
    checked:bmd.querySelector('.dd-batch-reloc-item[data-pid="wb-mb"] .dd-batch-reloc-cb')?.checked,
    saveRunText:bmd.querySelector('#dd-batch-reloc-save-run')?.textContent
   };
   bmd.querySelector('#dd-batch-reloc-save-run').click();
   while(ctrl.isRunning()||bmd.open)await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,60));
   const job=ctrl.getCurrentJob();
   const storedList=await store.listJobs('intel');
   return {
    mbAfterTune,
    savedMeta:[...savedMeta],
    retriedPids:[...retriedPids],
    statuses:Object.fromEntries(job.links.map(l=>[l.workbenchProductId,l.status])),
    builtinRenderCalls:getBuiltinRenderCalls(),
    storedHistory:storedList.map(t=>t.jobId),
    latestSource:storedList[0]?.source||''
   };
  });

  assert.equal(batchFinish.mbAfterTune.badge,'已人工确认');
  assert.equal(batchFinish.mbAfterTune.checked,true);
  assert.match(batchFinish.mbAfterTune.saveRunText,/3 条/);
  assert.equal(batchFinish.savedMeta.length,6,'3 条批量重定位 CAS 保存 + 3 条连续重试发布后 CAS 回写更新');
  assert.deepEqual(batchFinish.savedMeta.slice(0,3).map(s=>s.pid),['wb-x400','wb-z20','wb-mb']);
  assert.ok(batchFinish.savedMeta.every(s=>s.hasPrev),'每次 CAS 保存均留存 previousSnapshot');
  assert.deepEqual(batchFinish.retriedPids,['wb-x400','wb-z20','wb-mb'],'应一次性连续重试全部 3 条已勾商品');
  assert.equal(batchFinish.statuses['wb-x400'],'committed');
  assert.equal(batchFinish.statuses['wb-z20'],'committed');
  assert.equal(batchFinish.statuses['wb-mb'],'committed');
  assert.equal(batchFinish.statuses['wb-locked'],'unknown_outcome','锁死项绝不得被误动');
  assert.equal(batchFinish.builtinRenderCalls,0,'外部导出文件夹批量重定位重试严禁调用内置出图');
  assert.equal(batchFinish.latestSource,'external-folder','外部文件夹任务应自动记录到本店换图历史');
  assert.deepEqual(batchFinish.storedHistory.slice(1),['hist-task-3','hist-task-2','hist-task-1'],'原有 3 条内置历史任务须完整保留');
 }finally{
  await browser.close();
 }
});

test('实机 Playwright · 需求 2 + 3 + 4：外部文件夹未匹配/局部覆盖放行干净商品自动发布（冲突单链降级人工）+ 人工导出取消保护、展示保存路径、切「确认已完成」与「已人工完成」双主题验收',async t=>{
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
  await page.goto('https://test.invalid/');

  const res=await page.evaluate(async()=>{
   const {plan:planSlots,products,validate}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('https://test.invalid/detail-replace-model.js');

   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="https://test.invalid/detail-map.css">';
   await new Promise(resolve=>{const l=root.querySelector('link');l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mk=(pid,name,spu)=>{
    const rows=[1,2].map(i=>({
     id:`${pid}-c${i}`,shopId:'intel',productId:pid,product:name+spu,spu,
     skuId:`${spu.slice(-7)}0${i}`,name:`配置${i}`,version:'进阶版',shortName:`配置${i}：12490F`,
     price:2999+i*100,nasVersion:3,workspaceOrder:i,parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'}]
    }));
    const [p]=products(rows,shop);
    const rawDetail=Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_${i+1}.png`,pending:false}));
    const rec=validate(p,{
     schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:pid,
     doudianProductId:spu,productId:spu,spu,actualSpu:spu,
     detected:{productId:spu,shop:shop.name,spu},source:'表单',
     skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${c.skuId}.png`]})),
     specs:[],shared:[],warnings:[],loaded:8,pending:false,start:3,counts:[2,0],skippedConfigIds:[],
     detail:planSlots(rawDetail,3,[2,0]).map((s,i)=>({...rawDetail[i],...s})),
     version:'v1',updatedAt:'2026-12-24T00:00:00.000Z',confirmedAt:'2026-12-24T00:00:00.000Z',reviewedDifferences:true
    });
    return {p:{...p,record:rec},rows,rec};
   };

   const pClean=mk('wb-clean','干净主机','3836915120076883001');
   const pConf=mk('wb-conflict','冲突主机','3836915120076883002');
   const pManual=mk('wb-manual','需人工导出主机','3836915120076883003');
   const allRows=[...pClean.rows,...pConf.rows,...pManual.rows];
   const recById=new Map([[pClean.p.workbenchProductId,pClean.rec],[pConf.p.workbenchProductId,pConf.rec],[pManual.p.workbenchProductId,pManual.rec]]);
   const store=createMemoryReplaceStore();

   const takeoverLog=[];
   const toasts=[];
   let saveRecordCalls=0;
   let exportCancelMode=true;
   const lastOps=new Map();

   const unmatchedImgs=Array.from({length:19},(_,i)=>({
    relPath:`未定位目录${i+1}_配置图/1_配置1.png`,assetId:`u-${i}`,width:1400,height:1912,bytes:240000,mime:'image/png',sha256:String(i+1).padStart(64,'2')
   }));

   const ctrl=createReplaceTaskController({
    mountRoot:root,shop:()=>shop,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    // 外部图校验使用与图位版本同次读取的完整记录。
    readLiveSnapshot:async l=>({...buildFrozenLinkPlan({product:products(allRows,shop).find(x=>x.workbenchProductId===l.workbenchProductId),
     fullConfigs:allRows,savedRecord:recById.get(l.workbenchProductId),candidate:{allConfigs:true},wantDetail:l.wantDetail,wantSku:l.wantSku}),fullConfigs:allRows}),
    readSavedRecord:async l=>structuredClone(recById.get(l.workbenchProductId)),
    saveDetailMapRecord:async(_l,next)=>{saveRecordCalls++;return structuredClone(next);},
    renderReplaceAssets:async()=>new Map(),
    exportManualImages:async({items})=>{
     if(exportCancelMode){
      return {exportedLinks:0,exportedConfigs:0,cancelled:true,completedLinkIds:[],exportedLinkIds:[],partialLinkIds:[],directory:'',directoriesByLink:{}};
     }
     const dir='D:\\桌面\\人工换图\\异常批次_20261224';
     const completedLinkIds=items.map(it=>it.workbenchProductId);
     const directoriesByLink=Object.fromEntries(completedLinkIds.map(id=>[id,dir]));
     return {
      exportedLinks:items.length,
      exportedConfigs:items.reduce((s,it)=>s+it.configIds.length,0),
      cancelled:false,completedLinkIds,exportedLinkIds:completedLinkIds,partialLinkIds:[],
      directory:dir,directoriesByLink
     };
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-pick-external-folder'){
      return {
       cancelled:false,selectionId:'sel-per-link',folderToken:'tok-pl-1',
       folderName:'本店输出源更新图片_1797989647570',folderPath:'D:\\桌面\\本店输出源更新图片_1797989647570',
       manifests:[],
       images:[
        ...unmatchedImgs,
        // 干净主机：局部覆盖 1/2 套，0 冲突
        {relPath:`干净主机${pClean.p.spu}_配置图/1_配置1.png`,assetId:'ast-clean-1',width:1400,height:1912,bytes:240000,mime:'image/png',sha256:'a'.repeat(64)},
        // 冲突主机：配置1 存在两张不同图（slot_conflict），配置2 正常
        {relPath:`冲突主机${pConf.p.spu}_配置图/1_配置1.png`,assetId:'ast-conf-1a',width:1400,height:1912,bytes:240000,mime:'image/png',sha256:'b'.repeat(64)},
        {relPath:`冲突主机${pConf.p.spu}_配置图/01_配置1.png`,assetId:'ast-conf-1b',width:1400,height:1912,bytes:240000,mime:'image/png',sha256:'c'.repeat(64)},
        {relPath:`冲突主机${pConf.p.spu}_配置图/2_配置2.png`,assetId:'ast-conf-2',width:1400,height:1912,bytes:240000,mime:'image/png',sha256:'d'.repeat(64)},
        // 需人工导出主机：换图时模拟被平台复杂详情页阻断
        {relPath:`需人工导出主机${pManual.p.spu}_配置图/1_配置1.png`,assetId:'ast-man-1',width:1400,height:1912,bytes:240000,mime:'image/png',sha256:'e'.repeat(64)}
       ]
      };
     }
     if(req.action==='replace-stage-external-asset')return {ok:true,fileName:req.fileName,sha256:req.expectedSha256,bytes:240000};
     if(req.action==='replace-takeover'){
      takeoverLog.push({pid:req.workbenchProductId,autoPublish:req.autoPublish});
      if(req.workbenchProductId==='wb-manual'){
       return {status:'blocked',blockers:['高级装修复杂详情页，请导出人工替换图片处理']};
      }
      lastOps.set(req.workbenchProductId,{detailOps:req.detailOps,expectedSkuIds:req.expectedSkuIds||[]});
      const rec=recById.get(req.workbenchProductId);
      const afterKeys=rec.detail.map((d,i)=>{
       const hit=req.detailOps.find(o=>o.position===i+1);
       return hit?replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_new_${hit.position}.png`):replaceImageKey(d.url);
      });
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),afterDetailKeys:afterKeys,
       detailReplaced:req.detailOps.map(o=>({position:o.position,newUrl:`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_new_${o.position}.png`,newKey:afterKeys[o.position-1]})),
       skuReplaced:[],expectedSkuIds:req.expectedSkuIds||[],expectedSkus:(req.expectedSkuIds||[]).map(id=>({skuId:id,specDetailIds:['v-'+id]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const rec=recById.get(req.workbenchProductId);
      const savedOp=lastOps.get(req.workbenchProductId)||{detailOps:[],expectedSkuIds:[]};
      const ops=savedOp.detailOps||[];
      const items=rec.detail.map((d,i)=>{
       const hit=ops.find(o=>o.position===i+1);
       const u=hit?`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_new_${hit.position}.png`:d.url;
       return {index:i,instanceId:`$instance-id$p-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const skuIds=savedOp.expectedSkuIds.length?savedOp.expectedSkuIds:rec.skus.map(s=>s.skuId);
      const skus=skuIds.map(id=>({skuId:id,specDetailIds:['v-'+id]}));
      return {
       ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
       shop:shop.name,spu:rec.spu,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
       liveDescEqualsOrigin:true,maxUploadCount:46,detailItems:items,liveDescReadable:true,
       originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[],formSpecGroups:[],originSkus:skus,formSkus:skus,auditStatus:'normal',
       formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:msg=>toasts.push(msg),
    storeFactory:()=>store
   });

   await ctrl.openDialog({productsList:[pClean.p,pConf.p,pManual.p],fullConfigs:allRows});
   const dlg=root.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-new-task').click();
   dlg.querySelector('#ddr-pick-folder').click();
   await new Promise(r=>setTimeout(r,50));

   const beforeConfirm={
    autoPubDisabled:dlg.querySelector('#ddr-auto-publish').disabled,
    autoPubChecked:dlg.querySelector('#ddr-auto-publish').checked,
    extBarText:dlg.querySelector('#ddr-external-bar').textContent
   };
   dlg.querySelector('#ddr-ext-confirm').click();
   const afterConfirm={
    autoPubDisabled:dlg.querySelector('#ddr-auto-publish').disabled
   };
   // 开启自动发布并运行
   dlg.querySelector('#ddr-auto-publish').click();
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,50));

   // 此时 wb-clean 和 wb-conflict 已发布（其中 wb-clean autoPublish=true，wb-conflict autoPublish=false），wb-manual 阻断待人工导出
   const manualRow=()=>[...dlg.querySelectorAll('#ddr-list > li.dd-replace-row')].find(li=>li.dataset.pid==='wb-manual');

   // 需求 4：点导出但在选目录弹窗点「取消」→ 安静中止，按钮保持「导出人工替换图片」，不切为「确认已完成」
   exportCancelMode=true;
   manualRow().querySelector('.dd-replace-export-btn').click();
   await new Promise(r=>setTimeout(r,40));
   const afterCancel={
    hasConfirmDoneBtn:Boolean(manualRow().querySelector('.dd-replace-manual-done-btn')),
    hasExportBtn:Boolean(manualRow().querySelector('.dd-replace-export-btn')),
    lastToast:toasts[toasts.length-1]
   };

   // 需求 3 & 4：选择保存路径成功导出 → 展示保存路径，按钮切换为「确认已完成」
   exportCancelMode=false;
   manualRow().querySelector('.dd-replace-export-btn').click();
   await new Promise(r=>setTimeout(r,50));
   const afterExport={
    hasConfirmDoneBtn:Boolean(manualRow().querySelector('.dd-replace-manual-done-btn')),
    exportNote:manualRow().querySelector('.dd-replace-exported-note')?.textContent||'',
    lastToast:toasts[toasts.length-1]
   };

   window.__req234={host,dlg,ctrl,manualRow,getSaveRecordCalls:()=>saveRecordCalls,toasts};
   return {beforeConfirm,afterConfirm,takeoverLog,afterCancel,afterExport};
  });

  assert.equal(res.beforeConfirm.autoPubDisabled,true,'勾选命中范围确认前自动发布开关暂锁');
  assert.equal(res.afterConfirm.autoPubDisabled,false,'勾选命中范围确认后必须解除自动发布锁死');
  assert.match(res.beforeConfirm.extBarText,/其中 1 条已匹配商品含冲突或校验拦截.*其余 2 条无异常商品/);
  assert.deepEqual(res.takeoverLog,[
   {pid:'wb-clean',autoPublish:true},
   {pid:'wb-conflict',autoPublish:false},
   {pid:'wb-manual',autoPublish:true}
  ],'干净商品必须按 autoPublish:true 自动发布，仅自身含冲突的 wb-conflict 降级为 autoPublish:false');
  assert.equal(res.afterCancel.hasConfirmDoneBtn,false,'选目录取消绝不得把按钮切为「确认已完成」');
  assert.equal(res.afterCancel.hasExportBtn,true);
  assert.match(res.afterCancel.lastToast,/已取消导出/);
  assert.equal(res.afterExport.hasConfirmDoneBtn,true,'导出成功后按钮必须切换为「确认已完成」');
  assert.match(res.afterExport.exportNote,/D:\\桌面\\人工换图\\异常批次_20261224/);
  assert.match(res.afterExport.lastToast,/保存路径：D:\\桌面\\人工换图\\异常批次_20261224/);

  // 审计「确认已完成」按钮与状态文案双主题对比度 >= 4.5，然后点击「确认已完成」验证转绿「已人工完成」且 0 写本地定位
  for(const theme of ['light','dark']){
   const m=await page.evaluate(async th=>{
    document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
    window.__req234.host.dataset.workbenchTheme=th;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const parse=str=>{
     const mm=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
     return mm?[Number(mm[1]),Number(mm[2]),Number(mm[3]),mm[4]==null?1:Number(mm[4])]:null;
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
    const btn=window.__req234.manualRow().querySelector('.dd-replace-manual-done-btn');
    const bg=effectiveBg(btn),fg=parse(getComputedStyle(btn).color);
    const l1=lum(blend(fg,bg)),l2=lum(bg);
    return {ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
   },theme);
   assert.ok(m.ratio>=4.5,`manual-done-btn@${theme} 对比度不达标：${m.ratio.toFixed(2)}`);
   t.diagnostic(`manual-done-btn@${theme} 对比度=${m.ratio.toFixed(2)}`);
  }

  const afterConfirmDone=await page.evaluate(async()=>{
   const {dlg,ctrl,manualRow,getSaveRecordCalls}=window.__req234;
   const saveBefore=getSaveRecordCalls();
   manualRow().querySelector('.dd-replace-manual-done-btn').click();
   await new Promise(r=>setTimeout(r,40));
   const job=ctrl.getCurrentJob();
   const manualLink=job.links.find(l=>l.workbenchProductId==='wb-manual');
   return {
    status:manualLink.status,
    saveDelta:getSaveRecordCalls()-saveBefore,
    summaryText:dlg.querySelector('#ddr-summary').textContent,
    hasManualDoneTab:Boolean(dlg.querySelector('[data-status-tab="manual_done"]')),
    rowStatusTag:manualRow().querySelector('.dd-replace-col-status .dd-tag-soft')?.textContent,
    rowNote:manualRow().querySelector('.dd-replace-manual-done-note')?.textContent
   };
  });

  assert.equal(afterConfirmDone.status,'manual_done');
  assert.equal(afterConfirmDone.saveDelta,0,'确认已人工完成严禁误写本地详情图定位');
  assert.equal(afterConfirmDone.rowStatusTag,'已人工完成');
  assert.match(afterConfirmDone.summaryText,/已发布 2 · 已人工完成 1 .* 异常 0/);
  assert.equal(afterConfirmDone.hasManualDoneTab,true);
  assert.match(afterConfirmDone.rowNote,/已人工完成（未改动本地定位）.*D:\\桌面\\人工换图\\异常批次_20261224/);
 }finally{
  await browser.close();
 }
});
