// 主卡 573：换图异常列表独立勾选批量导出人工替换图片（纯函数单测 + 无头 Edge 41 链完整离线隔离验收与双主题/窄屏截图审计）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {products,plan as planDetail} from '../public/workbench/detail-map-model.js';
import {
 allocateManualExportFolders,
 buildFrozenLinkPlan,
 buildManualExportFilePath,
 buildManualExportSelectionScope,
 collectManualExportTargets,
 createReplaceJob,
 evaluateManualExportEligibility,
 LINK_STATES,
 runManualReplaceBatchExport,
 sanitizeExportPathSegment
} from '../public/workbench/detail-replace-model.js';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const WORKBENCH_DIR=path.resolve(__dirname,'../public/workbench');
const CHECKPOINT_DIR=process.env.BATCH_MANUAL_EXPORT_SCREENSHOT_DIR||'D:/AgentWorkspace/checkpoints/573-batch-manual-export-screenshots';
const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};
const BASE_SPU='3797540741002573000';

const MIME_MAP={
 '.html':'text/html; charset=utf-8',
 '.js':'text/javascript; charset=utf-8',
 '.mjs':'text/javascript; charset=utf-8',
 '.css':'text/css; charset=utf-8',
 '.json':'application/json; charset=utf-8',
 '.png':'image/png',
 '.svg':'image/svg+xml'
};

/** 构造单个离线商品与冻结换图行，支持自定义状态、套数、跳过项、部分完成与图种。 */
function makeFixtureLink({
 index=1,
 pid=null,
 name=null,
 shop=SHOP_INTEL,
 configCount=2,
 skippedIndices=[],
 selectedIndices=null,
 wantDetail=true,
 wantSku=true,
 skuMode='saved',
 status=LINK_STATES.blocked,
 blockers=['高级装修复杂详情页，请导出人工替换图片处理'],
 detailDone=false,
 skuDone=false,
 manualExported=false,
 manualExportedCount=0,
 manualDoneForSkipped=false,
 unmapped=false
}={}){
 const prodId=pid||`wb-573-${String(index).padStart(2,'0')}`;
 const prodName=name||`测试商品#${index}`;
 const spu=String(BigInt(BASE_SPU)+BigInt(index));
 const url=`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`;
 const rows=Array.from({length:configCount},(_,i)=>({
  id:`${prodId}-c${i+1}`,
  productId:prodId,
  shopId:shop.id,
  product:prodName,
  skuId:`33996573${String(index).padStart(4,'0')}${String(i+1).padStart(2,'0')}`,
  spu,
  productUrl:url,
  version:'进阶版',
  name:`配置${i+1}`,
  shortName:`配置${i+1}：测试方案${i+1}`,
  nasVersion:'12',
  skuExportMode:'dedicated',
  hiddenModules:[],
  parts:[{slot:'CPU',name:`测试处理器#${i+1}`,qty:1}],
  actualParts:[{slot:'CPU',name:`测试处理器#${i+1}`,qty:1}],
  modules:[{id:'parts',type:'parts',visible:true}]
 }));
 const [prod]=products(rows,shop);
 const skippedConfigIds=skippedIndices.map(i=>rows[i]?.id).filter(Boolean);
 const activeRows=rows.filter(r=>!skippedConfigIds.includes(r.id));
 let savedRecord=null;
 if(!unmapped){
  const totalImgs=2+activeRows.length+2;
  const rawDetail=Array.from({length:totalImgs},(_,i)=>({
   url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${prodId}_img_${i+1}.png`
  }));
  savedRecord={
   schema:'doudian.detail-map.v1',
   version:'100',
   shopId:shop.id,
   shop:shop.name,
   workbenchProductId:prodId,
   productId:spu,
   doudianProductId:spu,
   spu,
   actualSpu:spu,
   detected:{shop:shop.name,productId:spu,spu},
   start:3,
   counts:[Math.max(1,activeRows.length),0],
   skippedConfigIds,
   loaded:totalImgs,
   pending:false,
   specs:[],
   shared:[],
   warnings:[],
   differences:[],
   confirmedAt:'2026-12-28T01:00:00.000Z',
   updatedAt:'2026-12-28T01:00:00.000Z',
   reviewedDifferences:true,
   skus:rows.map((r,i)=>({
    skuId:r.skuId,
    name:r.name,
    names:[r.name],
    images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${prodId}_sku_${i+1}.png`],
    img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${prodId}_sku_${i+1}.png`
   })),
   bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),
   detail:planDetail(rawDetail,3,[Math.max(1,activeRows.length),0]).map(r=>({...r,configId:r.number?activeRows[r.number-1]?.id??null:null}))
  };
 }
 const candidate=selectedIndices
  ? {shopId:shop.id,workbenchProductId:prodId,allConfigs:false,configIds:selectedIndices.map(i=>rows[i].id),skuMode}
  : {shopId:shop.id,workbenchProductId:prodId,allConfigs:true,configIds:[],skuMode};
 const plan=buildFrozenLinkPlan({
  product:prod,
  fullConfigs:rows,
  savedRecord,
  candidate,
  wantDetail,
  wantSku
 });
 const job=createReplaceJob({
  shopId:shop.id,
  shop:shop.name,
  mode:'phase2-grayscale',
  plans:[plan],
  wantDetail,
  wantSku
 });
 const link=job.links[0];
 link.status=status;
 link.blockers=[...(blockers||[])];
 link.detailDone=detailDone;
 link.skuDone=skuDone;
 link.manualExported=manualExported;
 link.manualExportedCount=manualExportedCount;
 link.manualDoneForSkipped=manualDoneForSkipped;
 return {rows,prod,savedRecord,plan,job,link};
}

/** 解析轻量 ZIP 中的全部文件名，验证分目录打包且无重名覆盖。 */
async function readZipEntryNames(blob){
 const bytes=new Uint8Array(await blob.arrayBuffer());
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const dec=new TextDecoder();
 const names=[];
 let offset=0;
 while(offset+30<=bytes.length&&view.getUint32(offset,true)===0x04034b50){
  const nameLen=view.getUint16(offset+26,true);
  const extraLen=view.getUint16(offset+28,true);
  const compSize=view.getUint32(offset+18,true);
  const nameStart=offset+30;
  names.push(dec.decode(bytes.subarray(nameStart,nameStart+nameLen)));
  offset=nameStart+nameLen+extraLen+compSize;
 }
 return names;
}

test('单元 ① · evaluateManualExportEligibility 与 collectManualExportTargets 严格沿用既有导出资格与不可导出原因',()=>{
 // 可导出形态：已导出过人工图的 blocked、failed、rejected、partial_kinds、含跳过项的 committed
 const blockedExported=makeFixtureLink({index:1,configCount:2,status:LINK_STATES.blocked,manualExported:true,manualExportedCount:2}).link;
 const partialKinds=makeFixtureLink({index:2,configCount:4,skippedIndices:[3],status:LINK_STATES.partialKinds,detailDone:true,skuDone:false}).link;
 const failedLink=makeFixtureLink({index:3,configCount:3,status:LINK_STATES.failed,wantDetail:true,wantSku:false}).link;
 const rejectedLink=makeFixtureLink({index:4,configCount:2,status:LINK_STATES.rejected}).link;
 const committedWithSkipped=makeFixtureLink({index:5,configCount:3,skippedIndices:[2],status:LINK_STATES.committed,blockers:[]}).link;

 assert.equal(evaluateManualExportEligibility(blockedExported).exportable,true,'已导出过人工图的 blocked 仍可再次导出');
 const partialElig=evaluateManualExportEligibility(partialKinds);
 assert.equal(partialElig.exportable,true,'partial_kinds 应可导出未完成图种');
 // targets(c1,c2,c3) 仅导未完成 square，跳过项 c4（因 requestedConfigIds 含全量）仍按原规则导 both
 assert.deepEqual(partialElig.item.exports,[
  {configIds:['wb-573-02-c1','wb-573-02-c2','wb-573-02-c3'],imageKind:'square'},
  {configIds:['wb-573-02-c4'],imageKind:'both'}
 ]);
 assert.equal(evaluateManualExportEligibility(failedLink).exportable,true);
 assert.equal(evaluateManualExportEligibility(rejectedLink).exportable,true);
 const commSkipElig=evaluateManualExportEligibility(committedWithSkipped);
 assert.equal(commSkipElig.exportable,true,'含未完成跳过项的 committed 应仅导出跳过配置');
 assert.equal(commSkipElig.item.onlySkippedConfigs,true);
 assert.deepEqual(commSkipElig.item.configIds,['wb-573-05-c3']);

 // 不可导出形态：审核中、待确认、待更新定位、普通已发布、跳过项已人工完成的已发布、已人工完成、待换图、运行中、未选图种、无配置范围
 const ineligibleCases=[
  [makeFixtureLink({index:10,status:LINK_STATES.underReview}).link,'under_review','审核中'],
  [makeFixtureLink({index:11,status:LINK_STATES.unknownOutcome}).link,'unknown_outcome','核验发布状态'],
  [makeFixtureLink({index:12,status:LINK_STATES.reconcileOnly}).link,'reconcile_only','定位'],
  [makeFixtureLink({index:13,status:LINK_STATES.committed,blockers:[]}).link,'committed','已发布'],
  [makeFixtureLink({index:14,configCount:3,skippedIndices:[2],status:LINK_STATES.committed,blockers:[],manualDoneForSkipped:true}).link,'manual_done_for_skipped','人工完成'],
  [makeFixtureLink({index:15,status:LINK_STATES.manualDone,blockers:[]}).link,'manual_done','人工完成'],
  [makeFixtureLink({index:16,status:LINK_STATES.queued,blockers:[]}).link,'queued','待换图'],
  [makeFixtureLink({index:17,status:LINK_STATES.replacing,blockers:[]}).link,'in_progress','换图'],
  [makeFixtureLink({index:18,status:LINK_STATES.blocked,wantDetail:false,wantSku:false}).link,'no_image_kind','未勾选'],
  [{...makeFixtureLink({index:19,status:LINK_STATES.blocked}).link,targets:[],requestedConfigIds:[],skippedItems:[]},'no_target_configs','配置范围']
 ];
 for(const [link,expectedCode,expectedKeyword] of ineligibleCases){
  const res=evaluateManualExportEligibility(link);
  assert.equal(res.exportable,false,`状态 ${expectedCode} 严禁放宽为可导出`);
  assert.equal(res.code,expectedCode);
  assert.ok(res.reason.includes(expectedKeyword),`不可导出原因应清楚可读：${res.reason}`);
 }

 // collectManualExportTargets 支持 linkIndices / productIds 子集导出，按原序去重且绝不放宽资格
 const mixJob={links:[blockedExported,partialKinds,ineligibleCases[0][0],failedLink,ineligibleCases[3][0]]};
 const subByIdx=collectManualExportTargets(mixJob,{linkIndices:[3,0,2,4,0,99]});
 assert.deepEqual(subByIdx.items.map(i=>i.workbenchProductId),['wb-573-01','wb-573-03'],'仅导出有效可导出子集并保持原顺序去重');
 const subByPid=collectManualExportTargets(mixJob,{productIds:['wb-573-02','wb-573-10']});
 assert.deepEqual(subByPid.items.map(i=>i.workbenchProductId),['wb-573-02'],'不可导出项即使传入 productIds 也严禁放行');
});

test('单元 ② · buildManualExportSelectionScope 切筛选隐藏项防误导与所见即所导',()=>{
 const a=makeFixtureLink({index:1,configCount:2,status:LINK_STATES.blocked}).link;
 const b=makeFixtureLink({index:2,configCount:4,status:LINK_STATES.partialKinds,detailDone:true,skuDone:false}).link;
 const c=makeFixtureLink({index:3,configCount:4,status:LINK_STATES.underReview}).link;
 const d=makeFixtureLink({index:4,configCount:2,status:LINK_STATES.committed,blockers:[]}).link;
 const job={shopId:SHOP_INTEL.id,jobId:'job-scope-1',links:[a,b,c,d]};
 const keyOf=l=>`u1::${job.shopId}::${job.jobId}::${l.workbenchProductId}`;
 const selected=new Set([keyOf(a),keyOf(b),keyOf(c),keyOf(d)]);

 // 全量异常视图可见 [0,1,2]：只认 a/b 两条可导出，自动剔除 c(审核中) 与 d(隐藏+已发布)
 const scopeAllEx=buildManualExportSelectionScope({job,visibleIndices:[0,1,2],selectedKeys:selected,scopeKeyOf:keyOf});
 assert.deepEqual(scopeAllEx.visibleExportable.map(x=>x.link.workbenchProductId),['wb-573-01','wb-573-02']);
 assert.deepEqual(scopeAllEx.visibleNonExportableExceptions.map(x=>x.code),['under_review']);
 assert.deepEqual(scopeAllEx.selectedVisible.map(x=>x.link.workbenchProductId),['wb-573-01','wb-573-02']);
 assert.equal(scopeAllEx.selectedConfigCount,6);
 assert.equal(scopeAllEx.allVisibleSelected,true);
 assert.equal(scopeAllEx.hiddenSelectedKeys.length,2);

 // 切筛选后仅剩 [1] 可见（a 被筛选隐藏）：selectedVisible 立即缩减为 [b]，绝不悄悄纳入隐藏的 a
 const scopeNarrow=buildManualExportSelectionScope({job,visibleIndices:[1],selectedKeys:new Set([keyOf(a),keyOf(b)]),scopeKeyOf:keyOf});
 assert.deepEqual(scopeNarrow.selectedVisible.map(x=>x.link.workbenchProductId),['wb-573-02']);
 assert.deepEqual(scopeNarrow.hiddenSelectedKeys,[keyOf(a)]);
 assert.equal(scopeNarrow.selectedConfigCount,4);
});

test('单元 ③ · 子目录清洗、非法字符/Windows保留名/忽略大小写去重防覆盖与 3 段路径约束',()=>{
 assert.equal(sanitizeExportPathSegment('CON'),'_CON');
 assert.equal(sanitizeExportPathSegment('lpt9.txt'),'_lpt9.txt');
 assert.equal(sanitizeExportPathSegment('  商品A:B/C*?"<>|...  '),'商品A_B_C______');
 assert.equal(sanitizeExportPathSegment('...   ',{fallback:'未命名商品'}),'未命名商品');

 const allocated=allocateManualExportFolders([
  {workbenchProductId:'p1',productName:'爆款主机 A/B'},
  {workbenchProductId:'p2',productName:'爆款主机 A:B'},
  {workbenchProductId:'p3',productName:'GamingPC'},
  {workbenchProductId:'p4',productName:'gamingpc'},
  {workbenchProductId:'p5',productName:'CON'},
  {workbenchProductId:'p6',productName:'con'}
 ]);
 const folders=allocated.list.map(x=>x.folderName);
 assert.deepEqual(folders,['爆款主机 A_B','爆款主机 A_B_2','GamingPC','gamingpc_2','_CON','_con_2']);
 assert.equal(new Set(folders.map(f=>f.toLowerCase())).size,folders.length,'忽略大小写后所有商品子目录必须彼此唯一');

 const usedPaths=new Set();
 const p1=buildManualExportFilePath(folders[0],'long','1_配置1.png',usedPaths);
 const p2=buildManualExportFilePath(folders[0],'long','1_配置1.png',usedPaths);
 const p3=buildManualExportFilePath(folders[0],'square','1_配置1.png',usedPaths);
 assert.equal(p1,'爆款主机 A_B/配置图/1_配置1.png');
 assert.equal(p2,'爆款主机 A_B/配置图/1_配置1_2.png');
 assert.equal(p3,'爆款主机 A_B/SKU图/1_配置1.png');
 for(const p of [p1,p2,p3])assert.equal(p.split('/').length,3,'必须严格保持原生会话允许的 3 段相对路径');
});

test('单元 ④ · runManualReplaceBatchExport：原生一次选目录/分商品防覆盖、ZIP单包、单条失败隔离、取消不误记成功与未确认回执拒记',async()=>{
 const f1=makeFixtureLink({index:1,name:'同名主机/版',configCount:2,status:LINK_STATES.blocked,wantDetail:true,wantSku:true});
 const f2=makeFixtureLink({index:2,name:'同名主机:版',configCount:4,skippedIndices:[3],selectedIndices:[0,1,2],status:LINK_STATES.partialKinds,detailDone:true,skuDone:false,wantDetail:true,wantSku:true});
 const f3=makeFixtureLink({index:3,name:'第三商品',configCount:2,status:LINK_STATES.failed,wantDetail:true,wantSku:false});
 const configsByPid=new Map([
  [f1.link.workbenchProductId,f1.rows],
  [f2.link.workbenchProductId,f2.rows],
  [f3.link.workbenchProductId,f3.rows]
 ]);
 const job={shopId:SHOP_INTEL.id,links:[f1.link,f2.link,f3.link]};
 const targets=collectManualExportTargets(job);
 // f2 的 skippedIndices=[3] 不在 selectedIndices=[0,1,2] 内，固定保护跳过项不得混入
 assert.deepEqual(targets.items[1].configIds,['wb-573-02-c1','wb-573-02-c2','wb-573-02-c3']);
 assert.equal(targets.items[1].imageKind,'square','partial_kinds 仅导出未完成的 SKU 图');

 // 1) 原生目录模式：仅弹一次目录选择器、按商品子目录去重防覆盖、逐条进度、零业务副作用
 {
  let openCalls=0,finishCalls=0,sideEffects=0;
  const savedFiles=[];
  const progressEvents=[];
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async cfg=>({bytes:new Uint8Array([137,80,78,71,cfg.layout==='square'?2:1]),width:1400,height:cfg.layout==='square'?1400:1900}),
   canOpenFolder:()=>true,
   openFolderSession:async name=>{
    openCalls++;
    const dir=`D:\\Exports\\${name}`;
    return {
     directory:dir,
     append:async file=>{
      savedFiles.push(file.name);
      return {ok:true,directory:dir,files:[...savedFiles]};
     },
     finish:async()=>{finishCalls++;return {ok:true,directory:dir,files:[...savedFiles]};}
    };
   },
   onProgress:p=>progressEvents.push({...p}),
   now:()=>1700000001
  });
  assert.equal(openCalls,1,'批量导出 3 个不同图种商品必须仅弹出 1 次父目录选择器');
  assert.equal(finishCalls,1);
  assert.equal(res.cancelled,false);
  assert.equal(res.exportedLinks,3);
  assert.equal(res.exportedConfigs,7,'f1(2套) + f2(3套，排除未选跳过项) + f3(2套) = 7 套');
  assert.equal(res.exportedFiles,4+3+2,'f1(2*2=4) + f2(3*1=3) + f3(2*1=2) = 9 张');
  assert.deepEqual(res.completedLinkIds,[f1.link.workbenchProductId,f2.link.workbenchProductId,f3.link.workbenchProductId]);
  assert.equal(res.folderNamesByLink[f1.link.workbenchProductId],'同名主机_版');
  assert.equal(res.folderNamesByLink[f2.link.workbenchProductId],'同名主机_版_2','非法字符清洗后同名商品必须自动 _2 防覆盖');
  assert.ok(savedFiles.includes('同名主机_版/配置图/1_配置1.png'));
  assert.ok(savedFiles.includes('同名主机_版/SKU图/1_配置1.png'));
  assert.ok(savedFiles.includes('同名主机_版_2/SKU图/1_配置1.png'));
  assert.equal(savedFiles.some(n=>n.startsWith('同名主机_版_2/配置图/')),false,'partial_kinds 已完成配置图绝不重复导出');
  assert.equal(savedFiles.some(n=>n.includes('配置4')),false,'未在选区内的固定保护跳过配置绝不导出');
  assert.ok(savedFiles.includes('导出清单.json'));
  assert.equal(new Set(savedFiles.map(s=>s.toLowerCase())).size,savedFiles.length,'所有落盘路径零重名覆盖');
  assert.ok(progressEvents.some(e=>e.currentIndex===1&&e.total===3));
  assert.ok(progressEvents.some(e=>e.currentIndex===3&&e.total===3&&e.succeededLinks===2));
  assert.equal(sideEffects,0);
 }

 // 2) ZIP 回退模式：单次下载一个 ZIP，内含按商品分目录结构 + 导出清单.json
 {
  const downloaded=[];
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items.slice(0,2),
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async cfg=>({bytes:new Uint8Array([1,2,3,4]),width:1400,height:cfg.layout==='square'?1400:1800}),
   canOpenFolder:()=>false,
   downloadBlob:async(blob,name)=>{downloaded.push({blob,name});},
   now:()=>1700000002
  });
  assert.equal(downloaded.length,1,'ZIP 模式必须只触发 1 次打包下载');
  assert.equal(res.deliveryMode,'zip');
  assert.equal(res.archiveName,'人工替换图片_1700000002.zip');
  assert.equal(res.exportedLinks,2);
  const zipNames=await readZipEntryNames(downloaded[0].blob);
  assert.equal(zipNames.length,4+3+1,'7 张 PNG + 1 份导出清单.json');
  assert.ok(zipNames.includes('同名主机_版/配置图/1_配置1.png'));
  assert.ok(zipNames.includes('同名主机_版_2/SKU图/3_配置3.png'));
  assert.ok(zipNames.includes('导出清单.json'));
 }

 // 3) 单条失败不中断其余已选项，并准确记录失败原因
 {
  const savedFiles=[];
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async(cfg,{item})=>{
    if(item.workbenchProductId===f2.link.workbenchProductId)throw Error('排版内容超出，请先调整字号');
    return {bytes:new Uint8Array([1,2,3]),width:1400,height:1400};
   },
   canOpenFolder:()=>true,
   openFolderSession:async name=>({
    directory:`D:\\Exports\\${name}`,
    append:async file=>{savedFiles.push(file.name);return {ok:true,directory:`D:\\Exports\\${name}`,files:[...savedFiles]};},
    finish:async()=>({ok:true,directory:`D:\\Exports\\${name}`,files:[...savedFiles]})
   })
  });
  assert.deepEqual(res.completedLinkIds,[f1.link.workbenchProductId,f3.link.workbenchProductId],'第 2 条失败不得中断第 3 条导出');
  assert.equal(res.failedItems.length,1);
  assert.equal(res.failedItems[0].workbenchProductId,f2.link.workbenchProductId);
  assert.match(res.failedItems[0].reason,/排版内容超出/);
  assert.equal(res.partialLinkIds.length,1);
  assert.equal(res.partialLinkIds[0].failedFiles,3);
 }

 // 4) 取消选择目录：0 渲染、0 写盘、0 记成功
 {
  let renders=0;
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async()=>{renders++;return {bytes:new Uint8Array([1]),width:1400,height:1400};},
   canOpenFolder:()=>true,
   openFolderSession:async()=>({cancelled:true})
  });
  assert.equal(res.cancelled,true);
  assert.equal(renders,0);
  assert.deepEqual(res.completedLinkIds,[]);
 }

 // 5) 原生模式中途取消：仅保留已确认落盘项，未完成项绝不误记成功
 {
  const abortCtrl=new AbortController();
  const savedFiles=[];
  let finishCalls=0;
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items,
   signal:abortCtrl.signal,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async(_cfg,{item})=>{
    if(item.workbenchProductId===f2.link.workbenchProductId){
     abortCtrl.abort(new DOMException('用户取消','AbortError'));
    }
    return {bytes:new Uint8Array([9,9,9]),width:1400,height:1400};
   },
   canOpenFolder:()=>true,
   openFolderSession:async name=>({
    directory:`D:\\Exports\\${name}`,
    append:async file=>{savedFiles.push(file.name);return {ok:true,directory:`D:\\Exports\\${name}`,files:[...savedFiles]};},
    finish:async()=>{finishCalls++;return {ok:true,directory:`D:\\Exports\\${name}`,files:[...savedFiles]};}
   })
  });
  assert.equal(res.cancelled,true);
  assert.equal(finishCalls,1,'中途取消也必须安全结束会话');
  assert.deepEqual(res.completedLinkIds,[f1.link.workbenchProductId],'仅第 1 条已完整落盘可记入成功，第 2/3 条绝不误记');
  assert.equal(res.exportedLinks,1);
 }

 // 6) 原生 append 回执未确认落盘文件名时绝不计入成功
 {
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:[targets.items[0]],
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async()=>({bytes:new Uint8Array([1,2]),width:1400,height:1400}),
   canOpenFolder:()=>true,
   openFolderSession:async()=>({
    directory:'D:\\Exports\\unconfirmed',
    append:async()=>({ok:true,directory:'D:\\Exports\\unconfirmed',files:[]}),
    finish:async()=>({ok:true,directory:'D:\\Exports\\unconfirmed',files:[]})
   })
  });
  assert.deepEqual(res.completedLinkIds,[],'未在原生回执 files 中确认的文件严禁记入成功');
  assert.equal(res.failedItems.length,1);
 }

 // 7) ZIP 模式中途取消：绝不发起下载、0 条记成功
 {
  const abortCtrl=new AbortController();
  let downloads=0;
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items.slice(0,2),
   signal:abortCtrl.signal,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async(_cfg,{item})=>{
    if(item.workbenchProductId===f2.link.workbenchProductId)abortCtrl.abort();
    return {bytes:new Uint8Array([1,2]),width:1400,height:1400};
   },
   canOpenFolder:()=>false,
   downloadBlob:async()=>{downloads++;}
  });
  assert.equal(res.cancelled,true);
  assert.equal(downloads,0,'ZIP 模式中途取消不得触发下载');
  assert.deepEqual(res.completedLinkIds,[]);
 }
});

test('单元 ⑤ · 真实 export_session.rs direct+openSubfolder 隔离 I/O 错误、清单写错与会话收尾独立报告',async()=>{
 const f1=makeFixtureLink({index:1,name:'商品A',configCount:2,status:LINK_STATES.blocked,wantDetail:true,wantSku:true}); // 4 张
 const f2=makeFixtureLink({index:2,name:'商品B',configCount:4,status:LINK_STATES.partialKinds,detailDone:true,skuDone:false,wantDetail:true,wantSku:true}); // 4 张
 const f3=makeFixtureLink({index:3,name:'商品C',configCount:4,status:LINK_STATES.failed,wantDetail:true,wantSku:true}); // 8 张（共 16 张）
 const configsByPid=new Map([
  [f1.link.workbenchProductId,f1.rows],
  [f2.link.workbenchProductId,f2.rows],
  [f3.link.workbenchProductId,f3.rows]
 ]);
 const targets=collectManualExportTargets({shopId:SHOP_INTEL.id,links:[f1.link,f2.link,f3.link]});

 /** 严格复刻真实 Rust apps/desktop/src-tauri/src/workbench_store/export_session.rs 的 direct/非 direct 与 subfolder 防覆盖语义。 */
 function createRustSessionBridge({
  existingBatches=new Set(),
  failAppendAt=null,
  failManifest=false,
  throwManifest=false,
  failSubfolder=false,
  finishOverrideError=''
 }={}){
  const sentinels=new Set(existingBatches);
  let beginCalls=0,subfolderCalls=0,finishCalls=0,appendSeq=0;
  let lastDirectFlag=null,createdBatchDir='';
  const savedFiles=[];
  return {
   stats:()=>({beginCalls,subfolderCalls,finishCalls,lastDirectFlag,createdBatchDir,savedFiles:[...savedFiles],sentinels:[...sentinels]}),
   openFolderSession:async(name,opts={})=>{
    beginCalls++;
    const direct=Boolean(opts?.direct);
    lastDirectFlag=direct;
    let folder='D:\\Parent';
    let batchName=null;
    let sessionErr=null;
    const files=[];
    if(!direct){
     let cand=name,n=1;
     while(sentinels.has(cand.toLowerCase()))cand=`${name}_${++n}`;
     sentinels.add(cand.toLowerCase());
     folder=`D:\\Parent\\${cand}`;
     createdBatchDir=folder;
    }
    const receipt=()=>({ok:sessionErr===null,cancelled:false,directory:folder,files:[...files],error:sessionErr});
    return {
     get directory(){return folder;},
     openSubfolder:direct?async subName=>{
      subfolderCalls++;
      if(failSubfolder)throw Error('批次目录创建失败：模拟磁盘只读');
      if(!direct||batchName!==null||files.length>0)throw Error('该导出会话不能新建批次文件夹');
      let cand=subName,n=1;
      while(sentinels.has(cand.toLowerCase()))cand=`${subName}_${++n}`;
      sentinels.add(cand.toLowerCase());
      folder=`D:\\Parent\\${cand}`;
      batchName=subName;
      createdBatchDir=folder;
      return receipt();
     }:undefined,
     append:async file=>{
      appendSeq++;
      const runOne=()=>{
       if(file.name==='导出清单.json'){
        if(throwManifest)throw Error('清单写入抛出异常');
        if(failManifest)return '导出清单写入权限被拒绝';
       }
       if(failAppendAt===appendSeq)return '模拟磁盘第 2 张写入 I/O 失败';
       files.push(file.name);
       savedFiles.push(file.name);
       return null;
      };
      if(direct){
       sessionErr=runOne();
      }else if(sessionErr===null){
       sessionErr=runOne();
      }
      return receipt();
     },
     finish:async()=>{
      finishCalls++;
      if(finishOverrideError)return {ok:false,cancelled:false,directory:folder,files:[...files],error:finishOverrideError};
      return receipt();
     }
    };
   }
  };
 }

 // 1) direct:true + openSubfolder：第 2 张写盘失败仅影响商品 A（3/4），商品 B（4/4）与 C（8/8）全部落盘成功，旧批次哨兵未覆盖
 {
  const bridge=createRustSessionBridge({existingBatches:new Set(['人工替换图片_1700000010']),failAppendAt:2});
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async cfg=>({bytes:new Uint8Array([137,80,78,71,cfg.layout==='square'?2:1]),width:1400,height:1400}),
   canOpenFolder:()=>true,
   openFolderSession:bridge.openFolderSession,
   now:()=>1700000010
  });
  const st=bridge.stats();
  assert.equal(st.beginCalls,1,'必须仅选一次父目录');
  assert.equal(st.subfolderCalls,1,'direct 会话须紧接着建立独立批次子目录');
  assert.equal(st.lastDirectFlag,true,'必须启用 direct:true 避免首次 I/O 错误锁死整批');
  assert.equal(st.createdBatchDir,'D:\\Parent\\人工替换图片_1700000010_2','同名旧批次哨兵必须保留并自动分配 _2 独立目录');
  assert.equal(st.finishCalls,1);
  assert.deepEqual(res.completedLinkIds,[f2.link.workbenchProductId,f3.link.workbenchProductId],'商品 B 与 C 必须不受商品 A 第 2 张写错影响，全部成功落盘');
  assert.equal(res.exportedLinks,2);
  assert.equal(res.exportedFiles,3+4+8,'商品 A 真实落盘 3 张 + B 4 张 + C 8 张 = 15 张');
  assert.equal(res.partialLinkIds.length,1);
  assert.deepEqual(res.partialLinkIds[0],{workbenchProductId:f1.link.workbenchProductId,succeededFiles:3,failedFiles:1});
  assert.match(res.failedItems[0].reason,/模拟磁盘第 2 张写入 I\/O 失败/);
  assert.equal(res.manifestAttempted,true);
  assert.equal(res.manifestSaved,true,'后续清单也必须能独立写入成功');
  assert.equal(res.manifestError,'');
  assert.equal(res.finishError,'');
 }

 // 2) 对照：openSubfolder 失败时必须干净调用 finish 且 0 写入中止
 {
  const bridge=createRustSessionBridge({failSubfolder:true});
  await assert.rejects(
   runManualReplaceBatchExport({
    shopId:SHOP_INTEL.id,
    items:targets.items,
    readLinkConfigs:pid=>configsByPid.get(pid)||[],
    renderConfigImage:async()=>({bytes:new Uint8Array([1,2]),width:1400,height:1400}),
    canOpenFolder:()=>true,
    openFolderSession:bridge.openFolderSession,
    now:()=>1700000011
   }),
   /未能创建独立导出批次目录.*模拟磁盘只读/
  );
  const st=bridge.stats();
  assert.equal(st.finishCalls,1,'openSubfolder 失败后必须释放会话');
  assert.equal(st.savedFiles.length,0,'openSubfolder 失败时必须 0 文件写出');
 }

 // 3) 16 张图全部落盘，仅导出清单.json 返回失败（ok:false）：不得静默吞错，显式报告 manifestSaved=false 与 manifestError
 {
  const bridge=createRustSessionBridge({failManifest:true});
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items,
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async()=>({bytes:new Uint8Array([1,2,3]),width:1400,height:1400}),
   canOpenFolder:()=>true,
   openFolderSession:bridge.openFolderSession,
   now:()=>1700000012
  });
  assert.equal(res.exportedLinks,3);
  assert.equal(res.exportedFiles,16);
  assert.equal(res.manifestAttempted,true);
  assert.equal(res.manifestSaved,false);
  assert.equal(res.manifestError,'导出清单写入权限被拒绝');
  assert.equal(res.finishError,'','finish 仅回显同条 manifest 错误时不重复污染 finishError');
 }

 // 4) 导出清单.json 抛出异常 + finish() 独立返回新错误：两者均须显式保留绝不吞错
 {
  const bridge=createRustSessionBridge({throwManifest:true,finishOverrideError:'会话刷盘校验失败'});
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:[targets.items[0]],
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async()=>({bytes:new Uint8Array([1,2,3]),width:1400,height:1400}),
   canOpenFolder:()=>true,
   openFolderSession:bridge.openFolderSession,
   now:()=>1700000013
  });
  assert.equal(res.exportedFiles,4);
  assert.equal(res.manifestSaved,false);
  assert.equal(res.manifestError,'清单写入抛出异常');
  assert.equal(res.finishError,'会话刷盘校验失败');
 }

 // 5) 兼容旧非 direct 模拟桥（无 openSubfolder，单次写入失败后后续都被桥锁住）：不虚报后续成功，且保留真实已写数量
 {
  const legacySaved=[];
  let seq=0,stickyErr=null;
  const res=await runManualReplaceBatchExport({
   shopId:SHOP_INTEL.id,
   items:targets.items.slice(0,2),
   readLinkConfigs:pid=>configsByPid.get(pid)||[],
   renderConfigImage:async()=>({bytes:new Uint8Array([1,2,3]),width:1400,height:1400}),
   canOpenFolder:()=>true,
   openFolderSession:async name=>({
    directory:`D:\\Legacy\\${name}`,
    append:async file=>{
     seq++;
     if(stickyErr===null){
      if(seq===2)stickyErr='旧非 direct 桥首次写错';
      else legacySaved.push(file.name);
     }
     return {ok:stickyErr===null,directory:`D:\\Legacy\\${name}`,files:[...legacySaved],error:stickyErr};
    },
    finish:async()=>({ok:stickyErr===null,directory:`D:\\Legacy\\${name}`,files:[...legacySaved],error:stickyErr})
   })
  });
  assert.equal(res.exportedLinks,0);
  assert.equal(res.exportedFiles,1,'旧非 direct 桥仅落盘 1 张，绝不虚报后续成功');
  assert.equal(res.failedItems.length,2);
  assert.equal(res.manifestSaved,false);
 }
});

function startStaticServer(){
 return new Promise(resolve=>{
  const server=http.createServer((req,res)=>{
   const urlPath=decodeURIComponent((req.url||'/').split('?')[0]);
   if(urlPath==='/test-573.html'){
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><html lang="zh-CN" data-workbench-theme="light"><head><meta charset="utf-8"><title>主卡 573 · 异常列表勾选批量导出人工替换图片隔离验收</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;height:100%;font:13px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;background:#F4F4F2;color:#161616}
html[data-workbench-theme="dark"],html[data-workbench-theme="dark"] body{background:#161616;color:#EDEDED}
#toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);padding:8px 14px;border-radius:8px;background:#161616;color:#FFFFFF;font-size:12px;z-index:9999;max-width:90vw}
#toast[hidden]{display:none}
</style></head><body><div id="mount-host"></div><div id="toast" hidden></div></body></html>`);
    return;
   }
   if(urlPath.startsWith('/workbench/')){
    const rel=urlPath.slice('/workbench/'.length);
    const target=path.resolve(WORKBENCH_DIR,rel);
    if(!target.startsWith(WORKBENCH_DIR)||!fs.existsSync(target)){
     res.writeHead(404);res.end('not found');return;
    }
    const ext=path.extname(target).toLowerCase();
    res.writeHead(200,{'content-type':MIME_MAP[ext]||'application/octet-stream'});
    fs.createReadStream(target).pipe(res);
    return;
   }
   res.writeHead(404);res.end('not found');
  });
  server.listen(0,'127.0.0.1',()=>{
   const addr=server.address();
   resolve({server,baseUrl:`http://127.0.0.1:${addr.port}`});
  });
 });
}

async function installHarness(page,baseUrl){
 await page.goto(`${baseUrl}/test-573.html`,{waitUntil:'domcontentloaded'});
 await page.evaluate(async()=>{
  const {products,plan:planDetail}=await import('/workbench/detail-map-model.js');
  const {
   buildFrozenLinkPlan,
   createReplaceJob,
   LINK_STATES,
   runManualReplaceBatchExport
  }=await import('/workbench/detail-replace-model.js');
  const {createMemoryReplaceStore}=await import('/workbench/detail-replace-store.js');
  const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

  const mountHost=document.getElementById('mount-host');
  const shadow=mountHost.attachShadow({mode:'open'});
  const cssLink=document.createElement('link');
  cssLink.rel='stylesheet';
  cssLink.href='/workbench/detail-map.css';
  await new Promise((resolve,reject)=>{
   cssLink.onload=resolve;
   cssLink.onerror=reject;
   shadow.append(cssLink);
  });
  mountHost.dataset.workbenchTheme='light';

  const SHOPS={
   intel:{id:'intel',name:'英特尔官方旗舰店'},
   gigabyte:{id:'gigabyte',name:'技嘉旗舰店'}
  };

  window.__setTheme=theme=>{
   document.documentElement.dataset.workbenchTheme=theme;
   document.documentElement.classList.toggle('dark',theme==='dark');
   mountHost.dataset.workbenchTheme=theme;
  };

  window.__auditUi=()=>{
   const parseColor=str=>{
    const m=String(str||'').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if(!m)return null;
    return {r:+m[1],g:+m[2],b:+m[3],a:m[4]===undefined?1:+m[4]};
   };
   const blend=(fg,bg)=>({
    r:Math.round(fg.r*fg.a+bg.r*(1-fg.a)),
    g:Math.round(fg.g*fg.a+bg.g*(1-fg.a)),
    b:Math.round(fg.b*fg.a+bg.b*(1-fg.a)),
    a:1
   });
   const lum=c=>{
    const f=v=>{const s=v/255;return s<=0.03928?s/12.92:Math.pow((s+0.055)/1.055,2.4);};
    return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);
   };
   const ratio=(c1,c2)=>{
    const l1=lum(c1),l2=lum(c2);
    return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05);
   };
   const effectiveBg=el=>{
    let cur=el;
    const layers=[];
    while(cur){
     if(cur instanceof Element){
      const c=parseColor(getComputedStyle(cur).backgroundColor);
      if(c&&c.a>0)layers.push(c);
      cur=cur.parentElement||(cur.getRootNode() instanceof ShadowRoot?cur.getRootNode().host:null);
     }else break;
    }
    let bg={r:255,g:255,b:255,a:1};
    for(let i=layers.length-1;i>=0;i--)bg=blend(layers[i],bg);
    return bg;
   };
   const dlg=shadow.getElementById('dd-replace-dialog');
   const manualBar=dlg.querySelector('#ddr-manual-export-bar');
   const rightPane=dlg.querySelector('#ddr-right-pane');
   const list=dlg.querySelector('#ddr-list');
   const checkNodes=[
    ['manualTitle',manualBar?.querySelector('.dd-replace-manual-title')],
    ['manualCount',manualBar?.querySelector('#ddr-manual-sel-summary')],
    ['selectAllBtn',manualBar?.querySelector('#ddr-manual-select-all')],
    ['clearSelBtn',manualBar?.querySelector('#ddr-manual-clear-all')],
    ['exportSelectedBtn',manualBar?.querySelector('#ddr-export-manual-selected')],
    ['cancelBtn',manualBar?.querySelector('#ddr-manual-export-cancel')],
    ['progText',manualBar?.querySelector('.dd-replace-manual-prog-text')],
    ['resultText',manualBar?.querySelector('.dd-replace-manual-res-text')],
    ['ineligibleNote',dlg.querySelector('.dd-replace-ineligible-note')],
    ['rightSearch',dlg.querySelector('#ddr-right-search')]
   ].filter(([,el])=>el&&!el.hidden&&getComputedStyle(el).display!=='none');
   const contrasts=checkNodes.map(([name,el])=>({
    name,
    ratio:Number(ratio(parseColor(getComputedStyle(el).color),effectiveBg(el)).toFixed(2))
   }));
   return {
    contrasts,
    minContrast:contrasts.length?Math.min(...contrasts.map(c=>c.ratio)):0,
    dlgOverflow:Math.max(0,dlg.scrollWidth-dlg.clientWidth),
    rightPaneOverflow:rightPane?Math.max(0,rightPane.scrollWidth-rightPane.clientWidth):0,
    manualBarOverflow:manualBar&&!manualBar.hidden?Math.max(0,manualBar.scrollWidth-manualBar.clientWidth):0,
    listOverflow:list?Math.max(0,list.scrollWidth-list.clientWidth):0
   };
  };

  function makeLinkBundle({
   shop=SHOPS.intel,
   index=1,
   pid=null,
   name=null,
   configCount=2,
   skippedIndices=[],
   selectedIndices=null,
   wantDetail=true,
   wantSku=true,
   status=LINK_STATES.committed,
   blockers=[],
   detailDone=false,
   skuDone=false,
   manualExported=false,
   manualExportedCount=0,
   manualExportDir='',
   manualDoneForSkipped=false
  }={}){
   const prodId=pid||`wb-573-${shop.id}-${String(index).padStart(2,'0')}`;
   const prodName=name||`测试商品#${index}`;
   const spu=String(3797540741002573000n+BigInt(shop.id==='intel'?index:1000+index));
   const url=`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`;
   const rows=Array.from({length:configCount},(_,i)=>({
    id:`${prodId}-c${i+1}`,
    productId:prodId,
    shopId:shop.id,
    product:prodName,
    skuId:`33996573${String(index).padStart(4,'0')}${String(i+1).padStart(2,'0')}`,
    spu,
    productUrl:url,
    version:'进阶版',
    name:`配置${i+1}`,
    shortName:`配置${i+1}：主机方案${i+1}`,
    nasVersion:'15',
    skuExportMode:'dedicated',
    hiddenModules:[],
    parts:[{slot:'CPU',name:`测试处理器#${i+1}`,qty:1}],
    actualParts:[{slot:'CPU',name:`测试处理器#${i+1}`,qty:1}],
    modules:[{id:'parts',type:'parts',visible:true}]
   }));
   const [prod]=products(rows,shop);
   const skippedConfigIds=skippedIndices.map(i=>rows[i]?.id).filter(Boolean);
   const activeRows=rows.filter(r=>!skippedConfigIds.includes(r.id));
   const totalImgs=2+activeRows.length+2;
   const rawDetail=Array.from({length:totalImgs},(_,i)=>({
    url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${prodId}_img_${i+1}.png`
   }));
   const rec={
    schema:'doudian.detail-map.v1',
    version:'100',
    shopId:shop.id,
    shop:shop.name,
    workbenchProductId:prodId,
    productId:spu,
    doudianProductId:spu,
    spu,
    actualSpu:spu,
    detected:{shop:shop.name,productId:spu,spu},
    start:3,
    counts:[Math.max(1,activeRows.length),0],
    skippedConfigIds,
    loaded:totalImgs,
    pending:false,
    specs:[],
    shared:[],
    warnings:[],
    differences:[],
    confirmedAt:'2026-12-28T01:00:00.000Z',
    updatedAt:'2026-12-28T01:00:00.000Z',
    reviewedDifferences:true,
    skus:rows.map((r,i)=>({
     skuId:r.skuId,
     name:r.name,
     names:[r.name],
     images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${prodId}_sku_${i+1}.png`],
     img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${prodId}_sku_${i+1}.png`
    })),
    bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),
    detail:planDetail(rawDetail,3,[Math.max(1,activeRows.length),0]).map(r=>({...r,configId:r.number?activeRows[r.number-1]?.id??null:null}))
   };
   prod.record=rec;
   const cand=selectedIndices
    ? {shopId:shop.id,workbenchProductId:prodId,allConfigs:false,configIds:selectedIndices.map(i=>rows[i].id)}
    : {shopId:shop.id,workbenchProductId:prodId,allConfigs:true,configIds:[]};
   const plan=buildFrozenLinkPlan({product:prod,fullConfigs:rows,savedRecord:rec,candidate:cand,wantDetail,wantSku});
   return {rows,prod,rec,plan,post:{status,blockers,detailDone,skuDone,manualExported,manualExportedCount,manualExportDir,manualDoneForSkipped}};
  }

  function buildScenarioJobs(){
   const allConfigs=[];
   const productList=[];
   const records=new Map();
   const register=b=>{
    allConfigs.push(...b.rows);
    productList.push(b.prod);
    records.set(b.prod.workbenchProductId,b.rec);
   };

   // 任务 1（主卡 573 精确 41 链比例）：38 条已发布 + 3 条异常（2套已导出 / 4套部分完成 / 4套审核中不可导出）
   const bundles41=[];
   for(let i=1;i<=38;i++){
    const b=makeLinkBundle({index:i,name:`英特尔正式主机#${i}`,configCount:2,status:LINK_STATES.committed});
    register(b);bundles41.push(b);
   }
   // 异常 #1（2 套）：blocked 且已导出过人工替换图片（可再次勾选导出）
   const ex1=makeLinkBundle({
    index:39,pid:'wb-41-ex1',name:'异常主机A_已导出人工图',configCount:2,
    status:LINK_STATES.blocked,
    blockers:['高级装修复杂详情页，请导出人工替换图片处理'],
    manualExported:true,manualExportedCount:2,manualExportDir:'D:\\Exports\\历史人工图\\异常主机A'
   });
   register(ex1);bundles41.push(ex1);
   // 异常 #2（4 套）：partial_kinds（配置图已完成、SKU 图未完成；含 1 套固定保护跳过项未选中，沿用原范围与图种）
   const ex2=makeLinkBundle({
    index:40,pid:'wb-41-ex2',name:'异常主机B_部分完成4套',configCount:5,skippedIndices:[4],selectedIndices:[0,1,2,3],
    status:LINK_STATES.partialKinds,detailDone:true,skuDone:false,
    blockers:['部分图种未完成（SKU 图受活动锁图限制），禁止整链标绿或提交']
   });
   register(ex2);bundles41.push(ex2);
   // 异常 #3（4 套）：under_review（审核中 — 不可导出，须禁用勾选并给出清楚原因）
   const ex3=makeLinkBundle({
    index:41,pid:'wb-41-ex3',name:'异常主机C_审核中待确认',configCount:4,
    status:LINK_STATES.underReview,
    blockers:['平台受理审核中，暂不更新定位且不解除销售冻结']
   });
   register(ex3);bundles41.push(ex3);

   const job41=createReplaceJob({
    shopId:SHOPS.intel.id,shop:SHOPS.intel.name,mode:'phase2-grayscale',
    plans:bundles41.map(b=>b.plan),wantDetail:true,wantSku:true,
    title:'主卡 573 · 41 链批量换图',jobId:'job-573-41',createdAt:Date.now()-1000
   });
   job41.links.forEach((l,idx)=>{
    const p=bundles41[idx].post;
    l.status=p.status;l.blockers=[...p.blockers];
    l.detailDone=p.detailDone;l.skuDone=p.skuDone;
    l.manualExported=p.manualExported;l.manualExportedCount=p.manualExportedCount;
    if(p.manualExportDir)l.manualExportDir=p.manualExportDir;
    l.manualDoneForSkipped=p.manualDoneForSkipped;
    l.allTargets=[...l.targets];
   });

   // 任务 2（多异常与全边界组合：3 条可导出含同名防覆盖 + 4 类不可导出 + 1 条安全可一键重试 + 1 条待换队列）
   const bundlesMix=[];
   const m1=makeLinkBundle({
    index:51,pid:'wb-mix-1',name:'同名异常主机/版',configCount:2,
    status:LINK_STATES.blocked,blockers:['多规格共用图跳过，请导出人工替换图片'],
    manualExported:true,manualExportedCount:2,manualExportDir:'D:\\Exports\\old\\同名异常主机_版'
   });
   const m2=makeLinkBundle({
    index:52,pid:'wb-mix-2',name:'同名异常主机:版',configCount:4,
    status:LINK_STATES.partialKinds,detailDone:true,skuDone:false,
    blockers:['部分图种未完成，禁止整链标绿或提交']
   });
   const m3=makeLinkBundle({
    index:53,pid:'wb-mix-3',name:'未导出异常主机_安全可重试',configCount:4,
    status:LINK_STATES.blocked,
    blockers:['实际商品规格数量与已绑定的详情配置图数量不一致，请核对']
   });
   const m4=makeLinkBundle({
    index:54,pid:'wb-mix-4',name:'不可导_审核中商品',configCount:2,
    status:LINK_STATES.underReview,blockers:['平台受理审核中']
   });
   const m5=makeLinkBundle({
    index:55,pid:'wb-mix-5',name:'不可导_待确认发布商品',configCount:2,
    status:LINK_STATES.unknownOutcome,blockers:['提交超时，请核验发布状态（不重传）']
   });
   const m6=makeLinkBundle({
    index:56,pid:'wb-mix-6',name:'不可导_待更新定位商品',configCount:2,
    status:LINK_STATES.reconcileOnly,blockers:['本地定位版本冲突，请核对定位']
   });
   const m7=makeLinkBundle({
    index:57,pid:'wb-mix-7',name:'不可导_已人工完成商品',configCount:2,
    status:LINK_STATES.manualDone,blockers:[]
   });
   const m8=makeLinkBundle({
    index:58,pid:'wb-mix-8',name:'正常待换图商品',configCount:2,
    status:LINK_STATES.queued,blockers:[]
   });
   const m9=makeLinkBundle({
    index:59,pid:'wb-mix-9',name:'已发布商品',configCount:2,
    status:LINK_STATES.committed,blockers:[]
   });
   for(const b of [m1,m2,m3,m4,m5,m6,m7,m8,m9]){register(b);bundlesMix.push(b);}
   const jobMix=createReplaceJob({
    shopId:SHOPS.intel.id,shop:SHOPS.intel.name,mode:'phase2-grayscale',
    plans:bundlesMix.map(b=>b.plan),wantDetail:true,wantSku:true,
    title:'全边界异常与防覆盖测试任务',jobId:'job-573-mix',createdAt:Date.now()-60000
   });
   jobMix.links.forEach((l,idx)=>{
    const p=bundlesMix[idx].post;
    l.status=p.status;l.blockers=[...p.blockers];
    l.detailDone=p.detailDone;l.skuDone=p.skuDone;
    l.manualExported=p.manualExported;l.manualExportedCount=p.manualExportedCount;
    if(p.manualExportDir)l.manualExportDir=p.manualExportDir;
    l.allTargets=[...l.targets];
   });

   // 店铺 B（技嘉）任务，验证切店隔离
   const gb1=makeLinkBundle({
    shop:SHOPS.gigabyte,index:1,pid:'wb-gb-1',name:'技嘉异常主机#1',configCount:2,
    status:LINK_STATES.blocked,blockers:['高级装修复杂详情页，请导出人工替换图片']
   });
   const jobGb=createReplaceJob({
    shopId:SHOPS.gigabyte.id,shop:SHOPS.gigabyte.name,mode:'phase2-grayscale',
    plans:[gb1.plan],wantDetail:true,wantSku:true,
    title:'技嘉店换图任务',jobId:'job-573-gb',createdAt:Date.now()-5000
   });
   jobGb.links[0].status=LINK_STATES.blocked;
   jobGb.links[0].blockers=['高级装修复杂详情页，请导出人工替换图片'];
   jobGb.links[0].allTargets=[...jobGb.links[0].targets];

   return {
    intel:{allConfigs,productList,records,jobs:[job41,jobMix]},
    gigabyte:{allConfigs:gb1.rows,productList:[gb1.prod],records:new Map([[gb1.prod.workbenchProductId,gb1.rec]]),jobs:[jobGb]}
   };
  }

  const fixtures=buildScenarioJobs();
  const storesByShop=new Map();
  const getMemStore=sid=>{
   if(!storesByShop.has(sid))storesByShop.set(sid,createMemoryReplaceStore(sid));
   return storesByShop.get(sid);
  };
  for(const j of fixtures.intel.jobs)await getMemStore('intel').saveJob(j);
  for(const j of fixtures.gigabyte.jobs)await getMemStore('gigabyte').saveJob(j);

  let currentShop=SHOPS.intel;
  let currentAccount='operator-A';
  let isAllowed=true;
  const toasts=[];
  const exportRuns=[];
  const retryRunLog=[];
  const saveRecordLog=[];
  const takeoverLog=[];
  let exportBehavior={
   useFolder:true,
   cancelPicker:false,
   failPids:new Set(),
   pauseOnPid:null,
   pauseGate:null,
   pauseReached:null,
   delayMs:0
  };

  const getFixture=()=>fixtures[currentShop.id];

  const ctrl=createReplaceTaskController({
   mountRoot:shadow,
   shop:()=>currentShop,
   account:()=>currentAccount,
   allowed:()=>isAllowed,
   readFullConfigs:()=>getFixture().allConfigs,
   readDirtyDraftIds:()=>[],
   readLiveSnapshot:async l=>{
    const fx=getFixture();
    const prod=fx.productList.find(p=>p.workbenchProductId===l.workbenchProductId);
    const rec=fx.records.get(l.workbenchProductId);
    const rebuilt=buildFrozenLinkPlan({
     product:prod,
     fullConfigs:fx.allConfigs,
     savedRecord:rec,
     candidate:{shopId:l.shopId,workbenchProductId:l.workbenchProductId,allConfigs:false,configIds:l.requestedConfigIds},
     wantDetail:l.wantDetail,
     wantSku:l.wantSku
    });
    return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false,fullConfigs:fx.allConfigs};
   },
   readSavedRecord:async l=>structuredClone(getFixture().records.get(l.workbenchProductId)||null),
   saveDetailMapRecord:async(l,next)=>{saveRecordLog.push(l.workbenchProductId);return structuredClone(next);},
   renderReplaceAssets:async({targets})=>{
    const m=new Map();
    for(const t of targets||[]){
     if(t.wantDetail)m.set(`detail:${t.configId}`,{kind:'detail',width:1400,height:1900,bytes:2048,mime:'image/png',sha256:'a'.repeat(64),base64:'AA==',fileName:'d.png'});
     if(t.wantSku)m.set(`sku:${t.configId}`,{kind:'sku',width:1400,height:1400,bytes:2048,mime:'image/png',sha256:'b'.repeat(64),base64:'AA==',fileName:'s.png'});
    }
    return m;
   },
   exportManualImages:async({shopId,items,status,onProgress,signal,shouldContinue})=>{
    const runRec={
     shopId,
     itemPids:items.map(it=>it.workbenchProductId),
     itemKinds:items.map(it=>({pid:it.workbenchProductId,imageKind:it.imageKind,configIds:[...it.configIds]})),
     openFolderCalls:0,
     writtenFiles:[],
     zipDownloads:[],
     progressLog:[]
    };
    exportRuns.push(runRec);
    const fx=fixtures[shopId];
    return runManualReplaceBatchExport({
     shopId,
     items,
     signal,
     shouldContinue,
     status,
     onProgress:p=>{runRec.progressLog.push({...p});onProgress?.(p);},
     readLinkConfigs:pid=>fx.allConfigs.filter(c=>c.shopId===shopId&&c.productId===pid),
     renderConfigImage:async(cfg,{item})=>{
      if(exportBehavior.delayMs>0)await new Promise(r=>setTimeout(r,exportBehavior.delayMs));
      if(exportBehavior.pauseOnPid&&item.workbenchProductId===exportBehavior.pauseOnPid){
       exportBehavior.pauseReached?.();
       if(exportBehavior.pauseGate)await exportBehavior.pauseGate;
      }
      if(exportBehavior.failPids.has(item.workbenchProductId)){
       throw Error(`配置「${cfg.name}」渲染失败：模拟排版内容超出`);
      }
      return {bytes:new Uint8Array([137,80,78,71,cfg.layout==='square'?2:1]),width:1400,height:cfg.layout==='square'?1400:1900};
     },
     canOpenFolder:()=>exportBehavior.useFolder,
     openFolderSession:async name=>{
      runRec.openFolderCalls++;
      if(exportBehavior.cancelPicker)return {cancelled:true};
      const dir=`D:\\Exports\\${name}`;
      return {
       directory:dir,
       append:async file=>{
        runRec.writtenFiles.push(file.name);
        return {ok:true,directory:dir,files:[...runRec.writtenFiles]};
       },
       finish:async()=>({ok:true,directory:dir,files:[...runRec.writtenFiles]})
      };
     },
     downloadBlob:async(blob,name)=>{
      const bytes=new Uint8Array(await blob.arrayBuffer());
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      const dec=new TextDecoder();
      const names=[];
      let off=0;
      while(off+30<=bytes.length&&view.getUint32(off,true)===0x04034b50){
       const nl=view.getUint16(off+26,true),el=view.getUint16(off+28,true),cs=view.getUint32(off+18,true);
       names.push(dec.decode(bytes.subarray(off+30,off+30+nl)));
       off+=30+nl+el+cs;
      }
      runRec.zipDownloads.push({name,entryNames:names});
     }
    });
   },
   invoke:async req=>{
    if(req.action==='replace-read-intents')return {intents:[]};
    if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
    if(req.action==='replace-takeover'){
     takeoverLog.push(req.workbenchProductId);
     return {status:'already_up_to_date',alreadyUpToDate:true,alreadySameDetailCount:req.detailOps?.length||0,alreadySameSkuCount:req.skuOps?.length||0};
    }
    return {ok:true};
   },
   runner:{
    runLink:async(link,opts)=>{
     retryRunLog.push({pid:link.workbenchProductId,batchRetry:Boolean(opts?.batchRetry)});
     if(exportBehavior.pauseRunGate)await exportBehavior.pauseRunGate;
     return {...link,status:LINK_STATES.committed,blockers:[],detailDone:link.wantDetail,skuDone:link.wantSku,receipt:{verifiedAt:Date.now(),alreadyUpToDate:true}};
    }
   },
   storeFactory:sid=>getMemStore(sid),
   toast:msg=>{
    toasts.push(String(msg));
    const el=document.getElementById('toast');
    if(el){el.hidden=false;el.textContent=String(msg);}
   }
  });

  window.__h={
   ctrl,
   shadow,
   SHOPS,
   openCurrent:()=>ctrl.openDialog({productsList:getFixture().productList,fullConfigs:getFixture().allConfigs}),
   setShop:sid=>{
    ctrl.closeForShopChange();
    currentShop=SHOPS[sid];
   },
   setAccount:a=>{currentAccount=a;},
   setAllowed:v=>{isAllowed=Boolean(v);},
   setExportBehavior:patch=>{exportBehavior={...exportBehavior,...patch};},
   createPauseGate:pid=>{
    let release,reached;
    const reachedP=new Promise(r=>{reached=r;});
    const gateP=new Promise(r=>{release=r;});
    exportBehavior={...exportBehavior,pauseOnPid:pid,pauseGate:gateP,pauseReached:reached};
    return {reachedP,release:()=>{exportBehavior={...exportBehavior,pauseOnPid:null,pauseGate:null,pauseReached:null};release();}};
   },
   createRunGate:()=>{
    let release;
    const gateP=new Promise(r=>{release=r;});
    exportBehavior={...exportBehavior,pauseRunGate:gateP};
    return {release:()=>{exportBehavior={...exportBehavior,pauseRunGate:null};release();}};
   },
   getStats:()=>({
    exportRuns:structuredClone(exportRuns),
    retryRunLog:structuredClone(retryRunLog),
    saveRecordLog:[...saveRecordLog],
    takeoverLog:[...takeoverLog],
    toasts:[...toasts]
   }),
   clearStats:()=>{
    exportRuns.length=0;
    retryRunLog.length=0;
    saveRecordLog.length=0;
    takeoverLog.length=0;
    toasts.length=0;
   }
  };
 });
}

test('无头 Edge 真实浏览器全链路验收 · 41 链（38 已发 + 3 异常 2/4/4 套）、独立勾选、防覆盖、筛选防误导、失败与取消、并发互斥、跨任务/切店/切账号/失权隔离与视觉截图审计',async()=>{
 fs.mkdirSync(CHECKPOINT_DIR,{recursive:true});
 const {server,baseUrl}=await startStaticServer();
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 const context=await browser.newContext({viewport:{width:1440,height:900}});
 const page=await context.newPage();
 const report={viewports:{},checks:{}};

 try{
  await installHarness(page,baseUrl);

  // 1. 打开 41 链任务（38 已发布 + 3 异常：2套已导出 / 4套部分完成 / 4套审核中不可导出）
  await page.evaluate(()=>window.__h.openCurrent());
  await page.waitForTimeout(80);
  const initState=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    summary:dlg.querySelector('#ddr-summary')?.textContent||'',
    totalRows:dlg.querySelectorAll('#ddr-list > li.dd-replace-row').length,
    leftChecked:[...dlg.querySelectorAll('#ddr-link-picker input[type="checkbox"]:checked')].map(el=>el.dataset.pid),
    exportSelectedText:dlg.querySelector('#ddr-export-manual-selected')?.textContent||'',
    exportSelectedDisabled:Boolean(dlg.querySelector('#ddr-export-manual-selected')?.disabled),
    exportAllText:dlg.querySelector('#ddr-export-manual-all')?.textContent||''
   };
  });
  assert.equal(initState.totalRows,41,'主卡 573 精确场景应展示 41 条链接');
  assert.match(initState.summary,/共 41 条 · 已发布 38 .* 异常 3/);
  assert.equal(initState.exportSelectedText,'导出已选人工替换图片（0）');
  assert.equal(initState.exportSelectedDisabled,true);
  assert.equal(initState.exportAllText,'导出本任务异常图（2 条）','原有全任务异常图入口保留不变，3 条异常中审核中不可导，故为 2 条');

  // 截图 1：41 链总览（浅色 1440）
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'01-light-1440-41links-all.png')});

  // 2. 切到「异常跳过 (3)」页签，验证 3 条异常（2套已导出 / 4套部分完成 / 4套审核中不可导出）与独立勾选不联动左侧
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
  });
  await page.waitForTimeout(60);

  const ex41State=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const leftBefore=[...dlg.querySelectorAll('#ddr-link-picker input[type="checkbox"]:checked')].map(el=>el.dataset.pid);
   const rows=[...dlg.querySelectorAll('#ddr-list > li.dd-replace-row')].map(li=>({
    pid:li.dataset.pid,
    exportable:li.dataset.manualExportable,
    cbDisabled:Boolean(li.querySelector('.dd-manual-export-cb')?.disabled),
    ineligibleCode:li.querySelector('.dd-manual-export-cb')?.dataset.ineligibleCode||'',
    ineligibleNote:li.querySelector('.dd-replace-ineligible-note')?.textContent||'',
    count:li.querySelector('.dd-replace-col-count')?.textContent||''
   }));
   // 勾选 2 条可导出异常
   for(const cb of dlg.querySelectorAll('.dd-manual-export-cb:not(:disabled)')){
    cb.checked=true;
    cb.dispatchEvent(new Event('change'));
   }
   const leftAfter=[...dlg.querySelectorAll('#ddr-link-picker input[type="checkbox"]:checked')].map(el=>el.dataset.pid);
   return {
    rows,
    leftBeforeCount:leftBefore.length,
    leftAfterCount:leftAfter.length,
    leftIdentical:JSON.stringify(leftBefore)===JSON.stringify(leftAfter),
    exportSelectedText:dlg.querySelector('#ddr-export-manual-selected')?.textContent||'',
    exportSelectedDisabled:Boolean(dlg.querySelector('#ddr-export-manual-selected')?.disabled),
    selSummary:dlg.querySelector('#ddr-manual-sel-summary')?.textContent||''
   };
  });
  assert.equal(ex41State.rows.length,3,'异常跳过页签应显示 3 条异常');
  assert.deepEqual(ex41State.rows.map(r=>[r.pid,r.count,r.exportable,r.cbDisabled]),[
   ['wb-41-ex1','2 套','1',false],
   ['wb-41-ex2','4 套','1',false],
   ['wb-41-ex3','4 套','0',true]
  ]);
  assert.equal(ex41State.rows[2].ineligibleCode,'under_review');
  assert.match(ex41State.rows[2].ineligibleNote,/不可导出：.*审核中/);
  assert.equal(ex41State.leftIdentical,true,'右侧勾选绝不联动左侧整任务商品选框');
  assert.equal(ex41State.exportSelectedText,'导出已选人工替换图片（2）');
  assert.equal(ex41State.exportSelectedDisabled,false);
  report.checks.scenario41Independence='passed';

  // 截图 2：41 链异常页签勾选 2 条 + 审核中禁用提示（浅色 1440）
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'02-light-1440-exceptions-selected.png')});
  report.viewports.light1440=await page.evaluate(()=>window.__auditUi());
  assert.equal(report.viewports.light1440.dlgOverflow,0,'浅色 1440 零横向溢出');
  assert.ok(report.viewports.light1440.minContrast>=4.5,`浅色 1440 对比度须 >= 4.5，实际 ${report.viewports.light1440.minContrast}`);

  // 截图 5：深色 1440 同状态
  await page.evaluate(()=>window.__setTheme('dark'));
  await page.waitForTimeout(40);
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'05-dark-1440-exceptions-selected.png')});
  report.viewports.dark1440=await page.evaluate(()=>window.__auditUi());
  assert.equal(report.viewports.dark1440.dlgOverflow,0,'深色 1440 零横向溢出');
  assert.ok(report.viewports.dark1440.minContrast>=4.5,`深色 1440 对比度须 >= 4.5，实际 ${report.viewports.dark1440.minContrast}`);
  await page.evaluate(()=>window.__setTheme('light'));

  // 3. 切到任务 2（全边界：3 条可导出含同名防覆盖 + 4 类不可导出 + 1 安全重试 + 1 待换），验证跨任务隔离与全路径
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('.dd-replace-task-card[data-task-id="job-573-mix"]').click();
  });
  await page.waitForTimeout(60);

  const afterSwitchTask=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    exportSelectedText:dlg.querySelector('#ddr-export-manual-selected')?.textContent||'',
    checkedCbs:dlg.querySelectorAll('.dd-manual-export-cb:checked').length,
    ineligibleRows:[...dlg.querySelectorAll('.dd-manual-export-cb.is-ineligible')].map(el=>({
     pid:el.dataset.manualExportPid,
     code:el.dataset.ineligibleCode,
     reason:el.dataset.ineligibleReason
    }))
   };
  });
  assert.equal(afterSwitchTask.checkedCbs,0,'切换任务后右侧勾选必须清空隔离，绝不串选');
  assert.equal(afterSwitchTask.exportSelectedText,'导出已选人工替换图片（0）');
  const codes=new Set(afterSwitchTask.ineligibleRows.map(r=>r.code));
  for(const expected of ['under_review','unknown_outcome','reconcile_only','manual_done','queued','committed']){
   assert.ok(codes.has(expected),`应覆盖并禁用不可导出状态：${expected}`);
  }

  // 4. 在任务 2 切到「异常跳过」并任选 2 条（同名主机/版 + 同名主机:版），保留第 3 条可导出项未勾选
  //    测试：逐条进度、并发双击防重、只弹一次目录、同名子目录 _2 防覆盖、仅导出选中 2 条、partial_kinds 仅导未完成图种、零业务副作用
  await page.setViewportSize({width:1280,height:860});
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   for(const pid of ['wb-mix-1','wb-mix-2']){
    const cb=dlg.querySelector(`.dd-manual-export-cb[data-manual-export-pid="${pid}"]`);
    cb.checked=true;cb.dispatchEvent(new Event('change'));
   }
   window.__gate=window.__h.createPauseGate('wb-mix-2');
   // 故意快速连续双击两次，验证防双击重入互斥
   const btn=dlg.querySelector('#ddr-export-manual-selected');
   btn.click();
   btn.click();
  });
  await page.evaluate(()=>window.__gate.reachedP);
  await page.waitForTimeout(40);

  // 导出进行中检查逐条进度、按钮互斥状态并截图 3（1280 进度中）
  const duringExport=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    progVisible:Boolean(dlg.querySelector('#ddr-manual-export-progress')),
    progText:dlg.querySelector('.dd-replace-manual-prog-text')?.textContent||'',
    progCount:dlg.querySelector('.dd-replace-manual-prog-count')?.textContent||'',
    runDisabled:Boolean(dlg.querySelector('#ddr-run')?.disabled),
    retryExDisabled:Boolean(dlg.querySelector('#ddr-retry-exceptions')?.disabled),
    exportAllDisabled:Boolean(dlg.querySelector('#ddr-export-manual-all')?.disabled),
    exportSelDisabled:Boolean(dlg.querySelector('#ddr-export-manual-selected')?.disabled),
    cancelVisible:Boolean(dlg.querySelector('#ddr-manual-export-cancel')&&!dlg.querySelector('#ddr-manual-export-cancel').hidden),
    bgHidden:Boolean(dlg.querySelector('#ddr-background')?.hidden),
    deleteDisabled:[...dlg.querySelectorAll('.dd-replace-task-delete')].every(b=>b.disabled)
   };
  });
  assert.equal(duringExport.progVisible,true,'导出期间应展示逐条进度条');
  assert.match(duringExport.progCount,/第 2\/2 条 · 成功 1 · 失败 0/);
  assert.equal(duringExport.runDisabled,true,'导出中必须与继续换图互斥');
  assert.equal(duringExport.retryExDisabled,true,'导出中必须与一键重试异常互斥');
  assert.equal(duringExport.exportAllDisabled,true,'导出中必须与导出本任务异常图互斥');
  assert.equal(duringExport.exportSelDisabled,true);
  assert.equal(duringExport.cancelVisible,true);
  assert.equal(duringExport.bgHidden,true);
  assert.equal(duringExport.deleteDisabled,true,'导出中必须与删任务互斥');

  await page.screenshot({path:path.join(CHECKPOINT_DIR,'03-light-1280-export-progress.png')});
  await page.evaluate(()=>window.__gate.release());
  await page.waitForTimeout(80);

  const afterTwoExport=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const job=window.__h.ctrl.getCurrentJob();
   return {
    stats:window.__h.getStats(),
    resultText:dlg.querySelector('.dd-replace-manual-res-text')?.textContent||'',
    statuses:job.links.map(l=>[l.workbenchProductId,l.status,l.manualExportedCount||0])
   };
  });
  assert.equal(afterTwoExport.stats.exportRuns.length,1,'快速双击只能触发 1 次导出');
  const run1=afterTwoExport.stats.exportRuns[0];
  assert.equal(run1.openFolderCalls,1,'批量导出 2 个商品必须只弹 1 次父目录选择器');
  assert.deepEqual(run1.itemPids,['wb-mix-1','wb-mix-2'],'严格仅导出已选 2 条，第 3 条可导出项 wb-mix-3 不得混入');
  assert.ok(run1.writtenFiles.includes('同名异常主机_版/配置图/1_配置1.png'));
  assert.ok(run1.writtenFiles.includes('同名异常主机_版/SKU图/1_配置1.png'));
  assert.ok(run1.writtenFiles.includes('同名异常主机_版_2/SKU图/4_配置4.png'),'同名商品自动分目录 _2 防覆盖');
  assert.equal(run1.writtenFiles.some(f=>f.startsWith('同名异常主机_版_2/配置图/')),false,'partial_kinds 仅导出未完成 SKU 图');
  assert.match(afterTwoExport.resultText,/成功 2 条（6 套 \/ 8 张） · 失败 0 条/);
  assert.equal(afterTwoExport.stats.retryRunLog.length,0,'导出 0 重试');
  assert.equal(afterTwoExport.stats.takeoverLog.length,0,'导出 0 发布');
  assert.equal(afterTwoExport.stats.saveRecordLog.length,0,'导出 0 定位写');
  assert.equal(afterTwoExport.statuses.find(x=>x[0]==='wb-mix-1')[1],LINK_STATES.blocked,'绝不自动标记 manual_done');
  assert.equal(afterTwoExport.statuses.find(x=>x[0]==='wb-mix-2')[1],LINK_STATES.partialKinds,'绝不自动标记 manual_done');
  assert.equal(afterTwoExport.statuses.find(x=>x[0]==='wb-mix-3')[2],0,'未勾选的第 3 条保持未导出');

  // 截图 6：深色 1280 导出成功汇总
  await page.evaluate(()=>window.__setTheme('dark'));
  await page.waitForTimeout(40);
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'06-dark-1280-export-result.png')});
  report.viewports.dark1280=await page.evaluate(()=>window.__auditUi());
  assert.equal(report.viewports.dark1280.dlgOverflow,0,'深色 1280 零横向溢出');
  assert.ok(report.viewports.dark1280.minContrast>=4.5);
  await page.evaluate(()=>window.__setTheme('light'));

  // 5. ZIP 回退模式 + 「全选当前筛选」与「取消勾选」
  await page.evaluate(()=>{
   window.__h.clearStats();
   window.__h.setExportBehavior({useFolder:false});
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-manual-select-all').click();
  });
  await page.waitForTimeout(40);
  const selectAllInfo=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const checkedPids=[...dlg.querySelectorAll('.dd-manual-export-cb:checked')].map(el=>el.dataset.manualExportPid);
   dlg.querySelector('#ddr-manual-clear-all').click();
   const afterClear=dlg.querySelectorAll('.dd-manual-export-cb:checked').length;
   dlg.querySelector('#ddr-manual-select-all').click();
   dlg.querySelector('#ddr-export-manual-selected').click();
   return {checkedPids,afterClear};
  });
  await page.waitForTimeout(100);
  assert.deepEqual(selectAllInfo.checkedPids,['wb-mix-1','wb-mix-2','wb-mix-3'],'全选当前筛选仅选全部 3 条可导出项，绝不选不可导出项');
  assert.equal(selectAllInfo.afterClear,0,'取消勾选清空所有右侧已选');
  const zipRunRes=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {stats:window.__h.getStats(),resultText:dlg.querySelector('.dd-replace-manual-res-text')?.textContent||''};
  });
  assert.equal(zipRunRes.stats.exportRuns[0].zipDownloads.length,1,'ZIP 回退模式只下载 1 个分目录压缩包');
  assert.ok(zipRunRes.stats.exportRuns[0].zipDownloads[0].entryNames.includes('未导出异常主机_安全可重试/配置图/1_配置1.png'));
  assert.match(zipRunRes.resultText,/已发起 ZIP 下载（.*\.zip）/);

  // 6. 切换筛选标签 / 搜索词不误导隐藏行（所见即所导）
  await page.evaluate(()=>{
   window.__h.clearStats();
   window.__h.setExportBehavior({useFolder:true});
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-manual-select-all').click();
   // 输入搜索词仅保留 wb-mix-2（隐藏 wb-mix-1 与 wb-mix-3）
   const search=dlg.querySelector('#ddr-right-search');
   search.value='同名异常主机:版';
   search.dispatchEvent(new Event('input'));
  });
  await page.waitForTimeout(50);
  const filterNarrowed=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const btnText=dlg.querySelector('#ddr-export-manual-selected')?.textContent||'';
   const prunedHint=dlg.querySelector('#ddr-manual-pruned-hint')?.textContent||'';
   dlg.querySelector('#ddr-export-manual-selected').click();
   return {btnText,prunedHint};
  });
  await page.waitForTimeout(80);
  assert.equal(filterNarrowed.btnText,'导出已选人工替换图片（1）','搜索隐藏 2 行后按钮数量立即变为 1，绝不虚增');
  assert.match(filterNarrowed.prunedHint,/排除 2 条隐藏项/);
  const searchExportedPids=await page.evaluate(()=>window.__h.getStats().exportRuns[0]?.itemPids||[]);
  assert.deepEqual(searchExportedPids,['wb-mix-2'],'切搜索后点击导出绝不把被隐藏的 2 条悄悄纳入');

  // 切到「已发布」页签：已勾选全部被隐藏并归零
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const search=dlg.querySelector('#ddr-right-search');
   search.value='';search.dispatchEvent(new Event('input'));
   dlg.querySelector('#ddr-manual-select-all').click();
   dlg.querySelector('#ddr-status-tabs [data-status-tab="committed"]').click();
  });
  await page.waitForTimeout(40);
  const committedTabCheck=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    btnText:dlg.querySelector('#ddr-export-manual-selected')?.textContent||'',
    btnDisabled:Boolean(dlg.querySelector('#ddr-export-manual-selected')?.disabled),
    prunedHint:dlg.querySelector('#ddr-manual-pruned-hint')?.textContent||''
   };
  });
  assert.equal(committedTabCheck.btnText,'导出已选人工替换图片（0）');
  assert.equal(committedTabCheck.btnDisabled,true);
  assert.match(committedTabCheck.prunedHint,/排除 3 条隐藏项/);

  // 7. 单条失败（部分失败汇总含明确失败原因，其余条正常完成）+ 截图 4（1440）
  await page.setViewportSize({width:1440,height:900});
  await page.evaluate(()=>{
   window.__h.clearStats();
   window.__h.setExportBehavior({useFolder:true,failPids:new Set(['wb-mix-2'])});
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   for(const pid of ['wb-mix-1','wb-mix-2']){
    const cb=dlg.querySelector(`.dd-manual-export-cb[data-manual-export-pid="${pid}"]`);
    cb.checked=true;cb.dispatchEvent(new Event('change'));
   }
   dlg.querySelector('#ddr-export-manual-selected').click();
  });
  await page.waitForTimeout(100);
  const partialFailState=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const job=window.__h.ctrl.getCurrentJob();
   return {
    resultText:dlg.querySelector('.dd-replace-manual-res-text')?.textContent||'',
    failReasons:[...dlg.querySelectorAll('.dd-replace-manual-fail-list li')].map(li=>li.textContent),
    m1Count:job.links.find(l=>l.workbenchProductId==='wb-mix-1').manualExportedCount,
    m2Count:job.links.find(l=>l.workbenchProductId==='wb-mix-2').manualExportedCount,
    m2Partial:job.links.find(l=>l.workbenchProductId==='wb-mix-2').manualExportPartial
   };
  });
  assert.match(partialFailState.resultText,/部分失败.*成功 1 条.*失败 1 条/);
  assert.equal(partialFailState.failReasons.length,1);
  assert.match(partialFailState.failReasons[0],/同名异常主机:版.*排版内容超出/);
  assert.equal(partialFailState.m1Count,2);
  // wb-mix-2 在此前步骤已有历史导出（4 套），本次重导 0/4 全失败须保留历史计数不覆写清零，同时记录本次失败
  assert.equal(partialFailState.m2Count,4,'已有历史导出记录的商品重导全失败时不得清零原历史记录');
  assert.deepEqual(partialFailState.m2Partial,{succeededFiles:0,failedFiles:4});
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'04-light-1440-partial-failure-summary.png')});

  // 8. 取消选目录 与 中途取消（不误记成功）
  await page.evaluate(()=>{
   window.__h.clearStats();
   window.__h.setExportBehavior({useFolder:true,failPids:new Set(),cancelPicker:true});
   // 先把 wb-mix-3 的导出计数清零，确认取消选目录不会误记
   const job=window.__h.ctrl.getCurrentJob();
   const l3=job.links.find(l=>l.workbenchProductId==='wb-mix-3');
   l3.manualExported=false;l3.manualExportedCount=0;
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const cb=dlg.querySelector('.dd-manual-export-cb[data-manual-export-pid="wb-mix-3"]');
   cb.checked=true;cb.dispatchEvent(new Event('change'));
   dlg.querySelector('#ddr-export-manual-selected').click();
  });
  await page.waitForTimeout(80);
  const afterCancelPick=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const job=window.__h.ctrl.getCurrentJob();
   const l3=job.links.find(l=>l.workbenchProductId==='wb-mix-3');
   return {
    l3Exported:Boolean(l3.manualExported),
    l3Count:l3.manualExportedCount||0,
    resultText:dlg.querySelector('.dd-replace-manual-res-text')?.textContent||''
   };
  });
  assert.equal(afterCancelPick.l3Exported,false,'取消选目录绝不误记为已导出');
  assert.equal(afterCancelPick.l3Count,0);
  assert.match(afterCancelPick.resultText,/已取消/);

  // 中途点击「取消导出」：第 1 条已落盘保留记录，第 2 条被取消绝不误记成功
  await page.evaluate(()=>{
   window.__h.clearStats();
   window.__h.setExportBehavior({useFolder:true,cancelPicker:false,failPids:new Set()});
   const job=window.__h.ctrl.getCurrentJob();
   for(const pid of ['wb-mix-1','wb-mix-3']){
    const l=job.links.find(x=>x.workbenchProductId===pid);
    l.manualExported=false;l.manualExportedCount=0;l.manualExportPartial=null;
   }
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-manual-clear-all').click();
   for(const pid of ['wb-mix-1','wb-mix-3']){
    const cb=dlg.querySelector(`.dd-manual-export-cb[data-manual-export-pid="${pid}"]`);
    cb.checked=true;cb.dispatchEvent(new Event('change'));
   }
   window.__cancelGate=window.__h.createPauseGate('wb-mix-3');
   dlg.querySelector('#ddr-export-manual-selected').click();
  });
  await page.evaluate(()=>window.__cancelGate.reachedP);
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-manual-export-cancel').click();
   window.__cancelGate.release();
  });
  await page.waitForTimeout(100);
  const afterMidCancel=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const job=window.__h.ctrl.getCurrentJob();
   const l1=job.links.find(x=>x.workbenchProductId==='wb-mix-1');
   const l3=job.links.find(x=>x.workbenchProductId==='wb-mix-3');
   return {
    l1Exported:Boolean(l1.manualExported),l1Count:l1.manualExportedCount||0,
    l3Exported:Boolean(l3.manualExported),l3Count:l3.manualExportedCount||0,
    resultText:dlg.querySelector('.dd-replace-manual-res-text')?.textContent||''
   };
  });
  assert.equal(afterMidCancel.l1Exported,true,'中途取消前已完整落盘的第 1 条保留真实记录');
  assert.equal(afterMidCancel.l1Count,2);
  assert.equal(afterMidCancel.l3Exported,false,'中途取消时未完成的第 2 条绝不误记成功');
  assert.equal(afterMidCancel.l3Count,0);
  assert.match(afterMidCancel.resultText,/已取消剩余导出.*已实际落盘 1 条.*未完成项未记入成功/);

  // 导出中途直接关闭弹窗（#ddr-close）也必须立即中止剩余项且不误记未完成项，并可立即安全重开
  await page.evaluate(()=>{
   window.__h.clearStats();
   const job=window.__h.ctrl.getCurrentJob();
   for(const pid of ['wb-mix-1','wb-mix-3']){
    const l=job.links.find(x=>x.workbenchProductId===pid);
    l.manualExported=false;l.manualExportedCount=0;l.manualExportPartial=null;
   }
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-manual-clear-all').click();
   for(const pid of ['wb-mix-1','wb-mix-3']){
    const cb=dlg.querySelector(`.dd-manual-export-cb[data-manual-export-pid="${pid}"]`);
    cb.checked=true;cb.dispatchEvent(new Event('change'));
   }
   window.__closeGate=window.__h.createPauseGate('wb-mix-3');
   dlg.querySelector('#ddr-export-manual-selected').click();
  });
  await page.evaluate(()=>window.__closeGate.reachedP);
  await page.evaluate(async()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-close').click();
   window.__closeGate.release();
   await new Promise(r=>setTimeout(r,80));
   await window.__h.openCurrent();
   const dlg2=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg2.querySelector('.dd-replace-task-card[data-task-id="job-573-mix"]').click();
  });
  await page.waitForTimeout(80);
  const afterMidClose=await page.evaluate(()=>{
   const job=window.__h.ctrl.getCurrentJob();
   const l1=job.links.find(x=>x.workbenchProductId==='wb-mix-1');
   const l3=job.links.find(x=>x.workbenchProductId==='wb-mix-3');
   return {
    l1Exported:Boolean(l1.manualExported),l1Count:l1.manualExportedCount||0,
    l3Exported:Boolean(l3.manualExported),l3Count:l3.manualExportedCount||0
   };
  });
  assert.equal(afterMidClose.l1Exported,true,'关窗中止前已落盘的第 1 条保留记录');
  assert.equal(afterMidClose.l3Exported,false,'关窗中止时未完成的第 2 条绝不误记成功');
  assert.equal(afterMidClose.l3Count,0);

  // 导出中途失权：立即中止且不回写未完成或失权后状态
  await page.evaluate(()=>{
   window.__h.clearStats();
   const job=window.__h.ctrl.getCurrentJob();
   const l3=job.links.find(x=>x.workbenchProductId==='wb-mix-3');
   l3.manualExported=false;l3.manualExportedCount=0;l3.manualExportPartial=null;
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   for(const pid of ['wb-mix-1','wb-mix-3']){
    const cb=dlg.querySelector(`.dd-manual-export-cb[data-manual-export-pid="${pid}"]`);
    cb.checked=true;cb.dispatchEvent(new Event('change'));
   }
   window.__permGate=window.__h.createPauseGate('wb-mix-3');
   dlg.querySelector('#ddr-export-manual-selected').click();
  });
  await page.evaluate(()=>window.__permGate.reachedP);
  await page.evaluate(()=>{
   window.__h.setAllowed(false);
   window.__permGate.release();
  });
  await page.waitForTimeout(100);
  const afterMidRevoke=await page.evaluate(()=>{
   const job=window.__h.ctrl.getCurrentJob();
   const l3=job.links.find(x=>x.workbenchProductId==='wb-mix-3');
   window.__h.setAllowed(true);
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   return {l3Exported:Boolean(l3.manualExported),l3Count:l3.manualExportedCount||0};
  });
  assert.equal(afterMidRevoke.l3Exported,false,'导出中途失权时未完成项绝不误记成功');
  assert.equal(afterMidRevoke.l3Count,0);

  // 9. 运行中互斥：换图执行中时，批量导图按钮与勾选框全部禁用
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   window.__runGate=window.__h.createRunGate();
   dlg.querySelector('#ddr-run').click();
  });
  await page.waitForTimeout(50);
  const duringRun=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    expSelDisabled:Boolean(dlg.querySelector('#ddr-export-manual-selected')?.disabled),
    selAllDisabled:Boolean(dlg.querySelector('#ddr-manual-select-all')?.disabled),
    cbsDisabled:[...dlg.querySelectorAll('.dd-manual-export-cb')].every(c=>c.disabled)
   };
  });
  assert.equal(duringRun.expSelDisabled,true,'换图运行中必须禁用勾选批量导出');
  assert.equal(duringRun.selAllDisabled,true);
  assert.equal(duringRun.cbsDisabled,true);
  await page.evaluate(()=>window.__runGate.release());
  await page.waitForTimeout(100);

  // 10. 保留既有入口回归：单条重新导出 / 顶栏导出本任务异常图 / 一键重试异常 均正常可用
  await page.evaluate(()=>{
   window.__h.clearStats();
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   // 展开 wb-mix-1 点击单条「重新导出图片」，再点击顶栏「导出本任务异常图」
   const row1=dlg.querySelector('#ddr-list > li[data-pid="wb-mix-1"]');
   row1.querySelector('.dd-replace-expand-btn').click();
  });
  await page.waitForTimeout(30);
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   const row1=dlg.querySelector('#ddr-list > li[data-pid="wb-mix-1"]');
   [...row1.querySelectorAll('.dd-replace-detail-actions button')].find(b=>b.textContent.includes('重新导出')).click();
  });
  await page.waitForTimeout(80);
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-export-manual-all').click();
  });
  await page.waitForTimeout(100);
  await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-retry-exceptions').click();
  });
  await page.waitForTimeout(100);
  const legacyEntries=await page.evaluate(()=>window.__h.getStats());
  assert.equal(legacyEntries.exportRuns.length,2,'原单条与顶栏全任务异常图入口均保持正常');
  assert.deepEqual(legacyEntries.exportRuns[0].itemPids,['wb-mix-1']);
  assert.equal(legacyEntries.exportRuns[1].itemPids.length,3);
  assert.equal(legacyEntries.retryRunLog.some(x=>x.pid==='wb-mix-3'&&x.batchRetry),true,'一键重试异常入口保持正常');

  // 11. 失权、切账号、关闭重开与切店隔离验证
  await page.evaluate(async()=>{
   window.__h.clearStats();
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   // 先在 41 链任务勾选 2 条，再关闭重开，验证不残留勾选
   dlg.querySelector('.dd-replace-task-card[data-task-id="job-573-41"]').click();
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   dlg.querySelector('#ddr-manual-select-all').click();
   dlg.querySelector('#ddr-close').click();
   await window.__h.openCurrent();
  });
  await page.waitForTimeout(60);
  const afterReopen=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return dlg.querySelectorAll('.dd-manual-export-cb:checked').length;
  });
  assert.equal(afterReopen,0,'关闭弹窗重开后不得残留旧勾选');

  // 失权门禁验证
  await page.evaluate(async()=>{
   window.__h.clearStats();
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   dlg.querySelector('#ddr-manual-select-all').click();
   window.__h.setAllowed(false);
   // 触发重绘或点击导出均必须被严格拒绝
   dlg.querySelector('#ddr-export-manual-selected').click();
  });
  await page.waitForTimeout(60);
  const afterRevoke=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    exportCalls:window.__h.getStats().exportRuns.length,
    permBadge:dlg.querySelector('.dd-replace-manual-perm')?.textContent||'',
    expSelDisabled:Boolean(dlg.querySelector('#ddr-export-manual-selected')?.disabled),
    expAllDisabled:Boolean(dlg.querySelector('#ddr-export-manual-all')?.disabled),
    cbsDisabled:[...dlg.querySelectorAll('.dd-manual-export-cb')].every(c=>c.disabled)
   };
  });
  assert.equal(afterRevoke.exportCalls,0,'失权时严禁执行任何导出');
  assert.match(afterRevoke.permBadge,/无导出权限/);
  assert.equal(afterRevoke.expSelDisabled,true);
  assert.equal(afterRevoke.expAllDisabled,true);
  assert.equal(afterRevoke.cbsDisabled,true);

  // 切账号隔离 + 切店隔离
  await page.evaluate(async()=>{
   window.__h.setAllowed(true);
   window.__h.setAccount('operator-B');
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="all"]').click();
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
  });
  await page.waitForTimeout(50);
  const afterAccountSwitch=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return dlg.querySelectorAll('.dd-manual-export-cb:checked').length;
  });
  assert.equal(afterAccountSwitch,0,'切账号后旧账号勾选键必须自动失效隔离');

  await page.evaluate(async()=>{
   window.__h.setShop('gigabyte');
   await window.__h.openCurrent();
  });
  await page.waitForTimeout(60);
  const afterShopSwitch=await page.evaluate(()=>{
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   return {
    shopId:window.__h.ctrl.getCurrentJob()?.shopId,
    checkedCount:dlg.querySelectorAll('.dd-manual-export-cb:checked').length,
    resultBoxExists:Boolean(dlg.querySelector('#ddr-manual-export-result'))
   };
  });
  assert.equal(afterShopSwitch.shopId,'gigabyte');
  assert.equal(afterShopSwitch.checkedCount,0,'切店后零串选');
  assert.equal(afterShopSwitch.resultBoxExists,false,'切店后不残留原店导出汇总');

  // 12. 窄屏 760px 浅色 & 深色零横向溢出与对比度截图验收（切回英特尔 41 链异常视图）
  await page.setViewportSize({width:760,height:860});
  await page.evaluate(async()=>{
   window.__h.setShop('intel');
   await window.__h.openCurrent();
   const dlg=window.__h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-status-tabs [data-status-tab="exceptions"]').click();
   dlg.querySelector('#ddr-manual-select-all').click();
  });
  await page.waitForTimeout(60);
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'07-light-760-narrow.png')});
  report.viewports.light760=await page.evaluate(()=>window.__auditUi());
  assert.equal(report.viewports.light760.dlgOverflow,0,'窄屏 760 浅色零横向溢出');
  assert.equal(report.viewports.light760.manualBarOverflow,0);
  assert.ok(report.viewports.light760.minContrast>=4.5);

  await page.evaluate(()=>window.__setTheme('dark'));
  await page.waitForTimeout(50);
  await page.screenshot({path:path.join(CHECKPOINT_DIR,'08-dark-760-narrow.png')});
  report.viewports.dark760=await page.evaluate(()=>window.__auditUi());
  assert.equal(report.viewports.dark760.dlgOverflow,0,'窄屏 760 深色零横向溢出');
  assert.equal(report.viewports.dark760.manualBarOverflow,0);
  assert.ok(report.viewports.dark760.minContrast>=4.5);

  report.checks={
   scenario41Independence:'passed',
   pickTwoNativeSinglePickerAndDedup:'passed',
   zipFallbackSingleArchive:'passed',
   selectAllAndClear:'passed',
   filterAndSearchHiddenRowProtection:'passed',
   partialFailureWithPerItemReasons:'passed',
   cancelPickerAndMidCancelAndMidCloseAndMidRevoke:'passed',
   doubleClickAndRunningMutex:'passed',
   legacyEntriesPreservedZeroSideEffects:'passed',
   crossTaskReopenRevokeAccountShopIsolation:'passed'
  };
  fs.writeFileSync(path.join(CHECKPOINT_DIR,'report.json'),JSON.stringify(report,null,2)+'\n','utf8');
  const mdLines=[
   '# 主卡 573 · 换图异常列表勾选批量导出人工替换图片 隔离验收报告',
   '',
   '## 验收项全通过清单',
   '- 41 链（38 已发布 + 3 异常：2 套已导出 / 4 套部分完成 / 4 套审核中不可导出）比例还原与左右勾选完全独立',
   '- 任选 2 条导出（原生仅弹 1 次目录选择器、同名商品自动 `_2` 子目录防覆盖、严格沿用原范围/图种/固定保护）',
   '- ZIP 回退模式单包分商品子目录打包',
   '- 「全选当前筛选」与「取消勾选」（仅选可见可导出项，不可导出项禁用并展示明确原因）',
   '- 切换状态页签 / 异常分类 / 搜索词自动收窄隐藏项（所见即所导，不虚增按钮计数）',
   '- 单条失败隔离不中断其余项 + 完整汇总与逐条失败原因',
   '- 取消选目录 / 中途取消 / 中途关闭弹窗 / 中途失权均不误记未完成项',
   '- 快速双击防重 + 与换图运行/一键重试异常/全任务导图/删任务互斥',
   '- 原单条导图、顶栏导出本任务异常图、一键重试异常、继续换图全部正常，导图全程 0 重试 / 0 标记人工完成 / 0 发布 / 0 业务配置与定位写',
   '- 跨任务、关闭重开、失权、切账号、切店严格隔离',
   '',
   '## 多视口与深浅主题对比度 / 零溢出审计',
   ...Object.entries(report.viewports).map(([k,v])=>`- \`${k}\`: minContrast=${v.minContrast}, dlgOverflow=${v.dlgOverflow}px, manualBarOverflow=${v.manualBarOverflow}px, listOverflow=${v.listOverflow}px`),
   '',
   '## 截图清单',
   '- `01-light-1440-41links-all.png`',
   '- `02-light-1440-exceptions-selected.png`',
   '- `03-light-1280-export-progress.png`',
   '- `04-light-1440-partial-failure-summary.png`',
   '- `05-dark-1440-exceptions-selected.png`',
   '- `06-dark-1280-export-result.png`',
   '- `07-light-760-narrow.png`',
   '- `08-dark-760-narrow.png`'
  ];
  fs.writeFileSync(path.join(CHECKPOINT_DIR,'report.md'),mdLines.join('\n')+'\n','utf8');
 }finally{
  await browser.close();
  server.close();
 }
});

test('无头 Edge 真实 IndexedDB · 独验定向返修 5 案全回归（zip / save / manifest / io / failAfter）',async()=>{
 fs.mkdirSync(CHECKPOINT_DIR,{recursive:true});
 const {server,baseUrl}=await startStaticServer();
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 const context=await browser.newContext({viewport:{width:1440,height:900}});
 const page=await context.newPage();

 try{
  await page.goto(`${baseUrl}/test-573.html`,{waitUntil:'domcontentloaded'});
  const results=await page.evaluate(async()=>{
   const {products,plan:planDetail}=await import('/workbench/detail-map-model.js');
   const {
    buildFrozenLinkPlan,
    createReplaceJob,
    LINK_STATES,
    runManualReplaceBatchExport
   }=await import('/workbench/detail-replace-model.js');
   const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const mountHost=document.getElementById('mount-host');
   const shadow=mountHost.attachShadow({mode:'open'});
   const cssLink=document.createElement('link');
   cssLink.rel='stylesheet';
   cssLink.href='/workbench/detail-map.css';
   await new Promise((resolve,reject)=>{cssLink.onload=resolve;cssLink.onerror=reject;shadow.append(cssLink);});
   mountHost.dataset.workbenchTheme='light';

   const wait=ms=>new Promise(r=>setTimeout(r,ms));
   const make3ItemFixture=shopId=>{
    const shop={id:shopId,name:'英特尔官方旗舰店'};
    const buildItem=({index,pid,name,configCount,status,blockers,detailDone=false,skuDone=false,manualExported=false,manualExportedCount=0,manualExportDir=''})=>{
     const spu=String(3797540741002579000n+BigInt(index));
     const url=`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`;
     const rows=Array.from({length:configCount},(_,i)=>({
      id:`${pid}-c${i+1}`,productId:pid,shopId:shop.id,product:name,
      skuId:`33996579${String(index).padStart(4,'0')}${String(i+1).padStart(2,'0')}`,
      spu,productUrl:url,version:'进阶版',name:`配置${i+1}`,shortName:`配置${i+1}：方案${i+1}`,
      nasVersion:'16',skuExportMode:'dedicated',hiddenModules:[],
      parts:[{slot:'CPU',name:`测试CPU#${i+1}`,qty:1}],
      actualParts:[{slot:'CPU',name:`测试CPU#${i+1}`,qty:1}],
      modules:[{id:'parts',type:'parts',visible:true}]
     }));
     const [prod]=products(rows,shop);
     const totalImgs=2+configCount+2;
     const rawDetail=Array.from({length:totalImgs},(_,i)=>({url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_img_${i+1}.png`}));
     const rec={
      schema:'doudian.detail-map.v1',version:'100',shopId:shop.id,shop:shop.name,
      workbenchProductId:pid,productId:spu,doudianProductId:spu,spu,actualSpu:spu,
      detected:{shop:shop.name,productId:spu,spu},start:3,counts:[configCount,0],skippedConfigIds:[],
      loaded:totalImgs,pending:false,specs:[],shared:[],warnings:[],differences:[],
      confirmedAt:'2026-12-28T01:00:00.000Z',updatedAt:'2026-12-28T01:00:00.000Z',reviewedDifferences:true,
      skus:rows.map((r,i)=>({skuId:r.skuId,name:r.name,names:[r.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${i+1}.png`],img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${i+1}.png`})),
      bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),
      detail:planDetail(rawDetail,3,[configCount,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
     };
     prod.record=rec;
     const plan=buildFrozenLinkPlan({product:prod,fullConfigs:rows,savedRecord:rec,candidate:{shopId:shop.id,workbenchProductId:pid,allConfigs:true,configIds:[]},wantDetail:true,wantSku:true});
     return {rows,prod,rec,plan,post:{status,blockers,detailDone,skuDone,manualExported,manualExportedCount,manualExportDir}};
    };
    // A: 2 套 both (4 张) 且已有历史导出目录；B: 4 套 partial_kinds 仅 square (4 张)；C: 4 套 failed both (8 张) -> 合计 16 张
    const a=buildItem({index:1,pid:'wb-qa-a',name:'异常主机A_历史目录',configCount:2,status:LINK_STATES.blocked,blockers:['高级装修复杂详情页'],manualExported:true,manualExportedCount:2,manualExportDir:'D:\\Exports\\历史人工图\\异常主机A'});
    const b=buildItem({index:2,pid:'wb-qa-b',name:'异常主机B_部分完成',configCount:4,status:LINK_STATES.partialKinds,blockers:['部分图种未完成'],detailDone:true,skuDone:false});
    const c=buildItem({index:3,pid:'wb-qa-c',name:'异常主机C_待导8张',configCount:4,status:LINK_STATES.failed,blockers:['网络波动导致换图失败']});
    const all=[a,b,c];
    const job=createReplaceJob({
     shopId:shop.id,shop:shop.name,mode:'phase2-grayscale',
     plans:all.map(x=>x.plan),wantDetail:true,wantSku:true,
     title:`独验返修任务-${shopId}`,jobId:`job-${shopId}`,createdAt:Date.now()-2000
    });
    job.links.forEach((l,i)=>{
     const p=all[i].post;
     l.status=p.status;l.blockers=[...p.blockers];
     l.detailDone=p.detailDone;l.skuDone=p.skuDone;
     l.manualExported=p.manualExported;l.manualExportedCount=p.manualExportedCount;
     if(p.manualExportDir)l.manualExportDir=p.manualExportDir;
     l.allTargets=[...l.targets];
    });
    return {shop,allConfigs:all.flatMap(x=>x.rows),productList:all.map(x=>x.prod),job};
   };

   async function runCase(caseName,{useFolder=true,rejectSaveJob=false,failManifest=false,failAppendAt=null,failRenderPids=[],selectPids=['wb-qa-a','wb-qa-b','wb-qa-c'],existingBatches=[]}){
    const shopId=`qa573_${caseName}_${Date.now()}`;
    const fx=make3ItemFixture(shopId);
    const realStore=createReplaceStore(shopId);
    await realStore.saveJob(fx.job);

    const toasts=[];
    const diskFiles=[];
    const zipDownloads=[];
    const sentinels=new Set(existingBatches.map(s=>s.toLowerCase()));
    let openCalls=0,subCalls=0,directUsed=null,createdBatchDir='';
    let appendSeq=0;
    const failSet=new Set(failRenderPids);

    const createCtrl=(injectSaveReject=false)=>createReplaceTaskController({
     mountRoot:shadow,
     shop:()=>fx.shop,
     account:()=>'qa-operator',
     allowed:()=>true,
     readFullConfigs:()=>fx.allConfigs,
     readDirtyDraftIds:()=>[],
     renderReplaceAssets:async()=>new Map(),
     exportManualImages:async({shopId:sid,items,status,onProgress,signal,shouldContinue})=>runManualReplaceBatchExport({
      shopId:sid,
      items,
      signal,
      shouldContinue,
      status,
      onProgress,
      readLinkConfigs:pid=>fx.allConfigs.filter(c=>c.shopId===sid&&c.productId===pid),
      renderConfigImage:async(cfg,{item})=>{
       if(failSet.has(item.workbenchProductId))throw Error(`配置「${cfg.name}」渲染失败：模拟内容超出`);
       return {bytes:new Uint8Array([137,80,78,71,cfg.layout==='square'?2:1]),width:1400,height:1400};
      },
      canOpenFolder:()=>useFolder,
      openFolderSession:async(name,opts={})=>{
       openCalls++;
       const direct=Boolean(opts?.direct);
       directUsed=direct;
       let folder='D:\\QaParent';
       let batchName=null;
       let sessionErr=null;
       const files=[];
       const rc=()=>({ok:sessionErr===null,cancelled:false,directory:folder,files:[...files],error:sessionErr});
       return {
        get directory(){return folder;},
        openSubfolder:direct?async subName=>{
         subCalls++;
         let cand=subName,n=1;
         while(sentinels.has(cand.toLowerCase()))cand=`${subName}_${++n}`;
         sentinels.add(cand.toLowerCase());
         folder=`D:\\QaParent\\${cand}`;
         batchName=subName;
         createdBatchDir=folder;
         return rc();
        }:undefined,
        append:async file=>{
         appendSeq++;
         const writeOne=()=>{
          if(failManifest&&file.name==='导出清单.json')return '导出清单写入被拒绝';
          if(failAppendAt===appendSeq)return '模拟单张磁盘 I/O 写入失败';
          files.push(file.name);
          diskFiles.push(file.name);
          return null;
         };
         if(direct)sessionErr=writeOne();
         else if(sessionErr===null)sessionErr=writeOne();
         return rc();
        },
        finish:async()=>rc()
       };
      },
      downloadBlob:async(blob,name)=>{zipDownloads.push({name,size:blob.size});},
      now:()=>1700000573
     }),
     invoke:async req=>{
      if(req.action==='replace-read-intents')return {intents:[]};
      return {ok:true};
     },
     storeFactory:sid=>{
      const base=createReplaceStore(sid);
      if(!injectSaveReject)return base;
      return {
       ...base,
       saveJob:async()=>{throw Error('IndexedDB 写入事务被拒绝');}
      };
     },
     toast:msg=>{toasts.push(String(msg));}
    });

    const readDomRows=()=>{
     const dlg=shadow.getElementById('dd-replace-dialog');
     return [...dlg.querySelectorAll('#ddr-list > li.dd-replace-row')].map(li=>({
      pid:li.dataset.pid,
      inlineText:li.querySelector('.dd-replace-prog-cell')?.textContent||'',
      detailText:li.querySelector('.dd-replace-row-detail')?.textContent||''
     }));
    };

    const ctrl1=createCtrl(rejectSaveJob);
    await ctrl1.openDialog({productsList:fx.productList,fullConfigs:fx.allConfigs});
    await wait(50);
    const dlg1=shadow.getElementById('dd-replace-dialog');
    for(const pid of selectPids){
     const cb=dlg1.querySelector(`.dd-manual-export-cb[data-manual-export-pid="${pid}"]`);
     cb.checked=true;cb.dispatchEvent(new Event('change'));
    }
    dlg1.querySelector('#ddr-export-manual-selected').click();
    await wait(140);

    const endResultBox=dlg1.querySelector('#ddr-manual-export-result');
    const endState={
     resultClass:endResultBox?.className||'',
     resultText:dlg1.querySelector('.dd-replace-manual-res-text')?.textContent||'',
     failList:[...dlg1.querySelectorAll('.dd-replace-manual-fail-list li')].map(li=>li.textContent),
     rows:readDomRows(),
     links:structuredClone(ctrl1.getCurrentJob().links.map(l=>({
      pid:l.workbenchProductId,
      manualExported:Boolean(l.manualExported),
      manualExportedCount:l.manualExportedCount||0,
      manualExportDir:l.manualExportDir||'',
      manualExportDeliveryMode:l.manualExportDeliveryMode||'',
      manualExportArchiveName:l.manualExportArchiveName||'',
      manualExportPartial:l.manualExportPartial||null,
      manualExportLastError:l.manualExportLastError||''
     }))),
     toasts:[...toasts]
    };

    // 销毁旧控制器并重建全新控制器，从真实浏览器 IndexedDB 重开核验持久化一致性
    ctrl1.dispose();
    shadow.getElementById('dd-replace-dialog')?.remove();

    const ctrl2=createCtrl(false);
    await ctrl2.openDialog({productsList:fx.productList,fullConfigs:fx.allConfigs});
    await wait(50);
    const reopenState={
     rows:readDomRows(),
     links:structuredClone(ctrl2.getCurrentJob().links.map(l=>({
      pid:l.workbenchProductId,
      manualExported:Boolean(l.manualExported),
      manualExportedCount:l.manualExportedCount||0,
      manualExportDir:l.manualExportDir||'',
      manualExportDeliveryMode:l.manualExportDeliveryMode||'',
      manualExportArchiveName:l.manualExportArchiveName||'',
      manualExportPartial:l.manualExportPartial||null,
      manualExportLastError:l.manualExportLastError||''
     })))
    };
    ctrl2.dispose();
    shadow.getElementById('dd-replace-dialog')?.remove();

    return {
     openCalls,subCalls,directUsed,createdBatchDir,
     diskFiles,zipDownloads,
     endState,reopenState
    };
   }

   const zipCase=await runCase('zip',{useFolder:false,selectPids:['wb-qa-a','wb-qa-b']});
   const saveCase=await runCase('save',{useFolder:true,rejectSaveJob:true,selectPids:['wb-qa-a','wb-qa-b','wb-qa-c']});
   const manifestCase=await runCase('manifest',{useFolder:true,failManifest:true,selectPids:['wb-qa-a','wb-qa-b','wb-qa-c']});
   const ioCase=await runCase('io',{useFolder:true,failAppendAt:2,selectPids:['wb-qa-a','wb-qa-b','wb-qa-c'],existingBatches:['人工替换图片_1700000573']});
   const failAfterCase=await runCase('failAfter',{useFolder:true,failRenderPids:['wb-qa-a'],selectPids:['wb-qa-a']});
   return {zipCase,saveCase,manifestCase,ioCase,failAfterCase};
  });

  // 1. zip 返修验收：A（曾有旧目录）+ B 导 ZIP，行内与真实 IndexedDB 重开均明确展示「已发起 ZIP 下载（<archiveName>）」，绝不沿用 A 旧目录
  {
   const {zipCase}=results;
   assert.equal(zipCase.zipDownloads.length,1);
   const archiveName=zipCase.zipDownloads[0].name;
   assert.equal(archiveName,'人工替换图片_1700000573.zip');
   for(const state of [zipCase.endState,zipCase.reopenState]){
    const linkA=state.links.find(l=>l.pid==='wb-qa-a');
    const linkB=state.links.find(l=>l.pid==='wb-qa-b');
    const rowA=state.rows.find(r=>r.pid==='wb-qa-a');
    const rowB=state.rows.find(r=>r.pid==='wb-qa-b');
    assert.equal(linkA.manualExportDeliveryMode,'zip');
    assert.equal(linkA.manualExportArchiveName,archiveName);
    assert.equal(linkA.manualExportDir,'','ZIP 重导后必须清空旧目录，不把历史目录冒充为本次去向');
    assert.equal(linkB.manualExportDeliveryMode,'zip');
    assert.equal(linkB.manualExportArchiveName,archiveName);
    assert.equal(linkB.manualExportDir,'');
    assert.ok(rowA.inlineText.includes(`已发起 ZIP 下载（${archiveName}）`),`A 行内须明确 ZIP：${rowA.inlineText}`);
    assert.equal(rowA.inlineText.includes('历史人工图'),false,'A 行内绝不可沿用旧目录');
    assert.ok(rowA.detailText.includes(`已发起 ZIP 下载（${archiveName}）`));
    assert.ok(rowB.inlineText.includes(`已发起 ZIP 下载（${archiveName}）`),`B 行内须明确 ZIP：${rowB.inlineText}`);
   }
  }

  // 2. save 返修验收：16 张实际写出但 IndexedDB saveJob 拒绝 → 不报全成功、内存不虚标、重开 100% 一致
  {
   const {saveCase}=results;
   assert.equal(saveCase.diskFiles.filter(f=>f.endsWith('.png')).length,16,'16 张图已实际写出');
   assert.match(saveCase.endState.resultClass,/is-warn/,'saveJob 失败绝不可标绿 is-ok');
   assert.equal(saveCase.endState.resultText.includes('失败 0 条'),false,'saveJob 失败绝不可报 0 失败全成功');
   assert.match(saveCase.endState.resultText,/图片文件已写出.*16 张.*任务回执保存失败.*IndexedDB 写入事务被拒绝.*重开后不会显示已导出状态/);
   assert.ok(saveCase.endState.toasts.some(t=>/任务回执保存失败/.test(t)));
   const endB=saveCase.endState.links.find(l=>l.pid==='wb-qa-b');
   const endC=saveCase.endState.links.find(l=>l.pid==='wb-qa-c');
   assert.equal(endB.manualExported,false,'saveJob 拒绝后内存绝不可虚标 B 已导出');
   assert.equal(endB.manualExportedCount,0);
   assert.equal(endC.manualExported,false,'saveJob 拒绝后内存绝不可虚标 C 已导出');
   assert.equal(endC.manualExportedCount,0);
   assert.deepEqual(saveCase.endState.links,saveCase.reopenState.links,'saveJob 拒绝时当场内存态必须与真实 IndexedDB 重开态 100% 一致');
  }

  // 3. manifest 返修验收：16 张图写出但仅导出清单.json 失败 → 不报全成功，明确单独报告清单写入失败
  {
   const {manifestCase}=results;
   assert.equal(manifestCase.diskFiles.filter(f=>f.endsWith('.png')).length,16);
   assert.equal(manifestCase.diskFiles.includes('导出清单.json'),false);
   assert.match(manifestCase.endState.resultClass,/is-warn/,'清单写入失败绝不可标绿 is-ok');
   assert.equal(manifestCase.endState.resultText.includes('失败 0 条'),false,'清单写入失败绝不可报 0 失败');
   assert.match(manifestCase.endState.resultText,/图片已写入 3 条.*16 张.*导出清单（导出清单\.json）写入失败：导出清单写入被拒绝/);
   assert.ok(manifestCase.endState.failList.some(x=>/导出清单（导出清单\.json）：导出清单写入被拒绝/.test(x)));
   assert.ok(manifestCase.endState.toasts.some(t=>/导出清单（导出清单\.json）写入失败/.test(t)));
  }

  // 4. io 返修验收：direct:true + openSubfolder 一次选目录防覆盖，第 2 张写错仅首项部分失败（3/4），后两项（4/4 + 8/8）全部成功落盘与持久化
  {
   const {ioCase}=results;
   assert.equal(ioCase.openCalls,1,'只选一次父目录');
   assert.equal(ioCase.subCalls,1,'建立独立批次子目录');
   assert.equal(ioCase.directUsed,true);
   assert.equal(ioCase.createdBatchDir,'D:\\QaParent\\人工替换图片_1700000573_2','保留已有旧批次目录不覆盖');
   assert.equal(ioCase.diskFiles.filter(f=>f.endsWith('.png')).length,15,'A 3 张 + B 4 张 + C 8 张 = 15 张');
   assert.equal(ioCase.diskFiles.includes('导出清单.json'),true);
   assert.match(ioCase.endState.resultText,/部分失败.*成功 2 条.*实际落盘 15 张.*失败 1 条/);
   for(const state of [ioCase.endState,ioCase.reopenState]){
    const linkA=state.links.find(l=>l.pid==='wb-qa-a');
    const linkB=state.links.find(l=>l.pid==='wb-qa-b');
    const linkC=state.links.find(l=>l.pid==='wb-qa-c');
    assert.deepEqual(linkA.manualExportPartial,{succeededFiles:3,failedFiles:1});
    assert.equal(linkA.manualExported,true,'A 曾有历史导出记录，本次部分失败保留历史导出标记不覆盖清零');
    assert.equal(linkA.manualExportedCount,2);
    assert.equal(linkB.manualExported,true,'B 必须完整成功落盘并持久化');
    assert.equal(linkB.manualExportedCount,4);
    assert.equal(linkC.manualExported,true,'C 必须完整成功落盘并持久化');
    assert.equal(linkC.manualExportedCount,4);
   }
  }

  // 5. failAfter 返修验收：已有历史导出记录的 A 本次重导 0/4 全失败 → 保留原历史导出记录且明确区分本次失败与历史位置
  {
   const {failAfterCase}=results;
   assert.equal(failAfterCase.diskFiles.length,0);
   for(const state of [failAfterCase.endState,failAfterCase.reopenState]){
    const linkA=state.links.find(l=>l.pid==='wb-qa-a');
    const rowA=state.rows.find(r=>r.pid==='wb-qa-a');
    assert.equal(linkA.manualExported,true,'历史导出标志绝不可被本次重导失败清零');
    assert.equal(linkA.manualExportedCount,2,'历史导出套数绝不可被本次重导失败清零');
    assert.equal(linkA.manualExportDir,'D:\\Exports\\历史人工图\\异常主机A','历史导出目录保留供溯源');
    assert.deepEqual(linkA.manualExportPartial,{succeededFiles:0,failedFiles:4});
    assert.ok(rowA.inlineText.includes('本次重导失败（0/4 张'),`行内须明确本次重导失败：${rowA.inlineText}`);
    assert.ok(rowA.inlineText.includes('原有历史导出记录已保留'),`行内须说明历史记录已保留：${rowA.inlineText}`);
    assert.ok(rowA.inlineText.includes('历史导出记录：2 套配置 · D:\\Exports\\历史人工图\\异常主机A'));
    assert.ok(rowA.detailText.includes('历史导出保存路径：D:\\Exports\\历史人工图\\异常主机A'),'明细区须标明为历史保存路径而非本次产出');
   }
  }
 }finally{
  await browser.close();
  server.close();
 }
});
