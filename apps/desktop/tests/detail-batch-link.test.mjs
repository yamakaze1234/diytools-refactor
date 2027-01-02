import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory} from 'fake-indexeddb';
import {applyManualBindings,plan as planDetailSlots,products,validate} from '../public/workbench/detail-map-model.js';
import {captureBatchBasis,linkSavedBatch,verifyBatchAssets} from '../public/workbench/detail-replace-batch-link.js';
import {createReplaceStore} from '../public/workbench/detail-replace-store.js';
import {buildNasOperationPlan} from '../public/workbench/nas-operation-plan.js';

const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};

function makeProduct(pid,name,spu,v1=2,start=3,total=8){
 const rows=Array.from({length:v1},(_,i)=>({
  id:`${pid}-c${i+1}`,shopId:'intel',productId:pid,product:name+spu,spu,
  skuId:`${spu.slice(-7)}${String(i+1).padStart(2,'0')}`,
  name:`配置${i+1}`,version:'进阶版',shortName:`配置${i+1}：12490F | 无卡`,
  price:2999+i*200,nasVersion:"3",workspaceOrder:i+1,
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

// 两个工作台链接共享 SPU，验证时不得靠 SPU 去重。
function setup(source='global_batch'){
 const data=['p1','p2'].map(pid=>makeProduct(pid,pid,'3825756206690075040'));
 // 同 SPU 可分属两个不同后台商品；后台 ID 来自各自已确认定位。
 data[1].rec.productId=data[1].rec.doudianProductId=data[1].p.doudianProductId='3851324118943269313';
 const before=data.map(d=>({...d.rows[0],nasVersion:'2'}));
 const addon=source==='addon_pack_change';
 const changes=addon?[{id:'intel',action:'replace',expected_version:'2',fields:{addonPackChange:{productId:'p1',id:'pack'}}}]
  :data.map(d=>({id:d.rows[0].id,action:'replace',expected_version:'2',document:structuredClone(d.rows[0])}));
 const plan=buildNasOperationPlan(addon?'settings':'configurations',changes,{changeSource:source});
 plan.replaceBasis=captureBatchBasis(plan,'intel',before,x=>x,()=>addon?'3':'2','replace');
 for(const b of plan.batches){
  b.status='done';
  b.result={shop_id:'intel',kind:plan.kind,operation_id:b.body.operation_id,
   changes:b.body.changes.map(c=>({[addon?'id':'configuration_id']:c.id,version:'3',archived:false}))};
 }
 const dbFactory=new IDBFactory(),open=()=>createReplaceStore('intel',{dbFactory});
 const rendered=[];
 const api={store:open(),shop:()=>SHOP_INTEL,dirty:()=>[],canUse:()=>true,settingsVersion:()=>'3',
  readLink:async(s,pid)=>{
   const {p,rows,rec}=data.find(d=>d.p.workbenchProductId===pid);
   return {product:p,full:rows,record:rec,addonSnapshot:[]};
  },
  render:async({targets,batchId,workbenchProductId:pid})=>{
   rendered.push(pid);
   const assets=new Map();
   for(const t of targets)for(const kind of ['detail','sku']){
    const hash=(kind==='detail'?'a':'b').repeat(64);
    assets.set(kind+':'+t.configId,{batchId,kind,width:1000,height:kind==='sku'?1000:1350,bytes:90000,
     sha256:hash,previousHash:'c'.repeat(64),mime:'image/png',configId:t.configId,skuId:t.skuId,
     shopId:'intel',productId:pid,spu:'3825756206690075040'});
   }
   return assets;
  }};
 return {plan,api,rendered,open,data};
}

test('四入口和链接加购包只创建已保存且成对的任务，同 SPU 不串链，重启不重走',async()=>{
 for(const source of ['global_batch','link_parts','inventory_replace','text_override','source_follow','addon_pack_change']){
  const {plan,api,rendered,open}=setup(source);
  const report=await linkSavedBatch(plan,api);
  assert.deepEqual(report.productIds,source==='addon_pack_change'?['p1']:['p1','p2'],JSON.stringify(report));
  const job=await api.store.getJob(report.jobId);
  assert.ok(job.links.every(l=>l.status==='queued'&&l.targets.length===1&&l.batchProof.length===1));
  assert.equal(job.submitMode,'manual-takeover');
  job.links[0].status='committed';await api.store.saveJob(job);
  api.store=open();
  assert.equal((await linkSavedBatch(plan,api)).jobId,job.id);
  assert.deepEqual(rendered,report.productIds);
  assert.equal((await api.store.getJob(job.id)).links[0].status,'committed');
  assert.equal((await api.store.listJobs()).length,1);
 }
});
test('库存换件 3+2 仅关联本次变动，沿用 5+10 整链图位序号且不重复出图',async()=>{
 const {api,rendered}=setup('inventory_replace');
 // 旧版普通定位中仍有 configId，但无两种逐套 SKU 快照。
 const links=[makeProduct('p1','一','3000000000000000001',5),makeProduct('p2','二','3000000000000000002',10,3,14)];
 for(const {rec} of links){
  delete rec.bindingConfigs;
  delete rec.mappedConfigs;
  delete rec.skippedConfigIds;
 }
 api.readLink=async(_,pid)=>{
  const {p,rows,rec}=links.find(x=>x.p.workbenchProductId===pid);
  return {product:p,full:rows,record:rec,addonSnapshot:[]};
 };
 const changed=[...links[0].rows.slice(0,3),...links[1].rows.slice(1,3)];
 const plan=buildNasOperationPlan('configurations',changed.map(document=>({
  id:document.id,action:'replace',expected_version:'2',document
 })),{changeSource:'inventory_replace'});
 plan.replaceBasis=captureBatchBasis(plan,'intel',changed,x=>x,()=>'2','replace');
 for(const b of plan.batches){
  b.status='done';
  b.result={shop_id:'intel',kind:plan.kind,operation_id:b.body.operation_id,
   changes:b.body.changes.map(c=>({configuration_id:c.id,version:'3',archived:false}))};
 }
  const draw=api.render;
  api.render=async req=>{
   const assets=await draw(req);
   for(const asset of assets.values())asset.spu=links.find(x=>x.p.workbenchProductId===req.workbenchProductId).p.spu;
   return assets;
  };
  const result=await linkSavedBatch(plan,api);
  assert.deepEqual(result.productIds,['p1','p2'],JSON.stringify(result));
  const job=await api.store.getJob(result.jobId);
  assert.deepEqual(job.links.map(l=>l.targets.map(t=>[t.specIndex,t.specCount])),[[[0,5],[1,5],[2,5]],[[1,10],[2,10]]]);
  assert.equal((await linkSavedBatch(plan,api)).jobId,result.jobId);
  assert.deepEqual(rendered,['p1','p2']);
  assert.equal((await api.store.listJobs()).length,1);
});
test('未保存、半程、错回执、混店、无操作号都拒绝，纯重导不采集基线',async()=>{
 for(const corrupt of [
  p=>p.batches[0].status='unknown',p=>p.batches[0].status='rejected',p=>p.batches[0].result.changes.pop(),
  p=>p.batches[0].result.changes[0].configuration_id='p2-c1',p=>p.batches[0].result.shop_id='gigabyte',
  p=>p.batches[0].body.operation_id='',p=>p.replaceBasis.before[0].shopId='jonsbo',p=>p.batches[0].body.changes[1].document.shopId='jonsbo'
 ]){
  const {plan,api,rendered}=setup();corrupt(plan);
  await assert.rejects(linkSavedBatch(plan,api));
  assert.deepEqual(rendered,[]);
  assert.deepEqual(await api.store.listJobs(),[]);
 }
 assert.equal(captureBatchBasis({kind:'configurations',batches:[{body:{}}]},'intel',[]),null);
});
test('缺图、错图、旧图、同图、混店、未保存编辑与异常定位逐链隔离，补跑只处理剩余链接',async()=>{
 for(const damage of ['missing','wrong-kind','wrong-sku','old','same','shop','draft','template','archived','ambiguous','dirty','version','spu','throw']){
  const {plan,api,rendered,data}=setup();
  const original=api.render;
  if(damage==='dirty')api.dirty=()=>['p1-c1'];
  if(damage==='draft')plan.replaceBasis.before[0].productDraft=true;
  if(damage==='template')plan.replaceBasis.before[0].isTemplate=true;
  if(damage==='archived')plan.replaceBasis.before[0].deletedAt='yesterday';
  if(['draft','template','archived'].includes(damage))plan.replaceBasis=captureBatchBasis(plan,'intel',plan.replaceBasis.before,c=>c,()=>'2','replace');
   if(damage==='ambiguous')data[0].rec.detail[3].configId=data[0].rec.detail[2].configId;
  if(damage==='version')data[0].rows[0].nasVersion='4';
  if(damage==='spu')data[0].rec.actualSpu='999999';
  api.render=async req=>{
   const out=await original(req);
   if(req.workbenchProductId==='p1'){
    const sku=out.get('sku:p1-c1');
    if(damage==='missing')out.delete('sku:p1-c1');
    if(damage==='wrong-kind')sku.kind='detail';
    if(damage==='wrong-sku')sku.skuId='123';
    if(damage==='old')sku.batchId='another';
    if(damage==='same')for(const a of out.values())a.previousHash=a.sha256;
    if(damage==='shop')sku.shopId='gigabyte';
    if(damage==='throw')throw Error('出图失败');
   }
   return out;
  };
  const first=await linkSavedBatch(plan,api);
  assert.deepEqual(first.productIds,['p2'],damage+JSON.stringify(first));
  if(damage==='throw'){
   api.render=original;
   const retry=await linkSavedBatch(plan,api);
   assert.deepEqual(retry.productIds,['p2','p1']);
   assert.deepEqual(rendered,['p1','p2','p1']);
   assert.equal(first.jobId,retry.jobId);
  }
 }
});
test('并发触发同批仅一条，执行前任一张图变更先于暂存被拦截，切店后不建任务',async()=>{
 const {plan,api,open}=setup();
 const [a,b]=await Promise.all([linkSavedBatch(plan,api),linkSavedBatch(plan,{...api,store:open()})]);
 assert.equal(a.jobId,b.jobId);
 const [job]=await api.store.listJobs();
 assert.equal(job.links.length,2);
 const l=job.links[0],assets=await api.render({...l,batchId:job.id});
 verifyBatchAssets(l,assets,job.id,l.batchProof);
 assets.get('sku:p1-c1').sha256='d'.repeat(64);
 assert.throws(()=>verifyBatchAssets(l,assets,job.id,l.batchProof),/摘要/);
 const switched=setup(),draw=switched.api.render;
 let current=SHOP_INTEL;switched.api.shop=()=>current; switched.api.render=req=>{current={id:'jonsbo'};return draw(req);};
 await assert.rejects(linkSavedBatch(switched.plan,switched.api),/变化/);
 assert.deepEqual(await switched.api.store.listJobs(),[]);
});

test('同一后台商品重复映射到两个内部键时不自动选择',async()=>{
 const {plan,api,data}=setup();
 data[1].rec.productId=data[1].rec.doudianProductId=data[1].p.doudianProductId=data[0].rec.productId;
 const result=await linkSavedBatch(plan,api);
 assert.deepEqual(result.productIds,[]);
 assert.ok(result.report.every(r=>r.status==='待查'));
});

test('补跑时不得占用已关联的后台商品，前次缺图也不能掩盖映射冲突',async()=>{
 const {plan,api,data}=setup();
 const record=data[1].rec;
 data[1].rec=null;
 assert.deepEqual((await linkSavedBatch(plan,api)).productIds,['p1']);
 data[1].rec=record;
 record.productId=record.doudianProductId=data[1].p.doudianProductId=data[0].rec.productId;
 const retry=await linkSavedBatch(plan,api);
 assert.deepEqual(retry.productIds,['p1']);
 assert.deepEqual(retry.report.map(r=>r.status),['已有','待查']);
 const other=setup();
 other.data[1].rec.productId=other.data[1].rec.doudianProductId=other.data[1].p.doudianProductId=other.data[0].rec.productId;
 const draw=other.api.render;
 other.api.render=req=>req.workbenchProductId==='p2'?new Map():draw(req);
 assert.deepEqual((await linkSavedBatch(other.plan,other.api)).productIds,[]);
});

test('加购包按定位排除无 SKU 颜值、显式跳过与保护项，普通配置无 SKU 编号仍按图位关联',async()=>{
 for(const mode of ['beauty','skip','protect','missing']){
  const {plan,api,data}=setup('addon_pack_change'),d=data[0];
  const second=d.rows[1];
  if(mode==='protect'){
   d.rec.manualBindings=[{position:4,mode:'protect'}];
   Object.assign(d.rec.detail[3],{configId:null,role:'protected',protected:true,number:null,manualBinding:'protect'});
  }
  else if(mode!=='missing'){
   d.rec.skippedConfigIds=[second.id];
   d.rec.counts=[1,0];
   d.rec.layoutBands=[];
   d.rec.detail=planDetailSlots(d.rec.detail,3,[1,0]).map((slot,i)=>({...d.rec.detail[i],...slot,configId:slot.number?d.rows[slot.number-1].id:null}));
  }
  // 夹具模拟已经确认并保存的跳过、保护范围，同时维护对应的身份快照。
  if(mode!=='missing')d.rec.mappedConfigs=d.rec.mappedConfigs.filter(c=>c.id!==second.id);
  if(mode==='beauty'){second.name='颜值升级包';d.rec.bindingConfigs[1].skuId='';}
  if(mode==='beauty'||mode==='missing')second.skuId='';
  d.p=products(d.rows,SHOP_INTEL)[0];
  plan.replaceBasis=captureBatchBasis(plan,'intel',d.rows,c=>c,()=>'3','replace');
  const result=await linkSavedBatch(plan,api);
  assert.equal(result.report[0].status,'关联',JSON.stringify(result));
  assert.deepEqual((await api.store.getJob(result.jobId)).links[0].targets.map(t=>t.configId),mode==='missing'?['p1-c1','p1-c2']:['p1-c1']);
 }
});

// 旧队列保留图片基线也没有本次授权。
test('缺选择、持久化重放和换操作号均不能创建换图任务',async()=>{
 const {plan,api}=setup();
 for(const action of [undefined,'','save','local'])assert.equal(captureBatchBasis(plan,'intel',[],x=>x,()=>null,action),null);
 await assert.rejects(linkSavedBatch(structuredClone(plan),api),/选择/);
 plan.batches[0].body.operation_id=plan.batches[0].result.operation_id=crypto.randomUUID();
 await assert.rejects(linkSavedBatch(plan,api),/选择/);
});

test('加购包过滤目标之前先还原旧手绑，仅保留实际出图配置',async()=>{
 const {plan,api,data:[{p,rec}]}=setup('addon_pack_change');
 const id=p.configs[0].id;
 Object.assign(rec,applyManualBindings(p,rec.detail,3,rec.counts,[],[
  {position:3,mode:'config',configId:id},{position:4,mode:'protect'}
 ]));
 rec.detail.forEach(r=>delete r.configId);
 const report=await linkSavedBatch(plan,api);
 assert.deepEqual(report.productIds,['p1'],JSON.stringify(report));
 const job=await api.store.getJob(report.jobId);
 assert.deepEqual(job.links[0].targets.map(r=>r.configId),[id]);
 assert.equal(rec.detail[2].configId,undefined);
});

test('重定位整链15套只选3和11，缺原始版本、草稿、漂移及并发提交都不能覆盖',async()=>{
 const {buildFrozenLinkPlan,createReplaceJob,stableDigest,verifyFrozenLinkPlan,verifyRelocationVersions}=
  await import('../public/workbench/detail-replace-model.js');
 const {p,rows,rec}=makeProduct('reloc','测试','3797540741002166472',15,8,34);
 rows[2].nasVersion='20';rows[10].nasVersion='21';
 const selected=[rows[2].id,rows[10].id];
 const build=(fullConfigs,savedRecord)=>buildFrozenLinkPlan({product:p,fullConfigs,savedRecord,
  candidate:{allConfigs:false,configIds:selected},wantDetail:true,wantSku:true});
 const plan=build(rows,rec);
 assert.equal(plan.eligible,true,plan.blockedReasons.join('；'));
 const job=createReplaceJob({shopId:'intel',shop:SHOP_INTEL.name,plans:[plan]});
 const link=job.links[0];
 link.batchProof=link.targets.map(t=>({configId:t.configId,skuId:t.skuId,detail:'a'.repeat(64),sku:'b'.repeat(64)}));
 const saved=structuredClone(rec);
 saved.version='7';saved.detail[16].url='https://p3-aio.ecombdimg.com/ecom-shop-material/changed.png';
 const fresh=build(rows,saved),live={frozenBasis:fresh.frozenBasis,fullConfigs:rows};
 const docs=rows.map(({nasVersion,...doc})=>doc);
 const broken=build(docs,saved);
 assert.match(verifyFrozenLinkPlan(broken,live).reason,/配置版本/);
 assert.throws(()=>verifyRelocationVersions(broken,live),/缺少完整配置版本/);
 const next={...link,...build(verifyRelocationVersions(link,live),saved)};
 verifyRelocationVersions(link,live,next);
 assert.equal(verifyFrozenLinkPlan(next,live).ok,true);
 assert.deepEqual(next.targets.map(t=>[t.position,t.specIndex,t.nasVersion]),[[10,2,'20'],[18,10,'21']]);
 for(const edit of [
  v=>v.hasDirtyDraft=true,v=>v.frozenBasis.configOrder[0].nasVersion='99',
  v=>v.fullConfigs[2].nasVersion='30',v=>v.frozenBasis.configOrder.reverse(),
  v=>v.frozenBasis.recordVersion='newer',v=>v.frozenBasis.doudianProductId='other'
 ]){
  const copy=structuredClone(live);edit(copy);
  assert.throws(()=>verifyRelocationVersions(link,copy,next));
 }
 for(const edit of [v=>v.targets.pop(),v=>v.targets[0].wantSku=false,v=>v.batchProof[0].detail='x',v=>v.targets[0].position=17]){
  const copy=structuredClone(next);edit(copy);
  assert.throws(()=>verifyRelocationVersions(link,live,copy));
 }
 const store=createReplaceStore('intel',{dbFactory:new IDBFactory()});
 const initial=await store.saveJob(job),previous=initial.links[0];
 const update={...initial,updatedAt:initial.updatedAt+1,links:[next]};
 const options={updateLink:{previous,valid:()=>true}};
 await store.saveJob(update,options);
 await assert.rejects(store.saveJob(update,options),/任务已变化/);
 assert.equal(stableDigest((await store.getJob(job.jobId)).links[0].batchProof),stableDigest(link.batchProof));
});
