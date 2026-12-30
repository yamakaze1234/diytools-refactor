import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {PassThrough} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {PGlite} from '../../../services/nas-api/node_modules/@electric-sql/pglite/dist/index.js';
import {attach as attachAcceptance} from '../../../services/nas-api/tools/detail-map-acceptance.mjs';
import {products,plan as planDetail,validate as validateDetailMap} from '../public/workbench/detail-map-model.js';
import {
 buildFrozenLinkPlan,classifyDetailBaselineDrift,classifyLinkException,collectManualExportTargets,collectReplaceCandidates,computeRecordVersion,createReplaceJob,diffRenderedTargets,
 EXCEPTION_CATEGORIES,formatTaskTime,hasLockedUnknownLink,isLiveBatchAllowed,isPhase2GrayscaleAllowed,LINK_STATES,matchExternalExportFolder,MAX_HISTORY_TASKS,MAX_RECENT_TASKS,mergeLinkCandidates,
 normalizeStoredTask,planCasDetailMapUpdate,preflightDoudianPage,projectTaskLists,
 reconcileUnknownOutcome,recordCommitIntent,replaceImageKey,stableDigest,summarizeHistoryTask,summarizeLinkExceptions,summarizeTaskCard,TASK_SOURCES,transitionLinkState,validateRenderedAsset,
 verifyFrozenLinkPlan
} from '../public/workbench/detail-replace-model.js';
import {createMemoryReplaceStore} from '../public/workbench/detail-replace-store.js';
import {createReplaceTaskController} from '../public/workbench/detail-replace-ui.js';

const shop={id:'intel',name:'英特尔官方旗舰店'};
const doudianId='3797540741002166472';
const backupId='3858180473964593258';
const editorUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+doudianId;
const hashA='a'.repeat(64);
const hashB='b'.repeat(64);
const hashC='c'.repeat(64);

function makeProductAndRecord({withGap=true,withSkip=true}={}){
 const rows=[
  {id:'c1',productId:'wb-1',shopId:shop.id,product:'测试主机',skuId:'3399629627264501',spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置1',nasVersion:'10',skuExportMode:'dedicated',hiddenModules:['m1']},
  {id:'c2',productId:'wb-1',shopId:shop.id,product:'测试主机',skuId:'3399629627264502',spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置2',nasVersion:'11',skuExportMode:'padded',hiddenModules:[]},
  {id:'c3',productId:'wb-1',shopId:shop.id,product:'测试主机',skuId:'3399629627264503',spu:doudianId,productUrl:editorUrl,version:withGap?'二版':'一版',name:'配置3',nasVersion:'12',skuExportMode:'dedicated',hiddenModules:[]},
  ...(withSkip?[{id:'c_up',productId:'wb-1',shopId:shop.id,product:'测试主机',skuId:'',spu:doudianId,productUrl:editorUrl,version:withGap?'二版':'一版',name:'颜值升级包',nasVersion:'13',skuExportMode:'padded'}]:[])
 ];
 const p=products(rows,shop)[0];
 // 前 2 张头图 + 一版 2 张 + (间隔 1 张) + 二版 1 张 + 尾图 2 张
 const counts=withGap?[2,1]:[3,0];
 const total=2+counts[0]+(counts[1]?1+counts[1]:0)+2;
 const rawDetail=Array.from({length:total},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/img_${i+1}.png`}));
 const savedRecord={
  schema:'doudian.detail-map.v1',
  version:'100',
  shopId:shop.id,
  shop:shop.name,
  workbenchProductId:'wb-1',
  productId:doudianId,
  doudianProductId:doudianId,
  spu:doudianId,
  start:3,
  counts,
  skippedConfigIds:withSkip?['c_up']:[],
  bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:planDetail(rawDetail,3,counts).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
 };
 return {rows,p,savedRecord};
}

function makeHealthyProbe(savedRecord,{maxUploadCount=16,sharedSpec=false,textDisabled=true,fileDisabled=false,ownerFound=true,ownerDisabled=false,hasComplexTag=false,hasAdvancedView=false,detailDisabled=false,liveDescEqualsOrigin=true}={}){
 const skuIds=['3399629627264501','3399629627264502','3399629627264503'];
 const vals=skuIds.map((sid,i)=>({
  id:'val_'+(i+1),
  name:'配置'+(i+1),
  hasImg:true,
  imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/sku_${i+1}.png`,
  imgKey:`https://p3-aio.ecombdimg.com/ecom-shop-material/sku_${i+1}.png`,
  referencedSkuIds:sharedSpec?[sid,sid+'9']:[sid],
  referencedSkuCount:sharedSpec?2:1
 }));
 const formSpecGroups=[
  {id:'grp_1',name:'配置',isDefault:false,values:vals},
  {id:'grp_default',name:'默认',isDefault:true,values:[{id:'def_1',name:'默认',hasImg:false,imgUrl:'',imgKey:'',referencedSkuIds:[],referencedSkuCount:0}]}
 ];
 // Phase 0 实证：originSpecGroups 不含默认占位组，formSpecGroups 含默认占位组（深拷贝避免测试共享引用）
 const originSpecGroups=[structuredClone(formSpecGroups[0])];
 const skus=skuIds.map((sid,i)=>({skuId:sid,specDetailIds:['val_'+(i+1)]}));
 return {
  ready:true,
  stage:'initial',
  routeId:doudianId,
  originProductId:doudianId,
  shop:shop.name,
  spu:doudianId,
  hasNormalView:!hasAdvancedView,
  hasAdvancedView,
  detailDisabled,
  hasComplexTag,
  liveDescEqualsOrigin,
  maxUploadCount,
  detailItems:savedRecord.detail.map((r,i)=>({index:i,instanceId:`$instance-id$slot-${i+1}`,url:r.url,key:replaceImageKey(r.url),sourceConflict:false})),
  liveDescReadable:true,
  originDescKeys:savedRecord.detail.map(r=>replaceImageKey(r.url)),
  liveDescKeys:savedRecord.detail.map(r=>replaceImageKey(r.url)),
  originSpecGroups,
  formSpecGroups,
  originSkus:structuredClone(skus),
  formSkus:structuredClone(skus),
  auditStatus:'normal',
  formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]},
  domSpecGroups:[{
   domId:'skuValue-配置',
   visible:true,
   rows:vals.map((v,i)=>({
    index:i,
    name:v.name,
    textDisabled,
    hasFileInput:true,
    fileDisabled,
    imgKey:v.imgKey,
    imageOwner:{found:ownerFound,disabled:ownerDisabled}
   }))
  }]
 };
}

test('入口仅接最终保存回执，排除草稿，支持加购包旧∪新并集与同链合并',()=>{
 assert.throws(()=>collectReplaceCandidates({saved:false,shopId:shop.id,products:[{productId:'wb-1',configIds:['c1']}]}),/最终已保存回执/);
 const first=collectReplaceCandidates({
  saved:true,shopId:shop.id,source:'global_batch',operationId:'op-1',salesFreezeId:'fr-1',
  products:[
   {workbenchProductId:'wb-1',configIds:['c1']},
   {workbenchProductId:'wb-draft',inDraft:true,configIds:['d1']}
  ]
 });
 assert.equal(first.length,1);
 assert.deepEqual(first[0].configIds,['c1']);

 const second=collectReplaceCandidates({
  saved:true,shopId:shop.id,source:'addon_pack_change',operationId:'op-2',
  addonPackChange:{beforeProductIds:['wb-1','wb-old'],afterProductIds:['wb-new']}
 });
 assert.deepEqual(second.map(x=>x.workbenchProductId).sort(),['wb-1','wb-new','wb-old']);

 const merged=mergeLinkCandidates(first,second);
 const wb1=merged.find(x=>x.workbenchProductId==='wb-1');
 assert.equal(wb1.allConfigs,true);
 assert.deepEqual(wb1.operationIds.sort(),['op-1','op-2']);
 assert.deepEqual(wb1.salesFreezeIds,['fr-1']);
});

test('整链取数保编号、双版本间隔图映射、跳过项单列、三节点冻结与主备链独立校验',()=>{
 const {rows,p,savedRecord}=makeProductAndRecord({withGap:true,withSkip:true});
 const cand={shopId:shop.id,workbenchProductId:'wb-1',allConfigs:false,configIds:['c1','c3','c_up'],sources:['global_batch'],operationIds:['op-1'],salesFreezeIds:['fr-1']};
 const plan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:cand,addonSnapshot:{v:1},templateDigest:'tpl-1'});
 assert.equal(plan.eligible,true);
 // c1 在位置 3（v1 #1），位置 5 是 gap，c3 在位置 6（v2 #3），c_up 单列跳过不入 targets
 assert.deepEqual(plan.targets.map(t=>[t.configId,t.position,t.role]),[['c1',3,'v1'],['c3',6,'v2']]);
 assert.deepEqual(plan.skippedItems.map(s=>s.configId),['c_up']);

 // 存在未保存草稿必须直接阻断
 const dirtyPlan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:cand,dirtyDraftIds:['c1']});
 assert.equal(dirtyPlan.eligible,false);
 assert.ok(dirtyPlan.blockedReasons.some(r=>r.includes('未保存本机草稿')));

 // 三节点冻结校验：原快照通过，任一改版/顺序/加购/草稿立即拦截
 assert.equal(verifyFrozenLinkPlan(plan,{frozenBasis:plan.frozenBasis,hasDirtyDraft:false},'before-render').ok,true);
 const mutated={...plan.frozenBasis,addonDigest:'changed'};
 assert.equal(verifyFrozenLinkPlan(plan,{frozenBasis:mutated,hasDirtyDraft:false},'before-first-write').ok,false);
 assert.equal(verifyFrozenLinkPlan(plan,{frozenBasis:plan.frozenBasis,hasDirtyDraft:true},'before-submit').ok,false);

 // 主备链校验：不允许借用主链 doudianProductId
 const backupRows=rows.map(r=>({...r,productId:'wb-backup',spu:backupId,productUrl:''}));
 const relation={shopId:shop.id,productId:backupId,originalSpu:doudianId,originalKey:'wb-1',backupKey:'wb-backup'};
 const bp=products([...rows,...backupRows],shop,[relation]).find(x=>x.workbenchProductId==='wb-backup');
 const wrongRecord={...savedRecord,workbenchProductId:'wb-backup',productId:doudianId,doudianProductId:doudianId};
 const badBackup=buildFrozenLinkPlan({product:bp,fullConfigs:backupRows,savedRecord:wrongRecord,candidate:{...cand,workbenchProductId:'wb-backup'}});
 assert.equal(badBackup.eligible,false);
 assert.ok(badBackup.blockedReasons.some(r=>r.includes('禁止借用主链')));
});

test('图片规格硬校验与长图/方图独立变更比对',()=>{
 assert.equal(validateRenderedAsset({kind:'detail',width:620,height:1200,bytes:102400,mime:'image/png',sha256:hashA}).ok,true);
 assert.equal(validateRenderedAsset({kind:'detail',width:790,height:1200,bytes:102400,mime:'image/png',sha256:hashA}).ok,true);
 assert.equal(validateRenderedAsset({kind:'detail',width:1400,height:1912,bytes:706925,mime:'image/png',sha256:hashA}).ok,true);
 assert.equal(validateRenderedAsset({kind:'detail',width:1600,height:2000,bytes:706925,mime:'image/png',sha256:hashA}).ok,true);
 assert.equal(validateRenderedAsset({kind:'detail',width:619,height:1200,bytes:102400,mime:'image/png',sha256:hashA}).ok,false);
 assert.equal(validateRenderedAsset({kind:'detail',width:1601,height:1200,bytes:102400,mime:'image/png',sha256:hashA}).ok,false);
 assert.equal(validateRenderedAsset({kind:'sku',width:800,height:800,bytes:102400,mime:'image/png',sha256:hashB}).ok,true);
 assert.equal(validateRenderedAsset({kind:'sku',width:800,height:900,bytes:102400,mime:'image/png',sha256:hashB}).ok,false);
 assert.equal(validateRenderedAsset({kind:'sku',width:800,height:800,bytes:5*1024*1024,mime:'image/png',sha256:hashB}).ok,false);

 const {rows,p,savedRecord}=makeProductAndRecord();
 const plan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1']}});
 const rendered=new Map([
  ['detail:c1',{kind:'detail',width:790,height:1200,bytes:90000,mime:'image/png',sha256:hashA}],
  ['sku:c1',{kind:'sku',width:800,height:800,bytes:80000,mime:'image/png',sha256:hashB}]
 ]);
 // detail 未变化，sku 变化 → 仅生成 skuOps
 const diff=diffRenderedTargets(plan.targets,rendered,new Map([['detail:c1',hashA],['sku:c1',hashC]]));
 assert.equal(diff.ok,true);
 assert.equal(diff.detailOps.length,0);
 assert.equal(diff.skuOps.length,1);
 assert.equal(diff.unchanged.length,1);
});

test('同图跳过计入对账：SKU 全部同图跳过且仅替换部分配置图时，reconcileUnknownOutcome 正常收敛为 committed',()=>{
 const {rows,p,savedRecord}=makeProductAndRecord();
 const plan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1']}});
 const job=createReplaceJob({shopId:shop.id,shop:shop.name,plans:[plan]});
 const newDetailUrl='https://p6-aio.ecombdimg.com/ecom-shop-material/new_slot_3.png';
 const beforeKeys=savedRecord.detail.map(d=>replaceImageKey(d.url));
 const afterKeys=beforeKeys.map((k,i)=>i===2?replaceImageKey(newDetailUrl):k);
 const intentLink=recordCommitIntent(job.links[0],{
  operationId:'op-same-sku',
  beforeDetailKeys:beforeKeys,
  afterDetailKeys:afterKeys,
  detailReplaced:[{position:3,newUrl:newDetailUrl,newKey:replaceImageKey(newDetailUrl)}],
  skuReplaced:[],
  alreadySameDetailCount:0,
  alreadySameSkuCount:1,
  expectedSkuIds:['3399629627264501'],
  expectedSkus:[{skuId:'3399629627264501',specDetailIds:['val_1']}]
 });
 const probe={
  ready:true,stage:'post-submit',shop:shop.name,routeId:doudianId,originProductId:doudianId,
  auditStatus:'normal',liveDescEqualsOrigin:true,liveDescReadable:true,
  originDescKeys:afterKeys,liveDescKeys:afterKeys,
  detailItems:afterKeys.map((k,i)=>({index:i,instanceId:`$instance-id$${i}`,url:i===2?newDetailUrl:savedRecord.detail[i].url,key:k,sourceConflict:false})),
  originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:[{id:'val_1',name:'配置1',hasImg:true,imgKey:'https://ecombdimg.com/ecom-shop-material/sku_1.png',referencedSkuIds:['3399629627264501']}]}],
  formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:[{id:'val_1',name:'配置1',hasImg:true,imgKey:'https://ecombdimg.com/ecom-shop-material/sku_1.png',referencedSkuIds:['3399629627264501']}]}],
  originSkus:[{skuId:'3399629627264501',specDetailIds:['val_1']}],
  formSkus:[{skuId:'3399629627264501',specDetailIds:['val_1']}],
  formCleanliness:{readable:true,modifiedFields:[],errorFields:[]}
 };
 const res=reconcileUnknownOutcome(intentLink,probe);
 assert.equal(res.outcome,'committed');
});

test('Phase 0 四重硬预检：名称锁放行、is_default 过滤、满 50 阻断、多规格共用与图锁 fail-closed 阻断',()=>{
 const {rows,p,savedRecord}=makeProductAndRecord();
 const plan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1','c3']}});
 const detailOps=plan.targets.map(t=>({configId:t.configId,name:t.name,position:t.position,expectedOldDetailKey:t.expectedOldDetailKey}));
 const skuOps=plan.targets.map(({configId,name,position,specIndex,specCount})=>({configId,name,position,specIndex,specCount}));

 // 1. 正常 1:1 活动名称锁链：通过并产出名称锁提示
 const okRes=preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{textDisabled:true,fileDisabled:false,ownerFound:true,ownerDisabled:false}),{detailOps,skuOps});
 assert.equal(okRes.ok,true);
 assert.equal(okRes.detailPlan.length,2);
 assert.equal(okRes.skuPlan.length,2);
 assert.ok(okRes.warnings.some(w=>w.includes('活动名称锁')));

 // 2. 多规格共用图（M3 黑灰 / 无卡 16/32G）：精准标黄阻断
 const sharedRes=preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{sharedSpec:true}),{detailOps,skuOps});
 assert.equal(sharedRes.ok,false);
 assert.ok(sharedRes.blockers.some(b=>b.includes('多规格共用图跳过')));

 // 3. 满 50/50（maxUploadCount = 0）：阻断
 const fullRes=preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{maxUploadCount:0}),{detailOps,skuOps});
 assert.equal(fullRes.ok,false);
 assert.ok(fullRes.blockers.some(b=>b.includes('剩余上传名额 0')));

 // 4. 真图锁 & Fiber 未识别（fail-closed）：均阻断
 const lockedRes=preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{ownerDisabled:true}),{detailOps,skuOps});
 assert.equal(lockedRes.ok,false);
 assert.ok(lockedRes.blockers.some(b=>b.includes('已被活动/平台锁定')));

 const noFiberRes=preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{ownerFound:false}),{detailOps,skuOps});
 assert.equal(noFiberRes.ok,false);
 assert.ok(noFiberRes.blockers.some(b=>b.includes('无法识别规格图锁定状态')));

 // 5. 图序漂移、错店、复杂标签、高级视图：全部阻断
 const drifted=makeHealthyProbe(savedRecord);
 drifted.detailItems[0].url='https://p3-aio.ecombdimg.com/ecom-shop-material/changed.png';
 assert.equal(preflightDoudianPage(plan,drifted,{detailOps,skuOps}).ok,false);
 assert.equal(preflightDoudianPage(plan,{...makeHealthyProbe(savedRecord),shop:'技嘉旗舰店'},{detailOps,skuOps}).ok,false);
 assert.equal(preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{hasComplexTag:true}),{detailOps,skuOps}).ok,false);
 assert.equal(preflightDoudianPage(plan,makeHealthyProbe(savedRecord,{hasAdvancedView:true}),{detailOps,skuOps}).ok,false);
});

test('状态机：部分图种禁标绿、unknown_outcome 严禁自动重提、审核/驳回不解冻、CAS 条件回写与断点存储',async()=>{
 const {rows,p,savedRecord}=makeProductAndRecord();
 const plan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1']}});
 const job=createReplaceJob({shopId:shop.id,shop:shop.name,plans:[plan]});
 const store=createMemoryReplaceStore();
 await store.saveJob(job);
 assert.equal((await store.getJob(job.jobId)).links.length,1);

 let link=job.links[0];
 // 仅完成配置图未完成 SKU 图 → 禁止标绿，转 partial_kinds
 const partial=transitionLinkState(link,{type:'ready-for-takeover',detailDone:true,skuDone:false});
 assert.equal(partial.status,LINK_STATES.partialKinds);
 assert.equal(partial.salesReadyForManualSync,false);

 // 持久化提交意图 → 模拟断线进入 unknown_outcome → 严禁 retry-submit
 const newDetailUrl='https://p3-aio.ecombdimg.com/ecom-shop-material/new_3.png';
 const newSkuUrl='https://p3-aio.ecombdimg.com/ecom-shop-material/new_sku_1.png';
 const afterKeys=savedRecord.detail.map((r,i)=>i===2?newDetailUrl:r.url);
 link=transitionLinkState(link,{type:'ready-for-takeover',detailDone:true,skuDone:true});
 link=recordCommitIntent(link,{
  operationId:'commit-op-1',
  beforeDetailKeys:savedRecord.detail.map(r=>r.url),
  afterDetailKeys:afterKeys,
  detailReplaced:[{position:3,newUrl:newDetailUrl}],
  skuReplaced:[{skuId:'3399629627264501',specValueId:'val_1',newImgKey:newSkuUrl}]
 });
 link=transitionLinkState(link,{type:'submit-unknown',reason:'网络超时'});
 assert.equal(link.status,LINK_STATES.unknownOutcome);
 assert.throws(()=>transitionLinkState(link,{type:'retry-submit'}),/禁止自动重提/);

 // 审核中 → 不更新定位、不解除销售冻结
 const reviewProbe={...makeHealthyProbe(savedRecord),auditStatus:'under_review'};
 assert.equal(reconcileUnknownOutcome(link,reviewProbe).outcome,'under_review');
 const reviewedLink=transitionLinkState(link,{type:'submit-under-review'});
 assert.equal(reviewedLink.salesReadyForManualSync,false);

 // 新开后台只读对账命中新图与新 SKU 图 → CAS 条件更新本地定位（保留 gap 与旧快照）
 const committedProbe=makeHealthyProbe(savedRecord);
 committedProbe.detailItems[2].url=newDetailUrl;
 committedProbe.detailItems[2].key=replaceImageKey(newDetailUrl);
 committedProbe.originDescKeys[2]=replaceImageKey(newDetailUrl);
 committedProbe.liveDescKeys[2]=replaceImageKey(newDetailUrl);
 committedProbe.originSpecGroups[0].values[0].imgKey=newSkuUrl;
 committedProbe.formSpecGroups[0].values[0].imgKey=newSkuUrl;
 const recon=reconcileUnknownOutcome(link,committedProbe);
 assert.equal(recon.outcome,'committed');

 const casOk=planCasDetailMapUpdate(savedRecord,recon.verifiedDetail,computeRecordVersion(savedRecord));
 assert.equal(casOk.ok,true);
 assert.equal(casOk.nextRecord.detail[2].url,newDetailUrl);
 assert.equal(casOk.nextRecord.detail[4].role,'gap');
 assert.equal(casOk.nextRecord.reviewedDifferences,true);
 assert.ok(casOk.nextRecord.confirmedAt&&casOk.nextRecord.confirmedAt===casOk.nextRecord.updatedAt);

 // 真实库无 version/updatedAt 仅变更 confirmedAt 或首图/图序，复合指纹立即拒覆盖（防 'v0' === 'v0' 绕过）
 const noVerRec={...savedRecord};delete noVerRec.version;delete noVerRec.updatedAt;noVerRec.confirmedAt='2026-12-19T10:00:00.000Z';
 const expectedV=computeRecordVersion(noVerRec);
 const relocRec={...noVerRec,confirmedAt:'2026-12-19T11:00:00.000Z'};
 const casConflict=planCasDetailMapUpdate(relocRec,recon.verifiedDetail,expectedV);
 assert.equal(casConflict.ok,false);
 assert.equal(casConflict.conflict,true);
 const conflictLink=transitionLinkState(link,{type:'cas-conflict',reason:casConflict.reason});
 assert.equal(conflictLink.status,LINK_STATES.reconcileOnly);
 assert.equal(conflictLink.salesReadyForManualSync,false);
});

test('P0/P1 深度回归：值级 origin/form 差异、状态白名单、翻新地址/空 SPU、单 SKU 对账与跨店存储隔离',async()=>{
 const {rows,p,savedRecord}=makeProductAndRecord();
 const plan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1']}});
 const detailOps=plan.targets.map(t=>({configId:t.configId,name:t.name,position:t.position,expectedOldDetailKey:t.expectedOldDetailKey}));
 const skuOps=plan.targets.map(({configId,name,position,specIndex,specCount})=>({configId,name,position,specIndex,specCount}));

 // P0-2：规格组数与 SKU ID 列表未变，但规格值改名或规格图被页面未保存改动 → 必须阻断
 const mutatedProbe=makeHealthyProbe(savedRecord);
 mutatedProbe.formSpecGroups[0].values[0].imgKey='https://p3-aio.ecombdimg.com/ecom-shop-material/unsaved_sku.png';
 const valDiff=preflightDoudianPage(plan,mutatedProbe,{detailOps,skuOps});
 assert.equal(valDiff.ok,false);
 assert.ok(valDiff.blockers.some(b=>b.includes('未保存修改')));

 // P0-1：详情上传框缺失或禁用、多普通视图 → 必须阻断
 assert.equal(preflightDoudianPage(plan,{...makeHealthyProbe(savedRecord),hasDetailFileInput:false},{detailOps,skuOps}).ok,false);
 assert.equal(preflightDoudianPage(plan,{...makeHealthyProbe(savedRecord),detailFileDisabled:true},{detailOps,skuOps}).ok,false);
 assert.equal(preflightDoudianPage(plan,{...makeHealthyProbe(savedRecord),hasMultiNormalViews:true},{detailOps,skuOps}).ok,false);

 // P1-5：页面上市时间为空仅温和提示不阻断（核对以链接商品 ID 为准），但链接商品 ID 不符或链接翻新改 productUrl 与旧定位不符必须严格阻断
 const emptySpuRes=preflightDoudianPage(plan,{...makeHealthyProbe(savedRecord),spu:''},{detailOps,skuOps});
 assert.equal(emptySpuRes.ok,true);
 assert.ok(emptySpuRes.warnings.some(w=>w.includes('上市时间')));
 const wrongRouteRes=preflightDoudianPage(plan,{...makeHealthyProbe(savedRecord),routeId:'9999999999999999999'},{detailOps,skuOps});
 assert.equal(wrongRouteRes.ok,false);
 assert.ok(wrongRouteRes.blockers.some(b=>b.includes('抖店商品 ID 不符')));
 const renovatedRows=rows.map(r=>({...r,productUrl:'https://fxg.jinritemai.com/ffa/g/create?product_id=9999999999999999999'}));
 const renovatedP=products(renovatedRows,shop)[0];
 const renPlan=buildFrozenLinkPlan({product:renovatedP,fullConfigs:renovatedRows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1']}});
 assert.equal(renPlan.eligible,false);
 assert.ok(renPlan.blockedReasons.some(r=>r.includes('翻新')));

 // P1-2：unknown_outcome 与 reconcile_only 严禁任何执行事件重入
 const job=createReplaceJob({shopId:shop.id,shop:shop.name,plans:[plan]});
 const unk=transitionLinkState(job.links[0],{type:'submit-unknown'});
 for(const badEv of ['start-preflight','start-replace','replace-progress','ready-for-takeover','retry-submit']){
  assert.throws(()=>transitionLinkState(unk,{type:badEv}),/严禁执行/);
 }

 // P1-5：仅换 SKU 图模式（wantDetail=false, wantSku=true）未生效时准确识别 not_applied，错店时返回 mismatch
 const skuOnlyPlan=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1']},wantDetail:false,wantSku:true});
 let skuLink=createReplaceJob({shopId:shop.id,shop:shop.name,plans:[skuOnlyPlan]}).links[0];
 skuLink=recordCommitIntent(skuLink,{
  skuReplaced:[{skuId:'3399629627264501',specValueId:'val_1',oldImgKey:'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_1.png',newImgKey:'https://p3-aio.ecombdimg.com/ecom-shop-material/sku_new.png'}]
 });
 assert.equal(reconcileUnknownOutcome(skuLink,makeHealthyProbe(savedRecord)).outcome,'not_applied');
 assert.equal(reconcileUnknownOutcome(skuLink,{...makeHealthyProbe(savedRecord),shop:'技嘉旗舰店'}).outcome,'mismatch');

 // P2-1：同配置配置图和 SKU 图同时校验失败一次报齐双错
 const bothBad=diffRenderedTargets(plan.targets,new Map([
  ['detail:c1',{kind:'detail',width:300,height:800,bytes:100,mime:'image/png',sha256:hashA}],
  ['sku:c1',{kind:'sku',width:800,height:600,bytes:100,mime:'image/png',sha256:hashB}]
 ]));
 assert.equal(bothBad.ok,false);
 assert.equal(bothBad.errors.length,2);

 // P0-3：跨店回执严格按 receipt.shopId 落库，不因当前激活店铺不同而串库
 const perShopStores=new Map();
 const ctrl=createReplaceTaskController({
  shop:()=>({id:'intel',name:'英特尔官方旗舰店'}),
  storeFactory:sid=>{const s=createMemoryReplaceStore();perShopStores.set(sid,s);return s;}
 });
 await ctrl.recordSavedReceipt({saved:true,shopId:'gigabyte',source:'inventory_replace',products:[{workbenchProductId:'wb-g1',configIds:['g1']}]});
 assert.equal((await ctrl.loadPendingCandidates('intel')).length,0);
 assert.equal((await ctrl.loadPendingCandidates('gigabyte')).length,1);

 // Phase 3 多链接模式 A 校验：放行三店任意合法数字商品 ID，拒绝非法店铺与非数字/超长 ID（保留 isPhase2GrayscaleAllowed 兼容别名）
 for(const fn of [isLiveBatchAllowed,isPhase2GrayscaleAllowed]){
  assert.equal(fn('intel','3858180473964593258'),true);
  assert.equal(fn('intel','3797540741002166472'),true);
  assert.equal(fn('gigabyte','3800123456789012345'),true);
  assert.equal(fn('jonsbo','12345678901234567890'),true);
  assert.equal(fn('other','3858180473964593258'),false);
  assert.equal(fn('','3858180473964593258'),false);
  assert.equal(fn('jonsbo',''),false);
  assert.equal(fn('intel','3858abc'),false);
  assert.equal(fn('intel','1'.repeat(41)),false);
 }

 // P0-1 & P0-2 & Phase 3 源码契约回归：核对 detail-replace-ui.js 关键安全不变量、await clear-intent 与多链/原地刷新文案
 const {readFile}=await import('node:fs/promises');
 const uiSrc=await readFile(new URL('../public/workbench/detail-replace-ui.js',import.meta.url),'utf8');
 for(const act of ['replace-reconcile','replace-stage-asset','replace-takeover']){
  const idx=uiSrc.indexOf(`action:'${act}'`);
  assert.ok(idx>0,`缺少 ${act} 调用`);
  assert.ok(uiSrc.slice(idx,idx+160).includes('workbenchProductId:'),`${act} 必须携带 workbenchProductId`);
 }
 assert.ok(uiSrc.includes("type:'submit-unknown',reason:msg"),'只读核对异常必须收敛到 unknown_outcome 而非 failed');
 assert.ok(!uiSrc.includes('3858180473964593258'),'Phase 3 UI 不得再硬编码单一灰度商品 ID');
 assert.ok(!uiSrc.includes('（灰度授权）'),'Phase 3 UI 不得再显示灰度授权标签');
 assert.ok(!uiSrc.includes('ddr-mode-select'),'简化 1：不得保留 3 选 1 下拉框 #ddr-mode-select');
 assert.ok(uiSrc.includes('ddr-more-menu')&&uiSrc.includes('ddr-back-live')&&uiSrc.includes('ddr-auto-refresh-drift'),'简化 1/3：须提供更多折叠菜单、返回正式换图与自动覆盖开关');
 assert.ok(uiSrc.includes('正式换图')&&uiSrc.includes('模拟演示（4 条示例）')&&uiSrc.includes('仅检查不上传'),'更多菜单模式文案须简明清晰');
 assert.ok(uiSrc.includes('全选已定位')&&uiSrc.includes('取消全选'),'Phase 3 链接选择区须提供全选已定位与取消全选按钮');
 assert.ok(uiSrc.includes('开始换图')&&uiSrc.includes('继续换图')&&uiSrc.includes('继续演示'),'主按钮须提供开始换图、继续换图与继续演示');
 assert.ok(uiSrc.includes('同步当前图并继续'),'Phase 3 须提供原地换图一键同步主按钮');
 assert.ok(!uiSrc.includes('我点完发布了，检查并继续')&&!uiSrc.includes('先不发布了，返回'),'弹出窗口顶部不得再保留文字确认/返回按钮');
 assert.ok(!uiSrc.includes('dd-demo-confirm-return')&&!uiSrc.includes('dd-demo-cancel-return'),'演示弹窗不得再包含旧确认/返回按钮 ID');
 assert.ok(uiSrc.includes('dd-demo-close')&&uiSrc.includes('closed_by_user'),'演示弹窗须仅保留右上角 × 关闭按钮并统一走 closed_by_user 自动核对');
 // 所有防重清理均统一经 clearIntentAfterPersist：先 saveJob 落盘终态，再 await invoke(replace-clear-intent) 且带 clearOlderThan
 assert.ok(uiSrc.includes('async function clearIntentAfterPersist('),'须抽取 clearIntentAfterPersist 统一先落盘终态再清理防重记录');
 const helperIdx=uiSrc.indexOf('async function clearIntentAfterPersist(');
 const helperBody=uiSrc.slice(helperIdx,helperIdx+900);
 assert.ok(helperBody.indexOf('await activeStore(job.shopId).saveJob(job)')<helperBody.indexOf("action:'replace-clear-intent'"),'clearIntentAfterPersist 必须先 saveJob 再 replace-clear-intent');
 assert.ok(helperBody.includes('clearOlderThan')&&helperBody.includes('clearIntentWarning'),'clearIntentAfterPersist 须携带 clearOlderThan 并在失败时展示可见警告');
 const clearCallMatches=[...uiSrc.matchAll(/await\s+clearIntentAfterPersist\(/g)];
 assert.ok(clearCallMatches.length>=5,`应覆盖全部 5 处防重记录清理点，实际 ${clearCallMatches.length}`);
 // C# 侧自动感知发布完成守卫契约核对（只读检测、绝不自动点发布商品、绑定真实人工点击发布动作、严防手动返回列表与登录/验证码页误判）
 const readerCs=await readFile(new URL('../../../tools/doudian-lab/WorkbenchReader.cs',import.meta.url),'utf8');
 assert.ok(readerCs.includes('StartTakeoverPublishWatcher')&&readerCs.includes('StopTakeoverPublishWatcher'),'真机可见接管须启用并在关闭时清理发布完成自动感知');
 assert.ok(readerCs.includes('InstallTakeoverPublishObserverScript')&&readerCs.includes('e.isTrusted !== true'),'真机自动感知须注入只读发布动作监听器且仅认真实人工操作 e.isTrusted');
 assert.ok(readerCs.includes('IsBlockedAuthOrVerifyPath')&&readerCs.includes('ProbeTakeoverPublishStateAsync'),'真机发布完成自动感知须包含登录/风控防误判与带点击绑定的状态探测');
 assert.ok(readerCs.includes('HasRecentPublishClick')&&readerCs.includes('已离开编辑页；如已完成发布或取消操作，直接点右上角 × 关闭窗口即可自动核验。'),'未点发布按钮直接返回列表严禁自动关窗，须给温和提示');
 assert.ok(readerCs.includes('SessionBlock(fast: false, strict: true)')&&readerCs.includes('SessionBlock(fast: true, strict: true)'),'真机自动感知须使用 strict: true 严格会话校验，异常时绝不误判为正常');
 assert.ok(!/(?:[(|])提交成功(?:[)|])/.test(readerCs),'SPA 发布成功提示禁止宽泛裸匹配「提交成功」（仅允许明确的「商品提交成功」等完整结果文案）');
 assert.ok(readerCs.includes('已检测到发布完成，正在核验并继续下一条…'),'真机自动感知触发后须提示用户');
 assert.ok(!readerCs.includes('我点完发布了，检查并继续')&&!readerCs.includes('先不发布了，返回'),'真机弹出窗口顶栏不得再包含旧确认/返回按钮文案');
 assert.ok(!readerCs.includes('cancelTakeover')&&readerCs.includes('closed_by_user'),'真机弹出窗口须移除 cancelTakeover 并在用户点右上角 × 关闭时返回 closed_by_user');
 // 0 技术黑话且 0 过度口语残留审计（扫描 3 个核心文件的非注释代码行）
 const modelSrc=await readFile(new URL('../public/workbench/detail-replace-model.js',import.meta.url),'utf8');
 const forbiddenCopyTerms=[
  '看一眼','看了一眼','认下','发没发','假商品','假抖店','假按钮','帮你','怕换错',
  '底账','回读','对账','锚点','基线','三源','灰度','凭证','仿真','演练','fail-closed'
 ];
 for(const [fileLabel,srcText] of [['detail-replace-ui.js',uiSrc],['detail-replace-model.js',modelSrc],['WorkbenchReader.cs',readerCs]]){
  const nonComment=srcText.split(/\r?\n/).filter(l=>{
   const t=l.trim();
   return t&&!t.startsWith('//')&&!t.startsWith('/*')&&!t.startsWith('*');
  }).join('\n');
  for(const term of forbiddenCopyTerms){
   assert.ok(!nonComment.includes(term),`${fileLabel} 非注释代码行不得残留禁用文案词「${term}」`);
  }
 }

 // 真机回归：字节 CDN 同域边缘分片 p3-aio/p9-aio + 协议相对 URL //p3-aio 统一归一，严禁跨域宽松匹配
 assert.equal(
  replaceImageKey('//p3-aio.ecombdimg.com/ecom-shop-material/png_m_abc_www1400-1400~tplv-qzsgku4lz6-fxg-image:0:q75.image'),
  'https://ecombdimg.com/ecom-shop-material/png_m_abc_www1400-1400'
 );
 assert.equal(
  replaceImageKey('https://p9-aio.ecombdimg.com/obj/ecom-shop-material/png_m_abc_www1400-1400'),
  'https://ecombdimg.com/ecom-shop-material/png_m_abc_www1400-1400'
 );
 assert.notEqual(
  replaceImageKey('https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_abc_www1400-1400'),
  replaceImageKey('https://evil.example.com/ecom-shop-material/png_m_abc_www1400-1400')
 );
 assert.equal(replaceImageKey(''), '');

 // 秘书龙审计回归：空回执禁止 [].every 假通过、恢复草稿假成功拒认、unknown 审核态拒认、完整 SKU 关系变更有损阻断、不可读表单 fail-closed
 const emptyIntentLink=recordCommitIntent(createReplaceJob({shopId:shop.id,shop:shop.name,plans:[plan]}).links[0],{
  beforeDetailKeys:savedRecord.detail.map(r=>r.url),
  afterDetailKeys:savedRecord.detail.map(r=>r.url),
  detailReplaced:[],
  skuReplaced:[]
 });
 assert.equal(reconcileUnknownOutcome(emptyIntentLink,makeHealthyProbe(savedRecord)).outcome,'invalid-intent');

 const fullIntentLink=recordCommitIntent(createReplaceJob({shopId:shop.id,shop:shop.name,plans:[plan]}).links[0],{
  beforeDetailKeys:savedRecord.detail.map(r=>r.url),
  afterDetailKeys:savedRecord.detail.map((r,i)=>i===2?'https://p3-aio.ecombdimg.com/ecom-shop-material/new_3.png':r.url),
  detailReplaced:[{position:3,newKey:'https://ecombdimg.com/ecom-shop-material/new_3.png'}],
  skuReplaced:[{skuId:'3399629627264501',specValueId:'val_1',oldImgKey:'https://ecombdimg.com/ecom-shop-material/sku_1.png',newImgKey:'https://ecombdimg.com/ecom-shop-material/sku_new.png'}],
  expectedSkus:makeHealthyProbe(savedRecord).formSkus
 });
 const draftProbe=makeHealthyProbe(savedRecord);
 draftProbe.detailItems[2].url='https://p3-aio.ecombdimg.com/ecom-shop-material/new_3.png';
 draftProbe.formSpecGroups[0].values[0].imgKey='https://ecombdimg.com/ecom-shop-material/sku_new.png';
 draftProbe.liveDescEqualsOrigin=false;
 assert.equal(reconcileUnknownOutcome(fullIntentLink,draftProbe).outcome,'draft_restored');

 const unknownAuditProbe=makeHealthyProbe(savedRecord);
 unknownAuditProbe.auditStatus='unknown';
 assert.equal(reconcileUnknownOutcome(fullIntentLink,unknownAuditProbe).outcome,'unknown');

 const skuRelChangedProbe=makeHealthyProbe(savedRecord);
 skuRelChangedProbe.originSkus[0].specDetailIds=['val_999'];
 skuRelChangedProbe.formSkus[0].specDetailIds=['val_999'];
 assert.equal(reconcileUnknownOutcome(fullIntentLink,skuRelChangedProbe).outcome,'mismatch');

 const unreadableProbe=makeHealthyProbe(savedRecord);
 unreadableProbe.formCleanliness={readable:false,error:'boom',modifiedFields:[],errorFields:[]};
 assert.equal(preflightDoudianPage(plan,unreadableProbe,{detailOps,skuOps}).ok,false);

 // P0-1 / P1-3 回归：originDescKeys 与 detailItems 不等长、modifiedFields 非空、formCleanliness 缺失均 fail-closed 拦截
 const shortDescProbe=makeHealthyProbe(savedRecord);
 shortDescProbe.originDescKeys=shortDescProbe.originDescKeys.slice(0,-1);
 assert.equal(reconcileUnknownOutcome(fullIntentLink,shortDescProbe).outcome,'unknown');

 const modFieldProbe=makeHealthyProbe(savedRecord);
 modFieldProbe.formCleanliness.modifiedFields=['price'];
 assert.equal(reconcileUnknownOutcome(fullIntentLink,modFieldProbe).outcome,'draft_restored');

 const missingCleanProbe=makeHealthyProbe(savedRecord);
 delete missingCleanProbe.formCleanliness;
 assert.equal(preflightDoudianPage(plan,missingCleanProbe,{detailOps,skuOps}).ok,false);
 assert.equal(reconcileUnknownOutcome(fullIntentLink,missingCleanProbe).outcome,'unknown');

 // P1-1 / P1-2 / P2-4 回归：核对 detail-replace-ui.js 关键安全不变量（exposedToUser 前置保护、严禁重算 recordVersion、严格按 stageJobId 匹配崩溃凭证、reconcile_only 与 diverged 解锁出口）
 const uiLatest=await readFile(new URL('../public/workbench/detail-replace-ui.js',import.meta.url),'utf8');
 assert.ok(uiLatest.includes('if(!res?.exposedToUser)'), '未暴露发布窗时必须直接失败不得锁死为 unknown_outcome');
 assert.ok(uiLatest.includes('recordVersion:String(di.recordVersion||\'\')'), '崩溃恢复严禁重算最新 recordVersion 绕过 CAS');
 assert.ok(uiLatest.includes('x?.jobId===stageJobId'), '崩溃兜底必须严格按本次 stageJobId 匹配磁盘凭证');
 assert.ok(uiLatest.includes('LINK_STATES.reconcileOnly')&&uiLatest.includes('确认已核对并解锁'), 'reconcile_only 必须提供受控人工解锁出口');
 assert.ok(uiLatest.includes("'diverged'")&&uiLatest.includes('解除锁定'), 'diverged 必须提供受控人工解锁出口且覆盖旧核对文案');

 // 真实场景回归：未发布旧任务期间线上其他槽位（第 4 张）被人工改动 → 返回 diverged 并指明具体变化槽位与 SKU 状态
 const divergedProbe=makeHealthyProbe(savedRecord);
 divergedProbe.detailItems[3].url='https://p3-aio.ecombdimg.com/ecom-shop-material/manual_edit_4.png';
 divergedProbe.detailItems[3].key='https://ecombdimg.com/ecom-shop-material/manual_edit_4.png';
 divergedProbe.originDescKeys[3]='https://ecombdimg.com/ecom-shop-material/manual_edit_4.png';
 divergedProbe.liveDescKeys[3]='https://ecombdimg.com/ecom-shop-material/manual_edit_4.png';
 const divRes=reconcileUnknownOutcome(fullIntentLink,divergedProbe);
 assert.equal(divRes.outcome,'diverged');
 assert.match(divRes.reason,/详情第 4 张已变更/);
 assert.match(divRes.reason,/SKU 图仍为旧图/);
});

test('Phase 3 人工原地换图漂移分类（classifyDetailBaselineDrift）全分支与 CAS 刷新底账冻结闭环',()=>{
 // 结构：1-2 头图(original)、3-4 一版(v1 #1,#2)、5 一二版间隔(gap)、6 二版(v2 #3)、7-8 尾图(original)
 const {rows,p,savedRecord}=makeProductAndRecord({withGap:true,withSkip:true});
 const makeLive=()=>savedRecord.detail.map((r,i)=>({
  position:i+1,
  url:r.url,
  key:replaceImageKey(r.url),
  sourceConflict:false
 }));

 // 1. 完全一致（含不同 CDN 边缘分片但素材键等价）
 const exactLive=makeLive();
 exactLive[2].url=exactLive[2].url.replace('p3-aio.','p9-aio.');
 const exactRes=classifyDetailBaselineDrift(savedRecord,exactLive,[3]);
 assert.equal(exactRes.kind,'exact');
 assert.equal(exactRes.canInPlaceRefresh,false);

 // 2. 4 重硬拦：互换顺序 / 跨槽复用旧图 / 重复素材键 / 非目标配置漂移 / 多处配置同时变动 → 全部拦截
 // 2a. 内部互换顺序（头图、A、B、尾图 → 头图、B、A、尾图）→ 拦截
 const swappedLive=makeLive();
 [swappedLive[2].url,swappedLive[3].url]=[swappedLive[3].url,swappedLive[2].url];
 [swappedLive[2].key,swappedLive[3].key]=[swappedLive[3].key,swappedLive[2].key];
 const swappedRes=classifyDetailBaselineDrift(savedRecord,swappedLive,[3,4]);
 assert.equal(swappedRes.kind,'shifted_or_count_changed');
 assert.equal(swappedRes.canInPlaceRefresh,false);
 assert.match(swappedRes.reason,/检测到配置图跨位置调序或复用旧图/);

 // 2b. 单槽复用其他槽位旧图（第 3 张改为原第 4 张或头图）→ 拦截
 const reusedOldLive=makeLive();
 reusedOldLive[2].url=savedRecord.detail[3].url;
 reusedOldLive[2].key=replaceImageKey(reusedOldLive[2].url);
 const reusedOldRes=classifyDetailBaselineDrift(savedRecord,reusedOldLive,[3]);
 assert.equal(reusedOldRes.kind,'shifted_or_count_changed');
 assert.equal(reusedOldRes.canInPlaceRefresh,false);
 assert.match(reusedOldRes.reason,/检测到配置图跨位置调序或复用旧图（第 3 张）/);

 // 2c. 变动槽位的新图 key 在当前抖店详情图中重复（出现次数 > 1，如两张配置同时换为同一张新图）→ 拦截
 const dupNewLive=makeLive();
 const dupNewUrl='https://p6-aio.ecombdimg.com/ecom-shop-material/brand_new_dup.png';
 dupNewLive[2].url=dupNewUrl;dupNewLive[2].key=replaceImageKey(dupNewUrl);
 dupNewLive[3].url=dupNewUrl;dupNewLive[3].key=replaceImageKey(dupNewUrl);
 const dupNewRes=classifyDetailBaselineDrift(savedRecord,dupNewLive,[3,4]);
 assert.equal(dupNewRes.kind,'shifted_or_count_changed');
 assert.equal(dupNewRes.canInPlaceRefresh,false);
 assert.match(dupNewRes.reason,/检测到详情图第 .*张与其他位置重复/);

 // 2d. 非目标配置漂移（目标仅第 3 张，却改了第 4 张新图）→ 拦截
 const nonTargetSingleLive=makeLive();
 nonTargetSingleLive[3].url='https://p6-aio.ecombdimg.com/ecom-shop-material/manual_v1_4.png';
 nonTargetSingleLive[3].key=replaceImageKey(nonTargetSingleLive[3].url);
 const nonTargetRes=classifyDetailBaselineDrift(savedRecord,nonTargetSingleLive,[3]);
 assert.equal(nonTargetRes.kind,'shifted_or_count_changed');
 assert.equal(nonTargetRes.canInPlaceRefresh,false);
 assert.match(nonTargetRes.reason,/检测到非本次替换目标的配置图（第 4 张（配置 2））已变动/);

 // 2e. 多处目标配置图同时变动（目标 [3, 6]，两张同时换为两张不同全新图）→ 拦截
 const multiTargetLive=makeLive();
 multiTargetLive[2].url='https://p6-aio.ecombdimg.com/ecom-shop-material/manual_multi_3.png';
 multiTargetLive[2].key=replaceImageKey(multiTargetLive[2].url);
 multiTargetLive[5].url='https://p6-aio.ecombdimg.com/ecom-shop-material/manual_multi_6.png';
 multiTargetLive[5].key=replaceImageKey(multiTargetLive[5].url);
 const multiTargetRes=classifyDetailBaselineDrift(savedRecord,multiTargetLive,[3,6]);
 assert.equal(multiTargetRes.kind,'shifted_or_count_changed');
 assert.equal(multiTargetRes.canInPlaceRefresh,false);
 assert.match(multiTargetRes.reason,/检测到多张配置图同时变动/);

 // 3. 唯一放行场景：总张数不变、头/尾/间隔不变、仅 1 张目标配置图变为全新且唯一素材键 → 允许原地同步
 const targetLive=makeLive();
 targetLive[2].url='https://p6-aio.ecombdimg.com/ecom-shop-material/manual_target_3.png';
 targetLive[2].key=replaceImageKey(targetLive[2].url);
 const targetRes=classifyDetailBaselineDrift(savedRecord,targetLive,[3,6]);
 assert.equal(targetRes.kind,'in_place_config_only');
 assert.equal(targetRes.canInPlaceRefresh,true);
 assert.equal(targetRes.targetSlotsChanged.length,1);
 assert.equal(targetRes.targetSlotsChanged[0].position,3);
 assert.equal(targetRes.nonTargetSlotsChanged.length,0);
 assert.match(targetRes.summary,/第 3 张（配置 1）/);
 assert.match(targetRes.summary,/在本次替换范围内/);

 // 4. 头图锚点变（第 1 张）→ 禁止一键刷新
 const headLive=makeLive();
 headLive[0].url='https://p6-aio.ecombdimg.com/ecom-shop-material/head_changed.png';
 headLive[0].key=replaceImageKey(headLive[0].url);
 const headRes=classifyDetailBaselineDrift(savedRecord,headLive,[3]);
 assert.equal(headRes.kind,'shifted_or_count_changed');
 assert.equal(headRes.canInPlaceRefresh,false);
 assert.deepEqual(headRes.changedAnchorPositions,[1]);
 assert.match(headRes.reason,/头图/);

 // 5. 一二版间隔图变（第 5 张）→ 禁止一键刷新
 const gapLive=makeLive();
 gapLive[4].url='https://p6-aio.ecombdimg.com/ecom-shop-material/gap_changed.png';
 gapLive[4].key=replaceImageKey(gapLive[4].url);
 const gapRes=classifyDetailBaselineDrift(savedRecord,gapLive,[3]);
 assert.equal(gapRes.kind,'shifted_or_count_changed');
 assert.equal(gapRes.canInPlaceRefresh,false);
 assert.deepEqual(gapRes.changedAnchorPositions,[5]);
 assert.match(gapRes.reason,/间隔图/);

 // 6. 尾图变（第 8 张）→ 禁止一键刷新
 const tailLive=makeLive();
 tailLive[7].url='https://p6-aio.ecombdimg.com/ecom-shop-material/tail_changed.png';
 tailLive[7].key=replaceImageKey(tailLive[7].url);
 const tailRes=classifyDetailBaselineDrift(savedRecord,tailLive,[3]);
 assert.equal(tailRes.kind,'shifted_or_count_changed');
 assert.equal(tailRes.canInPlaceRefresh,false);
 assert.deepEqual(tailRes.changedAnchorPositions,[8]);
 assert.match(tailRes.reason,/尾图/);

 // 7. 总张数变化 → 禁止一键刷新
 const shorterLive=makeLive().slice(0,-1);
 const countRes=classifyDetailBaselineDrift(savedRecord,shorterLive,[3]);
 assert.equal(countRes.kind,'shifted_or_count_changed');
 assert.equal(countRes.canInPlaceRefresh,false);
 assert.match(countRes.reason,/详情图总数已变更/);

 // 8. 存在 sourceConflict / 空 url / 空 key / key 与 url 不一致 → 全部 fail-closed 禁止一键刷新
 const conflictLive=makeLive();
 conflictLive[3].sourceConflict=true;
 assert.equal(classifyDetailBaselineDrift(savedRecord,conflictLive,[3]).canInPlaceRefresh,false);

 const emptyUrlLive=makeLive();
 emptyUrlLive[3].url='';
 assert.equal(classifyDetailBaselineDrift(savedRecord,emptyUrlLive,[3]).canInPlaceRefresh,false);

 const emptyKeyLive=makeLive();
 emptyKeyLive[3].key='';
 assert.equal(classifyDetailBaselineDrift(savedRecord,emptyKeyLive,[3]).canInPlaceRefresh,false);

 const mismatchKeyLive=makeLive();
 mismatchKeyLive[3].key='https://ecombdimg.com/ecom-shop-material/different.png';
 assert.equal(classifyDetailBaselineDrift(savedRecord,mismatchKeyLive,[3]).canInPlaceRefresh,false);

 // 9. CAS 刷新底账 + 重建冻结基线与 expectedOldDetailKey 后可通过 verifyFrozenLinkPlan 闭环校验
 const origPlan=buildFrozenLinkPlan({
  product:p,
  fullConfigs:rows,
  savedRecord,
  candidate:{shopId:shop.id,workbenchProductId:'wb-1',configIds:['c1','c3']}
 });
 const verifiedDetail=targetLive.map((x,i)=>({position:i+1,url:x.url,pending:false}));
 const cas=planCasDetailMapUpdate(savedRecord,verifiedDetail,origPlan.recordVersion);
 assert.equal(cas.ok,true);
 const freshSaved=cas.nextRecord;
 const nextRecordVersion=computeRecordVersion(freshSaved);
 const nextDetailKeys=freshSaved.detail.map(r=>replaceImageKey(r.url));
 const nextFrozenBasis={...origPlan.frozenBasis,recordVersion:nextRecordVersion,recordDetailKeys:nextDetailKeys};
 const refreshedPlan={
  ...origPlan,
  recordVersion:nextRecordVersion,
  expectedDetailKeys:nextDetailKeys,
  frozenBasis:nextFrozenBasis,
  frozenDigest:stableDigest(nextFrozenBasis),
  targets:origPlan.targets.map(t=>({...t,expectedOldDetailUrl:freshSaved.detail[t.position-1].url,expectedOldDetailKey:replaceImageKey(freshSaved.detail[t.position-1].url)}))
 };
 const liveSnapshotAfter=buildFrozenLinkPlan({
  product:p,
  fullConfigs:rows,
  savedRecord:freshSaved,
  candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:true,configIds:[]}
 });
 assert.equal(verifyFrozenLinkPlan(refreshedPlan,{frozenBasis:liveSnapshotAfter.frozenBasis,hasDirtyDraft:false},'before-render').ok,true);
 assert.equal(refreshedPlan.targets[0].expectedOldDetailKey,replaceImageKey(targetLive[2].url));
});

test('Phase 3 真实浏览器 UI 闭环：多链串行、单链失败隔离、全选/取消全选保锁、一键刷新底账续跑、登录暂停与继续队列、浅深色对比度',async()=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block'});
  const page=await context.newPage();
  await page.route('**/*',route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/'){
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="host"></div>'});
   }
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.abort();
   }
   return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
  });
  await page.goto('https://fixture.invalid/');

  const report=await page.evaluate(async()=>{
   const {products,plan}=await import('/workbench/detail-map-model.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">';
   host.dataset.workbenchTheme='light';
   await new Promise(resolve=>{
    const link=root.querySelector('link');
    if(link.sheet)resolve();else link.onload=resolve;
   });

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mkLink=(idx,doudianId)=>{
    const wbId='wb-'+idx;
    const editorUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+doudianId;
    const rows=[
     {id:`${wbId}-c1`,productId:wbId,shopId:shop.id,product:`测试链接${idx}`,skuId:`33996296272${idx}01`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'dedicated',hiddenModules:[]},
     {id:`${wbId}-c2`,productId:wbId,shopId:shop.id,product:`测试链接${idx}`,skuId:`33996296272${idx}02`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置2',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]}
    ];
    const p=products(rows,shop)[0];
    // 2 头图 + 2 一版配置 + 2 尾图 = 6 张
    const rawDetail=Array.from({length:6},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/link${idx}_img_${i+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',
     version:`v-${idx}-1`,
     shopId:shop.id,
     shop:shop.name,
     workbenchProductId:wbId,
     productId:doudianId,
     doudianProductId:doudianId,
     spu:doudianId,
     start:3,
     counts:[2,0],
     skippedConfigIds:[],
     bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,3,[2,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    return {p,rows,rec};
   };

   const l1=mkLink(1,'3797540741002166401');
   const l2=mkLink(2,'3797540741002166402');
   const l3=mkLink(3,'3797540741002166403');
   const l4=mkLink(4,'3797540741002166404');
   const allLinks=[l1,l2,l3,l4];
   const allRows=allLinks.flatMap(x=>x.rows);
   const records=new Map(allLinks.map(x=>[x.p.workbenchProductId,structuredClone(x.rec)]));
   const takeovers=[];
   const reconcileCalls=[];
   const clearIntentOrder=[];
   let l2RefreshedOnce=false;
   const store=createMemoryReplaceStore();

   const makeHealthyProbeFor=(wbId,replacedPosMap=new Map())=>{
    const rec=records.get(wbId);
    const linkRows=allRows.filter(r=>r.productId===wbId);
    const vals=linkRows.map((r,i)=>({
     id:'val_'+(i+1),name:r.name,hasImg:true,
     imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/${wbId}_sku_new_${i+1}.png`,
     imgKey:`https://ecombdimg.com/ecom-shop-material/${wbId}_sku_new_${i+1}.png`,
     referencedSkuIds:[r.skuId],referencedSkuCount:1
    }));
    const skus=linkRows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
    const items=rec.detail.map((d,i)=>{
     const u=replacedPosMap.get(i+1)||d.url;
     return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
    });
    return {
     ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
     shop:shop.name,spu:rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
     hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
     liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
     originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
     formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
     originSkus:structuredClone(skus),formSkus:structuredClone(skus),
     auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
    };
   };

   const pendingAfterMap=new Map();
   const ctrl=createReplaceTaskController({
    shop:()=>shop,
    mountRoot:root,
    readFullConfigs:()=>allRows,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(records.get(link.workbenchProductId)),
    saveDetailMapRecord:async(link,nextRecord)=>{
     const saved={...structuredClone(nextRecord),version:nextRecord.version||'v-next'};
     records.set(link.workbenchProductId,saved);
     return structuredClone(saved);
    },
    readLiveSnapshot:async link=>{
     const item=allLinks.find(x=>x.p.workbenchProductId===link.workbenchProductId);
     const latestRec=records.get(link.workbenchProductId);
     const rebuilt=buildFrozenLinkPlan({
      product:item.p,fullConfigs:allRows,savedRecord:latestRec,
      candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map();
     const sha='a'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging')return {ok:true};
     if(req.action==='replace-clear-intent'){
      await new Promise(r=>setTimeout(r,15));
      clearIntentOrder.push(req.workbenchProductId);
      return {cleared:true};
     }
     if(req.action==='replace-takeover'){
      takeovers.push({wbId:req.workbenchProductId,expectedDetailKeys:req.expectedDetailKeys,detailOps:req.detailOps});
      const rec=records.get(req.workbenchProductId);
      // Link 2 首轮模拟抖店人工原地换了配置 1（第 3 张，也在目标范围内）
      if(req.workbenchProductId==='wb-2'&&!l2RefreshedOnce){
       l2RefreshedOnce=true;
       const manualUrl='https://p6-aio.ecombdimg.com/ecom-shop-material/link2_manual_slot3.png';
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===2?manualUrl:d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['详情图第 3 张与本地定位不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      // Link 3 模拟头图锚点（第 1 张）变化 → 绝不显示一键刷新
      if(req.workbenchProductId==='wb-3'){
       const headUrl='https://p6-aio.ecombdimg.com/ecom-shop-material/link3_head_changed.png';
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===0?headUrl:d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['详情图第 1 张与本地定位不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      const posMap=new Map();
      const detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_new_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      const skuReplaced=req.skuOps.map((op,i)=>({
       skuId:op.skuId,specValueId:'val_'+(i+1),
       oldImgKey:`https://ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_old_${i+1}.png`,
       newImgKey:`https://ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_new_${i+1}.png`
      }));
      pendingAfterMap.set(req.workbenchProductId,posMap);
      const afterDetailKeys=rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url));
      return {
       status:req.workbenchProductId==='wb-4'?'closed_by_user':'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys,detailReplaced,skuReplaced,
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:allRows.filter(r=>r.productId===req.workbenchProductId).map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      reconcileCalls.push(req.workbenchProductId);
      return makeHealthyProbeFor(req.workbenchProductId,pendingAfterMap.get(req.workbenchProductId)||new Map());
     }
     return {};
    },
    toast:()=>{},
    storeFactory:()=>store
   });

   await ctrl.openDialog({productsList:allLinks.map(x=>x.p),selectedProductIds:[],fullConfigs:allRows});
   const dlg=root.getElementById('dd-replace-dialog');
   const hasOldModeSelect=Boolean(dlg.querySelector('#ddr-mode-select'));
   const defaultMode=ctrl.getCurrentJob().mode;
   const defaultBadge=dlg.querySelector('#ddr-mode-badge').textContent;
   const defaultRunLabel=dlg.querySelector('#ddr-run').textContent;
   const defaultBackLiveHidden=dlg.querySelector('#ddr-back-live').hidden;
   const pickerText=dlg.querySelector('#ddr-link-picker').textContent;

   // 测试「更多」折叠菜单切换只检查模式 + 「返回正式换图」按钮
   const moreMenu=dlg.querySelector('#ddr-more-menu');
   const liveMenuLabel=dlg.querySelector('#ddr-mode-live').textContent;
   moreMenu.open=true;
   dlg.querySelector('#ddr-mode-check').click();
   const afterSwitchCheck={
    mode:ctrl.getCurrentJob().mode,
    menuClosed:!moreMenu.open,
    badge:dlg.querySelector('#ddr-mode-badge').textContent,
    runLabel:dlg.querySelector('#ddr-run').textContent,
    backLiveVisible:!dlg.querySelector('#ddr-back-live').hidden
   };
   dlg.querySelector('#ddr-back-live').click();
   const afterBackLive={
    mode:ctrl.getCurrentJob().mode,
    badge:dlg.querySelector('#ddr-mode-badge').textContent,
    backLiveHidden:dlg.querySelector('#ddr-back-live').hidden
   };

   // 点全选已定位
   const selectAllBtn=[...dlg.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent==='全选已定位');
   selectAllBtn.click();
   const afterSelectAllCount=ctrl.getCurrentJob().links.length;
   // 点取消全选确认清空未锁定项后再点全选已定位
   const clearAllBtn=[...dlg.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent==='取消全选');
   clearAllBtn.click();
   const afterClearAllCount=ctrl.getCurrentJob().links.length;
   const selectAllBtn2=[...dlg.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent==='全选已定位');
   selectAllBtn2.click();
   // 展开第一条链接的配置勾选区确认折叠组件工作
   const firstDetails=dlg.querySelector('.dd-replace-picker-details');
   firstDetails.open=true;
   firstDetails.dispatchEvent(new Event('toggle'));

   // 先手动取消「配置图已单改时自动覆盖」以验证首轮手动同步按钮流程
   const round1AutoCb=dlg.querySelector('#ddr-auto-refresh-drift');
   round1AutoCb.checked=false;
   round1AutoCb.dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isPending()&&ctrl.getCurrentJob().links.some(l=>l.status==='queued'||l.status==='preflight'||l.status==='replacing')){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const round1Statuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const refreshButtons=[...dlg.querySelectorAll('.dd-replace-row-actions button')].filter(b=>b.textContent==='同步当前图并继续');

   // 核查浅色与深色模式下提示块、主按钮、更多菜单与弹层、自动覆盖勾选区对比度 >= 4.5
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const contrasts={};
   moreMenu.open=true;
   const dlgRect=dlg.getBoundingClientRect();
   const popRect=moreMenu.querySelector('.dd-replace-more-pop').getBoundingClientRect();
   const morePopInsideDialog=popRect.left>=dlgRect.left-1&&popRect.right<=dlgRect.right+1&&popRect.top>=dlgRect.top-1&&popRect.bottom<=dlgRect.bottom+1;
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    contrasts[theme]={
     hint:contrastOf(dlg.querySelector('.dd-replace-refresh-hint')),
     miniBtn:contrastOf(dlg.querySelector('.dd-replace-mini-btn')),
     primaryBtn:contrastOf(refreshButtons[0]),
     moreSummary:contrastOf(moreMenu.querySelector('summary')),
     morePop:contrastOf(moreMenu.querySelector('.dd-replace-more-pop')),
     moreActiveItem:contrastOf(dlg.querySelector('#ddr-mode-live')),
     moreItem:contrastOf(dlg.querySelector('#ddr-mode-demo')),
     autoRow:contrastOf(dlg.querySelector('.dd-replace-auto-opt')),
     runBtn:contrastOf(dlg.querySelector('#ddr-run'))
    };
   }
   moreMenu.open=false;
   host.dataset.workbenchTheme='light';

   // 点击 Link 2 的一键刷新底账并继续换图
   refreshButtons[0].click();
   while(ctrl.getCurrentJob().links.find(l=>l.workbenchProductId==='wb-2').status!=='committed'){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const afterRefreshStatuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const l2TakeoverCount=takeovers.filter(t=>t.wbId==='wb-2').length;
   const l2SecondExpectedKey=takeovers.filter(t=>t.wbId==='wb-2')[1]?.detailOps?.[0]?.expectedOldDetailKey;

   // 测试勾选「有人手改过单张配置图时，自动覆盖」：wb-2 自动认下续跑（限 1 次防死循环），wb-3 头图变仍 100% 硬拦
   dlg.close();
   const autoRecords=new Map(allLinks.map(x=>[x.p.workbenchProductId,structuredClone(x.rec)]));
   const autoTakeovers=[];
   let autoL2DriftCount=0;
   const autoAfterMap=new Map();
   const makeAutoProbeFor=(wbId,replacedPosMap=new Map())=>{
    const rec=autoRecords.get(wbId);
    const linkRows=allRows.filter(r=>r.productId===wbId);
    const vals=linkRows.map((r,i)=>({
     id:'val_'+(i+1),name:r.name,hasImg:true,
     imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/${wbId}_auto_sku_${i+1}.png`,
     imgKey:`https://ecombdimg.com/ecom-shop-material/${wbId}_auto_sku_${i+1}.png`,
     referencedSkuIds:[r.skuId],referencedSkuCount:1
    }));
    const skus=linkRows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
    const items=rec.detail.map((d,i)=>{
     const u=replacedPosMap.get(i+1)||d.url;
     return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
    });
    return {
     ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
     shop:shop.name,spu:rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
     hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
     liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
     originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
     formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
     originSkus:structuredClone(skus),formSkus:structuredClone(skus),
     auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
    };
   };
   let forceInfiniteDrift=false;
   const autoToasts=[];
   const ctrlAuto=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(autoRecords.get(link.workbenchProductId)),
    saveDetailMapRecord:async(link,nextRecord)=>{
     const saved={...structuredClone(nextRecord),version:nextRecord.version||'v-auto'};
     autoRecords.set(link.workbenchProductId,saved);
     return structuredClone(saved);
    },
    readLiveSnapshot:async link=>{
     const item=allLinks.find(x=>x.p.workbenchProductId===link.workbenchProductId);
     const rebuilt=buildFrozenLinkPlan({
      product:item.p,fullConfigs:allRows,savedRecord:autoRecords.get(link.workbenchProductId),
      candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='c'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      autoTakeovers.push({wbId:req.workbenchProductId,detailOps:req.detailOps});
      const rec=autoRecords.get(req.workbenchProductId);
      if(req.workbenchProductId==='wb-2'&&(autoL2DriftCount===0||forceInfiniteDrift)){
       autoL2DriftCount++;
       const manualUrl=`https://p6-aio.ecombdimg.com/ecom-shop-material/link2_auto_manual_${autoL2DriftCount}.png`;
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===2?manualUrl:d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['详情图第 3 张与本地定位不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      if(req.workbenchProductId==='wb-3'){
       const headUrl='https://p6-aio.ecombdimg.com/ecom-shop-material/link3_head_changed_auto.png';
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===0?headUrl:d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['详情图第 1 张与本地定位不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_auto_new_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      autoAfterMap.set(req.workbenchProductId,posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,
       skuReplaced:req.skuOps.map((op,i)=>({skuId:op.skuId,specValueId:'val_'+(i+1),oldImgKey:'https://ecombdimg.com/ecom-shop-material/o.png',newImgKey:`https://ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_auto_sku_${i+1}.png`})),
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:allRows.filter(r=>r.productId===req.workbenchProductId).map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      return makeAutoProbeFor(req.workbenchProductId,autoAfterMap.get(req.workbenchProductId)||new Map());
     }
     return {};
    },
    toast:msg=>autoToasts.push(String(msg||'')),storeFactory:()=>createMemoryReplaceStore()
   });
   const autoProducts=allLinks.map(x=>({...x.p,record:autoRecords.get(x.p.workbenchProductId)}));
   await ctrlAuto.openDialog({productsList:autoProducts,selectedProductIds:['wb-2','wb-3'],fullConfigs:allRows});
   const dlgAuto=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   const autoCb=dlgAuto.querySelector('#ddr-auto-refresh-drift');
   const autoDefaultChecked=autoCb.checked;
   // 先取消再重勾验证提示文案与手动切换
   autoCb.checked=false;
   autoCb.dispatchEvent(new Event('change'));
   autoCb.checked=true;
   autoCb.dispatchEvent(new Event('change'));
   const autoEnableToast=autoToasts.at(-1)||'';
   // 手动取消勾选后切模式，必须自动复位为默认开启 true
   autoCb.checked=false;
   autoCb.dispatchEvent(new Event('change'));
   dlgAuto.querySelector('#ddr-more-menu').open=true;
   dlgAuto.querySelector('#ddr-mode-check').click();
   const autoResetAfterSwitch=dlgAuto.querySelector('#ddr-auto-refresh-drift').checked;
   dlgAuto.querySelector('#ddr-back-live').click();
   dlgAuto.querySelector('#ddr-run').click();
   while(ctrlAuto.isPending()&&ctrlAuto.getCurrentJob().links.some(l=>l.status==='queued'||l.status==='preflight'||l.status==='replacing')){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const autoRunStatuses=ctrlAuto.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   // 已发布变绿后自动清掉「已同步当前定位，待换图核验」提示
   const autoNoteAfterCommit=dlgAuto.querySelector('.dd-replace-auto-note')?.textContent||'';
   const autoWb3RefreshBtns=[...dlgAuto.querySelectorAll('.dd-replace-row-actions button')].filter(b=>b.textContent==='同步当前图并继续').length;
   const autoWb2TakeoverCount=autoTakeovers.filter(t=>t.wbId==='wb-2').length;
   const autoWb3TakeoverCount=autoTakeovers.filter(t=>t.wbId==='wb-3').length;

   // 防死循环验证：手动取消后重新打开弹窗自动覆盖开关复位为默认开启 true；若第 2 次仍遇单图漂移，最多自动刷新 1 次后停下并保留待换图核验提示
   autoCb.checked=false;
   autoCb.dispatchEvent(new Event('change'));
   dlgAuto.close();
   forceInfiniteDrift=true;
   autoTakeovers.length=0;
   await ctrlAuto.openDialog({productsList:autoProducts,selectedProductIds:['wb-2'],fullConfigs:allRows});
   const dlgCap=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   const autoResetOnReopen=dlgCap.querySelector('#ddr-auto-refresh-drift').checked;
   dlgCap.querySelector('#ddr-run').click();
   while(ctrlAuto.isPending()&&ctrlAuto.getCurrentJob().links.some(l=>l.status==='queued'||l.status==='preflight'||l.status==='replacing')){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const antiLoopStatus=ctrlAuto.getCurrentJob().links[0].status;
   const antiLoopTakeovers=autoTakeovers.filter(t=>t.wbId==='wb-2').length;
   const antiLoopAutoNote=dlgCap.querySelector('.dd-replace-auto-note')?.textContent||'';
   dlgCap.close();

   // 测试登录失效暂停 + 「继续换图」续跑剩余 queued 链接
   let hitLoginOnce=false;
   const ctrlPause=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(records.get(link.workbenchProductId)),
    saveDetailMapRecord:async(link,nextRecord)=>{records.set(link.workbenchProductId,structuredClone(nextRecord));return nextRecord;},
    readLiveSnapshot:async link=>{
     const item=allLinks.find(x=>x.p.workbenchProductId===link.workbenchProductId);
     const rebuilt=buildFrozenLinkPlan({product:item.p,fullConfigs:allRows,savedRecord:records.get(link.workbenchProductId),candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},wantDetail:link.wantDetail,wantSku:link.wantSku});
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='b'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      if(req.workbenchProductId==='wb-1'&&!hitLoginOnce){
       hitLoginOnce=true;
       return {errorCode:'NOT_LOGGED_IN',reason:'expired',error:'登录已过期，请重新登录'};
      }
      const rec=records.get(req.workbenchProductId);
      const posMap=new Map();
      const detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_resumed_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      pendingAfterMap.set(req.workbenchProductId,posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,
       skuReplaced:req.skuOps.map((op,i)=>({skuId:op.skuId,specValueId:'val_'+(i+1),oldImgKey:'https://ecombdimg.com/ecom-shop-material/o.png',newImgKey:`https://ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_new_${i+1}.png`})),
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:allRows.filter(r=>r.productId===req.workbenchProductId).map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      return makeHealthyProbeFor(req.workbenchProductId,pendingAfterMap.get(req.workbenchProductId)||new Map());
     }
     return {};
    },
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });
   await ctrlPause.openDialog({productsList:[l1.p,l4.p],selectedProductIds:['wb-1','wb-4'],fullConfigs:allRows});
   const dlg2=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   // 具备真机能力时直接默认进入正式模式，无需下拉切换
   const pauseDefaultMode=ctrlPause.getCurrentJob().mode;
   dlg2.querySelector('#ddr-run').click();
   while(ctrlPause.getCurrentJob().links[0].status!=='failed'){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,40));
   const pausedStatuses=ctrlPause.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const resumeBtnText=dlg2.querySelector('#ddr-run').textContent;
   // 点「继续换图」接着跑剩余 queued 的 wb-4
   dlg2.querySelector('#ddr-run').click();
   while(ctrlPause.getCurrentJob().links[1].status!=='committed'){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const resumedStatuses=ctrlPause.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);

   // 测试无真机能力时自动回退只检查模式；以及取消全选绝不解除「未确认锁定」项
   dlg2.close();
   const ctrlOffline=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });
   await ctrlOffline.openDialog({productsList:[l1.p],selectedProductIds:['wb-1'],fullConfigs:allRows});
   const dlgOff=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   const offlineDefault={
    mode:ctrlOffline.getCurrentJob().mode,
    runLabel:dlgOff.querySelector('#ddr-run').textContent,
    liveBtnDisabled:dlgOff.querySelector('#ddr-mode-live').disabled,
    backLiveHidden:dlgOff.querySelector('#ddr-back-live').hidden
   };
   dlgOff.close();

   const lockedStore=createMemoryReplaceStore();
   await lockedStore.saveJob({
    shopId:shop.id,updatedAt:Date.now(),
    links:[{
     shopId:shop.id,shop:shop.name,workbenchProductId:'wb-1',productName:'测试链接1',
     doudianProductId:'3797540741002166401',wantDetail:true,wantSku:true,detailDone:true,skuDone:true,
     status:'unknown_outcome',blockers:['待核对'],targets:[],recordVersion:'v-1-1',frozenDigest:'d',
     commitIntent:{operationId:'op-lock',beforeDetailKeys:[],afterDetailKeys:[],detailReplaced:[],skuReplaced:[]}
    }]
   });
   const ctrlLock=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    invoke:async req=>req.action==='replace-read-intents'?{intents:[]}:{},
    toast:()=>{},storeFactory:()=>lockedStore
   });
   await ctrlLock.openDialog({productsList:[l1.p,l2.p],selectedProductIds:['wb-1','wb-2'],fullConfigs:allRows});
   const dlg3=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   const lockedForcedMode=ctrlLock.getCurrentJob().mode;
   const clearLockedBtn=[...dlg3.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent==='取消全选');
   clearLockedBtn.click();
   const lockedRemaining=ctrlLock.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const lockedCheckboxDisabled=dlg3.querySelector('#ddr-link-picker input[data-pid="wb-1"]').disabled;
   dlg3.close();

   // 真机 closed_by_user 未点发布分支：返回 closed_by_user 后自动触发 replace-reconcile，识别线上仍是旧图并收敛到 unknown_outcome(not_applied) + 解锁按钮，绝不重传
   const closedNotAppliedReconciles=[];
   let closedNotAppliedTakeovers=0;
   let closedNotAppliedClearIntents=0;
   const ctrlClosedNotApplied=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(l1.rec),
    saveDetailMapRecord:async()=>{throw Error('未发布不得回写定位记录');},
    readLiveSnapshot:async link=>{
     const rebuilt=buildFrozenLinkPlan({
      product:l1.p,fullConfigs:allRows,savedRecord:l1.rec,
      candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='d'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging')return {ok:true};
     if(req.action==='replace-clear-intent'){closedNotAppliedClearIntents++;return {ok:true};}
     if(req.action==='replace-takeover'){
      closedNotAppliedTakeovers++;
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/wb1_unpub_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      const skuReplaced=req.skuOps.map((op,i)=>({
       skuId:op.skuId,specValueId:'val_'+(i+1),
       oldImgKey:`https://ecombdimg.com/ecom-shop-material/wb-1_sku_old_${i+1}.png`,
       newImgKey:`https://ecombdimg.com/ecom-shop-material/wb-1_sku_unpub_${i+1}.png`
      }));
      return {
       status:'closed_by_user',exposedToUser:true,
       beforeDetailKeys:l1.rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:l1.rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,skuReplaced,
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:l1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      closedNotAppliedReconciles.push(req.workbenchProductId);
      const vals=l1.rows.map((r,i)=>({
       id:'val_'+(i+1),name:r.name,hasImg:true,
       imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/wb-1_sku_old_${i+1}.png`,
       imgKey:`https://ecombdimg.com/ecom-shop-material/wb-1_sku_old_${i+1}.png`,
       referencedSkuIds:[r.skuId],referencedSkuCount:1
      }));
      const skus=l1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
      const items=l1.rec.detail.map((d,i)=>({index:i,instanceId:`$instance-id$slot-${i+1}`,url:d.url,key:replaceImageKey(d.url),sourceConflict:false}));
      return {
       ready:true,stage:'post-submit',routeId:l1.rec.doudianProductId,originProductId:l1.rec.doudianProductId,
       shop:shop.name,spu:l1.rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });
   await ctrlClosedNotApplied.openDialog({productsList:[{...l1.p,record:structuredClone(l1.rec)}],selectedProductIds:['wb-1'],fullConfigs:allRows});
   const dlgClosed=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   dlgClosed.querySelector('#ddr-run').click();
   while(ctrlClosedNotApplied.isPending()&&ctrlClosedNotApplied.getCurrentJob().links[0].status!=='unknown_outcome'){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const closedNotAppliedLink=ctrlClosedNotApplied.getCurrentJob().links[0];
   const closedNotAppliedResult={
    status:closedNotAppliedLink.status,
    lastReconcileOutcome:closedNotAppliedLink.lastReconcileOutcome,
    blocker:closedNotAppliedLink.blockers?.[0]||'',
    hasUnlockBtn:[...dlgClosed.querySelectorAll('.dd-replace-row-actions button')].some(b=>b.textContent==='确认未发布并解锁'),
    reconciles:[...closedNotAppliedReconciles],
    takeovers:closedNotAppliedTakeovers,
    clearIntents:closedNotAppliedClearIntents
   };
   dlgClosed.close();

   return {
    hasOldModeSelect,defaultMode,defaultBadge,defaultRunLabel,defaultBackLiveHidden,
    liveMenuLabel,afterSwitchCheck,afterBackLive,morePopInsideDialog,
    pickerText,afterSelectAllCount,afterClearAllCount,round1Statuses,
    refreshBtnCount:refreshButtons.length,contrasts,afterRefreshStatuses,
    l2TakeoverCount,l2SecondExpectedKey,reconcileCalls,clearIntentOrder,
    autoDefaultChecked,autoEnableToast,autoResetAfterSwitch,autoRunStatuses,autoNoteAfterCommit,
    autoWb3RefreshBtns,autoWb2TakeoverCount,autoWb3TakeoverCount,
    autoResetOnReopen,antiLoopStatus,antiLoopTakeovers,antiLoopAutoNote,
    pauseDefaultMode,pausedStatuses,resumeBtnText,resumedStatuses,
    offlineDefault,lockedForcedMode,lockedRemaining,lockedCheckboxDisabled,
    closedNotAppliedResult
   };
  });

  assert.equal(report.hasOldModeSelect,false,'应已移除 3 选 1 下拉框');
  assert.equal(report.defaultMode,'phase2-grayscale','具备真机能力时打开直接进正式批量换图');
  assert.equal(report.defaultBadge,'自动发布');
  assert.equal(report.defaultRunLabel,'开始换图');
  assert.equal(report.defaultBackLiveHidden,true);
  assert.equal(report.morePopInsideDialog,true,'「更多」菜单弹层不得溢出对话框边界');
  assert.equal(report.liveMenuLabel,'正式换图');
  assert.deepEqual(report.afterSwitchCheck,{
   mode:'offline-mock',menuClosed:true,badge:'仅检查',runLabel:'开始检查',backLiveVisible:true
  });
  assert.deepEqual(report.afterBackLive,{
   mode:'phase2-grayscale',badge:'自动发布',backLiveHidden:true
  });
  assert.doesNotMatch(report.pickerText,/灰度授权/);
  assert.equal(report.afterSelectAllCount,4);
  assert.equal(report.afterClearAllCount,0);
  assert.equal(report.lockedForcedMode,'phase2-grayscale','存在未收敛 commitIntent 时必须强制留在正式模式');
  assert.deepEqual(report.lockedRemaining,[['wb-1','unknown_outcome']]);
  assert.equal(report.lockedCheckboxDisabled,true);
  assert.deepEqual(report.offlineDefault,{mode:'offline-mock',runLabel:'开始检查',liveBtnDisabled:true,backLiveHidden:true});
  assert.deepEqual(report.round1Statuses,[['wb-1','committed'],['wb-2','blocked'],['wb-3','blocked'],['wb-4','committed']]);
  assert.equal(report.refreshBtnCount,1,'仅配置区原地换图的 wb-2 显示一键刷新按钮，头图变动的 wb-3 绝不显示');
  assert.deepEqual(report.afterRefreshStatuses,[['wb-1','committed'],['wb-2','committed'],['wb-3','blocked'],['wb-4','committed']]);
  assert.equal(report.l2TakeoverCount,2);
  assert.equal(report.l2SecondExpectedKey,'https://ecombdimg.com/ecom-shop-material/link2_manual_slot3.png');
  assert.deepEqual(report.reconcileCalls,['wb-1','wb-4','wb-2'],'closed_by_user（wb-4）与 submitted_by_user 均须自动触发 replace-reconcile');
  assert.deepEqual(report.clearIntentOrder,['wb-1','wb-4','wb-2']);
  assert.equal(report.closedNotAppliedResult.status,'unknown_outcome');
  assert.equal(report.closedNotAppliedResult.lastReconcileOutcome,'not_applied');
  assert.match(report.closedNotAppliedResult.blocker,/线上仍为旧图/);
  assert.equal(report.closedNotAppliedResult.hasUnlockBtn,true);
  assert.deepEqual(report.closedNotAppliedResult.reconciles,['wb-1']);
  assert.equal(report.closedNotAppliedResult.takeovers,1,'未发布绝不自动重传');
  assert.equal(report.closedNotAppliedResult.clearIntents,0,'未确认解锁前不得清掉防重复凭证');
  assert.equal(report.autoDefaultChecked,true,'自动覆盖开关默认勾选开启');
  assert.match(report.autoEnableToast,/已开启配置图单改自动覆盖（仅单张新图且顺序不变时生效，互换或改多张仍拦截）/);
  assert.equal(report.autoResetAfterSwitch,true,'切换模式必须自动恢复自动覆盖开关默认开启状态');
  assert.deepEqual(report.autoRunStatuses,[['wb-2','committed'],['wb-3','blocked']]);
  assert.equal(report.autoNoteAfterCommit,'','发布变绿后应自动清掉待换图核验提示，避免误导');
  assert.equal(report.autoWb3RefreshBtns,0,'勾选自动覆盖时头图变动的 wb-3 依然 100% 硬拦、0 刷新按钮');
  assert.equal(report.autoWb2TakeoverCount,2);
  assert.equal(report.autoWb3TakeoverCount,1);
  assert.equal(report.autoResetOnReopen,true,'重新打开弹窗必须自动恢复自动覆盖开关默认开启状态');
  assert.equal(report.antiLoopStatus,'blocked','单轮最多自动刷新 1 次，再次漂移必须停下防死循环');
  assert.equal(report.antiLoopTakeovers,2);
  assert.match(report.antiLoopAutoNote,/已同步当前定位（第 3 张·配置 1），待换图核验/);
  assert.equal(report.pauseDefaultMode,'phase2-grayscale');
  assert.deepEqual(report.pausedStatuses,[['wb-1','failed'],['wb-4','queued']]);
  assert.equal(report.resumeBtnText,'继续换图');
  assert.deepEqual(report.resumedStatuses,[['wb-1','failed'],['wb-4','committed']]);
  for(const theme of ['light','dark']){
   for(const [name,ratio] of Object.entries(report.contrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} ${name} contrast ${ratio}`);
   }
  }
 }finally{
  await browser.close();
 }
});

test('模拟演示模式（4 条假商品）真实浏览器全流程 E2E：点发布自动收尾接下一条 + 暂停继续 + 自动覆盖开关与头图硬拦 + 0 碰真实存储与接口', async () => {
 const {createRequire}=await import('node:module');
 const {readFile}=await import('node:fs/promises');
 const {chromium}=createRequire(new URL('../package.json',import.meta.url))('playwright');
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block'});
  const pubRoot=new URL('../public/workbench/',import.meta.url);
  await context.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/sandbox.html'){
    return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><meta charset="utf-8"><body><div id="host"></div></body>'});
   }
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.abort();
   }
   const file=u.pathname.replace('/workbench/','');
   const content=await readFile(new URL(file,pubRoot),'utf8');
   return route.fulfill({contentType:file.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8',body:content});
  });
  const page=await context.newPage();
  await page.goto('https://workbench.invalid/sandbox.html',{waitUntil:'domcontentloaded'});
  const report=await page.evaluate(async()=>{
   const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');
   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">';
   await new Promise(r=>root.querySelector('link').onload=r);

   let realInvokeCalls=0,realSaveCalls=0,realRenderCalls=0,realExportCalls=0;
   const demoToasts=[];
   const realStore=createMemoryReplaceStore();
   const ctrl=createReplaceTaskController({
    shop:()=>({id:'intel',name:'英特尔官方旗舰店'}),
    mountRoot:root,
    readFullConfigs:()=>[],
    readDirtyDraftIds:()=>[],
    readSavedRecord:async()=>null,
    saveDetailMapRecord:async()=>{realSaveCalls++;return null;},
    renderReplaceAssets:async()=>{realRenderCalls++;return new Map();},
    exportManualImages:async()=>{realExportCalls++;return {exportedLinks:0,exportedConfigs:0,cancelled:false};},
    invoke:async req=>{
     if(req.action!=='replace-read-intents')realInvokeCalls++;
     return req.action==='replace-read-intents'?{intents:[]}:{};
    },
    toast:msg=>{demoToasts.push(String(msg||''));},
    storeFactory:()=>realStore
   });

   await ctrl.openDialog({productsList:[],selectedProductIds:[],fullConfigs:[]});
   const dlg=root.getElementById('dd-replace-dialog');
   const openDefaultMode=ctrl.getCurrentJob().mode;
   // 通过「更多」折叠菜单切换到模拟演示
   const moreMenu=dlg.querySelector('#ddr-more-menu');
   moreMenu.open=true;
   dlg.querySelector('#ddr-mode-demo').click();
   const menuClosedAfterDemo=!moreMenu.open;
   const initialCount=ctrl.getCurrentJob().links.length;
   const resetBtnVisible=!dlg.querySelector('#ddr-demo-reset').hidden;
   const backLiveVisible=!dlg.querySelector('#ddr-back-live').hidden;
   const clearCandHidden=dlg.querySelector('#ddr-clear-candidates').hidden;
   const demoBadge=dlg.querySelector('#ddr-mode-badge').textContent;
   const demoRunLabel=dlg.querySelector('#ddr-run').textContent;

   const waitModal=async()=>{
    for(let k=0;k<160;k++){
     const m=root.getElementById('dd-demo-takeover-dialog');
     if(m&&m.open)return m;
     await new Promise(r=>setTimeout(r,20));
    }
    throw Error('未弹出假抖店编辑页'+JSON.stringify(ctrl.getCurrentJob().links.map(l=>[l.status,l.blockers])));
   };
   const waitModalClosed=async()=>{
    for(let k=0;k<160;k++){
     const m=root.getElementById('dd-demo-takeover-dialog');
     if(!m||!m.open)return;
     await new Promise(r=>setTimeout(r,20));
    }
    throw Error('假抖店编辑页未自动关闭');
   };
   const waitIdle=async()=>{
    for(let k=0;k<200;k++){
     if(dlg.querySelector('#ddr-pause').hidden&&!dlg.querySelector('#ddr-run').textContent.includes('…'))return;
     await new Promise(r=>setTimeout(r,25));
    }
    throw Error('等待演示队列空闲超时');
   };
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };

   // 1. 先取消勾选两个自动开关测试人工发布与手动同步链路：链 1 弹假抖店页 → 校验顶栏仅有右上角 × 关闭按钮且浅深色对比度 >= 4.5 → 勾「这条发完后先暂停」+ 只点「发布商品」→ 自动收尾变绿并暂停
   dlg.querySelector('#ddr-auto-refresh-drift').checked=false;
   dlg.querySelector('#ddr-auto-refresh-drift').dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-auto-publish').checked=false;
   dlg.querySelector('#ddr-auto-publish').dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-run').click();
   const m1=await waitModal();
   const demoTopButtons=[...m1.querySelectorAll('.dd-demo-yellow-bar button')].map(b=>[b.id,b.textContent.trim()]);
   const hasOldConfirmBtn=Boolean(m1.querySelector('#dd-demo-confirm-return'));
   const hasOldCancelBtn=Boolean(m1.querySelector('#dd-demo-cancel-return'));
   const demoContrasts={};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    demoContrasts[theme]={
     yellowBar:contrastOf(m1.querySelector('.dd-demo-yellow-bar')),
     closeBtn:contrastOf(m1.querySelector('#dd-demo-close')),
     statusBox:contrastOf(m1.querySelector('#dd-demo-pub-status')),
     backLiveBtn:contrastOf(dlg.querySelector('#ddr-back-live')),
     autoRow:contrastOf(dlg.querySelector('.dd-replace-auto-opt'))
    };
   }
   host.dataset.workbenchTheme='light';
   m1.querySelector('#dd-demo-pause-after').checked=true;
   m1.querySelector('#dd-demo-publish-btn').click();
   const afterPubStatusText=m1.querySelector('#dd-demo-pub-status').textContent;
   await waitModalClosed();
   await waitIdle();
   const afterPauseStatuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const resumeLabel=dlg.querySelector('#ddr-run').textContent;

   // 2. 点「继续演示」→ 链 2 停下出手动刷新按钮、链 3 多插头图硬拦无刷新按钮、链 4 弹假抖店页（只点发布自动收尾）
   dlg.querySelector('#ddr-run').click();
   const m4=await waitModal();
   m4.querySelector('#dd-demo-publish-btn').click();
   await waitModalClosed();
   await waitIdle();
   const afterRound1Statuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const refreshBtns=[...dlg.querySelectorAll('.dd-replace-row-actions button')].filter(b=>b.textContent==='同步当前图并继续');

   // 3. 点链 2 手动刷新按钮 → 自动弹链 2 假抖店页 → 只点发布自动收尾变绿
   refreshBtns[0].click();
   const m2=await waitModal();
   m2.querySelector('#dd-demo-publish-btn').click();
   await waitModalClosed();
   await waitIdle();
   const manualFinalStatuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);

   // 4. 重置演示并勾选「有人手改过单张配置图时，自动覆盖」：链 2 无需人工点确认直接自动刷新并弹假抖店页，链 3 依然 100% 硬拦
   dlg.querySelector('#ddr-demo-reset').click();
   const autoCb=dlg.querySelector('#ddr-auto-refresh-drift');
   autoCb.checked=true;
   autoCb.dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-run').click();
   const autoModalProducts=[];
   let autoNoteBeforeCommit='';
   for(let step=0;step<3;step++){
    const m=await waitModal();
    const meta=m.querySelector('.dd-demo-meta').textContent;
    autoModalProducts.push(meta);
    if(step===1)autoNoteBeforeCommit=dlg.querySelector('.dd-replace-auto-note')?.textContent||'';
    m.querySelector('#dd-demo-publish-btn').click();
    await waitModalClosed();
   }
   await waitIdle();
   const autoFinalStatuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const autoNoteText=dlg.querySelector('.dd-replace-auto-note')?.textContent||'';
   const autoRefreshBtnCount=[...dlg.querySelectorAll('.dd-replace-row-actions button')].filter(b=>b.textContent==='同步当前图并继续').length;

   // 4b. 示例 1/2/4 已发布，仅示例 3 被拦：顶部显示「导出异常项图片（1 条）」，点击后仅示例 3 显示已导出状态条，且 0 碰真实接口/存储/导图回调
   const demoExportAllBtn=dlg.querySelector('#ddr-export-manual-all');
   const demoExportAllVisible=!demoExportAllBtn.hidden;
   const demoExportAllText=demoExportAllBtn.textContent;
   const demoRowExportBtns=[...dlg.querySelectorAll('.dd-replace-row-actions .dd-replace-export-btn')].map(b=>b.textContent);
   demoExportAllBtn.click();
   await new Promise(r=>setTimeout(r,20));
   const demoExportedNotes=[...dlg.querySelectorAll('.dd-replace-exported-note')].map(n=>n.textContent);
   const demoExportToast=demoToasts.at(-1)||'';
   const demoExportedCountByLink=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.manualExportedCount||0]);
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    demoContrasts[theme].exportAllBtn=contrastOf(demoExportAllBtn);
    demoContrasts[theme].exportedNote=contrastOf(dlg.querySelector('.dd-replace-exported-note'));
   }
   host.dataset.workbenchTheme='light';

   // 5. 实测不点「发布商品」直接点右上角 #dd-demo-close（×）：自动只读核对识别 not_applied（线上仍为旧图）并展示「确认未发布并解锁」按钮
   dlg.querySelector('#ddr-demo-reset').click();
   dlg.querySelector('#ddr-auto-publish').checked=false;
   dlg.querySelector('#ddr-auto-publish').dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-run').click();
   const mClose=await waitModal();
   mClose.querySelector('#dd-demo-pause-after').checked=true;
   mClose.querySelector('#dd-demo-close').click();
   await waitModalClosed();
   await waitIdle();
   const closeWithoutPubLink=ctrl.getCurrentJob().links[0];
   const closeWithoutPub={
    status:closeWithoutPubLink.status,
    lastReconcileOutcome:closeWithoutPubLink.lastReconcileOutcome,
    blocker:closeWithoutPubLink.blockers?.[0]||'',
    hasUnlockBtn:[...dlg.querySelectorAll('.dd-replace-row-actions button')].some(b=>b.textContent==='确认未发布并解锁')
   };

   // 6. 在演示模式先取消勾选自动覆盖，再点「返回正式换图」切回正式模式：自动覆盖开关必须恢复默认开启 true，且演示锁死态绝不渗入正式队列或真实存储
   dlg.querySelector('#ddr-auto-refresh-drift').checked=false;
   dlg.querySelector('#ddr-auto-refresh-drift').dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-back-live').click();
   const backToLiveMode=ctrl.getCurrentJob().mode;
   const backToLiveLinkCount=ctrl.getCurrentJob().links.length;
   const autoResetAfterBackLive=dlg.querySelector('#ddr-auto-refresh-drift').checked;
   const savedRealJobs=await realStore.listJobs('intel');

   return {
    openDefaultMode,menuClosedAfterDemo,initialCount,resetBtnVisible,backLiveVisible,clearCandHidden,
    demoBadge,demoRunLabel,demoTopButtons,hasOldConfirmBtn,hasOldCancelBtn,demoContrasts,afterPubStatusText,afterPauseStatuses,resumeLabel,
    afterRound1Statuses,refreshBtnCount:refreshBtns.length,manualFinalStatuses,
    autoModalProducts,autoNoteBeforeCommit,autoFinalStatuses,autoNoteText,autoRefreshBtnCount,
    demoExportAllVisible,demoExportAllText,demoRowExportBtns,demoExportedNotes,demoExportToast,demoExportedCountByLink,
    closeWithoutPub,backToLiveMode,backToLiveLinkCount,autoResetAfterBackLive,
    realInvokeCalls,realSaveCalls,realRenderCalls,realExportCalls,savedRealJobsCount:savedRealJobs.length
   };
  });

  assert.equal(report.openDefaultMode,'phase2-grayscale');
  assert.equal(report.menuClosedAfterDemo,true);
  assert.equal(report.initialCount,4);
  assert.equal(report.resetBtnVisible,true);
  assert.equal(report.backLiveVisible,true);
  assert.equal(report.clearCandHidden,true);
  assert.equal(report.demoBadge,'模拟演示 · 自动发布');
  assert.equal(report.demoRunLabel,'开始演示');
  assert.deepEqual(report.demoTopButtons,[['dd-demo-close','×']],'模拟编辑页弹窗顶部不得有任何文字确认/返回按钮，仅有右上角 × 关闭按钮');
  assert.equal(report.hasOldConfirmBtn,false);
  assert.equal(report.hasOldCancelBtn,false);
  assert.match(report.afterPubStatusText,/模拟发布成功，正在核验并继续下一条…/);
  assert.deepEqual(report.afterPauseStatuses,[['demo-wb-1','committed'],['demo-wb-2','queued'],['demo-wb-3','queued'],['demo-wb-4','queued']]);
  assert.equal(report.resumeLabel,'继续演示');
  assert.deepEqual(report.afterRound1Statuses,[['demo-wb-1','committed'],['demo-wb-2','blocked'],['demo-wb-3','blocked'],['demo-wb-4','committed']]);
  assert.equal(report.refreshBtnCount,1,'示例 2（配置区手动修改）应显示同步按钮，示例 3（新增头图）绝不显示');
  assert.deepEqual(report.manualFinalStatuses,[['demo-wb-1','committed'],['demo-wb-2','committed'],['demo-wb-3','blocked'],['demo-wb-4','committed']]);
  assert.equal(report.autoModalProducts.length,3,'勾选自动覆盖后示例 1/2/4 均自动打开发布页，示例 3 绝不弹窗');
  assert.match(report.autoModalProducts[0],/示例 1/);
  assert.match(report.autoModalProducts[1],/示例 2/);
  assert.match(report.autoModalProducts[2],/示例 4/);
  assert.match(report.autoNoteBeforeCommit,/已同步当前定位（第 6 张·配置 2），待换图核验/);
  assert.deepEqual(report.autoFinalStatuses,[['demo-wb-1','committed'],['demo-wb-2','committed'],['demo-wb-3','blocked'],['demo-wb-4','committed']]);
  assert.equal(report.autoNoteText,'','示例 2 发布变绿后自动清掉待换图核验提示');
  assert.equal(report.autoRefreshBtnCount,0,'勾选自动覆盖后示例 3 依然 100% 硬拦、0 同步按钮');
  assert.equal(report.demoExportAllVisible,true,'示例 3 被拦时顶部须显示导出异常项图片按钮');
  assert.equal(report.demoExportAllText,'导出本任务异常图（1 条）');
  assert.deepEqual(report.demoRowExportBtns,['导出人工替换图片'],'仅示例 3 卡片显示导出人工替换图片按钮');
  assert.deepEqual(report.demoExportedNotes,['已导出人工替换图片（1 套配置）']);
  assert.equal(report.demoExportToast,'演示完成：仅导出 1 条异常项（共 1 套配置），已发布商品未导出');
  assert.deepEqual(report.demoExportedCountByLink,[['demo-wb-1',0],['demo-wb-2',0],['demo-wb-3',1],['demo-wb-4',0]]);
  assert.equal(report.closeWithoutPub.status,'unknown_outcome','未点发布直接点 × 关闭须自动只读核对并进入 unknown_outcome');
  assert.equal(report.closeWithoutPub.lastReconcileOutcome,'not_applied');
  assert.match(report.closeWithoutPub.blocker,/线上仍为旧图/);
  assert.equal(report.closeWithoutPub.hasUnlockBtn,true,'未点发布直接点 × 关闭后须展示「确认未发布并解锁」按钮');
  assert.equal(report.backToLiveMode,'phase2-grayscale');
  assert.equal(report.backToLiveLinkCount,0,'演示态锁死项绝不得渗入正式换图队列');
  assert.equal(report.autoResetAfterBackLive,true,'从演示模式返回正式换图必须自动恢复自动覆盖开关默认开启状态');
  assert.equal(report.realInvokeCalls,0,'模拟演示严禁触发真实 invoke 写/读抖店');
  assert.equal(report.realSaveCalls,0,'模拟演示严禁写回真实定位库');
  assert.equal(report.realRenderCalls,0,'模拟演示严禁触碰真实配置渲染');
  assert.equal(report.realExportCalls,0,'模拟演示导出严禁触碰真实导图回调');
  assert.equal(report.savedRealJobsCount,0,'模拟演示严禁写入真实任务库');
  for(const theme of ['light','dark']){
   for(const [name,ratio] of Object.entries(report.demoContrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} demo ${name} contrast ${ratio}`);
   }
  }
 }finally{
  await browser.close();
 }
});

test('collectManualExportTargets 纯函数全分支：未定位/blocked/failed/rejected/partial_kinds/committed(正常0导&含跳过项)/其余非异常态',()=>{
 const {rows,p,savedRecord}=makeProductAndRecord({withGap:true,withSkip:true});

 // 1. 未定位链接保留 requestedConfigIds 与 skuMode（changed 子集与 all 全量）
 const unmappedChanged=buildFrozenLinkPlan({
  product:p,fullConfigs:rows,savedRecord:null,
  candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:false,configIds:['c1','c3','nonexistent'],skuMode:'dedicated'},
  wantDetail:true,wantSku:true
 });
 assert.equal(unmappedChanged.eligible,false);
 assert.deepEqual(unmappedChanged.requestedConfigIds,['c1','c3']);
 assert.equal(unmappedChanged.skuMode,'dedicated');
 assert.ok(unmappedChanged.blockedReasons.some(r=>r.includes('尚未完成详情图定位，请导出图片后人工替换')));

 const unmappedAll=buildFrozenLinkPlan({
  product:p,fullConfigs:rows,savedRecord:null,
  candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:true,configIds:[],skuMode:'invalid-mode'},
  wantDetail:false,wantSku:true
 });
 assert.deepEqual(unmappedAll.requestedConfigIds,['c1','c2','c3','c_up']);
 assert.equal(unmappedAll.skuMode,'saved');

 const unmappedJob=createReplaceJob({shopId:shop.id,shop:shop.name,plans:[unmappedChanged,unmappedAll]});
 assert.equal(unmappedJob.links[0].manualExportedCount,0);
 assert.deepEqual(unmappedJob.links[0].requestedConfigIds,['c1','c3']);
 assert.equal(unmappedJob.links[0].skuMode,'dedicated');
 const unmappedExport=collectManualExportTargets(unmappedJob);
 assert.equal(unmappedExport.totalLinks,2);
 assert.equal(unmappedExport.totalConfigs,6);
 assert.deepEqual(unmappedExport.items[0],{
  index:0,workbenchProductId:'wb-1',productName:'测试主机',doudianProductId:'',status:'blocked',
  configIds:['c1','c3'],imageKind:'both',
  configPlans:[{configId:'c1',imageKind:'both'},{configId:'c3',imageKind:'both'}],
  exports:[{configIds:['c1','c3'],imageKind:'both'}],
  skuMode:'dedicated',onlySkippedConfigs:false
 });
 assert.equal(unmappedExport.items[1].imageKind,'square');
 assert.deepEqual(unmappedExport.items[1].configIds,['c1','c2','c3','c_up']);

 // 2. 全状态混合测试（按配置 × 图种精确算缺口）
 const basePlan=buildFrozenLinkPlan({
  product:p,fullConfigs:rows,savedRecord,
  candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:false,configIds:['c1','c_up'],skuMode:'padded'},
  wantDetail:true,wantSku:true
 });
 const mkStateLink=(over)=>({...createReplaceJob({shopId:shop.id,shop:shop.name,plans:[basePlan]}).links[0],...over});

 const mixedJob={
  links:[
   // 0: blocked（targets=[c1] + requestedConfigIds=[c1, c2, c_up]，其中 c2 不在 targets 也不在 skippedItems → 必须全导不漏 c2）
   mkStateLink({workbenchProductId:'l-blocked',status:LINK_STATES.blocked,requestedConfigIds:['c1','c2','c_up']}),
   // 1: blocked 但 requestedConfigIds 为空，不得凭空追加 skippedItems
   mkStateLink({workbenchProductId:'l-blocked-noreq',status:LINK_STATES.blocked,requestedConfigIds:[]}),
   // 2: failed（仅配置图）
   mkStateLink({workbenchProductId:'l-failed',status:LINK_STATES.failed,wantDetail:true,wantSku:false}),
   // 3: rejected
   mkStateLink({workbenchProductId:'l-rejected',status:LINK_STATES.rejected}),
   // 4: partial_kinds（配置图已完成、SKU 图未完成：c1 只导 square，跳过项 c_up 需导 both 长图+方图）
   mkStateLink({workbenchProductId:'l-partial-sku',status:LINK_STATES.partialKinds,detailDone:true,skuDone:false}),
   // 5: partial_kinds（SKU 图已完成、配置图未完成：c1 只导 long，跳过项 c_up 需导 both）
   mkStateLink({workbenchProductId:'l-partial-detail',status:LINK_STATES.partialKinds,detailDone:false,skuDone:true}),
   // 6: partial_kinds（兜底：两者均 true 回退 wantDetail/wantSku → both）
   mkStateLink({workbenchProductId:'l-partial-fallback',status:LINK_STATES.partialKinds,detailDone:true,skuDone:true}),
   // 7: committed 正常链接（requestedConfigIds 不含 skippedItems → 0 导出）
   mkStateLink({workbenchProductId:'l-committed-clean',status:LINK_STATES.committed,requestedConfigIds:['c1']}),
   // 8: committed 但本次 requestedConfigIds 包含跳过项 c_up → 仅导 c_up 且 onlySkippedConfigs=true
   mkStateLink({workbenchProductId:'l-committed-skip',status:LINK_STATES.committed,requestedConfigIds:['c1','c_up']}),
   // 9-16: 非异常态一律不导出
   mkStateLink({workbenchProductId:'l-queued',status:LINK_STATES.queued}),
   mkStateLink({workbenchProductId:'l-preflight',status:LINK_STATES.preflight}),
   mkStateLink({workbenchProductId:'l-replacing',status:LINK_STATES.replacing}),
   mkStateLink({workbenchProductId:'l-takeover',status:LINK_STATES.readyForTakeover}),
   mkStateLink({workbenchProductId:'l-pending',status:LINK_STATES.submittedPendingVerify}),
   mkStateLink({workbenchProductId:'l-review',status:LINK_STATES.underReview}),
   mkStateLink({workbenchProductId:'l-unknown',status:LINK_STATES.unknownOutcome}),
   mkStateLink({workbenchProductId:'l-reconcile',status:LINK_STATES.reconcileOnly})
  ]
 };

 const res=collectManualExportTargets(mixedJob);
 assert.deepEqual(res.items.map(x=>[x.workbenchProductId,x.configIds,x.imageKind,x.onlySkippedConfigs]),[
  ['l-blocked',['c1','c2','c_up'],'both',false],
  ['l-blocked-noreq',['c1'],'both',false],
  ['l-failed',['c1','c_up'],'long',false],
  ['l-rejected',['c1','c_up'],'both',false],
  ['l-partial-sku',['c1','c_up'],'mixed',false],
  ['l-partial-detail',['c1','c_up'],'mixed',false],
  ['l-partial-fallback',['c1','c_up'],'both',false],
  ['l-committed-skip',['c_up'],'both',true]
 ]);
 // 精确校验 partial_kinds 混合跳过项：A(c1) 已完长图 → 只导 square，B(c_up) 跳过项 → 导出 both
 const partialSkuItem=res.items.find(x=>x.workbenchProductId==='l-partial-sku');
 assert.deepEqual(partialSkuItem.configPlans,[
  {configId:'c1',imageKind:'square'},
  {configId:'c_up',imageKind:'both'}
 ]);
 assert.deepEqual(partialSkuItem.exports,[
  {configIds:['c1'],imageKind:'square'},
  {configIds:['c_up'],imageKind:'both'}
 ]);
 const partialDetailItem=res.items.find(x=>x.workbenchProductId==='l-partial-detail');
 assert.deepEqual(partialDetailItem.configPlans,[
  {configId:'c1',imageKind:'long'},
  {configId:'c_up',imageKind:'both'}
 ]);
 assert.equal(res.totalLinks,8);
 assert.equal(res.totalConfigs,15);

 // 单条索引查询
 const singleClean=collectManualExportTargets(mixedJob,{linkIndex:7});
 assert.equal(singleClean.totalLinks,0);
 const singleSkip=collectManualExportTargets(mixedJob,{linkIndex:8});
 assert.equal(singleSkip.totalLinks,1);
 assert.equal(singleSkip.items[0].index,8);
 assert.equal(singleSkip.items[0].onlySkippedConfigs,true);
 assert.deepEqual(singleSkip.items[0].configIds,['c_up']);
});

test('global-batch.js 源码与真实浏览器逻辑回归：正式版 0 渗入不变，测试版显式选择换图、草稿不触发、正式保存只打开已核验的本批链接且不先全量导图',async()=>{
 const {readFile}=await import('node:fs/promises');
 const gbSrc=await readFile(new URL('../public/workbench/global-batch.js',import.meta.url),'utf8');
 // 零渗入扫描：global-batch.js 不得包含任何实验标识
 assert.doesNotMatch(gbSrc,/detail-replace|detail-map|dd-demo-close|dd-replace-dialog|doudian-lab/,'global-batch.js 不得引入任何实验标识');
 // 必须严格包裹在 window.openDoudianReplaceTasks 检测中
 assert.ok((gbSrc.match(/typeof window\.openDoudianReplaceTasks==='function'/g)||[]).length>=4,'openGlobalBatch 与 openUpgradeDescriptionBatch 的换图分支均须受 openDoudianReplaceTasks 门控');

 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block'});
  const page=await context.newPage();
  const wbRoot=new URL('../public/workbench/',import.meta.url);
  await page.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/'){
    return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><meta charset="utf-8"><dialog id="dialog"><h3 id="dialog-title"></h3><div id="dialog-body"></div></dialog>'});
   }
   if(!u.pathname.startsWith('/workbench/'))return route.abort();
   const rel=u.pathname.slice('/workbench/'.length);
   if(rel.includes('..'))return route.abort();
   const body=await readFile(new URL(rel,wbRoot),'utf8');
   return route.fulfill({contentType:rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8',body});
  });
  await page.goto('https://fixture.invalid/');

  const report=await page.evaluate(async()=>{
   const {openGlobalBatch,openUpgradeDescriptionBatch}=await import('/workbench/global-batch.js');
   const esc=s=>String(s??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
   const dlg=document.getElementById('dialog');
   const body=document.getElementById('dialog-body');
   const openDialog=(title,html)=>{
    document.getElementById('dialog-title').textContent=title;
    body.innerHTML=html;
    if(!dlg.open)dlg.showModal();
   };
   const closeDlg=()=>new Promise(resolve=>{
    if(!dlg.open){resolve();return;}
    dlg.addEventListener('close',()=>resolve(),{once:true});
    dlg.close();
   });
   const makeConfigs=()=>[
    {
     id:'cfg-1',shopId:'intel',productId:'wb-1',product:'正常链接',spu:'3797540741002166401',name:'配置1',shortName:'配置1',skuExportMode:'padded',price:5999,
     parts:[{slot:'CPU',name:'i5-14600KF',goodsId:'1001',qty:1,upgrade:'加100升级'}],
     actualParts:[{slot:'CPU',name:'i5-14600KF',goodsId:'1001',qty:1}],
     modules:[{id:'parts',type:'parts',visible:true}]
    },
    {
     id:'cfg-2',shopId:'intel',productId:'wb-1',product:'正常链接',spu:'3797540741002166401',name:'配置2',shortName:'配置2',skuExportMode:'padded',price:6999,
     parts:[{slot:'CPU',name:'i7-14700KF',goodsId:'1002',qty:1,upgrade:'不改'}],
     actualParts:[{slot:'CPU',name:'i7-14700KF',goodsId:'1002',qty:1}],
     modules:[{id:'parts',type:'parts',visible:true}]
    },
    {
     id:'cfg-3',shopId:'intel',productId:'wb-unmapped',product:'无SPU链接',spu:'',name:'配置1',shortName:'配置1',skuExportMode:'padded',price:4999,
     parts:[{slot:'CPU',name:'i5-14600KF',goodsId:'1001',qty:1,upgrade:'加100升级'}],
     actualParts:[{slot:'CPU',name:'i5-14600KF',goodsId:'1001',qty:1}],
     modules:[{id:'parts',type:'parts',visible:true}]
    }
   ];
   const catalog=[
    {sourceId:'src-new',name:'i5-14600K 散片',goodsId:'2001',slot:'CPU',category:'CPU',erp:1500,tax:1450,stockAvailable:20}
   ];

   // 1. 正式版（未挂载 window.openDoudianReplaceTasks）：行为与界面 100% 不变
   delete window.openDoudianReplaceTasks;
   let configs=makeConfigs();
   openGlobalBatch({
    shopName:'英特尔官方旗舰店',openDialog,esc,toast:()=>{},
    getConfigs:()=>configs,getCatalog:()=>catalog,getCosts:()=>[],
    draftFirst:true,apply:async()=>({configs}),saveBatch:async()=>({configs})
   });
   const prodGlobal={
    hasDestSelect:Boolean(document.getElementById('global-export-dest')),
    hasOpenBtn:Boolean(document.getElementById('global-open-doudian-replace')),
    exportLabel:document.getElementById('global-export').closest('label').textContent.trim()
   };
   await closeDlg();

   openUpgradeDescriptionBatch({
    openDialog,esc,getConfigs:()=>configs,draftFirst:true,
    apply:async()=>({configs}),saveBatch:async()=>({configs})
   });
   const prodUpgrade={
    hasDestSelect:Boolean(document.getElementById('upgrade-batch-export-dest')),
    hasReplaceBtn:Boolean(document.getElementById('upgrade-batch-doudian-replace'))
   };
   await closeDlg();

   // 2. 隔离测试版（挂载 window.openDoudianReplaceTasks）
   window.detailReplaceAutoLinkBatchTasks=()=>true;
   const choose=(id,mode='replace')=>{
    const select=document.getElementById(id+'-export-dest');
    if(select.value!=='save')throw Error('未恢复默认仅保存');
    select.value=mode;select.dispatchEvent(new Event('change'));
   };
   const replaceCalls=[];
   window.openDoudianReplaceTasks=(ids,options)=>{replaceCalls.push({ids:[...ids],options:options?structuredClone(options):null});};
   let renderImageCalls=0;
   configs=makeConfigs();
   const applyToConfigs=plan=>{
    for(const ch of plan.changes){
     const target=configs.find(c=>c.id===ch.id);
     if(target)Object.assign(target,structuredClone(ch.after));
    }
    return {configs:structuredClone(configs),linkedBatch:{jobId:'batch:intel:example',shopId:'intel',productIds:['wb-1']}};
   };
   openGlobalBatch({
    shopName:'英特尔官方旗舰店',openDialog,esc,toast:()=>{},
    getConfigs:()=>configs,getCatalog:()=>catalog,getCosts:()=>[],
    draftFirst:true,
    renderImage:async()=>{renderImageCalls++;return {canvas:document.createElement('canvas'),overflow:false};},
    apply:async plan=>applyToConfigs(plan),
    saveBatch:async plan=>applyToConfigs(plan)
   });
   const labGlobalInit={
    destValue:document.getElementById('global-export-dest')?.value,
    exportLabel:document.getElementById('global-export').closest('label').textContent.trim()
   };
   // 选中 i5-14600KF，选择新配件，勾「保存后处理图片」，选择仅变动 + SKU 图 + 专用 SKU 排版
   document.querySelector('[data-global-part="0"]').click();
   const newInput=document.getElementById('global-new-query');
   newInput.focus();
   newInput.value='i5-14600K';
   newInput.dispatchEvent(new Event('input',{bubbles:true}));
   const firstOption=document.querySelector('#global-product-search [data-product-results] button');
   firstOption.click();
   choose('global');
   document.getElementById('global-export').dispatchEvent(new Event('change'));
   document.getElementById('global-export-scope').value='changed';
   document.getElementById('global-image-kind').value='square';
   document.getElementById('global-sku-mode').value='dedicated';

   // 预览：虽然含无 SPU 链接，但 replace 不阻断预览
   document.getElementById('global-preview').click();
   await new Promise(r=>setTimeout(r,20));
   const previewStatusAuto=document.getElementById('global-status').textContent;
   const saveEnabledAuto=!document.getElementById('global-save').disabled;

   // 先测试仅应用到本机草稿（#global-apply）：绝不生成抖店换图任务，也不全量导图
   document.getElementById('global-apply').click();
   await new Promise(r=>setTimeout(r,30));
   const afterDraftStatus=document.getElementById('global-status').textContent;
   const afterDraftReplaceCalls=replaceCalls.length;
   const afterDraftRenderCalls=renderImageCalls;
   const afterDraftBtnHidden=document.getElementById('global-doudian-replace').classList.contains('hidden');

   // 还原到初始数据再测正式保存到服务端（#global-save）
   configs=makeConfigs();
   await closeDlg();
   openGlobalBatch({
    shopName:'英特尔官方旗舰店',openDialog,esc,toast:()=>{},
    getConfigs:()=>configs,getCatalog:()=>catalog,getCosts:()=>[],
    draftFirst:true,
    renderImage:async()=>{renderImageCalls++;return {canvas:document.createElement('canvas'),overflow:false};},
    apply:async plan=>applyToConfigs(plan),
    saveBatch:async plan=>applyToConfigs(plan)
   });
   document.querySelector('[data-global-part="0"]').click();
   const newInput2=document.getElementById('global-new-query');
   newInput2.focus();
   newInput2.value='i5-14600K';
   newInput2.dispatchEvent(new Event('input',{bubbles:true}));
   document.querySelector('#global-product-search [data-product-results] button').click();
   choose('global');
   document.getElementById('global-export-scope').value='changed';
   document.getElementById('global-image-kind').value='square';
   document.getElementById('global-sku-mode').value='dedicated';
   document.getElementById('global-preview').click();
   await new Promise(r=>setTimeout(r,20));
   document.getElementById('global-save').click();
   await new Promise(r=>setTimeout(r,30));
   const afterFormalStatus=document.getElementById('global-status').textContent;
   const afterFormalReplaceCall=replaceCalls[0]||null;
   const afterFormalRenderCalls=renderImageCalls;
   const afterFormalBtnVisible=!document.getElementById('global-doudian-replace').classList.contains('hidden');

   // 切换为 local-export 时，缺失 SPU 仍按原规则在预览拦截
   configs=makeConfigs();
   await closeDlg();
   openGlobalBatch({
    shopName:'英特尔官方旗舰店',openDialog,esc,toast:()=>{},
    getConfigs:()=>configs,getCatalog:()=>catalog,getCosts:()=>[],
    draftFirst:true,
    renderImage:async()=>{renderImageCalls++;return {canvas:document.createElement('canvas'),overflow:false};},
    apply:async plan=>applyToConfigs(plan),
    saveBatch:async plan=>applyToConfigs(plan)
   });
   document.querySelector('[data-global-part="0"]').click();
   const newInput3=document.getElementById('global-new-query');
   newInput3.focus();
   newInput3.value='i5-14600K';
   newInput3.dispatchEvent(new Event('input',{bubbles:true}));
   document.querySelector('#global-product-search [data-product-results] button').click();
   choose('global','local');
   document.getElementById('global-preview').click();
   await new Promise(r=>setTimeout(r,20));
   const localExportMissingSpuStatus=document.getElementById('global-status').textContent;
   await closeDlg();

   // 3. openUpgradeDescriptionBatch：非草稿手选 replace，草稿保存不触发，正式保存自动透传；草稿链接无该控件
   replaceCalls.length=0;
   configs=makeConfigs();
   openUpgradeDescriptionBatch({
    openDialog,esc,getConfigs:()=>configs,draftFirst:true,
    renderImage:async()=>{renderImageCalls++;return {canvas:document.createElement('canvas'),overflow:false};},
    apply:async plan=>applyToConfigs(plan),
    saveBatch:async plan=>applyToConfigs(plan)
   });
   const upgradeInitDest=document.getElementById('upgrade-batch-export-dest')?.value;
   document.querySelector('[data-upgrade-part="0"]').click();
   document.getElementById('upgrade-batch-text').value='加200升级水冷';
   document.getElementById('upgrade-batch-text').dispatchEvent(new Event('input'));
   choose('upgrade-batch');
   document.getElementById('upgrade-batch-export-scope').value='changed';
   document.getElementById('upgrade-batch-sku-mode').value='dedicated';
   document.getElementById('upgrade-batch-preview').click();
   await new Promise(r=>setTimeout(r,20));
   const upgradePreviewStatus=document.getElementById('upgrade-batch-status').textContent;
   // 本机草稿不触发
   document.getElementById('upgrade-batch-apply').click();
   await new Promise(r=>setTimeout(r,30));
   const upgradeAfterDraftCalls=replaceCalls.length;
   const upgradeAfterDraftStatus=document.getElementById('upgrade-batch-status').textContent;

   // 新操作需要重新显式选择
   choose('upgrade-batch');
   configs=makeConfigs();
   document.getElementById('upgrade-batch-text').value='加300升级散热';
   document.getElementById('upgrade-batch-text').dispatchEvent(new Event('input'));
   document.getElementById('upgrade-batch-preview').click();
   await new Promise(r=>setTimeout(r,20));
   document.getElementById('upgrade-batch-save').click();
   await new Promise(r=>setTimeout(r,30));
   const upgradeFormalCall=replaceCalls[0]||null;
   const upgradeFormalRenderCalls=renderImageCalls;
   await closeDlg();

   // 草稿链接弹窗不得挂载抖店自动换图选项
   const draftConfigs=[{...makeConfigs()[0],productId:'wb-draft',productDraft:true}];
   openUpgradeDescriptionBatch({
    openDialog,esc,productId:'wb-draft',shopId:'intel',currentShopId:()=>'intel',currentProductId:()=>'wb-draft',
    getSelectedIds:()=>[],getConfigs:()=>draftConfigs,draftFirst:true,
    apply:async()=>({configs:draftConfigs}),saveBatch:async()=>({configs:draftConfigs})
   });
   const draftLinkHasDest=Boolean(document.getElementById('upgrade-batch-export-dest'));
   const draftLinkHasBtn=Boolean(document.getElementById('upgrade-batch-doudian-replace'));
   await closeDlg();

   return {
    prodGlobal,prodUpgrade,labGlobalInit,previewStatusAuto,saveEnabledAuto,
    afterDraftStatus,afterDraftReplaceCalls,afterDraftRenderCalls,afterDraftBtnHidden,
    afterFormalStatus,afterFormalReplaceCall,afterFormalRenderCalls,afterFormalBtnVisible,
    localExportMissingSpuStatus,upgradeInitDest,upgradePreviewStatus,upgradeAfterDraftCalls,
    upgradeAfterDraftStatus,upgradeFormalCall,upgradeFormalRenderCalls,draftLinkHasDest,draftLinkHasBtn
   };
  });

  assert.deepEqual(report.prodGlobal,{hasDestSelect:false,hasOpenBtn:false,exportLabel:'保存后导出图片'});
  assert.deepEqual(report.prodUpgrade,{hasDestSelect:false,hasReplaceBtn:false});
  assert.deepEqual(report.labGlobalInit,{destValue:'save',exportLabel:'保存后导出图片'});
  assert.equal(report.saveEnabledAuto,true);
  assert.match(report.previewStatusAuto,/保存后核验 2 条链接/);
  assert.equal(report.afterDraftReplaceCalls,0,'本机草稿严禁触发抖店换图任务');
  assert.equal(report.afterDraftRenderCalls,0,'replace 本机草稿不得先全量导图');
  assert.equal(report.afterDraftBtnHidden,true);
  assert.match(report.afterDraftStatus,/已应用到本机草稿；本次没有生成换图任务/);
  assert.equal(report.afterFormalRenderCalls,0,'正式保存自动换图分支不得先全量导出图片到本地');
  assert.equal(report.afterFormalBtnVisible,true);
  assert.match(report.afterFormalStatus,/已关联 1 条链接/);
  const confirmedCall={ids:['wb-1'],options:{linkedJobId:'batch:intel:example',shopId:'intel'}};
  assert.deepEqual(report.afterFormalReplaceCall,confirmedCall);
  assert.match(report.localExportMissingSpuStatus,/缺少有效 SPU/);
  assert.equal(report.upgradeInitDest,'save');
  assert.match(report.upgradePreviewStatus,/保存后核验 2 条链接/);
  assert.equal(report.upgradeAfterDraftCalls,0,'加购说明本机草稿严禁触发抖店换图任务');
  assert.match(report.upgradeAfterDraftStatus,/已应用到本机草稿；本次没有生成换图任务/);
  assert.equal(report.upgradeFormalRenderCalls,0);
  assert.deepEqual(report.upgradeFormalCall,confirmedCall);
  assert.equal(report.draftLinkHasDest,false,'草稿链接加购弹窗不得出现抖店换图下拉');
  assert.equal(report.draftLinkHasBtn,false,'草稿链接加购弹窗不得出现抖店换图按钮');
 }finally{
  await browser.close();
 }
});

test('真实浏览器 E2E：批量改件自动生成换图任务（含未定位链接 + changed 范围）→ 仅导出异常项图片（已发布 0 导出）与浅深色对比度 >= 4.5',async()=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block'});
  const page=await context.newPage();
  await page.route('**/*',route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/'){
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="host"></div>'});
   }
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.abort();
   }
   return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
  });
  await page.goto('https://fixture.invalid/');

  const report=await page.evaluate(async()=>{
   const {products,plan}=await import('/workbench/detail-map-model.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">';
   host.dataset.workbenchTheme='light';
   await new Promise(resolve=>{const link=root.querySelector('link');if(link.sheet)resolve();else link.onload=resolve;});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mkMapped=(idx,doudianId)=>{
    const wbId='wb-'+idx;
    const editorUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+doudianId;
    const rows=[
     {id:`${wbId}-c1`,productId:wbId,shopId:shop.id,product:`商品${idx}`,skuId:`33996296273${idx}01`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]},
     {id:`${wbId}-c2`,productId:wbId,shopId:shop.id,product:`商品${idx}`,skuId:`33996296273${idx}02`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置2',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]}
    ];
    const p=products(rows,shop)[0];
    const rawDetail=Array.from({length:6},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/b${idx}_img_${i+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',version:`v-${idx}`,shopId:shop.id,shop:shop.name,
     workbenchProductId:wbId,productId:doudianId,doudianProductId:doudianId,spu:doudianId,
     start:3,counts:[2,0],skippedConfigIds:[],bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,3,[2,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    return {p,rows,rec};
   };
   const m1=mkMapped(1,'3797540741002167101');
   const m2=mkMapped(2,'3797540741002167102');
   const m3=mkMapped(3,'3797540741002167103');
   const unmappedRows=[
    {id:'wb-u-c1',productId:'wb-unmapped',shopId:shop.id,product:'未定位新品',skuId:'',spu:'',productUrl:'',version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]},
    {id:'wb-u-c2',productId:'wb-unmapped',shopId:shop.id,product:'未定位新品',skuId:'',spu:'',productUrl:'',version:'一版',name:'配置2',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]}
   ];
   const unmappedProd=products(unmappedRows,shop)[0];
   unmappedProd.record=null;

   const allProducts=[m1.p,m2.p,m3.p,unmappedProd];
   const allRows=[...m1.rows,...m2.rows,...m3.rows,...unmappedRows];
   const records=new Map([[m1.p.workbenchProductId,structuredClone(m1.rec)],[m2.p.workbenchProductId,structuredClone(m2.rec)],[m3.p.workbenchProductId,structuredClone(m3.rec)]]);
   const toasts=[];
   const renderCalls=[];
   const manualExportCalls=[];
   const pendingAfterMap=new Map();

   const ctrl=createReplaceTaskController({
    shop:()=>shop,
    mountRoot:root,
    readFullConfigs:()=>allRows,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(records.get(link.workbenchProductId)||null),
    saveDetailMapRecord:async(link,nextRecord)=>{records.set(link.workbenchProductId,structuredClone(nextRecord));return structuredClone(nextRecord);},
    readLiveSnapshot:async link=>{
     const prod=allProducts.find(x=>x.workbenchProductId===link.workbenchProductId);
     const rebuilt=buildFrozenLinkPlan({product:prod,fullConfigs:allRows,savedRecord:records.get(link.workbenchProductId)||null,candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},wantDetail:link.wantDetail,wantSku:link.wantSku});
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({workbenchProductId,targets,skuMode})=>{
     renderCalls.push({workbenchProductId,configIds:targets.map(t=>t.configId),skuMode});
     const m=new Map(),sha='e'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    exportManualImages:async({shopId,items})=>{
     manualExportCalls.push({shopId,items:structuredClone(items)});
     return {
      exportedLinks:items.length,
      exportedConfigs:items.reduce((s,x)=>s+x.configIds.length,0),
      cancelled:false
     };
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      const rec=records.get(req.workbenchProductId);
      // m2：头图移位 → blocked
      if(req.workbenchProductId==='wb-2'){
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===0?'https://p6-aio.ecombdimg.com/ecom-shop-material/m2_head_shift.png':d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['详情图第 1 张不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      // m3：暴露前失败 → failed
      if(req.workbenchProductId==='wb-3'){
       return {status:'failed',exposedToUser:false,error:'上传图片超时'};
      }
      // m1：正常发布成功 → committed
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/m1_new_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      const skuReplaced=req.skuOps.map((op,i)=>({
       skuId:op.skuId,specValueId:'val_'+(i+1),
       oldImgKey:`https://ecombdimg.com/ecom-shop-material/m1_sku_old_${i+1}.png`,
       newImgKey:`https://ecombdimg.com/ecom-shop-material/m1_sku_new_${i+1}.png`
      }));
      pendingAfterMap.set(req.workbenchProductId,posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,skuReplaced,
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:m1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const rec=records.get(req.workbenchProductId);
      const posMap=pendingAfterMap.get(req.workbenchProductId)||new Map();
      const items=rec.detail.map((d,i)=>{
       const u=posMap.get(i+1)||d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=m1.rows.map((r,i)=>({
       id:'val_'+(i+1),name:r.name,hasImg:true,
       imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/m1_sku_new_${i+1}.png`,
       imgKey:`https://ecombdimg.com/ecom-shop-material/m1_sku_new_${i+1}.png`,
       referencedSkuIds:[r.skuId],referencedSkuCount:1
      }));
      const skus=m1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
      return {
       ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
       shop:shop.name,spu:rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:msg=>toasts.push(String(msg||'')),
    storeFactory:()=>createMemoryReplaceStore()
   });

   await ctrl.openDialog({
    productsList:allProducts,
    selectedProductIds:['wb-1','wb-2','wb-3','wb-unmapped'],
    fullConfigs:allRows,
    batchOptions:{
     exportScope:'changed',
     changedConfigIds:['wb-1-c1','wb-2-c1','wb-3-c2','wb-u-c1'],
     imageKind:'both',
     skuMode:'dedicated',
     autoGenerated:true
    }
   });
   const dlg=root.getElementById('dd-replace-dialog');
   const openToast=toasts[0]||'';
   const pickerTitle=dlg.querySelector('.dd-replace-link-picker-title')?.textContent||'';
   const initialLinks=ctrl.getCurrentJob().links.map(l=>({id:l.workbenchProductId,status:l.status,requestedConfigIds:l.requestedConfigIds,skuMode:l.skuMode,targets:l.targets.map(t=>t.configId)}));
   const initialExportAllText=dlg.querySelector('#ddr-export-manual-all').textContent;
   const initialExportAllHidden=dlg.querySelector('#ddr-export-manual-all').hidden;

   // 先单条点未定位链接的「导出人工替换图片」
   const unmappedRowExportBtn=[...dlg.querySelectorAll('.dd-replace-row')][3].querySelector('.dd-replace-export-btn');
   unmappedRowExportBtn.click();
   await new Promise(r=>setTimeout(r,20));
   const singleExportCall=manualExportCalls[0]||null;
   const unmappedNoteAfterSingle=[...dlg.querySelectorAll('.dd-replace-row')][3].querySelector('.dd-replace-exported-note')?.textContent||'';

   // 跑完一轮：wb-1 committed，wb-2 blocked，wb-3 failed，wb-unmapped blocked
   dlg.querySelector('#ddr-run').click();
   while(ctrl.getCurrentJob().links.some(l=>l.status==='queued'||l.status==='preflight'||l.status==='replacing')){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const afterRunStatuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);
   const afterRunExportAllText=dlg.querySelector('#ddr-export-manual-all').textContent;
   const wb1HasExportBtn=Boolean([...dlg.querySelectorAll('.dd-replace-row')][0].querySelector('.dd-replace-export-btn'));

   // 点顶部「导出异常项图片（3 条）」
   dlg.querySelector('#ddr-export-manual-all').click();
   await new Promise(r=>setTimeout(r,30));
   const batchExportCall=manualExportCalls[1]||null;
   const exportedNotesPerRow=[...dlg.querySelectorAll('.dd-replace-row')].map(r=>r.querySelector('.dd-replace-exported-note')?.textContent||'');

   // 浅深色模式对比度校验 >= 4.5
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const contrasts={};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    contrasts[theme]={
     exportAllBtn:contrastOf(dlg.querySelector('#ddr-export-manual-all')),
     rowExportBtn:contrastOf(dlg.querySelector('.dd-replace-row .dd-replace-manual-done-btn')||dlg.querySelector('.dd-replace-row .dd-replace-export-btn')),
     exportedNote:contrastOf(dlg.querySelector('.dd-replace-exported-note'))
    };
   }
   host.dataset.workbenchTheme='light';
   dlg.close();

   return {
    openToast,pickerTitle,initialLinks,initialExportAllText,initialExportAllHidden,
    singleExportCall,unmappedNoteAfterSingle,renderCalls,afterRunStatuses,
    afterRunExportAllText,wb1HasExportBtn,batchExportCall,exportedNotesPerRow,contrasts
   };
  });

  assert.equal(report.openToast,'已自动生成 4 条换图任务（正常项自动换图，异常项可一键导出人工替换图片）');
  assert.match(report.pickerTitle,/另有 1 条未定位商品已列入待人工处理/);
  assert.deepEqual(report.initialLinks,[
   {id:'wb-1',status:'queued',requestedConfigIds:['wb-1-c1'],skuMode:'dedicated',targets:['wb-1-c1']},
   {id:'wb-2',status:'queued',requestedConfigIds:['wb-2-c1'],skuMode:'dedicated',targets:['wb-2-c1']},
   {id:'wb-3',status:'queued',requestedConfigIds:['wb-3-c2'],skuMode:'dedicated',targets:['wb-3-c2']},
   {id:'wb-unmapped',status:'blocked',requestedConfigIds:['wb-u-c1'],skuMode:'dedicated',targets:[]}
  ]);
  assert.equal(report.initialExportAllHidden,false);
  assert.equal(report.initialExportAllText,'导出本任务异常图（1 条）');
  assert.deepEqual(report.singleExportCall,{
   shopId:'intel',
   items:[{
    index:3,workbenchProductId:'wb-unmapped',productName:'未定位新品',doudianProductId:'',status:'blocked',
    configIds:['wb-u-c1'],imageKind:'both',
    configPlans:[{configId:'wb-u-c1',imageKind:'both'}],
    exports:[{configIds:['wb-u-c1'],imageKind:'both'}],
    skuMode:'dedicated',onlySkippedConfigs:false
   }]
  });
  assert.equal(report.unmappedNoteAfterSingle,'已导出人工替换图片（1 套配置）');
  assert.deepEqual(report.renderCalls.map(c=>[c.workbenchProductId,c.configIds,c.skuMode]),[
   ['wb-1',['wb-1-c1'],'dedicated'],
   ['wb-2',['wb-2-c1'],'dedicated'],
   ['wb-3',['wb-3-c2'],'dedicated']
  ],'renderReplaceAssets 必须精确透传 changedConfigIds 与 skuMode');
  assert.deepEqual(report.afterRunStatuses,[['wb-1','committed'],['wb-2','blocked'],['wb-3','failed'],['wb-unmapped','blocked']]);
  assert.equal(report.afterRunExportAllText,'导出本任务异常图（3 条）');
  assert.equal(report.wb1HasExportBtn,false,'已发布正常链接绝不显示导出按钮');
  assert.equal(report.batchExportCall.shopId,'intel');
  assert.deepEqual(report.batchExportCall.items.map(x=>[x.workbenchProductId,x.configIds,x.imageKind,x.skuMode]),[
   ['wb-2',['wb-2-c1'],'both','dedicated'],
   ['wb-3',['wb-3-c2'],'both','dedicated'],
   ['wb-unmapped',['wb-u-c1'],'both','dedicated']
  ],'批量导出异常项时，已发布的 wb-1 必须 0 出现在导出回调中');
  assert.deepEqual(report.exportedNotesPerRow,[
   '',
   '已导出人工替换图片（1 套配置）',
   '已导出人工替换图片（1 套配置）',
   '已导出人工替换图片（1 套配置）'
  ]);
  for(const theme of ['light','dark']){
   for(const [name,ratio] of Object.entries(report.contrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} ${name} contrast ${ratio}`);
   }
  }
 }finally{
  await browser.close();
 }
});


test('修复 1：detail-map-acceptance.mjs 真实 PGlite 原子 CAS（expectedRecordVersion + FOR UPDATE）与客户端逐槽核验契约',async t=>{
 const {readFile}=await import('node:fs/promises');
 const mapUiSrc=await readFile(new URL('../public/workbench/detail-map-ui.js',import.meta.url),'utf8');
 assert.ok(mapUiSrc.includes('expectedRecordVersion')&&mapUiSrc.includes('保存本地定位后逐张核验不一致'),'detail-map-ui.js 须透传 expectedRecordVersion 并在回读后逐张核验');

 const db=new PGlite(),input=new PassThrough(),output=new PassThrough();
 let queued=Promise.resolve();
 const underRole=fn=>{const next=queued.then(fn);queued=next.catch(()=>{});return next;};
 t.after(async()=>{input.end();output.end();await queued;await db.close();});
 await db.exec(`CREATE SCHEMA intel_live; CREATE TABLE intel_live.configurations(
  configuration_id text,shop_id text,product_id text,sku text,spu text,fields jsonb,
  workspace_order int,archived_at timestamp,version int NOT NULL DEFAULT 1,name text NOT NULL DEFAULT '')`);
 const skuIds=['3399629627264501','3399629627264502'];
 const pid='3797540741002166472';
 const editor='https://fxg.jinritemai.com/ffa/g/create?product_id='+pid;
 for(const [i,sku] of skuIds.entries()){
  await db.query('INSERT INTO intel_live.configurations VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,1,$8)',[
   'c'+(i+1),'intel','wb-cas',sku,pid,JSON.stringify({productUrl:editor,version:'一版',product:'CAS测试主机'}),i,'配置'+(i+1)
  ]);
 }
 await attachAcceptance({db,input,output,underRole,relations:[]});
 const req=async(action,extra={})=>{
  const p=once(output,'data');
  input.write(JSON.stringify({action,shopId:'intel',workbenchProductId:'wb-cas',...extra})+'\n');
  return JSON.parse((await p)[0].toString());
 };
 const wbRows=(await db.query(`SELECT configuration_id AS id,shop_id AS "shopId",product_id AS "productId",
  name,sku AS "skuId",spu,fields->>'productUrl' AS "productUrl",fields->>'product' AS product,
  fields->>'version' AS version FROM intel_live.configurations`)).rows;
 const item=products(wbRows,shop)[0];
 const makeMap=(tag,confirmedAt)=>{
  const rawDetail=Array.from({length:6},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/cas_${tag}_${i+1}.png`,pending:false}));
  const detail=planDetail(rawDetail,3,[2,0]);
  const raw={
   schema:'doudian.detail-map.v1',
   shop:shop.name,shopId:shop.id,workbenchProductId:'wb-cas',
   productId:pid,doudianProductId:pid,spu:pid,
   detected:{shop:shop.name,productId:pid,spu:pid},
   start:3,counts:[2,0],
   specs:[],shared:[],warnings:[],
   skus:skuIds.map((skuId,i)=>({skuId,name:'配置'+(i+1),names:['配置'+(i+1)],images:[]})),
   detail,
   confirmedAt,
   reviewedDifferences:true
  };
  return validateDetailMap(item,raw,null);
 };

 // 1. 空库时传非空 expectedRecordVersion → 拒绝覆盖
 const mapV1=makeMap('v1','2026-12-21T01:00:00.000Z');
 const emptyReject=await req('save',{map:mapV1,expectedRecordVersion:'non-empty-ver'});
 assert.equal(emptyReject.ok,false);
 assert.match(emptyReject.error,/本地定位记录已变化，已取消覆盖/);
 assert.equal((await req('read')).value,null,'失败事务必须回滚，库内仍为空');

 // 2. 不传 expectedRecordVersion（老调用兼容）→ 正常落库 V1
 const saveV1=await req('save',{map:mapV1});
 assert.equal(saveV1.ok,true,saveV1.error);
 const storedV1=saveV1.value;
 const ver1=computeRecordVersion(storedV1);
 assert.ok(ver1.length>10);

 // 3. 外部并发更新为 V2（带合法 ver1 成功保存）
 const mapV2=validateDetailMap(item,{...makeMap('v2','2026-12-21T02:00:00.000Z'),reviewedDifferences:true},storedV1);
 mapV2.reviewedDifferences=true;
 const saveV2=await req('save',{map:mapV2,expectedRecordVersion:ver1});
 assert.equal(saveV2.ok,true,saveV2.error);
 const storedV2=saveV2.value;
 const ver2=computeRecordVersion(storedV2);
 assert.notEqual(ver2,ver1);

 // 4. 拿过期 ver1 再次尝试覆盖 → 事务内 FOR UPDATE 校验冲突直接拒写并回滚，库内保持 V2
 const mapStale=validateDetailMap(item,{...makeMap('stale','2026-12-21T03:00:00.000Z'),reviewedDifferences:true},storedV2);
 mapStale.reviewedDifferences=true;
 const staleRes=await req('save',{map:mapStale,expectedRecordVersion:ver1});
 assert.equal(staleRes.ok,false);
 assert.match(staleRes.error,/本地定位记录已变化，已取消覆盖/);
 const afterStaleRead=(await req('read')).value;
 assert.equal(computeRecordVersion(afterStaleRead),ver2,'CAS 拒绝后库内必须保持 V2 原值');

 // 5. 拿最新 ver2 写入 V3 → 成功覆盖
 const mapV3=validateDetailMap(item,{...makeMap('v3','2026-12-21T04:00:00.000Z'),reviewedDifferences:true},storedV2);
 mapV3.reviewedDifferences=true;
 const saveV3=await req('save',{map:mapV3,expectedRecordVersion:ver2});
 assert.equal(saveV3.ok,true,saveV3.error);
 assert.equal(saveV3.value.detail[2].url,'https://p3-aio.ecombdimg.com/ecom-shop-material/cas_v3_3.png');
});

test('修复 1+2 真实浏览器 E2E：逐槽回读不一致拦截、changed 0 命中/部分失配单列拦截、清空保留空选、切店/切模式/新开复位自动覆盖开关',async()=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block'});
  const page=await context.newPage();
  await page.route('**/*',route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/'){
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="host"></div>'});
   }
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.abort();
   }
   return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
  });
  await page.goto('https://fixture.invalid/');

  const report=await page.evaluate(async()=>{
   const {products,plan}=await import('/workbench/detail-map-model.js');
   const {buildFrozenLinkPlan,computeRecordVersion,replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">';
   host.dataset.workbenchTheme='light';
   await new Promise(resolve=>{const link=root.querySelector('link');if(link.sheet)resolve();else link.onload=resolve;});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mkMapped=(idx,doudianId)=>{
    const wbId='wb-'+idx;
    const editorUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+doudianId;
    const rows=[
     {id:`${wbId}-c1`,productId:wbId,shopId:shop.id,product:`主机${idx}`,skuId:`33996296274${idx}01`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]},
     {id:`${wbId}-c2`,productId:wbId,shopId:shop.id,product:`主机${idx}`,skuId:`33996296274${idx}02`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置2',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]}
    ];
    const p=products(rows,shop)[0];
    const rawDetail=Array.from({length:6},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/r12_${idx}_${i+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',version:`v-${idx}`,shopId:shop.id,shop:shop.name,
     workbenchProductId:wbId,productId:doudianId,doudianProductId:doudianId,spu:doudianId,
     start:3,counts:[2,0],skippedConfigIds:[],bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,3,[2,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    return {p,rows,rec};
   };
   const m1=mkMapped(1,'3797540741002168101');
   const m2=mkMapped(2,'3797540741002168102');
   const allRows=[...m1.rows,...m2.rows];

   // 1. changed 范围：wb-1 部分配置已删/移链（['wb-1-c1', 'wb-1-gone']），wb-2 命中 0 个（[]）→ 均显式拦截不扩大全链
   const ctrlScope=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    renderReplaceAssets:async()=>new Map(),
    invoke:async req=>req.action==='replace-read-intents'?{intents:[]}:{},
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });
   await ctrlScope.openDialog({
    productsList:[m1.p,m2.p],
    selectedProductIds:['wb-1','wb-2'],
    fullConfigs:allRows,
    batchOptions:{
     exportScope:'changed',
     changedConfigIds:['wb-1-c1','wb-1-gone'],
     changedConfigIdsByProduct:{'wb-1':['wb-1-c1','wb-1-gone'],'wb-2':[]},
     imageKind:'both',skuMode:'saved',autoGenerated:true
    }
   });
   const changedLinksSnapshot=ctrlScope.getCurrentJob().links.map(l=>({
    id:l.workbenchProductId,
    status:l.status,
    requestedConfigIds:l.requestedConfigIds,
    targets:l.targets.map(t=>t.configId),
    blockers:l.blockers
   }));
   root.querySelector('#dd-replace-dialog').close();

   // 2. 清空本链重建保留显式空选 + 切店 closeForShopChange 复位自动覆盖开关
   await ctrlScope.openDialog({productsList:[m1.p,m2.p],selectedProductIds:['wb-1'],fullConfigs:allRows});
   const dlgScope=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   const pickerDetails=dlgScope.querySelector('.dd-replace-picker-details');
   pickerDetails.open=true;
   const clearCfgBtn=[...pickerDetails.querySelectorAll('button')].find(b=>b.textContent==='清空');
   clearCfgBtn.click();
   const targetsAfterClear=ctrlScope.getCurrentJob().links[0].targets.length;
   // 取消勾选 SKU 图触发 rebuild() → 显式空选 targets=[] 必须被保留，不得恢复全选
   const wantSkuCb=dlgScope.querySelector('#ddr-want-sku');
   wantSkuCb.checked=false;
   wantSkuCb.dispatchEvent(new Event('change'));
   const targetsAfterRebuild=ctrlScope.getCurrentJob().links[0].targets.length;
   // 取消勾选自动覆盖后触发切店 closeForShopChange()，必须恢复默认开启 true
   const autoCb=dlgScope.querySelector('#ddr-auto-refresh-drift');
   autoCb.checked=false;
   autoCb.dispatchEvent(new Event('change'));
   ctrlScope.closeForShopChange();
   const autoAfterShopChange=dlgScope.querySelector('#ddr-auto-refresh-drift').checked;

   // 3. 逐槽回读不一致拦截（performInPlaceRefresh 与 applyReconcileOutcome）+ expectedRecordVersion 透传
   const receivedExpectedVersions=[];
   let clearIntentCallsOnMismatch=0;
   let saveMode='mismatch_refresh';
   const rec1=structuredClone(m1.rec);
   const pendingAfter=new Map();
   const ctrlMismatch=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>m1.rows,readDirtyDraftIds:()=>[],
    readSavedRecord:async()=>structuredClone(rec1),
    saveDetailMapRecord:async(link,nextRecord,opts)=>{
     receivedExpectedVersions.push({mode:saveMode,expectedRecordVersion:opts?.expectedRecordVersion||''});
     // 刻意返回等长但第 3 张 URL 不同的脏数据，检验逐槽回读必拦
     const corrupted=structuredClone(nextRecord);
     corrupted.detail[2]={...corrupted.detail[2],url:'https://p3-aio.ecombdimg.com/ecom-shop-material/corrupted_slot_3.png'};
     return corrupted;
    },
    readLiveSnapshot:async link=>{
     const rebuilt=buildFrozenLinkPlan({
      product:m1.p,fullConfigs:m1.rows,savedRecord:rec1,
      candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='f'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging')return {ok:true};
     if(req.action==='replace-clear-intent'){clearIntentCallsOnMismatch++;return {ok:true};}
     if(req.action==='replace-takeover'){
      if(saveMode==='mismatch_refresh'){
       const liveItems=rec1.detail.map((d,i)=>{
        const u=i===2?'https://p6-aio.ecombdimg.com/ecom-shop-material/manual_single_3.png':d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['第 3 张不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/r12_commit_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      pendingAfter.set('wb-1',posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec1.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec1.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,
       skuReplaced:req.skuOps.map((op,i)=>({skuId:op.skuId,specValueId:'val_'+(i+1),oldImgKey:'https://ecombdimg.com/ecom-shop-material/o.png',newImgKey:`https://ecombdimg.com/ecom-shop-material/r12_sku_new_${i+1}.png`})),
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:m1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const posMap=pendingAfter.get('wb-1')||new Map();
      const items=rec1.detail.map((d,i)=>{
       const u=posMap.get(i+1)||d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=m1.rows.map((r,i)=>({
       id:'val_'+(i+1),name:r.name,hasImg:true,
       imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/r12_sku_new_${i+1}.png`,
       imgKey:`https://ecombdimg.com/ecom-shop-material/r12_sku_new_${i+1}.png`,
       referencedSkuIds:[r.skuId],referencedSkuCount:1
      }));
      const skus=m1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
      return {
       ready:true,stage:'post-submit',routeId:rec1.doudianProductId,originProductId:rec1.doudianProductId,
       shop:shop.name,spu:rec1.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });

   await ctrlMismatch.openDialog({productsList:[{...m1.p,record:structuredClone(rec1)}],selectedProductIds:['wb-1'],fullConfigs:m1.rows});
   const dlgM=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   dlgM.querySelector('#ddr-auto-refresh-drift').checked=false;
   dlgM.querySelector('#ddr-auto-refresh-drift').dispatchEvent(new Event('change'));
   dlgM.querySelector('#ddr-run').click();
   while(ctrlMismatch.getCurrentJob().links[0].status!=='blocked'){await new Promise(r=>setTimeout(r,20));}
   await new Promise(r=>setTimeout(r,20));
   const syncBtn=[...dlgM.querySelectorAll('.dd-replace-row-actions button')].find(b=>b.textContent==='同步当前图并继续');
   syncBtn.click();
   await new Promise(r=>setTimeout(r,60));
   const afterRefreshMismatch={
    status:ctrlMismatch.getCurrentJob().links[0].status,
    blocker:ctrlMismatch.getCurrentJob().links[0].blockers?.[0]||''
   };
   dlgM.close();

   // 再测 applyReconcileOutcome 逐槽回读不一致 → 必须转 reconcile_only 且不清理防重记录
   saveMode='mismatch_commit';
   await ctrlMismatch.openDialog({productsList:[{...m1.p,record:structuredClone(rec1)}],selectedProductIds:['wb-1'],fullConfigs:m1.rows});
   const dlgM2=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   dlgM2.querySelector('#ddr-run').click();
   while(ctrlMismatch.getCurrentJob().links[0].status!=='reconcile_only'){await new Promise(r=>setTimeout(r,20));}
   await new Promise(r=>setTimeout(r,30));
   const afterCommitMismatch={
    status:ctrlMismatch.getCurrentJob().links[0].status,
    blocker:ctrlMismatch.getCurrentJob().links[0].blockers?.[0]||'',
    clearIntentCallsOnMismatch
   };
   dlgM2.close();

   return {
    changedLinksSnapshot,
    targetsAfterClear,targetsAfterRebuild,autoAfterShopChange,
    expectedVerRef:computeRecordVersion(rec1),
    receivedExpectedVersions,
    afterRefreshMismatch,
    afterCommitMismatch
   };
  });

  assert.equal(report.changedLinksSnapshot[0].id,'wb-1');
  assert.equal(report.changedLinksSnapshot[0].status,'blocked');
  assert.deepEqual(report.changedLinksSnapshot[0].requestedConfigIds,['wb-1-c1'],'部分失配时仅保留有效变动配置，绝不扩大全链');
  assert.deepEqual(report.changedLinksSnapshot[0].targets,[]);
  assert.ok(report.changedLinksSnapshot[0].blockers.some(b=>b.includes('wb-1-gone')),'缺失配置 ID 必须单列写入 blockedReasons');
  assert.equal(report.changedLinksSnapshot[1].id,'wb-2');
  assert.equal(report.changedLinksSnapshot[1].status,'blocked','0 命中变动配置严禁静默扩大为全链');
  assert.deepEqual(report.changedLinksSnapshot[1].requestedConfigIds,[]);
  assert.deepEqual(report.changedLinksSnapshot[1].targets,[]);
  assert.equal(report.targetsAfterClear,0);
  assert.equal(report.targetsAfterRebuild,0,'点击清空后重建队列必须保留显式空选状态');
  assert.equal(report.autoAfterShopChange,true,'切店关闭时自动覆盖开关必须恢复默认开启状态');
  assert.deepEqual(report.receivedExpectedVersions,[
   {mode:'mismatch_refresh',expectedRecordVersion:report.expectedVerRef},
   {mode:'mismatch_commit',expectedRecordVersion:report.expectedVerRef}
  ],'原地刷新与核验回写均须透传 expectedRecordVersion');
  assert.equal(report.afterRefreshMismatch.status,'blocked');
  assert.match(report.afterRefreshMismatch.blocker,/逐张核验不一致/);
  assert.equal(report.afterCommitMismatch.status,'reconcile_only','核验回写逐张核验不一致必须转 reconcile_only 绝不标绿');
  assert.match(report.afterCommitMismatch.blocker,/逐张核验不一致/);
  assert.equal(report.afterCommitMismatch.clearIntentCallsOnMismatch,0,'回写校验失败时绝不得清理防重记录');
 }finally{
  await browser.close();
 }
});

test('修复 4+5 & 体验优化真实浏览器 E2E：读防重失败锁死暂停、先落盘终态再带 clearOlderThan 清理、清理失败可见告警、审核中/待确认提示与 partial 导出回执',async()=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block'});
  const page=await context.newPage();
  await page.route('**/*',route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/'){
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="host"></div>'});
   }
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.abort();
   }
   return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
  });
  await page.goto('https://fixture.invalid/');

  const report=await page.evaluate(async()=>{
   const {products,plan}=await import('/workbench/detail-map-model.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">';
   host.dataset.workbenchTheme='light';
   await new Promise(resolve=>{const link=root.querySelector('link');if(link.sheet)resolve();else link.onload=resolve;});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mkMapped=(idx,doudianId)=>{
    const wbId='wb-'+idx;
    const editorUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+doudianId;
    const rows=[
     {id:`${wbId}-c1`,productId:wbId,shopId:shop.id,product:`主机${idx}`,skuId:`33996296275${idx}01`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'padded',hiddenModules:[]}
    ];
    const p=products(rows,shop)[0];
    const rawDetail=Array.from({length:5},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/r45_${idx}_${i+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',version:`v-${idx}`,shopId:shop.id,shop:shop.name,
     workbenchProductId:wbId,productId:doudianId,doudianProductId:doudianId,spu:doudianId,
     start:3,counts:[1,0],skippedConfigIds:[],bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,3,[1,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    return {p,rows,rec};
   };
   const m1=mkMapped(1,'3797540741002169101');
   const m2=mkMapped(2,'3797540741002169102');
   const allRows=[...m1.rows,...m2.rows];

   // 场景 1：崩溃断连且 replace-read-intents 报错 → 锁死 unknown_outcome 并暂停队列（不落 failed，不跑 wb-2）
   let wb2TakeoverCalled=false;
   const crashToasts=[];
   const ctrlCrash=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(link.workbenchProductId==='wb-1'?m1.rec:m2.rec),
    saveDetailMapRecord:async(link,nextRecord)=>structuredClone(nextRecord),
    readLiveSnapshot:async link=>{
     const item=link.workbenchProductId==='wb-1'?m1:m2;
     const rebuilt=buildFrozenLinkPlan({product:item.p,fullConfigs:allRows,savedRecord:item.rec,candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},wantDetail:link.wantDetail,wantSku:link.wantSku});
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='a'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents'){
      if(!ctrlCrash.getCurrentJob())return {intents:[]};
      throw Error('磁盘读取权限拒绝');
     }
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging')return {ok:true};
     if(req.action==='replace-takeover'){
      if(req.workbenchProductId==='wb-2')wb2TakeoverCalled=true;
      throw Error('窗口进程意外断开');
     }
     return {};
    },
    toast:msg=>crashToasts.push(String(msg||'')),
    storeFactory:()=>createMemoryReplaceStore()
   });
   await ctrlCrash.openDialog({productsList:[m1.p,m2.p],selectedProductIds:['wb-1','wb-2'],fullConfigs:allRows});
   const dlgCrash=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);
   dlgCrash.querySelector('#ddr-run').click();
   while(ctrlCrash.getCurrentJob().links[0].status!=='unknown_outcome'){await new Promise(r=>setTimeout(r,20));}
   await new Promise(r=>setTimeout(r,40));
   const crashResult={
    statuses:ctrlCrash.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]),
    paused:ctrlCrash.getCurrentJob().paused,
    blocker:ctrlCrash.getCurrentJob().links[0].blockers?.[0]||'',
    unknownWarnText:dlgCrash.querySelector('.dd-replace-warn-note')?.textContent||'',
    wb2TakeoverCalled
   };
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const warnContrasts={};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    warnContrasts[theme]=contrastOf(dlgCrash.querySelector('.dd-replace-warn-note'));
   }
   host.dataset.workbenchTheme='light';
   dlgCrash.close();

   // 场景 2：先 saveJob 落盘终态再带 clearOlderThan 清理 + 清理失败展示可见警告 + 审核中卡片提示 + partial 导出不误记成功
   const eventLog=[];
   const clearCalls=[];
   const warnToasts=[];
   let shouldFailClear=true;
   let reconPhase='under_review';
   const baseStore=createMemoryReplaceStore();
   const trackedStore={
    ...baseStore,
    saveJob:async job=>{
     eventLog.push({op:'saveJob',statuses:job.links.map(l=>l.status)});
     return baseStore.saveJob(job);
    }
   };
   const rec1=structuredClone(m1.rec);
   const pendingAfter=new Map();
   const ctrlOrder=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async()=>structuredClone(rec1),
    saveDetailMapRecord:async(link,nextRecord)=>structuredClone(nextRecord),
    readLiveSnapshot:async link=>{
     const rebuilt=buildFrozenLinkPlan({product:m1.p,fullConfigs:m1.rows,savedRecord:rec1,candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:true,configIds:[]},wantDetail:link.wantDetail,wantSku:link.wantSku});
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='b'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    exportManualImages:async({items})=>({
     exportedLinks:0,
     exportedConfigs:0,
     cancelled:false,
     completedLinkIds:[],
     exportedLinkIds:[],
     partialLinkIds:items.map(it=>({workbenchProductId:it.workbenchProductId,succeededFiles:1,failedFiles:1}))
    }),
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging')return {ok:true};
     if(req.action==='replace-clear-intent'){
      eventLog.push({op:'clearIntent',clearOlderThan:req.clearOlderThan||'',jobId:req.jobId||''});
      clearCalls.push(structuredClone(req));
      if(shouldFailClear)throw Error('磁盘占用无法删除');
      return {cleared:true,count:1};
     }
     if(req.action==='replace-takeover'){
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/r45_new_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      pendingAfter.set('wb-1',posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec1.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec1.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,
       skuReplaced:req.skuOps.map((op,i)=>({skuId:op.skuId,specValueId:'val_'+(i+1),oldImgKey:'https://ecombdimg.com/ecom-shop-material/o.png',newImgKey:`https://ecombdimg.com/ecom-shop-material/r45_sku_new_${i+1}.png`})),
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:m1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const posMap=pendingAfter.get('wb-1')||new Map();
      const items=rec1.detail.map((d,i)=>{
       const u=posMap.get(i+1)||d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=m1.rows.map((r,i)=>({
       id:'val_'+(i+1),name:r.name,hasImg:true,
       imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/r45_sku_new_${i+1}.png`,
       imgKey:`https://ecombdimg.com/ecom-shop-material/r45_sku_new_${i+1}.png`,
       referencedSkuIds:[r.skuId],referencedSkuCount:1
      }));
      const skus=m1.rows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
      return {
       ready:true,stage:'post-submit',routeId:rec1.doudianProductId,originProductId:rec1.doudianProductId,
       shop:shop.name,spu:rec1.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:reconPhase,formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:msg=>warnToasts.push(String(msg||'')),
    storeFactory:()=>trackedStore
   });
   const unmappedP={...m2.p,record:null};
   await ctrlOrder.openDialog({productsList:[m1.p,unmappedP],selectedProductIds:['wb-1','wb-2'],fullConfigs:allRows});
   const dlgOrd=[...root.querySelectorAll('#dd-replace-dialog')].at(-1);

   // 先测未定位项（wb-2）导图返回 partial → 绝不误记为已导出成功，显示部分失败醒目警告与 toast
   const expBtn=dlgOrd.querySelector('#ddr-export-manual-all');
   expBtn.click();
   await new Promise(r=>setTimeout(r,30));
   const partialLink=ctrlOrder.getCurrentJob().links.find(l=>l.workbenchProductId==='wb-2');
   const partialExportCheck={
    manualExportedCount:partialLink.manualExportedCount,
    manualExportPartial:partialLink.manualExportPartial,
    rowBlockerText:[...dlgOrd.querySelectorAll('.dd-replace-row')][1].textContent,
    hasSuccessNote:Boolean([...dlgOrd.querySelectorAll('.dd-replace-row')][1].querySelector('.dd-replace-exported-note')),
    toast:warnToasts.at(-1)||''
   };

   // 跑 wb-1：首次核验返回 under_review → 展示审核中温和提示条
   dlgOrd.querySelector('#ddr-run').click();
   while(ctrlOrder.getCurrentJob().links[0].status!=='under_review'){await new Promise(r=>setTimeout(r,20));}
   await new Promise(r=>setTimeout(r,20));
   const underReviewHint=dlgOrd.querySelector('.dd-replace-warn-note')?.textContent||'';

   // 切审核通过再点「核验发布状态（不重传）」→ 先 saveJob(committed)，再带 clearOlderThan 调 replace-clear-intent，清理失败展示可见告警
   eventLog.length=0;
   reconPhase='normal';
   const reconBtn=[...dlgOrd.querySelectorAll('.dd-replace-row-actions button')].find(b=>b.textContent==='核验发布状态（不重传）');
   reconBtn.click();
   while(ctrlOrder.getCurrentJob().links[0].status!=='committed'||!ctrlOrder.getCurrentJob().links[0].clearIntentWarning){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,20));
   const clearFailureCheck={
    status:ctrlOrder.getCurrentJob().links[0].status,
    eventLog:[...eventLog],
    clearCall:clearCalls[0]||null,
    clearWarnText:dlgOrd.querySelector('.dd-replace-warn-note')?.textContent||'',
    toast:warnToasts.at(-1)||''
   };
   dlgOrd.close();

   return {crashResult,warnContrasts,partialExportCheck,underReviewHint,clearFailureCheck};
  });

  assert.deepEqual(report.crashResult.statuses,[['wb-1','unknown_outcome'],['wb-2','queued']],'读防重失败必须锁死为 unknown_outcome 且队列立即暂停');
  assert.equal(report.crashResult.paused,true);
  assert.equal(report.crashResult.wb2TakeoverCalled,false,'队列暂停后不得继续执行下一条');
  assert.match(report.crashResult.blocker,/连接异常且读取防重记录失败，已锁定保护并暂停队列/);
  assert.match(report.crashResult.unknownWarnText,/尚未确认本次是否已在抖店发布，系统不会重复上传/);
  assert.ok(report.warnContrasts.light>=4.5&&report.warnContrasts.dark>=4.5,'浅深色告警条对比度须 >= 4.5');

  assert.equal(report.partialExportCheck.manualExportedCount,0,'部分导出失败绝不得误记全部成功');
  assert.deepEqual(report.partialExportCheck.manualExportPartial,{succeededFiles:1,failedFiles:1});
  assert.equal(report.partialExportCheck.hasSuccessNote,false);
  assert.match(report.partialExportCheck.rowBlockerText,/部分图片导出失败（成功 1 张，失败 1 张），请重新导出或检查失败项/);
  assert.match(report.partialExportCheck.toast,/部分图片导出失败（成功 1 张，失败 1 张）/);

  assert.match(report.underReviewHint,/抖店正在审核本次发布，暂不更新本地定位；审核通过后再点「核验发布状态（不重传）」/);
  assert.equal(report.clearFailureCheck.status,'committed');
  const firstCommitSaveIdx=report.clearFailureCheck.eventLog.findIndex(e=>e.op==='saveJob'&&e.statuses[0]==='committed');
  const clearIdx=report.clearFailureCheck.eventLog.findIndex(e=>e.op==='clearIntent');
  assert.ok(firstCommitSaveIdx>=0&&clearIdx>firstCommitSaveIdx,'必须先 saveJob 持久化终态，再调用 replace-clear-intent');
  assert.ok(typeof report.clearFailureCheck.clearCall?.clearOlderThan==='string'&&report.clearFailureCheck.clearCall.clearOlderThan.length>10,'replace-clear-intent 须携带合法 clearOlderThan 时间边界');
  assert.match(report.clearFailureCheck.clearWarnText,/状态已确认，但清理本地防重记录失败，不会重复上传，可稍后重试或重开核验/);
  assert.match(report.clearFailureCheck.toast,/清理本地防重记录失败/);
 }finally{
  await browser.close();
 }
});

test('异常情况分类纯函数（EXCEPTION_CATEGORIES / classifyLinkException / summarizeLinkExceptions / collectManualExportTargets categoryCode）全覆盖',()=>{
 // 1. 固定 6 大业务分类及顺序校验
 assert.deepEqual(
  EXCEPTION_CATEGORIES.map(c=>[c.code,c.label,c.tone]),
  [
   ['unmapped','未定位','warn'],
   ['position_changed','定位/图序已变','warn'],
   ['manual_only','需人工换图','warn'],
   ['data_invalid','工作台数据待处理','warn'],
   ['session_or_page','登录/页面异常','danger'],
   ['publish_pending','审核/待确认','info']
  ]
 );
 for(const cat of EXCEPTION_CATEGORIES){
  assert.ok(cat.actionHint&&cat.actionHint.length>8,`分类 ${cat.code} 须提供明确处理建议`);
 }

 const {rows,p,savedRecord}=makeProductAndRecord({withGap:true,withSkip:true});
 const basePlan=buildFrozenLinkPlan({
  product:p,fullConfigs:rows,savedRecord,
  candidate:{shopId:shop.id,workbenchProductId:'wb-1',allConfigs:false,configIds:['c1','c_up'],skuMode:'dedicated'},
  wantDetail:true,wantSku:true
 });
 const mkLink=(over)=>({...createReplaceJob({shopId:shop.id,shop:shop.name,plans:[basePlan]}).links[0],...over});

 // 2. 非异常状态均返回 null
 for(const st of [LINK_STATES.queued,LINK_STATES.preflight,LINK_STATES.replacing,LINK_STATES.readyForTakeover,LINK_STATES.submittedPendingVerify]){
  assert.equal(classifyLinkException(mkLink({status:st})),null,`非异常态 ${st} 必须返回 null`);
 }
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.committed,requestedConfigIds:['c1']})),null,'无变动跳过配置的纯 committed 必须返回 null');
 assert.equal(classifyLinkException(null),null);

 // 3. committed 但本次 requestedConfigIds 命中 skippedItems → manual_only
 const committedSkipped=mkLink({status:LINK_STATES.committed,requestedConfigIds:['c1','c_up']});
 assert.equal(classifyLinkException(committedSkipped)?.code,'manual_only');

 // 4. 全 6 大分类 + 优先级 + 边界判定
 // 4a. unmapped
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,doudianProductId:'',blockers:['尚未完成详情图定位，请导出图片后人工替换']})).code,'unmapped');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,doudianProductId:doudianId,blockers:['当前定位记录为模拟数据，禁止用于正式链接换图']})).code,'unmapped');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,doudianProductId:'',blockers:[]})).code,'unmapped');
 // blocked + 无 doudianProductId 但属于工作台草稿/无配置/未勾选类前置阻断 → 归 data_invalid 而非 unmapped
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,doudianProductId:'',blockers:['该链接仍处于草稿状态，禁止自动换图']})).code,'data_invalid');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,doudianProductId:'',blockers:['工作台未找到该链接的已保存配置']})).code,'data_invalid');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,doudianProductId:'',blockers:['未勾选任何换图类型（配置图或 SKU 图）']})).code,'data_invalid');

 // 4b. position_changed
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,inPlaceRefreshCandidate:{drift:{canInPlaceRefresh:true}},blockers:['检测到配置图有手动修改（第 3 张（配置 1））']})).code,'position_changed');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['详情图总数已变更（原 8 张，现 9 张），请去「详情图定位」重新定位']})).code,'position_changed');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['非配置图位置已变更（第 1 张（头图））']})).code,'position_changed');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['检测到配置图跨位置调序或复用旧图（第 3 张）']})).code,'position_changed');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['目标链缺少工作台预期 SKU：3399629627264501，可能已翻新']})).code,'position_changed');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['上市时间 SPU 不符或缺失']})).code,'position_changed');

 // 4c. manual_only
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.partialKinds,detailDone:true,skuDone:false,blockers:['部分图种未完成']})).code,'manual_only');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['多规格共用图跳过：规格「配置:默认」被 2 个 SKU 共用']})).code,'manual_only');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['当前处于高级装修画布视图，首期仅支持普通视图']})).code,'manual_only');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['规格「配置1」已被活动锁定，暂无法替换规格图']})).code,'manual_only');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['抖店详情图已满 50/50 张，请先删除 1 张多余图片后再试']})).code,'manual_only');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['本次改动未涉及可参与换图的配置（或均属于已跳过项）']})).code,'manual_only');

 // 4d. data_invalid
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['该链接存在未保存本机草稿，请先保存后再创建换图任务']})).code,'data_invalid');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['配置「配置1」缺少有效数字 SKUID，无法安全定位规格图']})).code,'data_invalid');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['配置「配置1」配置图不合格：图片体积超限']})).code,'data_invalid');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['[before-render] 工作台配置版本、加购方案、顺序、模板或定位记录已变化，请重新生成换图任务']})).code,'data_invalid');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['本次仅替换变动配置，但该链接未匹配到任何已保存变动配置']})).code,'data_invalid');

 // 4e. session_or_page（含页面未保存草稿不被工作台草稿误捕，以及 failed 兜底）
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.failed,blockers:['抖店未登录或需要安全验证，请登录后重试']})).code,'session_or_page');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['店铺不符：工作台为「英特尔」，抖店页面为「技嘉」']})).code,'session_or_page');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['编辑页存在未保存草稿改动，禁止叠加自动换图']})).code,'session_or_page');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['页面数据尚未稳定，已跳过保护，请稍后重试']})).code,'session_or_page');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.failed,blockers:['上传图片超时']})).code,'session_or_page');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.failed,blockers:['未归类执行失败']})).code,'session_or_page');

 // 4f. publish_pending
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.unknownOutcome,blockers:['线上仍为旧图']})).code,'publish_pending');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.underReview,blockers:[]})).code,'publish_pending');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.rejected,blockers:['平台已驳回']})).code,'publish_pending');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.reconcileOnly,blockers:['本地定位版本已变化']})).code,'publish_pending');
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['当前商品审核状态为 auditing，禁止叠加自动换图']})).code,'publish_pending');

 // 4g. 未知 blocked 兜底 manual_only
 assert.equal(classifyLinkException(mkLink({status:LINK_STATES.blocked,blockers:['平台特殊限制']})).code,'manual_only');

 // 5. summarizeLinkExceptions & collectManualExportTargets(..., { categoryCode })
 const mixedJob={
  links:[
   mkLink({workbenchProductId:'ok-1',status:LINK_STATES.committed,requestedConfigIds:['c1']}),
   mkLink({workbenchProductId:'ex-unmapped',status:LINK_STATES.blocked,doudianProductId:'',requestedConfigIds:['c1'],targets:[],blockers:['尚未完成详情图定位，请导出图片后人工替换']}),
   mkLink({workbenchProductId:'ex-pos',status:LINK_STATES.blocked,requestedConfigIds:['c1'],blockers:['非配置图位置已变更（第 1 张（头图））']}),
   mkLink({workbenchProductId:'ex-manual-skip',status:LINK_STATES.committed,requestedConfigIds:['c1','c_up']}),
   mkLink({workbenchProductId:'ex-manual-shared',status:LINK_STATES.blocked,requestedConfigIds:['c1'],blockers:['多规格共用图跳过']}),
   mkLink({workbenchProductId:'ex-data',status:LINK_STATES.blocked,requestedConfigIds:['c1'],blockers:['配置「配置1」缺少有效数字 SKUID']}),
   mkLink({workbenchProductId:'ex-session',status:LINK_STATES.failed,requestedConfigIds:['c1'],blockers:['上传图片超时']}),
   mkLink({workbenchProductId:'ex-review',status:LINK_STATES.underReview,requestedConfigIds:['c1'],blockers:[]}),
   mkLink({workbenchProductId:'ex-rejected',status:LINK_STATES.rejected,requestedConfigIds:['c1'],blockers:['审核驳回']})
  ]
 };
 const sum=summarizeLinkExceptions(mixedJob);
 assert.equal(sum.totalExceptions,8);
 assert.equal(sum.byLinkIndex.has(0),false);
 assert.deepEqual(sum.categories.map(c=>[c.code,c.count,c.linkIndices]),[
  ['unmapped',1,[1]],
  ['position_changed',1,[2]],
  ['manual_only',2,[3,4]],
  ['data_invalid',1,[5]],
  ['session_or_page',1,[6]],
  ['publish_pending',2,[7,8]]
 ]);

 // 按分类精确导图校验
 assert.deepEqual(collectManualExportTargets(mixedJob,{categoryCode:'unmapped'}).items.map(i=>i.workbenchProductId),['ex-unmapped']);
 assert.deepEqual(collectManualExportTargets(mixedJob,{categoryCode:'position_changed'}).items.map(i=>i.workbenchProductId),['ex-pos']);
 assert.deepEqual(collectManualExportTargets(mixedJob,{categoryCode:'manual_only'}).items.map(i=>[i.workbenchProductId,i.configIds,i.onlySkippedConfigs]),[
  ['ex-manual-skip',['c_up'],true],
  ['ex-manual-shared',['c1'],false]
 ]);
 assert.deepEqual(collectManualExportTargets(mixedJob,{categoryCode:'data_invalid'}).items.map(i=>i.workbenchProductId),['ex-data']);
 assert.deepEqual(collectManualExportTargets(mixedJob,{categoryCode:'session_or_page'}).items.map(i=>i.workbenchProductId),['ex-session']);
 // publish_pending 中仅 rejected 导出，under_review 不导出
 assert.deepEqual(collectManualExportTargets(mixedJob,{categoryCode:'publish_pending'}).items.map(i=>i.workbenchProductId),['ex-rejected']);
 // 不传 categoryCode 保持全量导出 100% 兼容（含 7 条可导异常，排除 ok-1 与 under_review）
 assert.equal(collectManualExportTargets(mixedJob).totalLinks,7);
});

test('真实浏览器 E2E：异常情况分类筛选栏、卡片分类徽章、处理建议、按本类导出图片、修复自动回退与浅深色对比度/无横向溢出',async()=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 try{
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1280,height:860}});
  const page=await context.newPage();
  await page.route('**/*',route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/'){
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="host"></div>'});
   }
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.abort();
   }
   return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
  });
  await page.goto('https://fixture.invalid/');

  const report=await page.evaluate(async()=>{
   const {products,plan}=await import('/workbench/detail-map-model.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">';
   host.dataset.workbenchTheme='light';
   await new Promise(resolve=>{const link=root.querySelector('link');if(link.sheet)resolve();else link.onload=resolve;});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const mkMapped=(key,label,doudianId)=>{
    const editorUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+doudianId;
    const rows=[
     {id:`${key}-c1`,productId:key,shopId:shop.id,product:label,skuId:`3399629628${doudianId.slice(-4)}01`,spu:doudianId,productUrl:editorUrl,version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'dedicated',hiddenModules:[]}
    ];
    const p=products(rows,shop)[0];
    const rawDetail=Array.from({length:5},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/cat_${key}_${i+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',version:`v-${key}`,shopId:shop.id,shop:shop.name,
     workbenchProductId:key,productId:doudianId,doudianProductId:doudianId,spu:doudianId,
     start:3,counts:[1,0],skippedConfigIds:[],bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,3,[1,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    return {p,rows,rec};
   };

   const mOk=mkMapped('wb-ok','正常商品','3797540741002190001');
   const mDrift=mkMapped('wb-drift','单改图序商品','3797540741002190002');
   const mManual=mkMapped('wb-manual','共用规格商品','3797540741002190003');
   const mSession=mkMapped('wb-session','超时失败商品','3797540741002190004');
   const mReview=mkMapped('wb-review','审核中商品','3797540741002190005');
   const unmappedRows=[
    {id:'wb-unmapped-c1',productId:'wb-unmapped',shopId:shop.id,product:'未定位商品',skuId:'',spu:'',productUrl:'',version:'一版',name:'配置1',nasVersion:'1',skuExportMode:'dedicated',hiddenModules:[]}
   ];
   const mUnmapped=products(unmappedRows,shop)[0];
   mUnmapped.record=null;

   const allProducts=[mOk.p,mDrift.p,mManual.p,mSession.p,mReview.p,mUnmapped];
   const allRows=[...mOk.rows,...mDrift.rows,...mManual.rows,...mSession.rows,...mReview.rows,...unmappedRows];
   const records=new Map([
    ['wb-ok',structuredClone(mOk.rec)],
    ['wb-drift',structuredClone(mDrift.rec)],
    ['wb-manual',structuredClone(mManual.rec)],
    ['wb-session',structuredClone(mSession.rec)],
    ['wb-review',structuredClone(mReview.rec)]
   ]);
   const rowsByPid=new Map([
    ['wb-ok',mOk.rows],
    ['wb-drift',mDrift.rows],
    ['wb-manual',mManual.rows],
    ['wb-session',mSession.rows],
    ['wb-review',mReview.rows]
   ]);
   const manualExportCalls=[];
   const pendingAfter=new Map();
   let driftSynced=false;

   const ctrl=createReplaceTaskController({
    shop:()=>shop,
    mountRoot:root,
    readFullConfigs:()=>allRows,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async link=>structuredClone(records.get(link.workbenchProductId)||null),
    saveDetailMapRecord:async(link,nextRecord)=>{
     records.set(link.workbenchProductId,structuredClone(nextRecord));
     if(link.workbenchProductId==='wb-drift')driftSynced=true;
     return structuredClone(nextRecord);
    },
    readLiveSnapshot:async link=>{
     const prod=allProducts.find(x=>x.workbenchProductId===link.workbenchProductId);
     const rebuilt=buildFrozenLinkPlan({
      product:prod,fullConfigs:allRows,savedRecord:records.get(link.workbenchProductId)||null,
      candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='c'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:790,height:1000,bytes:50000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:800,height:800,bytes:40000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    exportManualImages:async({shopId,items})=>{
     manualExportCalls.push({shopId,items:structuredClone(items)});
     return {
      exportedLinks:items.length,
      exportedConfigs:items.reduce((s,x)=>s+x.configIds.length,0),
      completedLinkIds:items.map(x=>x.workbenchProductId),
      cancelled:false
     };
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      const rec=records.get(req.workbenchProductId);
      if(req.workbenchProductId==='wb-drift'&&!driftSynced){
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===2?'https://p6-aio.ecombdimg.com/ecom-shop-material/cat_drift_manual_3.png':d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['第 3 张与本地定位不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      if(req.workbenchProductId==='wb-manual'){
       return {status:'blocked',stage:'preflight',blockers:['多规格共用图跳过：规格「配置:默认」被 2 个 SKU 共用']};
      }
      if(req.workbenchProductId==='wb-session'){
       return {status:'failed',exposedToUser:false,error:'上传图片超时'};
      }
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/cat_new_${req.workbenchProductId}_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      const pidRows=rowsByPid.get(req.workbenchProductId)||[];
      const skuReplaced=req.skuOps.map((op,i)=>({
       skuId:op.skuId,specValueId:'val_'+(i+1),
       oldImgKey:`https://ecombdimg.com/ecom-shop-material/cat_old_${req.workbenchProductId}_${i+1}.png`,
       newImgKey:`https://ecombdimg.com/ecom-shop-material/cat_sku_new_${req.workbenchProductId}_${i+1}.png`
      }));
      pendingAfter.set(req.workbenchProductId,posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,skuReplaced,
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:pidRows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const rec=records.get(req.workbenchProductId);
      const pidRows=rowsByPid.get(req.workbenchProductId)||[];
      const posMap=pendingAfter.get(req.workbenchProductId)||new Map();
      const items=rec.detail.map((d,i)=>{
       const u=posMap.get(i+1)||d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=pidRows.map((r,i)=>({
       id:'val_'+(i+1),name:r.name,hasImg:true,
       imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/cat_sku_new_${req.workbenchProductId}_${i+1}.png`,
       imgKey:`https://ecombdimg.com/ecom-shop-material/cat_sku_new_${req.workbenchProductId}_${i+1}.png`,
       referencedSkuIds:[r.skuId],referencedSkuCount:1
      }));
      const skus=pidRows.map((r,i)=>({skuId:r.skuId,specDetailIds:['val_'+(i+1)]}));
      return {
       ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
       shop:shop.name,spu:rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:44,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:req.workbenchProductId==='wb-review'?'under_review':'normal',
       formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:()=>{},
    storeFactory:()=>createMemoryReplaceStore()
   });

   await ctrl.openDialog({
    productsList:allProducts,
    selectedProductIds:['wb-ok','wb-drift','wb-manual','wb-session','wb-review','wb-unmapped'],
    fullConfigs:allRows
   });
   const dlg=root.getElementById('dd-replace-dialog');
   const readPills=()=>[...dlg.querySelectorAll('#ddr-exception-bar .dd-replace-ex-pill')].map(b=>({
    filter:b.dataset.filter,
    text:b.textContent,
    pressed:b.getAttribute('aria-pressed')
   }));
   const readRows=()=>[...dlg.querySelectorAll('.dd-replace-row')].map(r=>({
    pid:r.dataset.pid,
    catTag:r.querySelector('.dd-replace-cat-tag')?.textContent||'',
    catCode:r.querySelector('.dd-replace-cat-tag')?.dataset.exceptionCategory||''
   }));

   // 初始仅 wb-unmapped 异常：筛选栏仅展示 全部 / 全部异常 / 未定位（零条数分类不显示）
   const initialBarHidden=dlg.querySelector('#ddr-exception-bar').hidden;
   const initialPills=readPills();

   // 跑完队列（先关单改自动覆盖以便覆盖定位/图序已变分类）：产生 1 已发布 + 5 类异常
   dlg.querySelector('#ddr-auto-refresh-drift').checked=false;
   dlg.querySelector('#ddr-auto-refresh-drift').dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-run').click();
   while(ctrl.getCurrentJob().links.some(l=>l.status==='queued'||l.status==='preflight'||l.status==='replacing')){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));

   const afterRunPills=readPills();
   const afterRunRows=readRows();
   const afterRunExportAllText=dlg.querySelector('#ddr-export-manual-all').textContent;

   // 1. 点击「未定位」筛选 → 仅显示 wb-unmapped，显示处理建议条，顶部导出按钮变为「导出本类图片（1 条）」并只导该分类
   dlg.querySelector('#ddr-exception-bar [data-filter="unmapped"]').click();
   const unmappedRowsView=readRows();
   const unmappedHint=dlg.querySelector('.dd-replace-cat-hint')?.textContent||'';
   const unmappedExportBtnText=dlg.querySelector('#ddr-export-manual-all').textContent;
   dlg.querySelector('#ddr-export-manual-all').click();
   await new Promise(r=>setTimeout(r,30));
   const scopedUnmappedExport=manualExportCalls[0]||null;

   // 2. 点击「审核/待确认」筛选（无可导图片）→ 顶部按钮保留并显示全量「导出异常项图片（4 条）」
   dlg.querySelector('#ddr-exception-bar [data-filter="publish_pending"]').click();
   const reviewRowsView=readRows();
   const reviewHint=dlg.querySelector('.dd-replace-cat-hint')?.textContent||'';
   const reviewExportBtnHidden=dlg.querySelector('#ddr-export-manual-all').hidden;
   const reviewExportBtnText=dlg.querySelector('#ddr-export-manual-all').textContent;

   // 3. 切回「全部」查看全部卡片和颜色对比度（浅色/深色模式 >= 4.5）及无横向溢出
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const contrasts={light:{},dark:{}};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    dlg.querySelector('#ddr-exception-bar [data-filter="all"]').click();
    contrasts[theme].pillSelected=contrastOf(dlg.querySelector('#ddr-exception-bar [data-filter="all"]'));
    contrasts[theme].pillExceptions=contrastOf(dlg.querySelector('#ddr-exception-bar [data-filter="exceptions"]'));
    contrasts[theme].pillWarn=contrastOf(dlg.querySelector('#ddr-exception-bar [data-filter="unmapped"]'));
    contrasts[theme].pillDanger=contrastOf(dlg.querySelector('#ddr-exception-bar [data-filter="session_or_page"]'));
    contrasts[theme].pillInfo=contrastOf(dlg.querySelector('#ddr-exception-bar [data-filter="publish_pending"]'));
    contrasts[theme].tagWarn=contrastOf(dlg.querySelector('.dd-replace-cat-tag.is-warn'));
    contrasts[theme].tagDanger=contrastOf(dlg.querySelector('.dd-replace-cat-tag.is-danger'));
    contrasts[theme].tagInfo=contrastOf(dlg.querySelector('.dd-replace-cat-tag.is-info'));
    for(const [filterKey,hintKey] of [['unmapped','hintWarn'],['session_or_page','hintDanger'],['publish_pending','hintInfo']]){
     dlg.querySelector(`#ddr-exception-bar [data-filter="${filterKey}"]`).click();
     contrasts[theme][hintKey]=contrastOf(dlg.querySelector('.dd-replace-cat-hint'));
    }
   }
   host.dataset.workbenchTheme='light';

   // 4. 点击「定位/图序已变」筛选 → 点「同步当前图并继续」修完该类唯一异常 → 筛选自动安全回退到「全部」不空屏
   dlg.querySelector('#ddr-exception-bar [data-filter="position_changed"]').click();
   const driftRowsBeforeFix=readRows();
   const driftExportBtnText=dlg.querySelector('#ddr-export-manual-all').textContent;
   const syncBtn=[...dlg.querySelectorAll('.dd-replace-row-actions button')].find(b=>b.textContent==='同步当前图并继续');
   syncBtn.click();
   while(ctrl.getCurrentJob().links.find(l=>l.workbenchProductId==='wb-drift')?.status!=='committed'){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const afterFixPills=readPills();
   const afterFixRows=readRows();
   const afterFixExportAllText=dlg.querySelector('#ddr-export-manual-all').textContent;

   // 切到「全部异常」与切回「全部」校验
   dlg.querySelector('#ddr-exception-bar [data-filter="exceptions"]').click();
   const onlyExceptionsRows=readRows();
   dlg.querySelector('#ddr-exception-bar [data-filter="all"]').click();
   const backAllRows=readRows();
   const backAllExportText=dlg.querySelector('#ddr-export-manual-all').textContent;

   const overflowWide={
    dialog:dlg.scrollWidth<=dlg.clientWidth+1,
    exBar:dlg.querySelector('#ddr-exception-bar').scrollWidth<=dlg.querySelector('#ddr-exception-bar').clientWidth+1,
    list:dlg.querySelector('#ddr-list').scrollWidth<=dlg.querySelector('#ddr-list').clientWidth+1
   };

   return {
    initialBarHidden,initialPills,afterRunPills,afterRunRows,afterRunExportAllText,
    unmappedRowsView,unmappedHint,unmappedExportBtnText,scopedUnmappedExport,
    reviewRowsView,reviewHint,reviewExportBtnHidden,reviewExportBtnText,
    contrasts,driftRowsBeforeFix,driftExportBtnText,
    afterFixPills,afterFixRows,afterFixExportAllText,
    onlyExceptionsRows,backAllRows,backAllExportText,overflowWide
   };
  });

  // 窄屏（520px）下无横向溢出校验
  await page.setViewportSize({width:520,height:780});
  const overflowNarrow=await page.evaluate(()=>{
   const root=document.getElementById('host').shadowRoot;
   const dlg=root.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-exception-bar [data-filter="unmapped"]').click();
   return {
    dialog:dlg.scrollWidth<=dlg.clientWidth+1,
    exBar:dlg.querySelector('#ddr-exception-bar').scrollWidth<=dlg.querySelector('#ddr-exception-bar').clientWidth+1,
    pills:dlg.querySelector('.dd-replace-ex-pills').scrollWidth<=dlg.querySelector('.dd-replace-ex-pills').clientWidth+1,
    hint:dlg.querySelector('.dd-replace-cat-hint').scrollWidth<=dlg.querySelector('.dd-replace-cat-hint').clientWidth+1,
    list:dlg.querySelector('#ddr-list').scrollWidth<=dlg.querySelector('#ddr-list').clientWidth+1
   };
  });

  assert.equal(report.initialBarHidden,false);
  assert.deepEqual(report.initialPills,[
   {filter:'all',text:'全部（6）',pressed:'true'},
   {filter:'exceptions',text:'全部异常（1）',pressed:'false'},
   {filter:'unmapped',text:'未定位（1）',pressed:'false'}
  ],'初始仅 1 条未定位异常时，零条数分类不得出现');

  assert.deepEqual(report.afterRunPills,[
   {filter:'all',text:'全部（6）',pressed:'true'},
   {filter:'exceptions',text:'全部异常（5）',pressed:'false'},
   {filter:'unmapped',text:'未定位（1）',pressed:'false'},
   {filter:'position_changed',text:'定位/图序已变（1）',pressed:'false'},
   {filter:'manual_only',text:'需人工换图（1）',pressed:'false'},
   {filter:'session_or_page',text:'登录/页面异常（1）',pressed:'false'},
   {filter:'publish_pending',text:'审核/待确认（1）',pressed:'false'}
  ],'运行后应精确展示 5 个有数据分类，0 条数的工作台数据待处理不得显示');
  assert.deepEqual(report.afterRunRows,[
   {pid:'wb-ok',catTag:'',catCode:''},
   {pid:'wb-drift',catTag:'定位/图序已变',catCode:'position_changed'},
   {pid:'wb-manual',catTag:'需人工换图',catCode:'manual_only'},
   {pid:'wb-session',catTag:'登录/页面异常',catCode:'session_or_page'},
   {pid:'wb-review',catTag:'审核/待确认',catCode:'publish_pending'},
   {pid:'wb-unmapped',catTag:'未定位',catCode:'unmapped'}
  ],'每条异常卡片头部均须展示准确分类徽章，正常已发布商品无分类徽章');
  assert.equal(report.afterRunExportAllText,'导出本任务异常图（4 条）');

  assert.deepEqual(report.unmappedRowsView,[{pid:'wb-unmapped',catTag:'未定位',catCode:'unmapped'}]);
  assert.equal(report.unmappedHint,'处理建议：去「详情图定位」补全定位，或直接导出图片人工替换');
  assert.equal(report.unmappedExportBtnText,'导出本类图片（1 条）');
  assert.deepEqual(report.scopedUnmappedExport.items.map(i=>i.workbenchProductId),['wb-unmapped'],'按类导出时仅导出当前分类链接');

  assert.deepEqual(report.reviewRowsView,[{pid:'wb-review',catTag:'审核/待确认',catCode:'publish_pending'}]);
  assert.equal(report.reviewHint,'处理建议：请点击「核验发布状态（不重传）」确认线上结果，避免重复上传');
  assert.equal(report.reviewExportBtnHidden,false,'无可导图的审核分类下，顶部按钮不得消失');
  assert.equal(report.reviewExportBtnText,'导出本任务异常图（4 条）');

  assert.deepEqual(report.driftRowsBeforeFix,[{pid:'wb-drift',catTag:'定位/图序已变',catCode:'position_changed'}]);
  assert.equal(report.driftExportBtnText,'导出本类图片（1 条）');
  assert.deepEqual(report.afterFixPills,[
   {filter:'all',text:'全部（6）',pressed:'true'},
   {filter:'exceptions',text:'全部异常（4）',pressed:'false'},
   {filter:'unmapped',text:'未定位（1）',pressed:'false'},
   {filter:'manual_only',text:'需人工换图（1）',pressed:'false'},
   {filter:'session_or_page',text:'登录/页面异常（1）',pressed:'false'},
   {filter:'publish_pending',text:'审核/待确认（1）',pressed:'false'}
  ],'该类异常修复清零后须自动安全回退到全部并移除该分类药丸');
  assert.equal(report.afterFixRows.length,6,'自动回退到全部后列表绝不空屏');
  assert.equal(report.afterFixExportAllText,'导出本任务异常图（3 条）');

  assert.deepEqual(report.onlyExceptionsRows.map(r=>r.pid),['wb-manual','wb-session','wb-review','wb-unmapped']);
  assert.equal(report.backAllRows.length,6);
  assert.equal(report.backAllExportText,'导出本任务异常图（3 条）');

  for(const theme of ['light','dark']){
   for(const [name,ratio] of Object.entries(report.contrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} ${name} contrast ${ratio} < 4.5`);
   }
  }
  assert.deepEqual(report.overflowWide,{dialog:true,exBar:true,list:true},'宽屏不得出现横向溢出');
  assert.deepEqual(overflowNarrow,{dialog:true,exBar:true,pills:true,hint:true,list:true},'窄屏不得出现横向溢出');
 }finally{
  await browser.close();
 }
});

test('matchExternalExportFolder：支持批量导出目录、单链目录、清单 entries、跨店阻断、尺寸与重图拦截',()=>{
 const {p:p1,savedRecord:r1}=makeProductAndRecord({withGap:true,withSkip:true});
 const rows2=[
  {id:'o1',productId:'wb-o11',shopId:shop.id,product:'O11M黑3834829632184647903',skuId:'3401453926594597',spu:'3834829632184647903',productUrl:'',version:'进阶版',name:'配置1：14600KF+无卡',nasVersion:'1'},
  {id:'o5',productId:'wb-o11',shopId:shop.id,product:'O11M黑3834829632184647903',skuId:'3401453926595621',spu:'3834829632184647903',productUrl:'',version:'进阶版',name:'配置5：270K+5070',nasVersion:'1'}
 ];
 const p2=products(rows2,shop)[0];
 const r2={
  schema:'doudian.detail-map.v1',shopId:shop.id,shop:shop.name,
  workbenchProductId:p2.workbenchProductId,doudianProductId:'3834829632184647903',productId:'3834829632184647903',
  spu:'3834829632184647903',actualSpu:'3834829632184647903',start:2,counts:[2,0],skippedConfigIds:[],
  bindingConfigs:rows2.map(({id,skuId})=>({id,skuId})),detail:[1,2,3,4].map(n=>({position:n,role:n===2||n===3?'v1':'original',configId:rows2[n-2]?.id??null,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/o11_${n}.png`,pending:false})),
  confirmedAt:'2026-12-22T02:00:00.000Z'
 };
 const located=[{...p1,record:r1},{...p2,record:r2}];

 // 1. 跨店清单硬阻断
 const cross=matchExternalExportFolder({
  shopId:'intel',products:located,folderName:'批量导出图片_1',
  manifests:[{relPath:'导出清单.json',data:{shopId:'gigabyte',shop:'技嘉官方旗舰店'}}],
  images:[]
 });
 assert.equal(cross.ok,false);
 assert.match(cross.error,/跨店|其他店铺/);

 // 2. 多链批量导出目录匹配（含带冒号配置名、未定位目录提醒、尺寸拦截、重复不同图拦截）
 const res=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'批量导出图片_1797900',
  manifests:[{relPath:'导出清单.json',data:{success:['O11M黑3834829632184647903_配置图/1_配置1.png']}}],
  images:[
   {relPath:'O11M黑3834829632184647903_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashA},
   {relPath:'O11M黑3834829632184647903_sku图/1_配置1.png',width:1400,height:1400,bytes:380000,mime:'image/png',sha256:hashB},
   {relPath:'O11M黑3834829632184647903_配置图/5_配置5.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashC},
   // 错误尺寸的配置图（宽度 500 < 620）与非 1:1 SKU 图必须被拦截
   {relPath:'测试主机_配置图/1_配置1.png',width:500,height:900,bytes:100000,mime:'image/png',sha256:'d'.repeat(64)},
   {relPath:'测试主机_sku图/1_配置1.png',width:1000,height:800,bytes:100000,mime:'image/png',sha256:'e'.repeat(64)},
   // 同配置匹配两张不同图（哈希冲突）必须跳过防错传
   {relPath:'测试主机_配置图/2_配置2.png',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:'1'.repeat(64)},
   {relPath:'测试主机_配置图/2_配置2_2.png',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:'2'.repeat(64)},
   // 正常匹配的配置 3
   {relPath:'测试主机_配置图/3_配置3.png',width:1000,height:1396,bytes:210000,mime:'image/png',sha256:'3'.repeat(64)},
   // 文件夹里有未定位商品目录
   {relPath:'未定位主机3999999999999999999_配置图/1_配置1.png',width:1000,height:1396,bytes:210000,mime:'image/png',sha256:'4'.repeat(64)}
  ]
 });
 assert.equal(res.ok,true);
 assert.equal(res.totals.links,2);
 assert.equal(res.totals.detailImages,3);
 assert.equal(res.totals.skuImages,1);
 const bO11=res.matchedByProduct.get('wb-o11');
 assert.deepEqual(bO11.matchedConfigIds.sort(),['o1','o5']);
 assert.equal(bO11.detailByConfigId.get('o1').sha256,hashA);
 assert.equal(bO11.skuByConfigId.get('o1').sha256,hashB);
 const bTest=res.matchedByProduct.get('wb-1');
 assert.deepEqual(bTest.matchedConfigIds,['c3'],'尺寸错误与重图冲突的配置必须被过滤，仅保留合法的配置 3');
 assert.deepEqual(res.unmatchedFolders,['未定位主机3999999999999999999']);
 assert.ok(res.warnings.some(w=>/620–1600px/.test(w)));
 assert.ok(res.warnings.some(w=>/1:1 方图/.test(w)));
 assert.ok(res.warnings.some(w=>/多张不同/.test(w)));

 // 3. 单链导出文件夹（直接选中 {链接名}_配置图 目录）
 const single=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'O11M黑3834829632184647903_配置图',
  manifests:[],
  images:[{relPath:'1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashA}]
 });
 assert.equal(single.ok,true);
 assert.equal(single.totals.links,1);
 assert.equal(single.totals.detailImages,1);
 assert.equal(single.totals.skuImages,0);

 // 4. 真实正式嵌套目录（无导出清单.json）：<链接名>/配置图/*.png 与 <链接名>/SKU图/*.png（大小写不敏感）
 const nested=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'2026-12-21 英特尔批量换件',
  manifests:[],
  images:[
   {relPath:'O11M黑3834829632184647903/配置图/1_配置1.png',width:1000,height:1396,bytes:450000,mime:'image/png',sha256:hashA},
   {relPath:'O11M黑3834829632184647903/SKU图/1_配置1.png',width:1400,height:1400,bytes:545000,mime:'image/png',sha256:hashB},
   {relPath:'O11M黑3834829632184647903/配置图/05_配置5.png',width:1000,height:1420,bytes:460000,mime:'image/png',sha256:hashC},
   {relPath:'O11M黑3834829632184647903/sku图/05_配置5.png',width:1400,height:1400,bytes:550000,mime:'image/png',sha256:'9'.repeat(64)}
  ]
 });
 assert.equal(nested.ok,true);
 assert.equal(nested.totals.links,1);
 assert.equal(nested.totals.configs,2);
 assert.equal(nested.totals.detailImages,2);
 assert.equal(nested.totals.skuImages,2);
 assert.equal(nested.diagnostics.scannedImages,4);
 assert.equal(nested.diagnostics.matchedImages,4);

 // 5. 直接选中单链接根目录（根目录名为 <链接名>，其下直接有 配置图/ 与 SKU图/）
 const singleNested=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'O11M黑3834829632184647903',
  manifests:[],
  images:[
   {relPath:'配置图/1_配置1.png',width:1000,height:1396,bytes:450000,mime:'image/png',sha256:hashA},
   {relPath:'SKU图/1_配置1.png',width:1400,height:1400,bytes:545000,mime:'image/png',sha256:hashB}
  ]
 });
 assert.equal(singleNested.ok,true);
 assert.equal(singleNested.totals.links,1);
 assert.equal(singleNested.totals.detailImages,1);
 assert.equal(singleNested.totals.skuImages,1);

 // 6. 店铺包裹层：<店铺名>/<链接名>/配置图 与 跨店包裹层阻断（无导出清单.json 时仍阻断）
 const shopWrapped=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'2026-12-21 导出',
  manifests:[],
  images:[
   {relPath:'英特尔官方旗舰店/O11M黑3834829632184647903/配置图/1_配置1.png',width:1000,height:1396,bytes:450000,mime:'image/png',sha256:hashA},
   {relPath:'英特尔官方旗舰店/O11M黑3834829632184647903/SKU图/1_配置1.png',width:1400,height:1400,bytes:545000,mime:'image/png',sha256:hashB}
  ]
 });
 assert.equal(shopWrapped.ok,true);
 assert.equal(shopWrapped.totals.links,1);
 assert.equal(shopWrapped.totals.detailImages,1);
 assert.equal(shopWrapped.totals.skuImages,1);

 const crossWrapped=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'2026-12-21 导出',
  manifests:[],
  images:[
   {relPath:'技嘉旗舰店/O11M黑3834829632184647903/配置图/1_配置1.png',width:1000,height:1396,bytes:450000,mime:'image/png',sha256:hashA}
  ]
 });
 assert.equal(crossWrapped.ok,false);
 assert.match(crossWrapped.error,/其他店铺|跨店/);

 // 7. 目录层级无法识别时返回明确 diagnostics
 const badLayout=matchExternalExportFolder({
  shopId:'intel',
  products:located,
  folderName:'随便一个文件夹',
  manifests:[],
  images:[{relPath:'random/1_配置1.png',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:hashA}]
 });
 assert.equal(badLayout.ok,true);
 assert.equal(badLayout.totals.links,0);
 assert.equal(badLayout.diagnostics.scannedImages,1);
 assert.equal(badLayout.diagnostics.unrecognizedStructureCount,1);
});

test('真实浏览器：外部正式图文件夹自动匹配与换图 + 实时进度条 + 深浅双色对比度',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext();
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const rel=new URL(route.request().url()).pathname.replace(/^\//,'');
   if(rel==='__test__.html'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><link rel="stylesheet" href="https://test.invalid/style.css"></head><body><div id="host"></div></body></html>'});
    return;
   }
   const {readFile}=await import('node:fs/promises');
   const buf=await readFile(rootDir+rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':rel.endsWith('.js')?'application/javascript; charset=utf-8':'text/html; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:buf});
  });
  await page.goto('https://test.invalid/__test__.html',{waitUntil:'domcontentloaded'});
  await page.setViewportSize({width:1280,height:860});

  const report=await page.evaluate(async()=>{
   const {products}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('https://test.invalid/detail-replace-model.js');
   const cssText=await (await fetch('https://test.invalid/detail-map.css')).text();
   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const root=host.attachShadow({mode:'open'});
   const s1=document.createElement('link');s1.rel='stylesheet';s1.href='https://test.invalid/style.css';
   const s2=document.createElement('style');s2.textContent=cssText;
   root.append(s1,s2);
   await new Promise(r=>{s1.onload=r;setTimeout(r,200);});

   // 模拟 Tauri event.listen，允许测试主动推入 detail-replace-progress 事件
   let progressListener=null;
   window.__TAURI__={
    event:{
     listen:async(name,cb)=>{
      if(name==='detail-replace-progress')progressListener=cb;
      return ()=>{if(progressListener===cb)progressListener=null;};
     }
    }
   };

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const rows=[
    {id:'o1',productId:'wb-o11',shopId:shop.id,product:'O11M黑3834829632184647903',skuId:'3401453926594597',spu:'3834829632184647903',productUrl:'',version:'进阶版',name:'配置1',nasVersion:'1'},
    {id:'o2',productId:'wb-o11',shopId:shop.id,product:'O11M黑3834829632184647903',skuId:'3401453926594853',spu:'3834829632184647903',productUrl:'',version:'进阶版',name:'配置2',nasVersion:'1'}
   ];
   const p=products(rows,shop)[0];
   const rec={
    schema:'doudian.detail-map.v1',shopId:shop.id,shop:shop.name,
    workbenchProductId:p.workbenchProductId,doudianProductId:'3834829632184647903',productId:'3834829632184647903',
    spu:'3834829632184647903',actualSpu:'3834829632184647903',start:2,counts:[2,0],skippedConfigIds:[],
    bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:[1,2,3,4].map(n=>({position:n,role:n===2||n===3?'v1':'original',configId:rows[n-2]?.id??null,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/o11_orig_${n}.png`,pending:false})),
    confirmedAt:'2026-12-22T02:00:00.000Z'
   };
   let savedRec=structuredClone(rec);
   let builtinRenderCalls=0;
   const stagedExternal=[];
   let observedMidProgress=null;
   let observedContrasts=null;
   const hash1='a'.repeat(64),hash2='b'.repeat(64);
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };

   const ctrl=createReplaceTaskController({
    shop:()=>shop,
    mountRoot:root,
    readFullConfigs:()=>rows,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async()=>structuredClone(savedRec),
    saveDetailMapRecord:async(_l,next)=>{savedRec=structuredClone(next);return structuredClone(savedRec);},
    readLiveSnapshot:async link=>{
     const rebuilt=buildFrozenLinkPlan({
      product:p,fullConfigs:rows,savedRecord:savedRec,
      candidate:{shopId:shop.id,workbenchProductId:link.workbenchProductId,allConfigs:true,configIds:[]},
      wantDetail:link.wantDetail,wantSku:link.wantSku
     });
     return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     builtinRenderCalls++;
     const out=new Map();
     for(const t of targets||[]){
      if(t.wantDetail)out.set('detail:'+t.configId,{kind:'detail',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:hash1,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)out.set('sku:'+t.configId,{kind:'sku',width:1000,height:1000,bytes:200000,mime:'image/png',sha256:hash2,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return out;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-pick-external-folder'){
      return {
       cancelled:false,
       folderToken:'11111111-1111-4111-8111-111111111111',
       folderName:'批量导出图片_formal',
       folderPath:'D:\\导出\\批量导出图片_formal',
       manifests:[],
       images:[
        {relPath:'O11M黑3834829632184647903_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hash1},
        {relPath:'O11M黑3834829632184647903_sku图/1_配置1.png',width:1400,height:1400,bytes:380000,mime:'image/png',sha256:hash2},
        {relPath:'其他未定位链3999000000000000001_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:'f'.repeat(64)}
       ]
      };
     }
     if(req.action==='replace-stage-external-asset'){
      stagedExternal.push({relPath:req.relPath,expectedSha256:req.expectedSha256});
      return {ok:true,fileName:req.fileName,sha256:req.expectedSha256,bytes:240000};
     }
     if(req.action==='replace-takeover'){
      if(progressListener){
       progressListener({payload:{
        jobId:req.jobId,shopId:shop.id,workbenchProductId:'wb-o11',
        phase:'detail',detailDone:1,detailTotal:1,skuDone:0,skuTotal:1,
        message:'已完成配置图 1/1'
       }});
       progressListener({payload:{
        jobId:req.jobId,shopId:shop.id,workbenchProductId:'wb-o11',
        phase:'sku',detailDone:1,detailTotal:1,skuDone:1,skuTotal:1,
        message:'正在并行替换 SKU 图 1/1…'
       }});
       await new Promise(r=>setTimeout(r,20));
       const dlg=root.getElementById('dd-replace-dialog');
       observedMidProgress={
        text:dlg.querySelector('.dd-replace-progress-text')?.textContent||'',
        kinds:dlg.querySelector('.dd-replace-kinds')?.textContent||'',
        width:dlg.querySelector('.dd-replace-progress-fill')?.style.width||''
       };
       observedContrasts={};
       for(const theme of ['light','dark']){
        host.dataset.workbenchTheme=theme;
        observedContrasts[theme]={
         betaPill:contrastOf(dlg.querySelector('.dd-replace-head .dd-test-pill')),
         progText:contrastOf(dlg.querySelector('.dd-replace-progress-text'))
        };
       }
       host.dataset.workbenchTheme='light';
      }
      const nu1='https://p6-aio.ecombdimg.com/ecom-shop-material/o11_new_formal_1.png';
      const nu2='https://p6-aio.ecombdimg.com/ecom-shop-material/o11_new_formal_2.png';
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:savedRec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:savedRec.detail.map((d,i)=>i===1?replaceImageKey(nu1):i===2?replaceImageKey(nu2):replaceImageKey(d.url)),
       detailReplaced:[{position:2,newUrl:nu1,newKey:replaceImageKey(nu1)},{position:3,newUrl:nu2,newKey:replaceImageKey(nu2)}],
       skuReplaced:[
        {skuId:'3401453926594597',specValueId:'v1',oldImgKey:'https://ecombdimg.com/ecom-shop-material/old_s1.png',newImgKey:'https://ecombdimg.com/ecom-shop-material/new_s1.png'},
        {skuId:'3401453926594853',specValueId:'v2',oldImgKey:'https://ecombdimg.com/ecom-shop-material/old_s2.png',newImgKey:'https://ecombdimg.com/ecom-shop-material/new_s2.png'}
       ],
       expectedSkuIds:['3401453926594597','3401453926594853'],
       expectedSkus:[{skuId:'3401453926594597',specDetailIds:['v1']},{skuId:'3401453926594853',specDetailIds:['v2']}]
      };
     }
     if(req.action==='replace-reconcile'){
      const nu1='https://p6-aio.ecombdimg.com/ecom-shop-material/o11_new_formal_1.png';
      const nu2='https://p6-aio.ecombdimg.com/ecom-shop-material/o11_new_formal_2.png';
      const items=savedRec.detail.map((d,i)=>{
       const u=i===1?nu1:i===2?nu2:d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=[
       {id:'v1',name:'配置1',hasImg:true,imgUrl:'https://p3-aio.ecombdimg.com/ecom-shop-material/new_s1.png',imgKey:'https://ecombdimg.com/ecom-shop-material/new_s1.png',referencedSkuIds:['3401453926594597'],referencedSkuCount:1},
       {id:'v2',name:'配置2',hasImg:true,imgUrl:'https://p3-aio.ecombdimg.com/ecom-shop-material/new_s2.png',imgKey:'https://ecombdimg.com/ecom-shop-material/new_s2.png',referencedSkuIds:['3401453926594853'],referencedSkuCount:1}
      ];
      const skus=[{skuId:'3401453926594597',specDetailIds:['v1']},{skuId:'3401453926594853',specDetailIds:['v2']}];
      return {
       ready:true,stage:'post-submit',routeId:'3834829632184647903',originProductId:'3834829632184647903',
       shop:shop.name,spu:'3834829632184647903',hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:46,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:()=>{},
    storeFactory:()=>createMemoryReplaceStore()
   });

   await ctrl.openDialog({productsList:[{...p,record:savedRec}],selectedProductIds:['wb-o11'],fullConfigs:rows});
   const dlg=root.getElementById('dd-replace-dialog');
   const folderBtnHidden=Boolean(dlg.querySelector('#ddr-pick-folder')?.hidden);
   const extBarHidden=Boolean(dlg.querySelector('#ddr-external-bar')?.hidden);
   const betaPillText=dlg.querySelector('.dd-replace-head .dd-test-pill')?.textContent||'';
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isPending()&&ctrl.getCurrentJob().links.some(l=>['queued','preflight','replacing'].includes(l.status))){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,30));
   const finalStatus=ctrl.getCurrentJob().links[0]?.status;
   const progAfterDone=dlg.querySelector('.dd-replace-progress');
   return {folderBtnHidden,extBarHidden,betaPillText,builtinRenderCalls,observedMidProgress,observedContrasts,finalStatus,progCleared:!progAfterDone};
  });

  assert.equal(report.folderBtnHidden,true,'正式工作台模式必须隐藏外部「选正式图文件夹」入口');
  assert.equal(report.extBarHidden,true,'正式工作台模式必须隐藏外部图信息条');
  assert.equal(report.betaPillText,'测试版','弹窗顶栏必须清晰标注「测试版」');
  assert.ok(report.builtinRenderCalls>=1,'正式工作台必须走内置出图链路');
  assert.equal(report.observedMidProgress?.text,'正在并行替换 SKU 图 1/1…');
  assert.match(report.observedMidProgress?.kinds||'',/配置图：已替换 1\/1.*SKU 图：已替换 1\/1/);
  assert.equal(report.finalStatus,'committed');
  assert.equal(report.progCleared,true,'换图结束后进度条应自动清理');
  for(const theme of ['light','dark']){
   for(const [name,ratio] of Object.entries(report.observedContrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} ${name} contrast ${ratio} < 4.5`);
   }
  }
 }finally{
  await browser.close();
 }
});

test('detailLabListenProgress 窄桥在无 window.__TAURI__ 时可驱动进度条且 build.rs 校验 VITE_DETAIL_LAB 产物',async()=>{
 const {readFile}=await import('node:fs/promises');
 const bridgeSrc=await readFile(new URL('../src/legacy/local-bridge.ts',import.meta.url),'utf8');
 const buildRs=await readFile(new URL('../src-tauri/build.rs',import.meta.url),'utf8');
 const uiSrc=await readFile(new URL('../public/workbench/detail-replace-ui.js',import.meta.url),'utf8');
 // 以特性分支的边界检查两条桥，避免按字符距离误判。
 const lab=bridgeSrc.match(/VITE_DETAIL_LAB\s*===\s*'1'\) \{([\s\S]*?)\n    \}/)?.[1]??'';
 assert.match(lab,/detailLabListenProgress:/);
 assert.match(lab,/detailLabThumbUrl:/);
 assert.match(buildRs,/CARGO_FEATURE_DETAIL_LAB[\s\S]{0,120}CARGO_FEATURE_CUSTOM_PROTOCOL/);
 assert.match(uiSrc,/globalThis\?\.window\?\.detailLabListenProgress/);
});

test('手工指定绑定与自动换图衔接：按 configId 精准改位、固定保护绝不覆盖、同链其他 1:1 配置照常换图、CAS 保绑定与漂移锚点护栏',async()=>{
 const {applyManualBindings}=await import('../public/workbench/detail-map-model.js');
 const rows=[
  {id:'m1',productId:'wb-man',shopId:shop.id,product:'手工绑定主机3834829632184647903',skuId:'3401453926594591',spu:'3834829632184647903',productUrl:'',version:'标准版',name:'配置1',nasVersion:'1'},
  {id:'m2',productId:'wb-man',shopId:shop.id,product:'手工绑定主机3834829632184647903',skuId:'3401453926594592',spu:'3834829632184647903',productUrl:'',version:'标准版',name:'配置2',nasVersion:'1'},
  {id:'m3',productId:'wb-man',shopId:shop.id,product:'手工绑定主机3834829632184647903',skuId:'3401453926594593',spu:'3834829632184647903',productUrl:'',version:'标准版',name:'配置3',nasVersion:'1'}
 ];
 const p=products(rows,shop)[0];
 const rawDetail=[1,2,3,4,5,6].map(n=>({position:n,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/man_${n}.png`,pending:false}));
 // 自动顺位原本是 #2=m1, #3=m2, #4=m3；手工把 m1 改绑到 #6，把 #3(原 m2) 设为固定保护
 const applied=applyManualBindings(p,rawDetail,2,[3,0],[],[
  {position:6,mode:'config',configId:'m1'},
  {position:3,mode:'protect'}
 ]);
 const savedRecord={
  schema:'doudian.detail-map.v1',shopId:shop.id,shop:shop.name,
  workbenchProductId:p.workbenchProductId,doudianProductId:'3834829632184647903',productId:'3834829632184647903',
  spu:'3834829632184647903',actualSpu:'3834829632184647903',start:2,counts:[3,0],skippedConfigIds:[],
  bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:applied.detail,manualBindings:applied.manualBindings,confirmedAt:'2026-12-22T02:00:00.000Z'
 };

 // 1. 仅换详情图：m1 精准落在 #6、m3 落在 #4，受保护的 m2 自动跳过且绝不覆盖 #3
 const planDetailOnly=buildFrozenLinkPlan({
  product:p,fullConfigs:rows,savedRecord,
  candidate:{shopId:shop.id,workbenchProductId:p.workbenchProductId,allConfigs:true,configIds:[]},
  wantDetail:true,wantSku:false
 });
 assert.equal(planDetailOnly.eligible,true,planDetailOnly.blockedReasons.join('；'));
 assert.deepEqual(planDetailOnly.targets.map(t=>[t.configId,t.position,t.wantDetail]),[['m3',4,true],['m1',6,true]]);
 assert.ok(planDetailOnly.skippedItems.some(s=>s.configId==='m2'&&/固定保护|未绑定独立详情图/.test(s.reason)));

 // 2. 双图种都以整链实际生效的图位为准，不占用受保护项的序号。
 const planBoth=buildFrozenLinkPlan({
  product:p,fullConfigs:rows,savedRecord,
  candidate:{shopId:shop.id,workbenchProductId:p.workbenchProductId,allConfigs:true,configIds:[]},
  wantDetail:true,wantSku:true
 });
 assert.equal(planBoth.eligible,true);
 assert.ok(!planBoth.targets.some(t=>t.configId==='m2'));
 const rendered=new Map([
  ['detail:m1',{kind:'detail',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:hashA}],
  ['detail:m3',{kind:'detail',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:hashB}],
  ['sku:m1',{kind:'sku',width:1400,height:1400,bytes:200000,mime:'image/png',sha256:hashC}],
  ['sku:m2',{kind:'sku',width:1400,height:1400,bytes:200000,mime:'image/png',sha256:'4'.repeat(64)}],
  ['sku:m3',{kind:'sku',width:1400,height:1400,bytes:200000,mime:'image/png',sha256:'5'.repeat(64)}]
 ]);
 const diff=diffRenderedTargets(planBoth.targets,rendered);
 assert.equal(diff.ok,true,diff.errors.join('；'));
 assert.deepEqual(diff.detailOps.map(d=>[d.configId,d.position]),[['m3',4],['m1',6]]);
 assert.deepEqual(diff.skuOps.map(s=>[s.configId,s.specIndex,s.specCount]),[['m3',0,2],['m1',1,2]]);
 const partial=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord,
  candidate:{allConfigs:false,configIds:['m1']},wantDetail:false,wantSku:true});
 assert.deepEqual(partial.targets.map(t=>[t.configId,t.position,t.specIndex,t.specCount]),[['m1',6,1,2]]);
 assert.ok(verifyFrozenLinkPlan(partial,partial).ok);
 partial.targets[0].specIndex=0;
 assert.equal(verifyFrozenLinkPlan(partial,partial).ok,false);

 // 3. 漂移检测：固定保护槽 #3 变动必须作为锚点硬拦截；仅手工绑定槽 #6 单改允许识别为 in_place_config_only
 const liveProtChanged=rawDetail.map((d,i)=>i===2?{...d,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/man_3_tampered.png'}:d);
 const driftProt=classifyDetailBaselineDrift(savedRecord,liveProtChanged,[6]);
 assert.equal(driftProt.canInPlaceRefresh,false);
 assert.match(driftProt.reason,/固定保护图/);
 const liveM1Changed=rawDetail.map((d,i)=>i===5?{...d,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/man_6_edited.png'}:d);
 const driftM1=classifyDetailBaselineDrift(savedRecord,liveM1Changed,[6]);
 assert.equal(driftM1.kind,'in_place_config_only');
 assert.equal(driftM1.canInPlaceRefresh,true);

 // 4. CAS 回写完整保留 manualBindings 与各槽位 configId / protected 字段
 const cas=planCasDetailMapUpdate(savedRecord,liveM1Changed,computeRecordVersion(savedRecord));
 assert.equal(cas.ok,true);
 assert.deepEqual(cas.nextRecord.manualBindings,savedRecord.manualBindings);
 assert.equal(cas.nextRecord.detail[5].configId,'m1');
 assert.equal(cas.nextRecord.detail[2].protected,true);
});

test('真实浏览器：两个自动化开关默认勾选、醒目胶囊深浅色对比度 >= 4.5、手动取消后切模式/重开恢复默认开启、透传 autoPublish 且演示模式支持自动连跑与弹窗停手',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext();
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const rel=new URL(route.request().url()).pathname.replace(/^\//,'');
   if(rel==='__test__.html'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><link rel="stylesheet" href="https://test.invalid/style.css"></head><body><div id="host" data-workbench-theme="light"></div></body></html>'});
    return;
   }
   const {readFile}=await import('node:fs/promises');
   const buf=await readFile(rootDir+rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':rel.endsWith('.js')?'application/javascript; charset=utf-8':'text/html; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:buf});
  });
  await page.goto('https://test.invalid/__test__.html',{waitUntil:'domcontentloaded'});

  const report=await page.evaluate(async()=>{
   const {products}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController,DEFAULT_AUTO_PUBLISH,DEFAULT_AUTO_REFRESH_DRIFT}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const cssText=await (await fetch('https://test.invalid/detail-map.css')).text();
   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   const s2=document.createElement('style');s2.textContent=cssText;
   root.append(s2);

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const rows=[
    {id:'ap1',productId:'wb-ap',shopId:shop.id,product:'自动发布测试3834829632184647903',skuId:'3401453926594597',spu:'3834829632184647903',productUrl:'',version:'进阶版',name:'配置1',nasVersion:'1'}
   ];
   const p=products(rows,shop)[0];
   const rec={
    schema:'doudian.detail-map.v1',shopId:shop.id,shop:shop.name,
    workbenchProductId:p.workbenchProductId,doudianProductId:'3834829632184647903',productId:'3834829632184647903',
    spu:'3834829632184647903',actualSpu:'3834829632184647903',start:1,counts:[1,0],skippedConfigIds:[],
    bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:[{position:1,role:'v1',number:1,configId:'ap1',url:'https://p3-aio.ecombdimg.com/ecom-shop-material/ap_old.png',pending:false}],
    confirmedAt:'2026-12-22T02:00:00.000Z'
   };
   const takeoverCalls=[];
   const ctrl=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>rows,readDirtyDraftIds:()=>[],
    readLiveSnapshot:async()=>({frozenBasis:ctrl.getCurrentJob().links[0].frozenBasis,hasDirtyDraft:false}),
    readSavedRecord:async()=>structuredClone(rec),saveDetailMapRecord:async(_l,next)=>structuredClone(next),
    renderReplaceAssets:async()=>new Map([
     ['detail:ap1',{kind:'detail',width:1000,height:1396,bytes:100000,mime:'image/png',sha256:'a'.repeat(64),base64:'AAAA',fileName:'d1.png'}],
     ['sku:ap1',{kind:'sku',width:1400,height:1400,bytes:100000,mime:'image/png',sha256:'b'.repeat(64),base64:'AAAA',fileName:'s1.png'}]
    ]),
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset'||req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      takeoverCalls.push({autoPublish:req.autoPublish,submitMode:req.submitMode});
      return {status:'blocked',blockers:['test-stop']};
     }
     return {};
    },
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });

   await ctrl.openDialog({productsList:[{...p,record:rec}],selectedProductIds:[p.workbenchProductId],fullConfigs:rows});
   const dlg=root.getElementById('dd-replace-dialog');
   const driftCb=dlg.querySelector('#ddr-auto-refresh-drift');
   const cb=dlg.querySelector('#ddr-auto-publish');
   const driftLabel=dlg.querySelector('#ddr-auto-refresh-label');
   const pubLabel=dlg.querySelector('#ddr-auto-publish-label');
   const driftState=dlg.querySelector('#ddr-auto-refresh-state');
   const pubState=dlg.querySelector('#ddr-auto-publish-state');
   const badge=dlg.querySelector('#ddr-mode-badge');

   const initialState={
    driftChecked:driftCb.checked,
    publishChecked:cb.checked,
    driftOnClass:driftLabel.classList.contains('is-on'),
    publishOnClass:pubLabel.classList.contains('is-on'),
    driftStateText:driftState.textContent,
    publishStateText:pubState.textContent,
    badge:badge.textContent
   };

   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const pillContrasts={light:{},dark:{}};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    pillContrasts[theme].driftOn=contrastOf(driftLabel);
    pillContrasts[theme].driftStateOn=contrastOf(driftState);
    pillContrasts[theme].pubOn=contrastOf(pubLabel);
    pillContrasts[theme].pubStateOn=contrastOf(pubState);
   }

   // 默认开启态直接运行应透传 autoPublish:true
   dlg.querySelector('#ddr-run').click();
   while(ctrl.getCurrentJob().links[0].status!=='blocked')await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,30));

   // 手动取消勾选两个开关 -> 顶栏切回「手动发布」、胶囊状态变为「已关」
   driftCb.checked=false;driftCb.dispatchEvent(new Event('change'));
   cb.checked=false;cb.dispatchEvent(new Event('change'));
   const manualState={
    badge:badge.textContent,
    driftOnClass:driftLabel.classList.contains('is-on'),
    publishOnClass:pubLabel.classList.contains('is-on'),
    driftStateText:driftState.textContent,
    publishStateText:pubState.textContent
   };
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    pillContrasts[theme].driftOff=contrastOf(driftLabel);
    pillContrasts[theme].driftStateOff=contrastOf(driftState);
    pillContrasts[theme].pubOff=contrastOf(pubLabel);
    pillContrasts[theme].pubStateOff=contrastOf(pubState);
   }
   host.dataset.workbenchTheme='light';

   // 切到演示模式必须恢复默认开启 true；直接跑演示：示例1 自动发布，示例4 弹出二次确认停手转人工
   dlg.querySelector('#ddr-mode-demo').click();
   const resetAfterModeSwitch={drift:driftCb.checked,publish:cb.checked};
   dlg.querySelector('#ddr-run').click();
   const deadline=Date.now()+6000;
   let demoPauseTitle='';
   while(Date.now()<deadline){
    const dm=root.getElementById('dd-demo-takeover-dialog');
    if(dm?.open){
     demoPauseTitle=dm.querySelector('.dd-demo-yellow-text')?.textContent||'';
     dm.querySelector('#dd-demo-publish-btn')?.click();
     break;
    }
    await new Promise(r=>setTimeout(r,30));
   }
   while(ctrl.getCurrentJob().links.some(l=>['queued','preflight','replacing','ready_for_takeover'].includes(l.status))){
    await new Promise(r=>setTimeout(r,30));
   }
   const demoStatuses=ctrl.getCurrentJob().links.map(l=>[l.workbenchProductId,l.status]);

   // 演示态手动关掉再切回正式模式必须恢复默认开启 true
   cb.checked=false;cb.dispatchEvent(new Event('change'));
   driftCb.checked=false;driftCb.dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-mode-live').click();
   const resetBackLive={drift:driftCb.checked,publish:cb.checked,badge:badge.textContent};
   return {DEFAULT_AUTO_PUBLISH,DEFAULT_AUTO_REFRESH_DRIFT,initialState,manualState,pillContrasts,takeoverCalls,resetAfterModeSwitch,demoPauseTitle,demoStatuses,resetBackLive};
  });

  assert.equal(report.DEFAULT_AUTO_PUBLISH,true);
  assert.equal(report.DEFAULT_AUTO_REFRESH_DRIFT,true);
  assert.deepEqual(report.initialState,{
   driftChecked:true,publishChecked:true,driftOnClass:true,publishOnClass:true,
   driftStateText:'已开',publishStateText:'已开',badge:'自动发布'
  },'两个自动化开关必须默认勾选开启并高亮显示「已开」');
  assert.deepEqual(report.manualState,{
   badge:'手动发布',driftOnClass:false,publishOnClass:false,
   driftStateText:'已关',publishStateText:'已关'
  },'手动取消勾选后应回落关闭态并切回「手动发布」');
  for(const theme of ['light','dark']){
   for(const [k,ratio] of Object.entries(report.pillContrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} switchPill ${k} contrast ${ratio} < 4.5`);
   }
  }
  assert.deepEqual(report.takeoverCalls,[{autoPublish:true,submitMode:'manual-takeover'}]);
  assert.deepEqual(report.resetAfterModeSwitch,{drift:true,publish:true},'切换模式后两开关必须恢复默认开启');
  assert.match(report.demoPauseTitle,/自动发布已暂停.*二次确认弹窗/);
  assert.equal(report.demoStatuses.find(x=>x[0]==='demo-wb-1')[1],'committed','示例 1 应自动发布完成');
  assert.equal(report.demoStatuses.find(x=>x[0]==='demo-wb-4')[1],'committed','示例 4 人工点击确认后应核验发布完成');
  assert.deepEqual(report.resetBackLive,{drift:true,publish:true,badge:'自动发布'},'演示切回正式模式后两开关必须恢复默认开启');
 }finally{
  await browser.close();
 }
});

test('方案 2 左右双栏大窗真实浏览器压测：40 链选品搜索不裁剪、收起展开左栏、状态页签筛选、单行展开配置、无闪烁进度条与深浅主题对比度 >= 4.5',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const rel=new URL(route.request().url()).pathname.replace(/^\//,'');
   if(rel==='__test__.html'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body style="margin:0;background:#262626"><div id="host" data-workbench-theme="light"></div></body></html>'});
    return;
   }
   const {readFile}=await import('node:fs/promises');
   const buf=await readFile(rootDir+rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':rel.endsWith('.js')?'application/javascript; charset=utf-8':'text/html; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:buf});
  });
  await page.goto('https://test.invalid/__test__.html',{waitUntil:'domcontentloaded'});
  const shotDir=process.env.SAVE_PLAN2_SHOTS||'';

  const setupInfo=await page.evaluate(async()=>{
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   const cssText=await (await fetch('https://test.invalid/detail-map.css')).text();
   const st=document.createElement('style');st.textContent=cssText;root.append(st);
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {buildFrozenLinkPlan,replaceImageKey}=await import('https://test.invalid/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {plan,products}=await import('https://test.invalid/detail-map-model.js');

   let progressCb=null;
   window.detailLabListenProgress=async cb=>{progressCb=cb;return ()=>{progressCb=null;};};

   const sampleNames=[
    ['O11M黑','3834829632184647903',18],
    ['Z20 紧凑桌面主机','3797783988790231207',15],
    ['X400竖装水冷主机','3819294451856179300',6],
    ['英特尔双12起飞1号','3797540741002166472',15],
    ['O11VC 12期海景房','3801278891692261624',14],
    ['M3黑灰单改图序','3825399515997929652',12],
    ['X400CGV2共用规格','3838168483976314977',10],
    ['TK1黑海景房旗舰','3841120987654321001',18],
    ['D300白海景房主机','3842211099887766554',9],
    ['冰棱镜360水冷款','3849988776655443322',11]
   ];
   const allProducts=[],allRows=[],records=new Map();
   for(let i=0;i<40;i++){
    const baseMeta=sampleNames[i%sampleNames.length];
    const doudianId=i<sampleNames.length?baseMeta[1]:String(3850000000000000000n+BigInt(i));
    const label=i<sampleNames.length?`${baseMeta[0]}${doudianId}`:`${baseMeta[0]}-${i+1} ${doudianId}`;
    const wbId=`wb-p2-${String(i+1).padStart(2,'0')}`;
    const cfgCount=i<sampleNames.length?baseMeta[2]:(4+(i%8));
    const rows=Array.from({length:cfgCount},(_,k)=>({
     id:`${wbId}-c${k+1}`,productId:wbId,shopId:shop.id,product:label,
     skuId:`33996296${String(i+1).padStart(2,'0')}${String(k+1).padStart(2,'0')}`,
     spu:doudianId,productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${doudianId}`,
     version:'进阶版',name:`配置${k+1}`,nasVersion:'1',skuExportMode:'dedicated',hiddenModules:[]
    }));
    const p=products(rows,shop)[0];
    const rawDetail=Array.from({length:cfgCount+3},(_,k)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/p2_${wbId}_${k+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',version:`v-${wbId}`,shopId:shop.id,shop:shop.name,
     workbenchProductId:wbId,productId:doudianId,doudianProductId:doudianId,spu:doudianId,
     start:2,counts:[cfgCount,0],skippedConfigIds:[],bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,2,[cfgCount,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    allProducts.push(p);
    allRows.push(...rows);
    records.set(wbId,rec);
   }

   let releaseRunningLink=null;
   let runningJobId='';
   const pendingAfter=new Map();
   const ctrl=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async l=>structuredClone(records.get(l.workbenchProductId)||null),
    saveDetailMapRecord:async(l,nr)=>{records.set(l.workbenchProductId,structuredClone(nr));return structuredClone(nr);},
    readLiveSnapshot:async l=>{
     const p=allProducts.find(x=>x.workbenchProductId===l.workbenchProductId);
     const r=buildFrozenLinkPlan({product:p,fullConfigs:allRows,savedRecord:records.get(l.workbenchProductId),candidate:{shopId:shop.id,workbenchProductId:l.workbenchProductId,allConfigs:true,configIds:[]},wantDetail:l.wantDetail,wantSku:l.wantSku});
     return {frozenBasis:r.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='a'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:1000,height:1396,bytes:220000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:1000,height:1000,bytes:220000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      const rec=records.get(req.workbenchProductId);
      if(req.workbenchProductId==='wb-p2-06'){
       const liveItems=rec.detail.map((d,i)=>{
        const u=i===2?'https://p6-aio.ecombdimg.com/ecom-shop-material/p2_drift_slot3.png':d.url;
        return {position:i+1,url:u,key:replaceImageKey(u),sourceConflict:false};
       });
       return {status:'blocked',stage:'preflight',blockers:['第 3 张与本地定位不一致'],driftCandidate:{liveDetailItems:liveItems}};
      }
      if(req.workbenchProductId==='wb-p2-07'){
       return {status:'blocked',stage:'preflight',blockers:['多规格共用图跳过：规格「配置:默认」被 2 个 SKU 共用']};
      }
      if(req.workbenchProductId==='wb-p2-08'){
       runningJobId=req.jobId;
       progressCb?.({
        jobId:req.jobId,shopId:shop.id,workbenchProductId:'wb-p2-08',
        phase:'detail',detailDone:12,detailTotal:18,skuDone:0,skuTotal:18,
        message:'正在替换配置图 12/18…'
       });
       await new Promise(r=>{releaseRunningLink=()=>r();});
      }
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/p2_new_${req.workbenchProductId}_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      const pRows=allRows.filter(r=>r.productId===req.workbenchProductId);
      const skuReplaced=req.skuOps.map((op,idx)=>({
       skuId:op.skuId,specValueId:`val_${idx+1}`,
       oldImgKey:`https://ecombdimg.com/ecom-shop-material/p2_old_sku_${idx+1}.png`,
       newImgKey:`https://ecombdimg.com/ecom-shop-material/p2_new_sku_${req.workbenchProductId}_${idx+1}.png`
      }));
      pendingAfter.set(req.workbenchProductId,posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,skuReplaced,
       expectedSkuIds:req.expectedSkuIds,
       expectedSkus:pRows.map((r,idx)=>({skuId:r.skuId,specDetailIds:[`val_${idx+1}`]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const rec=records.get(req.workbenchProductId);
      const pRows=allRows.filter(r=>r.productId===req.workbenchProductId);
      const posMap=pendingAfter.get(req.workbenchProductId)||new Map();
      const items=rec.detail.map((d,i)=>{
       const u=posMap.get(i+1)||d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=pRows.map((r,idx)=>({
       id:`val_${idx+1}`,name:r.name,hasImg:true,
       imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/p2_new_sku_${req.workbenchProductId}_${idx+1}.png`,
       imgKey:`https://ecombdimg.com/ecom-shop-material/p2_new_sku_${req.workbenchProductId}_${idx+1}.png`,
       referencedSkuIds:[r.skuId],referencedSkuCount:1
      }));
      const skus=pRows.map((r,idx)=>({skuId:r.skuId,specDetailIds:[`val_${idx+1}`]}));
      return {
       ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
       shop:shop.name,spu:rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:48,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:()=>{},storeFactory:()=>createMemoryReplaceStore()
   });

   await ctrl.openDialog({
    productsList:allProducts,
    selectedProductIds:allProducts.slice(0,24).map(p=>p.workbenchProductId),
    fullConfigs:allRows
   });
   const dlg=root.getElementById('dd-replace-dialog');

   // 1. 验证 40 条已定位商品左栏搜索 + 全选不裁剪
   const leftTotalCount=dlg.querySelectorAll('.dd-replace-left-row').length;
   const searchInput=dlg.querySelector('#ddr-left-search');
   searchInput.value='3834829632184647903';
   searchInput.dispatchEvent(new Event('input'));
   const searchByIdCount=dlg.querySelectorAll('.dd-replace-left-row').length;
   searchInput.value='冰棱镜';
   searchInput.dispatchEvent(new Event('input'));
   const searchByNameCount=dlg.querySelectorAll('.dd-replace-left-row').length;
   searchInput.value='';
   searchInput.dispatchEvent(new Event('input'));

   const selectAllBtn=[...dlg.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent==='全选已定位');
   selectAllBtn.click();
   const afterSelectAll=ctrl.getCurrentJob().links.length;
   // 取消勾选后 16 条，保持 24 条进入队列（左栏同时展示已选 24 + 未选 16，总 40 条）
   for(let i=24;i<40;i++){
    const pid=`wb-p2-${String(i+1).padStart(2,'0')}`;
    const cb=dlg.querySelector(`#ddr-link-picker input[data-pid="${pid}"]`);
    cb.checked=false;
    cb.dispatchEvent(new Event('change'));
   }
   const activeQueueCount=ctrl.getCurrentJob().links.length;

   // 2. 先手动关闭单改自动覆盖以验证琥珀色单改提示条，启动队列直到第 8 条停在 replacing 实时进度态
   dlg.querySelector('#ddr-auto-refresh-drift').checked=false;
   dlg.querySelector('#ddr-auto-refresh-drift').dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-run').click();
   while(!releaseRunningLink){await new Promise(r=>setTimeout(r,20));}
   await new Promise(r=>setTimeout(r,30));

   // 检验实时进度无闪烁增量更新（同一 .dd-replace-progress DOM 节点原地更新）
   const progNodeBefore=dlg.querySelector('li[data-pid="wb-p2-08"] .dd-replace-progress');
   progressCb?.({
    jobId:runningJobId,
    shopId:shop.id,workbenchProductId:'wb-p2-08',
    phase:'detail',detailDone:15,detailTotal:18,skuDone:0,skuTotal:18,
    message:'正在替换配置图 15/18…'
   });
   const progNodeAfter=dlg.querySelector('li[data-pid="wb-p2-08"] .dd-replace-progress');
   const progTextAfter=dlg.querySelector('li[data-pid="wb-p2-08"] .dd-replace-progress-text')?.textContent||'';
   const progressFlickerFree=Boolean(progNodeBefore&&progNodeBefore===progNodeAfter&&progTextAfter==='正在替换配置图 15/18…');

   const layoutCheck={
    dlgScrollOk:dlg.scrollWidth<=dlg.clientWidth+1,
    leftScrollable:dlg.querySelector('.dd-replace-left-list').scrollHeight>dlg.querySelector('.dd-replace-left-list').clientHeight,
    rightScrollable:dlg.querySelector('#ddr-list').scrollHeight>dlg.querySelector('#ddr-list').clientHeight,
    summaryText:dlg.querySelector('#ddr-summary').textContent,
    runBtnText:dlg.querySelector('#ddr-run').textContent
   };

   // 3. 浅色与深色模式全控件对比度实测 >= 4.5
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const contrasts={};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    contrasts[theme]={
     toggleLeft:contrastOf(dlg.querySelector('#ddr-toggle-left')),
     summaryPill:contrastOf(dlg.querySelector('#ddr-summary')),
     leftSearch:contrastOf(dlg.querySelector('#ddr-left-search')),
     leftRow:contrastOf(dlg.querySelector('.dd-replace-left-row')),
     leftRunning:contrastOf(dlg.querySelector('.dd-replace-left-row.is-running')),
     tabActive:contrastOf(dlg.querySelector('.dd-replace-status-tab.is-active')),
     tabRun:contrastOf(dlg.querySelector('.dd-replace-status-tab.is-run')),
     tabOk:contrastOf(dlg.querySelector('.dd-replace-status-tab.is-ok')),
     tabErr:contrastOf(dlg.querySelector('.dd-replace-status-tab.is-err')),
     progText:contrastOf(dlg.querySelector('.dd-replace-progress-text')),
     progTime:contrastOf(dlg.querySelector('.dd-replace-progress-time')),
     refreshHint:contrastOf(dlg.querySelector('.dd-replace-refresh-hint')),
     expandBtn:contrastOf(dlg.querySelector('.dd-replace-expand-btn')),
     autoOpt:contrastOf(dlg.querySelector('#ddr-auto-publish-label'))
    };
   }
   host.dataset.workbenchTheme='light';

   // 挂到 window 供外层截双主题图与完成后续交互验证
   window.__p2Test={host,root,dlg,ctrl,releaseRunning:()=>releaseRunningLink?.()};
   return {leftTotalCount,searchByIdCount,searchByNameCount,afterSelectAll,activeQueueCount,progressFlickerFree,layoutCheck,contrasts};
  });

  if(shotDir){
   await page.evaluate(()=>{document.activeElement?.blur?.();window.__p2Test.root.activeElement?.blur?.();window.__p2Test.host.dataset.workbenchTheme='light';});
   await page.waitForTimeout(80);
   await page.screenshot({path:`${shotDir}\\verify-plan2-light.png`});
   await page.evaluate(()=>{window.__p2Test.host.dataset.workbenchTheme='dark';});
   await page.waitForTimeout(80);
   await page.screenshot({path:`${shotDir}\\verify-plan2-dark.png`});
   await page.evaluate(()=>{window.__p2Test.host.dataset.workbenchTheme='light';});
  }

  const interactions=await page.evaluate(async()=>{
   const {dlg,ctrl,releaseRunning}=window.__p2Test;
   // 暂停并放行第 8 条完成
   dlg.querySelector('#ddr-pause').click();
   releaseRunning();
   while(ctrl.getCurrentJob().links.some(l=>['preflight','replacing'].includes(l.status))){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,40));

   // 4. 收起 / 展开左栏
   const toggleBtn=dlg.querySelector('#ddr-toggle-left');
   const split=dlg.querySelector('#ddr-split');
   toggleBtn.click();
   const collapsedState={cls:split.classList.contains('is-left-collapsed'),text:toggleBtn.textContent,expanded:toggleBtn.getAttribute('aria-expanded')};
   toggleBtn.click();
   const expandedState={cls:split.classList.contains('is-left-collapsed'),text:toggleBtn.textContent,expanded:toggleBtn.getAttribute('aria-expanded')};

   // 5. 右栏状态页签筛选
   dlg.querySelector('#ddr-status-tabs [data-status-tab="committed"]').click();
   const committedRows=dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length;
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   const exceptionRows=dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length;
   dlg.querySelector('#ddr-status-tabs [data-status-tab="queued"]').click();
   const queuedRows=dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length;
   dlg.querySelector('#ddr-status-tabs [data-status-tab="all"]').click();
   const allRowsVisible=dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length;

   // 6. 单行展开配置勾选（第 9 条 queued 行）
   const row9=dlg.querySelector('li.dd-replace-row[data-pid="wb-p2-09"]');
   const cfgBtn=row9.querySelector('.dd-replace-expand-btn');
   const cfgBtnLabelBefore=cfgBtn.textContent;
   cfgBtn.click();
   const row9Expanded=dlg.querySelector('li.dd-replace-row[data-pid="wb-p2-09"]');
   const isExpandedAfter=row9Expanded.classList.contains('is-expanded');
   const cfgPickerOpen=Boolean(row9Expanded.querySelector('.dd-replace-picker-details')?.open);
   const countBefore=row9Expanded.querySelector('.dd-replace-col-count')?.textContent;
   const firstCfgCb=row9Expanded.querySelector('.dd-replace-picker input[type="checkbox"]');
   firstCfgCb.checked=false;
   firstCfgCb.dispatchEvent(new Event('change'));
   const countAfter=dlg.querySelector('li.dd-replace-row[data-pid="wb-p2-09"] .dd-replace-col-count')?.textContent;

   return {collapsedState,expandedState,committedRows,exceptionRows,queuedRows,allRowsVisible,cfgBtnLabelBefore,isExpandedAfter,cfgPickerOpen,countBefore,countAfter};
  });

  assert.equal(setupInfo.leftTotalCount,40,'左栏应完整展示全部 40 条已定位商品');
  assert.equal(setupInfo.searchByIdCount,1,'按抖店 ID 搜索应精准命中 1 条');
  assert.equal(setupInfo.searchByNameCount,4,'按商品名搜索应命中 4 条含冰棱镜的商品');
  assert.equal(setupInfo.afterSelectAll,40,'全选已定位应选中全部 40 条');
  assert.equal(setupInfo.activeQueueCount,24);
  assert.equal(setupInfo.progressFlickerFree,true,'进度条刷新须原地更新 DOM 节点不闪烁');
  assert.equal(setupInfo.layoutCheck.dlgScrollOk,true,'弹窗主体不得出现横向溢出');
  assert.equal(setupInfo.layoutCheck.leftScrollable,true,'40 条商品时左栏必须独立纵向滚动');
  assert.equal(setupInfo.layoutCheck.rightScrollable,true,'24 条任务时右栏必须独立纵向滚动');
  assert.match(setupInfo.layoutCheck.summaryText,/共 24 条 · 已发布 5 · 换图中 1 · 待换图 16 · 异常 2/);
  assert.match(setupInfo.layoutCheck.runBtnText,/换图中 8\/24/);
  for(const theme of ['light','dark']){
   for(const [k,ratio] of Object.entries(setupInfo.contrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} Plan2 ${k} contrast ${ratio} < 4.5`);
   }
  }
  assert.deepEqual(interactions.collapsedState,{cls:true,text:'▶ 展开左栏',expanded:'false'});
  assert.deepEqual(interactions.expandedState,{cls:false,text:'◀ 收起左栏',expanded:'true'});
  assert.equal(interactions.committedRows,6,'第 8 条完成后已发布应为 6 条');
  assert.equal(interactions.exceptionRows,2,'异常跳过应为 2 条');
  assert.equal(interactions.queuedRows,16,'待换图应为 16 条');
  assert.equal(interactions.allRowsVisible,24,'切回全部应恢复 24 条');
  assert.equal(interactions.cfgBtnLabelBefore,'配置');
  assert.equal(interactions.isExpandedAfter,true);
  assert.equal(interactions.cfgPickerOpen,true,'点击配置按钮应直接展开单套配置勾选区');
  assert.equal(interactions.countBefore,'9 套');
  assert.equal(interactions.countAfter,'8 套','取消勾选 1 套配置后行内套数应实时更新');
 }finally{
  await browser.close();
 }
});

test('换图记录存储（MAX_HISTORY_TASKS=5 / 顶部快捷条 MAX_RECENT_TASKS=3）：旧单任务平滑迁移、全量保存、保护 unknown_outcome 锁定与跨店隔离',async()=>{
 assert.equal(MAX_RECENT_TASKS,3);
 assert.equal(MAX_HISTORY_TASKS,5);
 const store=createMemoryReplaceStore('intel');

 // 1. 旧版单任务记录（无 id/title/source/wantDetail/wantSku/createdAt）平滑迁移
 const legacySaved=await store.saveJob({
  shopId:'intel',
  shop:'英特尔官方旗舰店',
  updatedAt:1700000100000,
  links:[{
   workbenchProductId:'wb-legacy',productName:'旧任务商品',doudianProductId:'3800000000000000001',
   wantDetail:true,wantSku:false,status:LINK_STATES.committed,targets:[{configId:'c1'}]
  }]
 });
 assert.ok(legacySaved.jobId&&legacySaved.id===legacySaved.jobId);
 assert.equal(legacySaved.source,TASK_SOURCES.manual);
 assert.equal(legacySaved.title,'自选商品换图');
 assert.equal(legacySaved.wantDetail,true);
 assert.equal(legacySaved.wantSku,false);
 assert.deepEqual(legacySaved.selectedProductIds,['wb-legacy']);

 // 旧参数不得造成隐式删除。
 const mkTask=(id,ts,title,status=LINK_STATES.committed,shopId='intel',extra={})=>({
  jobId:id,id,shopId,shop:shopId==='intel'?'英特尔官方旗舰店':'技嘉官方旗舰店',
  createdAt:ts,updatedAt:ts,source:TASK_SOURCES.batchParts,title,
  wantDetail:true,wantSku:true,selectedProductIds:['wb-1'],
  links:[{
   workbenchProductId:'wb-1',productName:'示例商品',doudianProductId:'3800000000000000002',
   wantDetail:true,wantSku:true,status,targets:[{configId:'c1'}],
   ...(status===LINK_STATES.unknownOutcome?{commitIntent:{operationId:'op-1'}}:{})
  }],
  ...extra
 });
 await store.saveJob(mkTask('task-2',1700000200000,'任务 2'),{maxTasks:MAX_RECENT_TASKS});
 await store.saveJob(mkTask('task-3',1700000300000,'任务 3'),{maxTasks:MAX_RECENT_TASKS});
 await store.saveJob(mkTask('task-4',1700000400000,'任务 4'),{maxTasks:MAX_RECENT_TASKS});
 const keptNormal=await store.listJobs('intel',{maxTasks:MAX_RECENT_TASKS});
 assert.deepEqual(keptNormal.map(t=>t.jobId),['task-4','task-3','task-2',legacySaved.jobId]);

 // 超过旧上限后仍完整读回，历史仅显示五条。
 const histStore=createMemoryReplaceStore('intel');
 await histStore.saveJob(mkTask('locked-1',1700000000000,'最旧锁定任务',LINK_STATES.unknownOutcome));
 for(let i=2;i<=50;i++){
  await histStore.saveJob(mkTask(`hist-${i}`,1700000000000+i*1000,`普通任务 ${i}`));
 }
 await histStore.saveJob(mkTask('ext-51',1700000060000,'',LINK_STATES.committed,'intel',{
  source:TASK_SOURCES.externalFolder,folderName:'技嘉1225导出',folderPath:'D:/exports/giga-1225'
 }));
 const histKept=await histStore.listJobs('intel');
 assert.equal(histKept.length,51);
 assert.equal(histKept[0].jobId,'ext-51');
 assert.equal(histKept[0].title,'文件夹 · 技嘉1225导出');
 assert.equal(histKept[0].folderPath,'D:/exports/giga-1225');
 const {history,recovery}=projectTaskLists(histKept);
 assert.deepEqual(history.map(j=>j.jobId),['ext-51','hist-50','hist-49','hist-48','hist-47']);
 assert.deepEqual(recovery.map(j=>j.jobId),['locked-1']);
 assert.ok(histKept.some(t=>t.jobId==='hist-2'));

 // 旧调用方指定的显示上限不会改变存储。
 const lockStore=createMemoryReplaceStore('intel');
 await lockStore.saveJob(mkTask('locked-oldest',1700000100000,'含待确认锁定（最旧）',LINK_STATES.unknownOutcome),{maxTasks:MAX_RECENT_TASKS});
 await lockStore.saveJob(mkTask('normal-mid',1700000200000,'普通任务（次旧）',LINK_STATES.committed),{maxTasks:MAX_RECENT_TASKS});
 await lockStore.saveJob(mkTask('normal-recent',1700000300000,'普通任务（较新）',LINK_STATES.committed),{maxTasks:MAX_RECENT_TASKS});
 await lockStore.saveJob(mkTask('normal-newest',1700000400000,'最新任务',LINK_STATES.queued),{maxTasks:MAX_RECENT_TASKS});
 const keptProtected=await lockStore.listJobs('intel',{maxTasks:MAX_RECENT_TASKS});
 assert.deepEqual(keptProtected.map(t=>t.jobId),['normal-newest','normal-recent','normal-mid','locked-oldest']);
 assert.equal(hasLockedUnknownLink(keptProtected[3]),true);

 // 4. 跨店隔离 + 任务卡/极简历史摘要与时间格式
 await lockStore.saveJob(mkTask('giga-1',1700000500000,'技嘉换件',LINK_STATES.committed,'gigabyte'));
 assert.equal((await lockStore.listJobs('intel')).length,4);
 assert.deepEqual((await lockStore.listJobs('gigabyte')).map(t=>t.jobId),['giga-1']);
 const cardDone=summarizeTaskCard(mkTask('c-done',1700000500000,'已完成',LINK_STATES.committed));
 assert.equal(cardDone.badge.label,'全部完成');
 assert.match(cardDone.summaryText,/已发布 1\/1/);
 const histSum=summarizeHistoryTask({
  ...mkTask('h-1',1700000500000,'文件夹 · 1225',LINK_STATES.committed,'intel',{wantDetail:true,wantSku:false}),
  links:[{workbenchProductId:'wb-1',status:LINK_STATES.committed,receipt:{alreadySameDetailCount:3,alreadySameSkuCount:1},targets:[{configId:'c1'}]}]
 });
 assert.equal(histSum.badge.label,'已完成');
 assert.equal(histSum.scopeLabel,'仅配置图');
 assert.equal(histSum.skippedSameTotal,4);
 const cardUnk=summarizeTaskCard(mkTask('c-unk',1700000500000,'待确认',LINK_STATES.unknownOutcome));
 assert.equal(cardUnk.badge.label,'待确认');
 const nowMs=new Date(2026,11,22,15,0).getTime();
 assert.equal(formatTaskTime(new Date(2026,11,22,14,10).getTime(),nowMs),'今天 14:10');
 assert.equal(formatTaskTime(new Date(2026,11,21,18,25).getTime(),nowMs),'昨天 18:25');
 assert.equal(formatTaskTime(new Date(2026,11,19,9,5).getTime(),nowMs),'12-19 09:05');
});

test('格式 A 顶部最近 3 次任务切换卡真实浏览器 E2E：自动载入最新、跨任务零跳转切换、取消新建不挤旧、运行中禁切、演示不污染真店与深浅双主题实测',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const rel=new URL(route.request().url()).pathname.replace(/^\//,'');
   if(rel==='__test__.html'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body style="margin:0;background:#262626"><div id="host" data-workbench-theme="light"></div></body></html>'});
    return;
   }
   const {readFile}=await import('node:fs/promises');
   const buf=await readFile(rootDir+rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':rel.endsWith('.js')?'application/javascript; charset=utf-8':'text/html; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:buf});
  });
  await page.goto('https://test.invalid/__test__.html',{waitUntil:'domcontentloaded'});
  const shotDir=process.env.SAVE_HISTORY_A_SHOTS||'';

  const phase1=await page.evaluate(async()=>{
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   const cssText=await (await fetch('https://test.invalid/detail-map.css')).text();
   const st=document.createElement('style');st.textContent=cssText;root.append(st);
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {buildFrozenLinkPlan,createReplaceJob,LINK_STATES,replaceImageKey,TASK_SOURCES}=await import('https://test.invalid/detail-replace-model.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {plan,products}=await import('https://test.invalid/detail-map-model.js');

   let progressCb=null;
   window.detailLabListenProgress=async cb=>{progressCb=cb;return ()=>{progressCb=null;};};

   const specs=[
    ['wb-h1','O11M黑3834829632184647903','3834829632184647903',18],
    ['wb-h2','Z20 3797783988790231207','3797783988790231207',15],
    ['wb-h3','X400竖装3819294451856179300','3819294451856179300',6],
    ['wb-h4','M3黑灰多规格3825399515997929652','3825399515997929652',12],
    ['wb-h5','X400CGV2无卡3838168483976314977','3838168483976314977',10],
    ['wb-h6','英特尔双12起飞1号3797540741002166472','3797540741002166472',15],
    ['wb-h7','O11VC 12期3801278891692261624','3801278891692261624',14]
   ];
   const allProducts=[],allRows=[],records=new Map();
   for(const [wbId,name,did,cnt] of specs){
    const rows=Array.from({length:cnt},(_,k)=>({
     id:`${wbId}-c${k+1}`,productId:wbId,shopId:shop.id,product:name,
     skuId:`33996296${did.slice(-4)}${String(k+1).padStart(2,'0')}`,spu:did,
     productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${did}`,
     version:'进阶版',name:`配置${k+1}`,nasVersion:'1',skuExportMode:'dedicated',hiddenModules:[]
    }));
    const p=products(rows,shop)[0];
    const rawDetail=Array.from({length:cnt+3},(_,k)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/ha_${wbId}_${k+1}.png`}));
    const rec={
     schema:'doudian.detail-map.v1',version:`v-${wbId}`,shopId:shop.id,shop:shop.name,
     workbenchProductId:wbId,productId:did,doudianProductId:did,spu:did,
     start:2,counts:[cnt,0],skippedConfigIds:[],bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),detail:plan(rawDetail,2,[cnt,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
    };
    p.record=rec;
    allProducts.push(p);
    allRows.push(...rows);
    records.set(wbId,rec);
   }

   const makePlans=pids=>pids.map(pid=>{
    const p=allProducts.find(x=>x.workbenchProductId===pid);
    return buildFrozenLinkPlan({
     product:p,fullConfigs:allRows,savedRecord:records.get(pid),
     candidate:{shopId:shop.id,workbenchProductId:pid,allConfigs:true,configIds:[]},
     wantDetail:true,wantSku:true
    });
   });

   // 预置 3 次真实历史任务（第 3 次最旧，第 2 次全部完成，第 1 次最新待继续）
   const now=Date.now();
   const store=createMemoryReplaceStore(shop.id);
   const task3=createReplaceJob({
    shopId:shop.id,shop:shop.name,mode:'phase2-grayscale',
    plans:makePlans(['wb-h1','wb-h2','wb-h3','wb-h4','wb-h5']),
    source:TASK_SOURCES.batchParts,title:'金百达 16G → 光威 32G · 同步调价',
    jobId:'task-hist-3',createdAt:now-2*86400000
   });
   task3.links[0].status=LINK_STATES.committed;task3.links[0].detailDone=true;task3.links[0].skuDone=true;
   task3.links[1].status=LINK_STATES.committed;task3.links[1].detailDone=true;task3.links[1].skuDone=true;
   task3.links[2].status=LINK_STATES.committed;task3.links[2].detailDone=true;task3.links[2].skuDone=true;
   task3.links[3].status=LINK_STATES.blocked;task3.links[3].blockers=['多规格共用图跳过：规格「配置:默认」被 2 个 SKU 共用'];
   task3.links[4].status=LINK_STATES.blocked;task3.links[4].blockers=['线上新增头图移位，需重定位后换图'];
   await store.saveJob(task3);

   const task2=createReplaceJob({
    shopId:shop.id,shop:shop.name,mode:'phase2-grayscale',
    plans:makePlans(['wb-h1','wb-h2','wb-h3','wb-h4','wb-h5','wb-h6']),
    source:TASK_SOURCES.batchAddons,title:'批量修改加购说明（升级 360 水冷）',
    jobId:'task-hist-2',createdAt:now-86400000
   });
   for(const l of task2.links){l.status=LINK_STATES.committed;l.detailDone=true;l.skuDone=true;}
   await store.saveJob(task2);

   const task1=createReplaceJob({
    shopId:shop.id,shop:shop.name,mode:'phase2-grayscale',
    plans:makePlans(['wb-h1','wb-h2','wb-h3','wb-h4','wb-h5','wb-h6','wb-h7']),
    source:TASK_SOURCES.batchParts,title:'致态 Ti600 1T → 雷克沙 THOR Pro 1T · 不改价',
    jobId:'task-hist-1',createdAt:now-1800000
   });
   task1.links[0].status=LINK_STATES.committed;task1.links[0].detailDone=true;task1.links[0].skuDone=true;
   task1.links[1].status=LINK_STATES.committed;task1.links[1].detailDone=true;task1.links[1].skuDone=true;
   task1.links[3].status=LINK_STATES.blocked;task1.links[3].blockers=['多规格共用图跳过：规格「配置:默认」被 2 个 SKU 共用'];
   task1.links[4].status=LINK_STATES.blocked;task1.links[4].blockers=['线上新增头图移位，需重定位后换图'];
   await store.saveJob(task1);

   const toasts=[];
   let releaseH3=null;
   const pendingAfter=new Map();
   const ctrl=createReplaceTaskController({
    shop:()=>shop,mountRoot:root,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],
    readSavedRecord:async l=>structuredClone(records.get(l.workbenchProductId)||null),
    saveDetailMapRecord:async(l,nr)=>{records.set(l.workbenchProductId,structuredClone(nr));return structuredClone(nr);},
    readLiveSnapshot:async l=>{
     const p=allProducts.find(x=>x.workbenchProductId===l.workbenchProductId);
     const r=buildFrozenLinkPlan({product:p,fullConfigs:allRows,savedRecord:records.get(l.workbenchProductId),candidate:{shopId:shop.id,workbenchProductId:l.workbenchProductId,allConfigs:true,configIds:[]},wantDetail:l.wantDetail,wantSku:l.wantSku});
     return {frozenBasis:r.frozenBasis,hasDirtyDraft:false};
    },
    renderReplaceAssets:async({targets})=>{
     const m=new Map(),sha='e'.repeat(64);
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:1000,height:1396,bytes:200000,mime:'image/png',sha256:sha,fileName:`d_${t.configId}.png`,base64:'AAAA'});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:1000,height:1000,bytes:200000,mime:'image/png',sha256:sha,fileName:`s_${t.configId}.png`,base64:'BBBB'});
     }
     return m;
    },
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-takeover'){
      if(req.workbenchProductId==='wb-h3'){
       progressCb?.({
        jobId:req.jobId,shopId:shop.id,workbenchProductId:'wb-h3',
        phase:'detail',detailDone:4,detailTotal:6,skuDone:0,skuTotal:6,
        message:'正在替换配置图 4/6…'
       });
       await new Promise(r=>{releaseH3=()=>r();});
      }
      const rec=records.get(req.workbenchProductId);
      const posMap=new Map(),detailReplaced=[];
      for(const op of req.detailOps){
       const nu=`https://p6-aio.ecombdimg.com/ecom-shop-material/ha_new_${req.workbenchProductId}_${op.position}.png`;
       posMap.set(op.position,nu);
       detailReplaced.push({position:op.position,newUrl:nu,newKey:replaceImageKey(nu)});
      }
      const pRows=allRows.filter(r=>r.productId===req.workbenchProductId);
      const skuReplaced=req.skuOps.map((op,idx)=>({
       skuId:op.skuId,specValueId:`val_${idx+1}`,
       oldImgKey:`https://ecombdimg.com/ecom-shop-material/ha_old_${idx+1}.png`,
       newImgKey:`https://ecombdimg.com/ecom-shop-material/ha_new_sku_${req.workbenchProductId}_${idx+1}.png`
      }));
      pendingAfter.set(req.workbenchProductId,posMap);
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:rec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:rec.detail.map((d,i)=>replaceImageKey(posMap.get(i+1)||d.url)),
       detailReplaced,skuReplaced,expectedSkuIds:req.expectedSkuIds,
       expectedSkus:pRows.map((r,idx)=>({skuId:r.skuId,specDetailIds:[`val_${idx+1}`]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const rec=records.get(req.workbenchProductId);
      const pRows=allRows.filter(r=>r.productId===req.workbenchProductId);
      const posMap=pendingAfter.get(req.workbenchProductId)||new Map();
      const items=rec.detail.map((d,i)=>{const u=posMap.get(i+1)||d.url;return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};});
      const vals=pRows.map((r,idx)=>({id:`val_${idx+1}`,name:r.name,hasImg:true,imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/ha_new_sku_${req.workbenchProductId}_${idx+1}.png`,imgKey:`https://ecombdimg.com/ecom-shop-material/ha_new_sku_${req.workbenchProductId}_${idx+1}.png`,referencedSkuIds:[r.skuId],referencedSkuCount:1}));
      const skus=pRows.map((r,idx)=>({skuId:r.skuId,specDetailIds:[`val_${idx+1}`]}));
      return {
       ready:true,stage:'post-submit',routeId:rec.doudianProductId,originProductId:rec.doudianProductId,
       shop:shop.name,spu:rec.doudianProductId,hasNormalView:true,hasAdvancedView:false,detailDisabled:false,
       hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:48,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:structuredClone(vals)}],
       originSkus:structuredClone(skus),formSkus:structuredClone(skus),
       auditStatus:'normal',formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:m=>toasts.push(String(m||'')),
    storeFactory:()=>store
   });

   // 1. 从侧边栏入口直接打开（无预设商品）-> 自动展示顶部 3 张任务卡并选中第 1 次（最新）
   await ctrl.openDialog({productsList:allProducts,selectedProductIds:[],fullConfigs:allRows});
   const dlg=root.getElementById('dd-replace-dialog');
   const initCards=[...dlg.querySelectorAll('#ddr-task-strip .dd-replace-task-card')].map(c=>({
    id:c.dataset.taskId,
    active:c.classList.contains('is-active'),
    text:c.textContent
   }));
   const initJobId=ctrl.getCurrentJob().jobId;

   // 2. 手动关闭自动发布再切到第 2 次任务（全部完成）再切到第 3 次任务（剩 2 异常），校验状态与导出按钮完全隔离且自动恢复默认开启
   dlg.querySelector('#ddr-auto-publish').checked=false;
   dlg.querySelector('#ddr-auto-publish').dispatchEvent(new Event('change'));
   dlg.querySelector('[data-task-id="task-hist-2"]').click();
   const afterSwitch2={
    jobId:ctrl.getCurrentJob().jobId,
    rowCount:dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length,
    exportHidden:dlg.querySelector('#ddr-export-manual-all').hidden,
    autoPublishReset:dlg.querySelector('#ddr-auto-publish').checked
   };
   dlg.querySelector('[data-task-id="task-hist-3"]').click();
   const afterSwitch3={
    jobId:ctrl.getCurrentJob().jobId,
    rowCount:dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length,
    exportText:dlg.querySelector('#ddr-export-manual-all').textContent
   };

   // 3. 点「＋ 新建任务」勾选 1 个商品但不点开始，直接切回第 1 次任务 -> 绝不挤掉第 3 次真实历史记录！
   dlg.querySelector('#ddr-new-task').click();
   const draftCountBeforeSelect=ctrl.getCurrentJob().links.length;
   const cb1=dlg.querySelector('#ddr-link-picker input[data-pid="wb-h1"]');
   cb1.checked=true;cb1.dispatchEvent(new Event('change'));
   const storedWhileDraft=(await store.listJobs(shop.id)).map(t=>t.jobId);
   dlg.querySelector('[data-task-id="task-hist-1"]').click();
   const storedAfterCancelDraft=(await store.listJobs(shop.id)).map(t=>t.jobId);

   // 4. 在第 1 次任务上点击「继续换图」直到 wb-h3 进入 replacing 进行中态；校验运行中禁止切换任务与点击新建
   dlg.querySelector('#ddr-run').click();
   while(!releaseH3){await new Promise(r=>setTimeout(r,20));}
   await new Promise(r=>setTimeout(r,30));
   const prevToastLen=toasts.length;
   dlg.querySelector('[data-task-id="task-hist-2"]').click();
   dlg.querySelector('#ddr-new-task').click();
   const blockedWhileRunning={
    stillTask1:ctrl.getCurrentJob().jobId==='task-hist-1',
    toasts:toasts.slice(prevToastLen),
    task1CardText:dlg.querySelector('[data-task-id="task-hist-1"]').textContent
   };

   // 5. 浅色与深色模式格式 A 全部新控件对比度实测 >= 4.5 + 1440x900 无横向溢出
   const contrastOf=el=>{
    const {color,backgroundColor}=getComputedStyle(el);
    const lum=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3).map(n=>n/255)
     .map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const [a,b]=[lum(color),lum(backgroundColor)].sort((x,y)=>y-x);
    return (a+0.05)/(b+0.05);
   };
   const contrasts={};
   for(const theme of ['light','dark']){
    host.dataset.workbenchTheme=theme;
    const activeCard=dlg.querySelector('.dd-replace-task-card.is-active');
    const idleCard=dlg.querySelector('.dd-replace-task-card:not(.is-active)');
    contrasts[theme]={
     shopPill:contrastOf(dlg.querySelector('#ddr-shop-pill')),
     driftPill:contrastOf(dlg.querySelector('#ddr-auto-refresh-label')),
     driftState:contrastOf(dlg.querySelector('#ddr-auto-refresh-state')),
     publishPill:contrastOf(dlg.querySelector('#ddr-auto-publish-label')),
     publishState:contrastOf(dlg.querySelector('#ddr-auto-publish-state')),
     activeCardTitle:contrastOf(activeCard.querySelector('.dd-replace-task-title')),
     activeCardOrder:contrastOf(activeCard.querySelector('.dd-replace-task-order')),
     activeCardCounts:contrastOf(activeCard.querySelector('.dd-replace-task-counts')),
     activeCardProg:contrastOf(activeCard.querySelector('.dd-replace-task-prog')),
     idleCardTitle:contrastOf(idleCard.querySelector('.dd-replace-task-title')),
     idleCardOrder:contrastOf(idleCard.querySelector('.dd-replace-task-order')),
     idleCardProg:contrastOf(idleCard.querySelector('.dd-replace-task-prog')),
     newTaskBtn:contrastOf(dlg.querySelector('#ddr-new-task strong'))
    };
   }
   host.dataset.workbenchTheme='light';
   const overflowWide={
    dialog:dlg.scrollWidth<=dlg.clientWidth+1,
    strip:dlg.querySelector('#ddr-task-strip').scrollWidth<=dlg.querySelector('#ddr-task-strip').clientWidth+1,
    list:dlg.querySelector('#ddr-list').scrollWidth<=dlg.querySelector('#ddr-list').clientWidth+1
   };
   window.__histA={host,root,dlg,ctrl,store,shop,releaseH3:()=>releaseH3?.()};
   return {initCards,initJobId,afterSwitch2,afterSwitch3,draftCountBeforeSelect,storedWhileDraft,storedAfterCancelDraft,blockedWhileRunning,contrasts,overflowWide};
  });

  if(shotDir){
   await page.evaluate(()=>{document.activeElement?.blur?.();window.__histA.root.activeElement?.blur?.();window.__histA.host.dataset.workbenchTheme='light';});
   await page.waitForTimeout(80);
   await page.screenshot({path:`${shotDir}\\verify-history-A-light.png`});
   await page.evaluate(()=>{window.__histA.host.dataset.workbenchTheme='dark';});
   await page.waitForTimeout(80);
   await page.screenshot({path:`${shotDir}\\verify-history-A-dark.png`});
   await page.evaluate(()=>{window.__histA.host.dataset.workbenchTheme='light';});
  }
  const switchShotDir=process.env.SAVE_SWITCH_SHOTS||'';
  if(switchShotDir){
   await page.evaluate(()=>{document.activeElement?.blur?.();window.__histA.root.activeElement?.blur?.();window.__histA.host.dataset.workbenchTheme='light';});
   await page.waitForTimeout(80);
   await page.screenshot({path:`${switchShotDir}\\verify-switches-light.png`});
   await page.evaluate(()=>{window.__histA.host.dataset.workbenchTheme='dark';});
   await page.waitForTimeout(80);
   await page.screenshot({path:`${switchShotDir}\\verify-switches-dark.png`});
   await page.evaluate(()=>{window.__histA.host.dataset.workbenchTheme='light';});
  }

  // 检验 1180×720 视口下无横向溢出、表头与双栏不被裁剪
  await page.setViewportSize({width:1180,height:720});
  const compact1180=await page.evaluate(()=>{
   const {dlg}=window.__histA;
   const splitRect=dlg.querySelector('#ddr-split').getBoundingClientRect();
   const headRect=dlg.querySelector('#ddr-tbl-head').getBoundingClientRect();
   return {
    dlgScrollOk:dlg.scrollWidth<=dlg.clientWidth+1,
    stripScrollOk:dlg.querySelector('#ddr-task-strip').scrollWidth<=dlg.querySelector('#ddr-task-strip').clientWidth+1,
    splitHeight:Math.round(splitRect.height),
    tblHeadVisible:headRect.height>=18
   };
  });

  // 暂停结束第 3 条 -> 切换模拟演示模式确认隐藏任务栏且 0 污染真店最近 3 次记录
  const demoCheck=await page.evaluate(async()=>{
   const {dlg,ctrl,store,shop,releaseH3}=window.__histA;
   dlg.querySelector('#ddr-pause').click();
   releaseH3();
   while(ctrl.getCurrentJob().links.some(l=>['preflight','replacing'].includes(l.status))){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,40));
   dlg.querySelector('#ddr-mode-demo').click();
   const stripHiddenInDemo=dlg.querySelector('#ddr-task-strip').hidden;
   dlg.querySelector('#ddr-back-live').click();
   const storedAfterDemo=(await store.listJobs(shop.id)).map(t=>t.jobId);
   const restoredJobId=ctrl.getCurrentJob().jobId;
   return {stripHiddenInDemo,storedAfterDemo,restoredJobId};
  });

  assert.equal(phase1.initCards.length,3);
  assert.equal(phase1.initCards[0].id,'task-hist-1');
  assert.equal(phase1.initCards[0].active,true);
  assert.equal(phase1.initJobId,'task-hist-1');
  assert.deepEqual(phase1.afterSwitch2,{jobId:'task-hist-2',rowCount:6,exportHidden:true,autoPublishReset:true});
  assert.deepEqual(phase1.afterSwitch3,{jobId:'task-hist-3',rowCount:5,exportText:'导出本任务异常图（2 条）'});
  assert.equal(phase1.draftCountBeforeSelect,0,'点新建任务应清空选择进入空白草稿');
  assert.deepEqual(phase1.storedWhileDraft,['task-hist-1','task-hist-2','task-hist-3'],'未开始执行的新建草稿绝不得挤掉第 3 条真实历史任务');
  assert.deepEqual(phase1.storedAfterCancelDraft,['task-hist-1','task-hist-2','task-hist-3']);
  assert.equal(phase1.blockedWhileRunning.stillTask1,true,'队列运行中禁止切换任务');
  assert.ok(phase1.blockedWhileRunning.toasts.some(t=>/请先暂停再切换任务/.test(t)));
  assert.match(phase1.blockedWhileRunning.task1CardText,/进行中/);
  for(const theme of ['light','dark']){
   for(const [k,ratio] of Object.entries(phase1.contrasts[theme])){
    assert.ok(ratio>=4.5,`${theme} HistoryA ${k} contrast ${ratio} < 4.5`);
   }
  }
  assert.deepEqual(phase1.overflowWide,{dialog:true,strip:true,list:true});
  assert.equal(compact1180.dlgScrollOk,true,'1180×720 下不得出现横向溢出');
  assert.equal(compact1180.stripScrollOk,true);
  assert.ok(compact1180.splitHeight>=380,`1180×720 下双栏可用高度 ${compact1180.splitHeight}px 偏低`);
  assert.equal(compact1180.tblHeadVisible,true,'1180×720 下表头不得被裁剪');
  assert.equal(demoCheck.stripHiddenInDemo,true,'模拟演示模式应隐藏真实店铺任务切换栏');
  assert.deepEqual(demoCheck.storedAfterDemo,['task-hist-1','task-hist-2','task-hist-3'],'模拟演示绝不污染真实店铺的最近 3 次任务');
  assert.equal(demoCheck.restoredJobId,'task-hist-1','从演示返回正式模式应平滑恢复原活跃历史任务');
 }finally{
  await browser.close();
 }
});

test('事项 #450 · 3+ 版本多间隔与 0 间隔连续定位的自动换图冻结规划、漂移检测与 CAS 写回保槽',async()=>{
 const {plan,products,validate}=await import('../public/workbench/detail-map-model.js');
 const shop={id:'gigabyte',name:'技嘉旗舰店'};
 const spu='3888111122223333444';
 const spec=[['基础版',4],['高级版',5],['豪华版',3]];
 const rows=[];
 let idx=0;
 for(const [ver,cnt] of spec){
  for(let k=0;k<cnt;k++){
   idx++;
   rows.push({
    id:`g3-c${idx}`,shopId:shop.id,productId:'wb-g3',product:'HAFII500 白',spu,
    productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`,
    skuId:`660000000${String(idx).padStart(2,'0')}`,name:`配置${idx}`,version:ver,
    shortName:`配置${idx}：${ver}`,nasVersion:'2',skuExportMode:'dedicated',hiddenModules:[]
   });
  }
 }
 const [prod]=products(rows,shop);
 const rawDetail=Array.from({length:20},(_,i)=>({
  position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/g3_${i+1}.png`,pending:false
 }));
 const bands=[{count:4,gapAfter:1},{count:5,gapAfter:1},{count:3,gapAfter:0}];
 const slotted=plan(rawDetail,3,bands).map(s=>({...s,configId:s.number!==null?rows[s.number-1].id:null}));
 const savedRecord=validate(prod,{
  schema:'doudian.detail-map.v1',shop:shop.name,productId:spu,spu,
  detected:{shop:shop.name,productId:spu,spu},specs:[],shared:[],warnings:[],
  skus:rows.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:3,counts:[12,0],layoutBands:bands,detail:slotted,confirmedAt:'2026-12-25T03:00:00Z'
 });

 // 1. 自动换图冻结规划：12 套配置全部精准定位，跳过第 7 张与第 13 张间隔图
 const frozen=buildFrozenLinkPlan({
  product:prod,fullConfigs:rows,savedRecord,
  candidate:{shopId:shop.id,workbenchProductId:'wb-g3',allConfigs:true,configIds:[]},
  wantDetail:true,wantSku:true
 });
 assert.deepEqual(frozen.blockedReasons,[]);
 assert.equal(frozen.targets.length,12);
 assert.deepEqual(frozen.targets.map(t=>t.position),[3,4,5,6,8,9,10,11,12,14,15,16]);

 // 2. 漂移检测：第 2 个间隔图（#13）变动必须作为锚点硬拦；第 10 套配置（#14）单改允许原地同步
 const liveGap2=rawDetail.map((d,i)=>i===12?{...d,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/gap2_changed.png'}:d);
 const driftGap2=classifyDetailBaselineDrift(savedRecord,liveGap2,[14]);
 assert.equal(driftGap2.canInPlaceRefresh,false);
 assert.deepEqual(driftGap2.changedAnchorPositions,[13]);
 const liveCfg10=rawDetail.map((d,i)=>i===13?{...d,url:'https://p6-aio.ecombdimg.com/ecom-shop-material/cfg10_changed.png'}:d);
 const driftCfg10=classifyDetailBaselineDrift(savedRecord,liveCfg10,[14]);
 assert.equal(driftCfg10.kind,'in_place_config_only');
 assert.equal(driftCfg10.canInPlaceRefresh,true);

 // 3. CAS 回写（非手工绑定记录）必须完整保留全部 configId、多段 gap 与 layoutBands
 const cas=planCasDetailMapUpdate(savedRecord,liveCfg10,computeRecordVersion(savedRecord));
 assert.equal(cas.ok,true);
 assert.deepEqual(cas.nextRecord.layoutBands,bands);
 assert.equal(cas.nextRecord.detail[6].role,'gap');
 assert.equal(cas.nextRecord.detail[12].role,'gap');
 assert.equal(cas.nextRecord.detail[13].configId,'g3-c10');
 assert.equal(cas.nextRecord.detail[15].configId,'g3-c12');
});

test('事项 #450 Task 1 实机 Playwright · 极简「换图记录」（双页签、文件夹自动落盘、筛选搜索、明细三列表、补跑异常引导防盲用与 760~1440px 双主题对比度>=4.5）',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1280,height:820}});
 const page=await context.newPage();
 const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
 await page.route('https://test.invalid/**',async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/'){
   await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html data-workbench-theme="light"><body></body></html>'});
   return;
  }
  const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
  const file=path.join(rootDir,rel);
  const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
 });
 await page.goto('https://test.invalid/');

 await page.evaluate(async()=>{
  const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
  const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
  const {products,plan}=await import('https://test.invalid/detail-map-model.js');
  const {LINK_STATES,TASK_SOURCES}=await import('https://test.invalid/detail-replace-model.js');
  const {buildExportManifest,buildExportManifestMeta}=await import('https://test.invalid/image-export-manifest.js');
  const cssText=await (await fetch('https://test.invalid/detail-map.css')).text();
  const host=document.createElement('div');
  host.dataset.workbenchTheme='light';
  const root=host.attachShadow({mode:'open'});
  const style=document.createElement('style');
  style.textContent=cssText;
  root.append(style);
  document.body.append(host);

  const shop={id:'gigabyte',name:'技嘉旗舰店'};
  const mkProd=(wbId,name,spu)=>{
   const cfgs=[1,2].map(n=>({
    id:`${wbId}-c${n}`,shopId:shop.id,productId:wbId,product:name,spu,
    skuId:`${spu.slice(-6)}0${n}`,name:`配置${n}`,version:'标准版',price:4999+n*100,nasVersion:1,workspaceOrder:n,
    parts:[{slot:'CPU',name:`i5-${n}`,qty:1,goodsId:`g${n}`}]
   }));
   const [p]=products(cfgs,shop);
   const raw=Array.from({length:6},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${wbId}_${i+1}.png`}));
   p.record={
    schema:'doudian.detail-map.v1',shop:shop.name,shopId:shop.id,workbenchProductId:wbId,
    productId:spu,doudianProductId:spu,spu,actualSpu:spu,start:2,counts:[2,0],
    layoutBands:[{count:2,gapAfter:0}],
    bindingConfigs:cfgs.map(({id,skuId})=>({id,skuId})),detail:plan(raw,2,[{count:2,gapAfter:0}]).map(s=>({...s,configId:s.number!==null?cfgs[s.number-1].id:null})),
    skus:cfgs.map(c=>({skuId:c.skuId,names:[c.name],images:[]})),specs:[],shared:[],warnings:[]
   };
   return {p,cfgs};
  };
  const a=mkProd('wb-g300','G300白','388811110001');
  const b=mkProd('wb-bo400','BO400CG七彩虹','388811110002');
  const allProducts=[a.p,b.p];
  const allConfigs=[...a.cfgs,...b.cfgs];
  const store=createMemoryReplaceStore(shop.id);
  const toasts=[];

  // 预置 2 条历史记录：1 条已完成内置任务 + 1 条含异常的外部文件夹换图任务（未载入内存目录）
  await store.saveJob({
   jobId:'hist-manual-done',id:'hist-manual-done',shopId:shop.id,shop:shop.name,
   source:TASK_SOURCES.manual,title:'自选商品换图',wantDetail:true,wantSku:true,
   createdAt:Date.now()-3600000,updatedAt:Date.now()-3500000,
   selectedProductIds:['wb-g300'],
   links:[{
    shopId:shop.id,workbenchProductId:'wb-g300',productName:'G300白',doudianProductId:'388811110001',expectedSpu:'388811110001',
    wantDetail:true,wantSku:true,status:LINK_STATES.committed,
    targets:[{configId:'wb-g300-c1',wantDetail:true,wantSku:true},{configId:'wb-g300-c2',wantDetail:true,wantSku:true}],
    receipt:{alreadySameDetailCount:1,alreadySameSkuCount:1,replacedDetailCount:1,replacedSkuCount:1,casUpdated:true},
    blockers:[],warnings:[]
   }]
  });
  await store.saveJob({
   jobId:'hist-folder-exc',id:'hist-folder-exc',shopId:shop.id,shop:shop.name,
   source:TASK_SOURCES.externalFolder,title:'文件夹 · 技嘉1225双链导出',folderName:'技嘉1225双链导出',folderPath:'D:/exports/giga-1225',
   wantDetail:true,wantSku:false,
   createdAt:Date.now()-1800000,updatedAt:Date.now()-1700000,
   selectedProductIds:['wb-g300','wb-bo400'],
   links:[
    {
     shopId:shop.id,workbenchProductId:'wb-g300',productName:'G300白',doudianProductId:'388811110001',expectedSpu:'388811110001',
     wantDetail:true,wantSku:false,status:LINK_STATES.committed,
     targets:[{configId:'wb-g300-c1',wantDetail:true,wantSku:false},{configId:'wb-g300-c2',wantDetail:true,wantSku:false}],
     receipt:{alreadySameDetailCount:2,alreadySameSkuCount:0,replacedDetailCount:0,replacedSkuCount:0,alreadyUpToDate:true,casUpdated:false},
     blockers:[],warnings:[]
    },
    {
     shopId:shop.id,workbenchProductId:'wb-bo400',productName:'BO400CG七彩虹',doudianProductId:'388811110002',expectedSpu:'388811110002',
     wantDetail:true,wantSku:false,status:LINK_STATES.failed,
     targets:[{configId:'wb-bo400-c1',wantDetail:true,wantSku:false},{configId:'wb-bo400-c2',wantDetail:true,wantSku:false}],
     blockers:['底部详情图预检失败'],lastError:'底部详情图预检失败',warnings:[]
    }
   ]
  });

  const shaOf=idx=>String(idx).repeat(64).slice(0,64);
  const deliveredItems=[
   ...a.cfgs.map((c,i)=>({
    name:`${a.p.name}_配置图/${i+1}_${c.name}.png`,
    manifestMeta:buildExportManifestMeta({name:`${a.p.name}_配置图/${i+1}_${c.name}.png`,config:{...c,layout:'long'}},{sha256:shaOf(i+1)})
   })),
   ...b.cfgs.map((c,i)=>({
    name:`${b.p.name}_配置图/${i+1}_${c.name}.png`,
    manifestMeta:buildExportManifestMeta({name:`${b.p.name}_配置图/${i+1}_${c.name}.png`,config:{...c,layout:'long'}},{sha256:shaOf(i+5)})
   }))
  ];
  const repickManifest=buildExportManifest({report:{shopId:shop.id,shop:shop.name},deliveredItems});
  const repickImages=deliveredItems.map((it,idx)=>({
   assetId:`ast-repick-${idx+1}`,
   relPath:it.name,
   width:1400,height:1912,bytes:120000,
   sha256:it.manifestMeta.sha256
  }));

  const ctrl=createReplaceTaskController({
   shop:()=>shop,
   mountRoot:root,
   readFullConfigs:()=>allConfigs,
   renderReplaceAssets:async()=>({detail:[],sku:[]}),
   invoke:async req=>{
    if(req.action==='replace-pick-external-folder'){
     return {
      cancelled:false,selectionId:'sel-repick-1',folderToken:'sel-repick-1',
      folderName:'技嘉1225双链导出',folderPath:'D:/exports/giga-1225',
      manifests:[{relPath:'manifest.json',raw:JSON.stringify(repickManifest)}],
      images:repickImages
     };
    }
    return {};
   },
   storeFactory:()=>store,
   toast:m=>toasts.push(String(m))
  });

  await ctrl.openDialog({productsList:allProducts,fullConfigs:allConfigs});
  const dlg=root.getElementById('dd-replace-dialog');
  window.__histTest={host,root,dlg,ctrl,store,toasts};
 });

 // 1) 顶部双页签、无多余 KPI/导出/复制按钮、筛选搜索与行内三列表格展开
 const uiCheck=await page.evaluate(async()=>{
  const {dlg,toasts}=window.__histTest;
  const tabCur=dlg.querySelector('#ddr-tab-current');
  const tabHist=dlg.querySelector('#ddr-tab-history');
  const stripFirstTitle=dlg.querySelector('#ddr-task-strip .dd-replace-task-title')?.textContent||'';
  tabHist.click();
  await new Promise(r=>setTimeout(r,30));
  const histView=dlg.querySelector('#ddr-history-view');
  const histText=histView.textContent||'';
  const allCount=dlg.querySelectorAll('#ddr-history-list .dd-hist-item').length;
  dlg.querySelector('#ddr-hist-filter-done').click();
  const doneCount=dlg.querySelectorAll('#ddr-history-list .dd-hist-item').length;
  dlg.querySelector('#ddr-hist-filter-exc').click();
  const excCount=dlg.querySelectorAll('#ddr-history-list .dd-hist-item').length;
  dlg.querySelector('#ddr-hist-filter-all').click();
  const search=dlg.querySelector('#ddr-hist-search');
  search.value='388811110002';
  search.dispatchEvent(new Event('input'));
  const searchSpuCount=dlg.querySelectorAll('#ddr-history-list .dd-hist-item').length;
  search.value='';
  search.dispatchEvent(new Event('input'));
  const items=[...dlg.querySelectorAll('#ddr-history-list .dd-hist-item')];
  items[0].querySelector('.dd-hist-toggle-btn').click();
  items[1].querySelector('.dd-hist-toggle-btn').click();
  const tableHeaders=[...dlg.querySelectorAll('#ddr-history-list .dd-hist-table')[0].querySelectorAll('th')].map(th=>th.textContent);
  const firstErrText=dlg.querySelector('#ddr-history-list .dd-hist-reason-err')?.textContent||'';
  const casBadgeText=dlg.querySelector('#ddr-history-list .dd-hist-cas-tag')?.textContent||'';
  const rerunBtns=[...dlg.querySelectorAll('#ddr-history-list .dd-hist-rerun-btn')].map(b=>b.textContent);
  return {
   tabCurText:tabCur.textContent,
   tabHistText:tabHist.textContent,
   stripFirstTitle,
   hasForbiddenButtons:/导出记录摘要|复制 SPU|KPI|总览看板/.test(histText),
   allCount,doneCount,excCount,searchSpuCount,
   tableHeaders,firstErrText,casBadgeText,rerunBtns,
   toastCount:toasts.length
  };
 });

 assert.equal(uiCheck.tabCurText,'当前任务');
 assert.equal(uiCheck.tabHistText,'换图记录 (2)');
 assert.match(uiCheck.stripFirstTitle,/文件夹 · 技嘉1225双链导出/,'顶部快捷条必须显示外部文件夹换图记录');
 assert.equal(uiCheck.hasForbiddenButtons,false,'极简换图记录严禁包含 KPI 看板、导出摘要或复制 SPU 按钮');
 assert.equal(uiCheck.allCount,2);
 assert.equal(uiCheck.doneCount,1);
 assert.equal(uiCheck.excCount,1);
 assert.equal(uiCheck.searchSpuCount,1);
 assert.deepEqual(uiCheck.tableHeaders,['状态','商品链接','结果 / 原因']);
 assert.match(uiCheck.firstErrText,/底部详情图预检失败/);
 assert.equal(uiCheck.casBadgeText,'已更新定位');
 assert.deepEqual(uiCheck.rerunBtns,['补跑异常 (1)']);

 // 2) 覆盖 760 / 1024 / 1280 / 1440 px × 浅/深双主题：换图记录页 0 横向溢出 & 对比度 >= 4.5
 for(const width of [760,1024,1280,1440]){
  await page.setViewportSize({width,height:820});
  for(const theme of ['light','dark']){
   const m=await page.evaluate(async th=>{
    const {host,dlg}=window.__histTest;
    document.documentElement.dataset.workbenchTheme=th;
    host.dataset.workbenchTheme=th;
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
    const ratioOf=el=>{
     const bg=effectiveBg(el),fg=parse(getComputedStyle(el).color);
     const l1=lum(blend(fg,bg)),l2=lum(bg);
     return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05);
    };
    const targets=[
     {name:'tab-cur',el:dlg.querySelector('#ddr-tab-current')},
     {name:'tab-hist',el:dlg.querySelector('#ddr-tab-history')},
     {name:'filter-all',el:dlg.querySelector('#ddr-hist-filter-all')},
     {name:'filter-done',el:dlg.querySelector('#ddr-hist-filter-done')},
     {name:'title',el:dlg.querySelector('.dd-hist-title')},
     {name:'toggle',el:dlg.querySelector('.dd-hist-toggle-btn')},
     {name:'rerun',el:dlg.querySelector('.dd-hist-rerun-btn')},
     {name:'err',el:dlg.querySelector('.dd-hist-reason-err')}
    ].filter(x=>x.el&&!x.el.hidden);
    const worst=targets.map(x=>({name:x.name,ratio:ratioOf(x.el)})).reduce((a,b)=>a.ratio<=b.ratio?a:b);
    const hv=dlg.querySelector('#ddr-history-view');
    return {
     dlgOverflow:Math.max(0,dlg.scrollWidth-dlg.clientWidth),
     hvOverflow:Math.max(0,hv.scrollWidth-hv.clientWidth),
     worst
    };
   },theme);
   assert.equal(m.dlgOverflow,0,`history@${width}px@${theme} dialog 溢出 ${m.dlgOverflow}px`);
   assert.equal(m.hvOverflow,0,`history@${width}px@${theme} history-view 溢出 ${m.hvOverflow}px`);
   assert.ok(m.worst.ratio>=4.5,`history@${width}px@${theme} 对比度不足：${m.worst.name}=${m.worst.ratio.toFixed(2)}`);
  }
 }

 // 3) 点击过往文件夹记录的「补跑异常 (1)」-> 引导重选原文件夹，绝不盲用旧缓存；重选后仅载入异常链 wb-bo400（排除已发布 wb-g300）
 await page.setViewportSize({width:1280,height:820});
 const rerunCheck=await page.evaluate(async()=>{
  const {dlg,ctrl}=window.__histTest;
  dlg.querySelector('#ddr-history-list .dd-hist-rerun-btn').click();
  await new Promise(r=>setTimeout(r,40));
  const guideText=dlg.querySelector('#ddr-external-bar')?.textContent||'';
  const repickBtn=dlg.querySelector('#ddr-retry-pick-folder');
  const hasRepickBtn=Boolean(repickBtn);
  repickBtn.click();
  await new Promise(r=>setTimeout(r,80));
  const loadedPids=(ctrl.getCurrentJob()?.links||[]).map(l=>l.workbenchProductId);
  dlg.querySelector('#ddr-mode-demo').click();
  await new Promise(r=>setTimeout(r,40));
  const tabsHiddenInDemo=dlg.querySelector('#ddr-view-tabs')?.hidden===true;
  return {guideText,hasRepickBtn,loadedPids,tabsHiddenInDemo};
 });
 assert.match(rerunCheck.guideText,/技嘉1225双链导出.*待补跑 1 条异常链接.*已排除已发布 1 条/);
 assert.equal(rerunCheck.hasRepickBtn,true);
 assert.deepEqual(rerunCheck.loadedPids,['wb-bo400'],'重选文件夹后必须仅载入原任务异常链接，严禁重复载入已发布链接');
 assert.equal(rerunCheck.tabsHiddenInDemo,true,'模拟演示模式下必须隐藏双页签');
});

test('事项 #450 试用反馈回归 · A冲榜新穿插版本零重排错位 + 上市时间旧值/空值预检仅提示不拦截',()=>{
 const aSpu='3851140657267737075';
 const oldListingSpu='3842052044802359563';
 // 严格复现 A冲榜新 23 套：配置1..8 标准版 + 配置9 标准版主播推荐 + 配置10..22 标准版 + 配置23 进阶版主播推荐
 const rows23=Array.from({length:23},(_,i)=>{
  const n=i+1;
  const version=n===9?'标准版主播推荐':n===23?'进阶版主播推荐':'标准版';
  return {
   id:`acb-${n}`,productId:'wb-acb',shopId:shop.id,product:`A冲榜新 ${aSpu} A`,
   skuId:`3851140000000${String(n).padStart(2,'0')}`,spu:aSpu,
   productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${aSpu}`,
   version,name:`配置${n}`,shortName:`配置${n}（${version}）`,nasVersion:'1',workspaceOrder:n,
   skuExportMode:'dedicated',hiddenModules:[]
  };
 });
 const [prod]=products(rows23,shop);
 const rawDetail=Array.from({length:28},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/acb_${i+1}.png`}));
 const bands=[{count:23,gapAfter:0}];
 const slotted=planDetail(rawDetail,3,bands).map(s=>({...s,configId:s.number!==null?rows23[s.number-1].id:null}));
 const validated=validateDetailMap(prod,{
  schema:'doudian.detail-map.v1',shop:shop.name,shopId:shop.id,workbenchProductId:'wb-acb',
  productId:aSpu,doudianProductId:aSpu,spu:oldListingSpu,
  detected:{shop:shop.name,productId:aSpu,spu:oldListingSpu},
  specs:[],shared:[],warnings:[],
  skus:rows23.map(r=>({skuId:r.skuId,names:[r.name],images:[]})),
  start:3,counts:[23,0],layoutBands:bands,detail:slotted,skippedConfigIds:[]
 });
 assert.deepEqual(validated.differences,[],'上市时间不同但链接商品 ID 一致时不得报错');
 assert.equal(validated.spu,aSpu);
 assert.equal(validated.detected.spu,oldListingSpu);
 assert.ok(validated.warnings.some(w=>w.includes(oldListingSpu)));

 const frozen=buildFrozenLinkPlan({
  product:prod,fullConfigs:rows23,savedRecord:validated,
  candidate:{shopId:shop.id,workbenchProductId:'wb-acb',allConfigs:true,configIds:[]},
  wantDetail:true,wantSku:true
 });
 assert.equal(frozen.eligible,true,frozen.blockedReasons.join('；'));
 assert.equal(frozen.targets.length,23);
 const posOf=cid=>frozen.targets.find(t=>t.configId===cid)?.position;
 assert.equal(posOf('acb-8'),10,'#10 必须严格对应配置8（标准版）');
 assert.equal(posOf('acb-9'),11,'#11 必须严格对应配置9（标准版主播推荐），严禁甩到 #24');
 assert.equal(posOf('acb-10'),12,'#12 必须严格对应配置10（标准版）');
 assert.equal(posOf('acb-22'),24,'#24 必须严格对应配置22（标准版）');
 assert.equal(posOf('acb-23'),25,'#25 必须严格对应配置23（进阶版主播推荐）');

 // 预检：页面上市时间为旧值或空时仅提示不拦截，链接商品 ID 错误则严格拦截
 const vals=rows23.map((r,i)=>({
  id:`v_${i+1}`,name:r.name,hasImg:true,
  imgUrl:`https://p3-aio.ecombdimg.com/ecom-shop-material/acb_sku_${i+1}.png`,
  imgKey:`https://p3-aio.ecombdimg.com/ecom-shop-material/acb_sku_${i+1}.png`,
  referencedSkuIds:[r.skuId],referencedSkuCount:1
 }));
 const skus=rows23.map((r,i)=>({skuId:r.skuId,specDetailIds:[`v_${i+1}`]}));
 const baseProbe={
  ready:true,stage:'initial',routeId:aSpu,originProductId:aSpu,shop:shop.name,spu:oldListingSpu,
  hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,liveDescEqualsOrigin:true,maxUploadCount:22,
  detailItems:validated.detail.map((r,i)=>({index:i,instanceId:`$instance-id$acb-${i+1}`,url:r.url,key:replaceImageKey(r.url),sourceConflict:false})),
  liveDescReadable:true,originDescKeys:validated.detail.map(r=>replaceImageKey(r.url)),liveDescKeys:validated.detail.map(r=>replaceImageKey(r.url)),
  originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
  formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
  originSkus:skus,formSkus:skus,auditStatus:'normal',
  formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]},
  domSpecGroups:[{domId:'skuValue-配置',visible:true,rows:vals.map((v,i)=>({index:i,name:v.name,textDisabled:true,hasFileInput:true,fileDisabled:false,imgKey:v.imgKey,imageOwner:{found:true,disabled:false}}))}]
 };
 const dOps=[{configId:'acb-9',name:'配置9',position:11,expectedOldDetailKey:validated.detail[10].url}];
 const sOps=frozen.targets.filter(t=>t.configId==='acb-9');
 for(const listingSpu of [oldListingSpu,'']){
  const pf=preflightDoudianPage(frozen,{...baseProbe,spu:listingSpu},{detailOps:dOps,skuOps:sOps});
  assert.equal(pf.ok,true,pf.blockers.join('；'));
  assert.deepEqual(pf.blockers,[]);
  assert.ok(pf.warnings.some(w=>w.includes('上市时间')));
 }
 const badLinkPf=preflightDoudianPage(frozen,{...baseProbe,routeId:oldListingSpu,originProductId:oldListingSpu},{detailOps:dOps,skuOps:sOps});
 assert.equal(badLinkPf.ok,false);
 assert.ok(badLinkPf.blockers.some(b=>b.includes('抖店商品 ID 不符')));
});
