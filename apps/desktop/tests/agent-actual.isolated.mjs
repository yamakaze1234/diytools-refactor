/** 由 isolated_actual_cli 的 Rust 测试进程启动，只允许连接父测试管道。 */
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createNasAgentWorkflow} from '../public/workbench/nas-agent-workflow.js';

const [pid,root]=process.argv.slice(2);
assert.equal(pid,String(process.ppid));
const env=process.env,copy=structuredClone,id=()=>crypto.randomUUID();
// 定点删除可用仓库外的 44 套投影验证；测试中只创建内存文档，绝不接入真实工作台。
const removal=env.DIY_REMOVE_FIXTURE?JSON.parse(readFileSync(env.DIY_REMOVE_FIXTURE,'utf8')):null;
const fixture=env.DIY_ACTUAL_FIXTURE?JSON.parse(readFileSync(env.DIY_ACTUAL_FIXTURE,'utf8')):null;
// 黑线批量、白线单套，混色不进入目标列表，跨店保留同 SKU 对照。
const white=!fixture&&env.DIY_ACTUAL_WHITE==='1',goodsId=white?'89676':'89675',color=white?'白':'黑';
const source=fixture?.source??{sourceId:'shared-src:'+goodsId,goodsId,shopId:'shared',name:'XPG 魔核直连线 '+color};
const data=removal?.slice()??fixture?.configs??Array.from({length:56},(_,i)=>{
 const part={slot:'显卡',goodsId:'1',name:'RTX 5070 Ti',qty:1};
 const parts=[part,{slot:'机箱',goodsId:'2',name:color+'色机箱',qty:1},{slot:'电源',goodsId:'3',name:'XPG',qty:1},
  {slot:'配件1',goodsId:'4',name:(i===55?'混色':color)+'延长线',qty:2}];
 return {shopId:'intel',id:id(),productId:id(),spu:'900',skuId:String(100+i),name:'配置'+i,price:6988,
  parts:[{...part,displayName:'人工名称',upgrade:'保留'}],actualParts:parts,nasVersion:'1'};
});
const cable=p=>p.goodsId==='89676';
const wanted=new Set(removal?data.filter(c=>c.parts.some(cable)||c.actualParts.filter(cable).length===2).map(c=>c.id):
 fixture?.ids??data.slice(0,white?1:18).map(c=>c.id));
assert.equal(data.length,removal?44:56);const count=removal?14:white?1:18;assert.equal(wanted.size,count);
for(const shopId of ['jonsbo','gigabyte'])data.push({...copy(data[0]),shopId,id:id()});
const store=new Map(data.map((c,i)=>{
 const doc={...copy(c),addons:[],workspaceOrder:i};
 delete doc.nasVersion;
 for(const p of [...doc.parts,...doc.actualParts])p.lineId=id();
 return [c.id,{document:doc,version:c.nasVersion}];
}));
const before=copy(store),receipts=new Map();
let revision=1,writes=0,loseNas=true,loseErp=true;
const client={
 workspaceCatalog:async()=>({sourceCatalog:[source],costSource:[],shopSettings:{intel:{}}}),
 workspaceIndex:async()=>({revision:String(revision),summaries:[...store.values()].filter(r=>r.document.shopId==='intel')
  .map(r=>({id:r.document.id,nasVersion:r.version}))}),
 resource:async(kind,key)=>({id:key,document:source,version:'1'}),
 detail:async key=>copy(store.get(key)),
 workspaceReceipt:async key=>receipts.get(key),
 async workspaceWrite(kind,body){
  assert.equal(kind,'configurations');assert.equal(body.changes.length,count);writes++;
  const changes=body.changes.map(({id:key,expected_version,document})=>{
   assert(wanted.has(key));assert.equal(store.get(key).version,expected_version);
   const version=String(+expected_version+1);
   store.set(key,{document:copy(document),version});
   return {configuration_id:key,version,shop_id:'intel',archived:false,operation_id:body.operation_id};
  });
  revision++;
  const receipt={kind,changes,shop_id:'intel',operation_id:body.operation_id};
  receipts.set(body.operation_id,receipt);
  if(loseNas){loseNas=false;throw Error('模拟 NAS 回执丢失');}
  return receipt;
 }
};
function bridge(input,output){
 const lines=createInterface({input})[Symbol.asyncIterator]();
 return async msg=>{
  output.write(JSON.stringify(msg)+'\n');
  const timeout=setTimeout(()=>{console.error('隔离测试等待超时',msg.action);process.exit(1);},30000);
  try{const line=await lines.next();assert(!line.done);return JSON.parse(line.value);}
  finally{clearTimeout(timeout);}
 };
}
const host=bridge(process.stdin,process.stdout);
const worker=spawn(env.DIY_ACTUAL_PYTHON||'py',['-B','-X','utf8','../../services/erp-worker/isolated_actual_fixture.py',root],
 {windowsHide:true,stdio:['pipe','pipe','inherit']});
const rpc=bridge(worker.stdout,worker.stdin);
async function call(request){
 const reply=await rpc(request);
 assert.equal(reply.ok,true,JSON.stringify(reply.error));return reply.result;
}
let current;
const execute=createNasAgentWorkflow({
 activeShop:()=>'intel',blocked:()=>false,lock:()=>()=>{},refresh:async()=>true,
 access:async shop=>{assert.equal(shop,'intel');return {client,assertWritable(){},assertDrafts:async()=>{}};},
 native:async action=>{assert.equal(action,'preflight');await host({action,id:current.id,token:current.claimToken});},
 erp:async request=>{
  const response=await call({...request,id:id()});
  if(['match_execute','match_direct'].includes(request.action)&&loseErp){loseErp=false;throw Error('模拟 ERP 回执丢失');}
  return response;
 }
});
const cli=(...args)=>JSON.parse(execFileSync(env.DIYTOOLS_AGENT_CLI_PATH,['--json','--instance','desktop-'+pid,...args],{windowsHide:true,encoding:'utf8'})).data;
async function run(args,failed=false){
 const item=cli(...args);
 if(item.status==='succeeded')return item.result;
 current=await host({action:'claim'});assert.equal(current.id,item.jobId);
 const result={action:'complete',id:current.id,token:current.claimToken};
 try{result.result=await execute(current);}catch(e){
  if(!failed)throw e;
  assert.match(e.message,/模拟 .* 回执丢失/);result.error={code:'SIMULATED_LOSS',message:e.message};
 }
 await host(result);
 const job=cli('jobs','status','--job-id',item.jobId);
 assert.equal(job.status,failed?'failed':'succeeded');return job.result;
}
async function cycle(type,loss){
 const targets=[...wanted].map(configId=>{
  const {version:nasVersion,document:{spu,skuId}}=store.get(configId);
  return {configId,nasVersion,spu,skuId};
 });
 const path=root+'/input.json';
 writeFileSync(path,JSON.stringify({shopId:'intel',targets,action:{type,sourceId:source.sourceId,goodsId:source.goodsId,quantity:1}}));
 const {planId,summary}=await run(['changes','preview','--input',path]);
 assert.equal(summary.changedConfigCount??summary.updateCount,loss?count:0);
 const args=['changes','apply','--plan-id',planId,'--operation-id',id()];
 if(loss)await run(args,true);
 const result=await run(args);
 assert.deepEqual(await run(args),result);
 if(type==='appendActual'){
  assert.equal(result.actualReadback.length,count);
  assert(result.actualReadback.every(r=>r.actualQty===1&&r.displayQty===0&&r.otherFieldsUnchanged));
 }else{
  assert.equal(result.erpResult.complete,true);assert.equal(result.erpResult.verifiedCount,count);
  assert.equal(result.erpResult.configs.length,count);
  assert(result.erpResult.configs.every(r=>loss?r.verified:r.action==='already'));
 }
}
async function removeAndMatch(){
 const path=root+'/input.json';
 const targets=removal.map(c=>({configId:c.id,nasVersion:c.nasVersion,spu:c.spu,skuId:c.skuId}));
 const rows=targets.filter(t=>wanted.has(t.configId)).map(t=>{
  const c=store.get(t.configId).document,display=c.parts.find(cable);
  return {...t,side:display?'parts':'actualParts',slot:display?.slot??'配件6',expectedGoodsId:'89676',expectedQty:1};
 });
 assert.equal(rows.filter(t=>t.side==='actualParts').length,3);
 for(const type of ['removePart','updateBoundErp']){
  const remove=type==='removePart';
  writeFileSync(path,JSON.stringify({shopId:'intel',targets:remove?rows:targets,action:{type}}));
  const {planId,summary}=await run(['changes','preview','--input',path]);
  assert.equal(summary.configs.length,remove?14:44);
  const args=['changes','apply','--plan-id',planId,'--operation-id',id()];
  await run(args,true);
  const result=await run(args);
  assert.deepEqual(await run(args),result);
  if(remove){
   assert.equal(result.removalReadback.length,14);
   for(const [key,row] of store){
    const prior=copy(before.get(key)),target=rows.find(t=>t.configId===key);
    if(target){
     const parts=prior.document[target.side],index=parts.findIndex(p=>p.slot===target.slot&&cable(p));
     assert(index>=0);parts.splice(index,1);
     targets.find(t=>t.configId===key).nasVersion=prior.version=String(+prior.version+1);
    }
    assert.deepEqual(row,prior);
   }
   for(const [goodsId,n] of [['89675',18],['89676',26]]){
    assert.equal(removal.filter(c=>store.get(c.id).document.actualParts.filter(p=>p.goodsId===goodsId&&p.qty===1).length===1).length,n);
    assert(!removal.some(c=>store.get(c.id).document.parts.some(p=>p.goodsId===goodsId)));
   }
  }else{
   const audit=await call({action:'audit'}),resultRows=result.erpResult.configs;
   assert.equal(resultRows.length,44);
   assert.equal(resultRows.filter(r=>r.action==='unbound'&&!r.verified).length,1);
   assert.equal(resultRows.filter(r=>r.action==='already'&&r.verified).length,1);
   assert.equal(resultRows.filter(r=>r.action==='update'&&r.verified).length,42);
   assert.equal(audit.writes.length,42);assert(audit.writes.every(([op])=>op==='save_bom'));
   assert.equal(writes,1);
   console.error('隔离 44 套，实际去重 3、展示删除 11、黑 18 白 26，模拟 ERP 原套餐更新 42、一致 1、未绑 1，回执丢失无重复写');
  }
 }
}
try{
 if(removal)await removeAndMatch();
 else{
 for(const type of ['appendActual','rematchActual']){await cycle(type,true);await cycle(type,false);}
 assert.equal(writes,1);
 const audit=await call({action:'audit'});
 assert.equal(audit.writes.length,count);assert(audit.writes.every(([op])=>op==='save_bom'));
 for(const [key,row] of store){
  if(!wanted.has(key)){assert.deepEqual(row,before.get(key));continue;}
  const doc=copy(row.document),part=doc.actualParts.pop();
  assert.equal(part.goodsId,source.goodsId);assert.equal(part.qty,1);assert.deepEqual(doc,before.get(key).document);
  const binding=audit.platform.find(p=>p.sku===doc.skuId&&p.spu===doc.spu);
  assert.equal(binding.goodsId,String(900000000+[...wanted].indexOf(key)));
  assert.equal(audit.bom[binding.goodsId][source.goodsId],1);
 }
 console.error('隔离验收通过',source.goodsId,count,'套仅补实际件，非目标及两店对照不变，双端回执丢失重试无重写');
 }
}finally{worker.stdin.end();process.stdin.destroy();}
