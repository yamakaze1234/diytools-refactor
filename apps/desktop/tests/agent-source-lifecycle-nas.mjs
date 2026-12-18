/** 输出源写经真实三店 HTTP/SQL 回读。ERP 与原生任务账本由测试提供，所有写入仅进入合成内存库。 */
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createSourceSheetDraft,sourceSheetChanges} from '../public/workbench/source-sheet-model.js';
import {planSharedCostSync} from '../public/workbench/nas-cost-overlay.js';
import {createAgentSources} from '../public/workbench/agent-sources.js';
import {createNasApiClient,nasShopIds} from '../public/workbench/nas-api-client.js';
import {fixtureActor,fixtureWorkspace,fixtureDeployment,startSourceAcceptance} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const fixture=process.argv[2],op=()=>crypto.randomUUID();
if(!fixture||existsSync(join(fixture,'real-samples.json')))throw Error('请指定纯合成 SQL 夹具目录');
const server=await startSourceAcceptance({fixture,root:join(fixture,'source-lifecycle-uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
try{
 for(const name of ['020-workbench-global-tax','021-workbench-alias-addons','027-quotation-identity-invalidation','028-cross-shop-cost-sync',
  '029-manual-tax-protection','030-incoming-stock','031-erp-category','033-source-default-tax-and-erp-name','035-source-shared-global-tax']){
  await server.db.exec(await readFile(new URL('../../../services/nas-api/sql/'+name+'.sql',import.meta.url),'utf8'));
 }
 const clients=new Map(nasShopIds.map(shop=>[shop,createNasApiClient({shopId:shop,nativeRequest:(path,options)=>
  fetch(server.url+path,{...options,headers:{...options.headers,'x-workbench-deployment':fixtureDeployment}})})]));
 const intel=clients.get('intel'),goodsIds=['998812','998813'];
 const erpRows=goodsIds.map(goodsId=>({goodsId,name:'合成内存 '+goodsId,erp:42,stockAvailable:4,sku:'',erpCategory:'内存'}));
 let pending=false,online=true,states;
 const workflow=createAgentSources({access:async id=>({client:clients.get(id),assertDrafts:async()=>{}}),
  sourceHasPending:()=>pending,refresh:async()=>true,readErp:async(kind,ids)=>{
   if(!online)throw Error('合成 ERP 离线');
   return kind==='tax-current'?{rows:ids.map(goods_id=>({goods_id,tax:48}))}:{complete:true,rows:erpRows,total:erpRows.length};
  },native:async(action,payload)=>{
   const state=states[payload.stepIndex];
   if(action==='preflight')state.state='submitted';
   else if(action==='step.confirm')Object.assign(state,{state:'confirmed',receipt:payload.receipt});
   else assert.fail(action);
  }});
 const preview=request=>workflow.preview({operationId:op(),request:{shopId:'intel',...request}});
 async function apply(plan){
  states=plan.steps.map((_,index)=>({index,operationId:op(),state:'pending'}));
  return workflow.apply({id:op(),params:{operationId:op(),plan,stepStates:states}});
 }
 const run=async request=>{const {plan}=await preview(request);return apply(plan);};
 const edit=(sourceId,fields,extra={})=>({scope:'shop',action:'edit',sourceId,fields,...extra});
 async function aliases(id,shops){
  const entry=(await intel.catalog('shared-sources',id)).document;
  return Promise.all(shops.map(async shop=>(await clients.get(shop).catalog('sources',entry.stores[shop][0].sourceId)).document));
 }

 // 同步只查已知货号。模拟先更新 ERP、再新增，旧建源请求只带核算价，重载后 ERP 与库存均空。
 const create=(document,operation_id=op())=>intel.saveCatalog('shared-sources',document.id,'create',{operation_id,document});
 const build=(row,tax,taxMode)=>{
  const {item,draft}=createSourceSheetDraft(row,{shop:'intel',shops:nasShopIds,managed:true,tax,taxMode});
  const [{managed:{version,...document}}]=sourceSheetChanges(item,draft);
  return document;
 };
 const product={goodsId:'459122',erp:600,stockAvailable:1498,stockIncomingAvailable:1500,name:'合成固态硬盘',sku:'SSD',erpCategory:'固态硬盘'};
 const document=build(product,600,'default_erp');
 assert.equal((await intel.costSyncSnapshot()).stores.intel[product.goodsId],undefined);
 const {erpObservation,...legacy}=document;
 await create({...legacy,id:'9459122'});
 const old=(await intel.resource('costs','9459122')).document;
 assert.equal(old.erp??null,null);assert.equal(old.stockAvailable??null,null);
 await assert.rejects(create(document),{code:'NAS_SOURCE_CREATION_NOT_INSTALLED'});
 await assert.rejects(intel.catalog('shared-sources',product.goodsId),{code:'NOT_FOUND'});
 const migration=await readFile(new URL('../../../services/nas-api/sql/040-source-creation-erp.sql',import.meta.url),'utf8');
 await server.db.exec(migration);await server.db.exec(migration);
 await assert.rejects(create({...document,erpObservation:{...erpObservation,goodsId:'41403'}}),{code:'VALIDATION_FAILED'});
 await assert.rejects(create({...document,erpObservation:{...erpObservation,tax:123}}),{code:'VALIDATION_FAILED'});
 const manual={...product,goodsId:'41403',erp:630,stockAvailable:550,stockIncomingAvailable:550};
 const zero={...product,goodsId:'459123',erp:0,stockAvailable:0,stockIncomingAvailable:0};
 const missing={...product,goodsId:'459124',erp:null,stockAvailable:null,stockIncomingAvailable:null};
 for(const [row,tax,mode] of [[product,600,'default_erp'],[manual,600,'manual'],[zero,0,'default_table'],[missing,null,undefined]]){
  const payload=build(row,tax,mode),operation=op(),receipt=await create(payload,operation);
  assert.deepEqual(await create(payload,operation),receipt);
  for(const client of clients.values()){
   const {document:cost}=await client.resource('costs',row.goodsId);
   assert.deepEqual([cost.erp,cost.stockAvailable,cost.stockIncomingAvailable,cost.tax,cost.erpUnknown],
    [row.erp,row.stockAvailable,row.stockIncomingAvailable,tax,row.erp===null]);
   assert.ok(Number.isFinite(Date.parse(cost.stockUpdatedAt)));
   assert.equal(cost.erpUpdatedAt,row.erp===null?null:cost.stockUpdatedAt);
   if(mode==='manual')assert.equal(cost.nasManualTax,true);
  }
 }
 // 已有人工成本的货号新增时沿用店铺人工价，其他资料仍由该店维护。
 await server.db.exec(`INSERT INTO intel_live.intel_cost_overrides(goodsid,document,version)
  VALUES('459125','{"goodsId":"459125","tax":511,"nasManualTax":true,"nasTaxOverride":true,"note":"保留"}',1)`);
 await create(build({...product,goodsId:'459125'},600,'default_erp'));
 const preserved=(await intel.resource('costs','459125')).document;
 assert.deepEqual([preserved.tax,preserved.nasManualTax,preserved.note,preserved.erp],[511,true,'保留',600]);
 const snapshot=await intel.costSyncSnapshot();
 assert.equal(planSharedCostSync(snapshot,[product,manual,zero,missing],'erp','intel').changes.length,0);
 const {changes}=planSharedCostSync(snapshot,[{...manual,erp:640,stockAvailable:510}],'erp','intel');
 await intel.workspaceWrite('costs',{operation_id:op(),changes});
 for(const client of clients.values()){
  const {document:cost}=await client.resource('costs',manual.goodsId);
  assert.deepEqual([cost.erp,cost.stockAvailable,cost.tax,cost.nasManualTax],[640,510,600,true]);
  assert.equal(cost.erpUpdatedAt,cost.stockUpdatedAt);
 }

 // 工作表中的未保存名称不参与预览，同一变更在提交时必须被拦住。
 const local='fixture-cost-history',baseline=await intel.catalog('sources',local);
 pending=true;
 const staged=await preview(edit(local,{name:'工作表并存验收'}));
 assert.equal(staged.summary.workbenchSourceHasPending,true);
 await assert.rejects(apply(staged.plan),{code:'UNSAVED_DRAFT'});
 assert.equal((await intel.catalog('sources',local)).version,baseline.version);
 pending=false;

 const adopt={scope:'shop',action:'adopt_erp',goodsId:goodsIds[0]};
 online=false;await assert.rejects(preview(adopt),{code:'ERP_UNAVAILABLE'});online=true;
 await run(adopt);
 const [adopted]=await aliases(goodsIds[0],['intel']);
 assert.equal(adopted.tax,48);
 const oneCost=(await intel.resource('costs',goodsIds[0])).document;
 assert.ok(oneCost.erpUpdatedAt&&oneCost.erpUpdatedAt===oneCost.stockUpdatedAt);
 assert.ok(!(await clients.get('jonsbo').catalog('sources')).some(row=>row.document.goodsId===goodsIds[0]));
 await run(edit(adopted.sourceId,{tax:69}));
 assert.equal((await intel.resource('costs',goodsIds[0])).document.nasManualTax,true);
 await run({scope:'shop',action:'edit',sourceId:adopted.sourceId,resumeTax:true});
 const restored=(await intel.resource('costs',goodsIds[0])).document;
 assert.equal(restored.tax,48);assert.notEqual(restored.nasManualTax,true);

 await run({scope:'shared',action:'adopt_erp',goodsId:goodsIds[1],fields:{name:'三店共用内存','capacityOverrides.memoryGb':32}});
 const shared=await aliases(goodsIds[1],nasShopIds),intelId=shared[0].sourceId;
 assert.ok(shared.every(row=>row.name==='三店共用内存'&&row.capacityOverrides.memoryGb===32));
 for(const client of clients.values())assert.equal((await client.resource('costs',goodsIds[1])).document.erp,42);
 await run(edit(intelId,{name:'英特尔专用名'}));
 assert.deepEqual((await aliases(goodsIds[1],nasShopIds)).map(r=>r.name),['英特尔专用名','三店共用内存','三店共用内存']);
 await run({scope:'shared',action:'edit',sourceId:intelId,restoreFields:['name']});
 assert.ok((await aliases(goodsIds[1],nasShopIds)).every(row=>row.name==='三店共用内存'));

 const special=await preview({scope:'shared',action:'create_special',fields:{name:'无独显验收项'}});
 await apply(special.plan);
 const specialRows=await aliases(special.plan.steps[0].resourceId,nasShopIds);
 assert.ok(specialRows.every(row=>row.specialComponent&&row.goodsId===''&&row.tax===0));
 const archive={scope:'shop',action:'archive',sourceId:local};
 await run(archive);assert.ok((await intel.catalog('sources',local)).document.deletedAt);
 await run({...archive,action:'restore'});assert.ok(!(await intel.catalog('sources',local)).document.deletedAt);
 console.log(JSON.stringify({workbenchPending:true,erpOffline:true,shopAdoption:true,taxResume:true,sharedAdoption:true,restoreField:true,specialStores:3,archiveRestore:true}));
}finally{await server.close();}
