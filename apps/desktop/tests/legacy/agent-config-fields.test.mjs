import test from 'node:test';
import assert from 'node:assert/strict';
import {buildAgentPlan,validateAgentPlan} from '../../public/workbench/agent-changes.js';
import {createAgentWorkflow} from '../../public/workbench/agent-workflow.js';
const fixture=()=>({revision:1,configs:[{id:'c',shopId:'intel',spu:'123',shortName:'配置1',price:100,skuId:'',parts:[],actualParts:null,shortNameAuto:true,posterSubtitle:'保留',custom:{a:1}}]});
const request=()=>({shopId:'intel',action:{type:'configFields'},targets:[{configId:'c',expected:{spu:'123',shortName:'配置1',price:100,skuId:''},changes:{price:99.99,skuId:'90071992547409931234'}}]});
test('价格和长SKU精确更新，保留所有其他字段，输入不变且JSON回传可验证',()=>{
 const s=fixture(),before=structuredClone(s),r=request(),p=buildAgentPlan(s,r);
 assert.deepEqual(p.changes[0].after,{...s.configs[0],...r.targets[0].changes});assert.deepEqual(s,before);
 assert.equal(validateAgentPlan(s,JSON.parse(JSON.stringify(p))),true);
});
test('单独改价格、补SKU、零价格、无变化支持',()=>{
 for(const changes of [{price:0},{skuId:'00123'},{price:100}]){
  const r=request();r.targets[0].changes=changes;const p=buildAgentPlan(fixture(),r);
  assert.equal(p.changes.length,changes.price===100?0:1);
 }
});
test('拒绝非法金额、数值SKU、清空SKU、未知字段及缺少原值',()=>{
 for(const changes of [{price:-1},{price:1.001},{price:NaN},{price:Infinity},{price:'10'},{skuId:123},{skuId:''},{skuId:' 123'},{skuId:'abc'},{name:'x'},{}]){
  const r=request();r.targets[0].changes=changes;assert.throws(()=>buildAgentPlan(fixture(),r));
 }
 const r=request();delete r.targets[0].expected.price;assert.throws(()=>buildAgentPlan(fixture(),r));
});
test('拒绝原值/身份冲突、跨店、删除、部分加载、重复目标、超量和篡改计划',()=>{
 for(const patch of [{price:101},{skuId:'1'},{spu:'456'},{shortName:'改名'},{shopId:'other'},{deletedAt:'x'},{__workbenchSummary:true}]){
  const s=fixture();Object.assign(s.configs[0],patch);assert.throws(()=>buildAgentPlan(s,request()));
 }
 const r=request();r.targets.push(structuredClone(r.targets[0]));assert.throws(()=>buildAgentPlan(fixture(),r));
 r.targets=Array(65).fill(r.targets[0]);assert.throws(()=>buildAgentPlan(fixture(),r));
 const s=fixture(),p=buildAgentPlan(s,request());p.changes[0].after.custom.a=2;assert.throws(()=>validateAgentPlan(s,p));
 const p2=buildAgentPlan(s,request());s.revision++;assert.throws(()=>validateAgentPlan(s,p2));
});
test('拒绝同店SPU重复SKU，允许其他SPU或店铺相同SKU',()=>{
 for(const [spu,shopId,allowed] of [['123','intel',false],['456','intel',true],['123','other',true]]){
  const s=fixture();s.configs.push({...s.configs[0],id:'other',spu,shopId,skuId:'90071992547409931234'});
  if(allowed)assert.doesNotThrow(()=>buildAgentPlan(s,request()));else assert.throws(()=>buildAgentPlan(s,request()));
 }
});
const rateRequest=(rate,expected=null)=>{
 const r=request(),target=r.targets[0];
 target.changes={overviewFeeRate:rate};target.expected.overviewFeeRate=expected;
 return r;
};
test('批量设置运营费率按显式原值守卫，允许零值、四位小数及与价格 SKU 一并提交',()=>{
 for(const rate of [0,2,4,30,2.1234]){
  const s=fixture(),plan=buildAgentPlan(s,rateRequest(rate));
  assert.equal(plan.changes[0].after.overviewFeeRate,rate);
  assert.equal(Object.hasOwn(s.configs[0],'overviewFeeRate'),false);
 }
 const s=fixture();s.configs[0].overviewFeeRate=2;
 const r=request();r.targets[0].expected.overviewFeeRate=2;r.targets[0].changes.overviewFeeRate=4;
 const after=buildAgentPlan(s,r).changes[0].after;
 assert.deepEqual([after.price,after.skuId,after.overviewFeeRate],[99.99,'90071992547409931234',4]);
 assert.equal(buildAgentPlan(s,rateRequest(2,2)).changes.length,0);
});
test('运营费率拒绝错误类型、超出范围或精度的值、缺失原值以及过期原值',()=>{
 for(const rate of [-0.1,30.0001,1.12345,'4',null,NaN,Infinity]){
  assert.throws(()=>buildAgentPlan(fixture(),rateRequest(rate)),/运营费率须为 0–30 的数值，最多四位小数/);
 }
 const r=rateRequest(4);delete r.targets[0].expected.overviewFeeRate;
 assert.throws(()=>buildAgentPlan(fixture(),r),/缺少待修改字段原值/);
 assert.throws(()=>buildAgentPlan(fixture(),rateRequest(2,4)),/overviewFeeRate 原值已变化/);
 const s=fixture();s.configs[0].overviewFeeRate=2;
 for(const stale of [null,'2',4])assert.throws(()=>buildAgentPlan(s,rateRequest(4,stale)),/overviewFeeRate 原值已变化/);
});
test('运营费率保存回执核对请求字段，遗漏或不一致时保留待确认状态',async()=>{
 const s=fixture(),plan=buildAgentPlan(s,rateRequest(2.1234));
 const apply=rate=>createAgentWorkflow({lock:()=>()=>{},load:async()=>{},blocked:()=>false,state:()=>s,savedState:()=>s,apply:async()=>{
  const after={...plan.changes[0].after};
  if(rate===undefined)delete after.overviewFeeRate;else after.overviewFeeRate=rate;
  return {revision:2,configs:[after]};
 }})({method:'changes.apply',params:{plan,operationId:'rate-save'}});
 assert.equal((await apply(2.1234)).receipt.configs[0].overviewFeeRate,2.1234);
 for(const rate of [undefined,'2.1234',4])await assert.rejects(apply(rate),{code:'SAVE_UNCONFIRMED',message:/配置字段保存回执与计划不一致/});
});
