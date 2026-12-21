// ERP 快照和附加规则离线测试，不调用真实登录或写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultErpExtrasForShop,normalizeErpDefaultExtras} from '../../public/workbench/erp-default-extras.js';
import {erpMatchingRequest,matchingSnapshot,matchingSnapshots} from '../../public/workbench/erp-matching-model.js';
import {matchingExecutionScope,supportsDirectUpdate} from '../../public/workbench/erp-matching-ui.js';
const config={id:'c',shopId:'intel',name:'配置1',shortName:'简称',spu:'001',skuId:'002',actualParts:[{goodsId:'1',qty:2,name:'CPU'},{specialComponent:true,slot:'显卡',qty:1},{goodsId:'2',qty:1,name:'【写配置用/不会出货】占位'}]};

test('只有已连接且明确支持直接更新的组件才能接收直接匹配',()=>{
 const ready={connected:true,supportsDirectUpdate:true,supportsShopMatching:true};
 assert.equal(supportsDirectUpdate(ready),true);
 for(const key of Object.keys(ready)){
  assert.equal(supportsDirectUpdate({...ready,[key]:undefined}),false);
  assert.equal(supportsDirectUpdate({...ready,[key]:'true'}),false);
 }
});
test('仅修复订单时严格限定已一致的 SKU，拒绝异常和旧组件',()=>{
 const ids=['a','b','c'],job={matchingProtocol:2,supportsShopMatching:true,phase:'preview',total:3,previewDigest:'d',hasConflicts:true,conflictIds:['c'],
  actionCounts:{already:1,create:1,conflict:1},alreadyIds:['a']};
 assert.deepEqual(matchingExecutionScope(job,ids,true),['a']);
 for(const alreadyIds of [undefined,['c'],['x'],['a','a']])assert.equal(matchingExecutionScope({...job,alreadyIds},ids,true),null);
});

test('只在新组件的混合预览中保留异常行，旧组件和全异常批次继续显示本地校验',()=>{
 const bad={config:{...config,id:'bad',skuId:''},settings:{}},ok={config,settings:{}};
 const mixed=matchingSnapshots([bad,ok],{allowIssues:true});
 assert.deepEqual(mixed.map(row=>row.configId),['bad','c']);
 assert.match(mixed[0].validationIssue,/缺少 SKU/);
 assert.equal(Object.hasOwn(mixed[0],'actualParts'),false);
 assert.deepEqual(mixed[1],matchingSnapshot(config,{}));
 assert.throws(()=>matchingSnapshots([bad,ok]),{code:'MATCHING_VALIDATION'});
 assert.throws(()=>matchingSnapshots([bad],{allowIssues:true}),{code:'MATCHING_VALIDATION'});
});

test('跨页混合预览使用全批异常编号，不能自动提交或接受缺失、重复、越界的异常名单',()=>{
 const ids=Array.from({length:72},(_,i)=>String(i));
 const job={matchingProtocol:2,supportsShopMatching:true,phase:'preview',previewDigest:'frozen',total:72,hasConflicts:true,conflictIds:['1','71'],
  actionCounts:{update:4,create:1,reuse:1,already:64,conflict:2},items:[{configId:'1',action:'conflict'}]};
 assert.deepEqual(matchingExecutionScope(job,ids),ids.filter(id=>!job.conflictIds.includes(id)));
 for(const patch of [{conflictIds:undefined},{conflictIds:['1']},{conflictIds:['1','1']},{conflictIds:['1','foreign']},
  {hasConflicts:false},{phase:'previewing'},{total:71},{actionCounts:{conflict:2,already:70}}]){
  assert.equal(matchingExecutionScope({...job,...patch},ids),null);
 }
});

test('原生和浏览器 ERP 请求均按发起顺序串行，失败不会阻塞队列',async t=>{
 const previousWindow=globalThis.window,previousFetch=globalThis.fetch;
 t.after(()=>{
  if(previousWindow===undefined)delete globalThis.window;
  else globalThis.window=previousWindow;
  globalThis.fetch=previousFetch;
 });
 for(const transport of ['native','fetch']){
  const started=[],first=Promise.withResolvers();
  async function send({action}){
   started.push(action);
   if(action==='first')return first.promise;
   return action;
  }
  globalThis.window=transport==='native'?{workbenchErpRequest:send}:{};
  globalThis.fetch=async(_url,{body})=>{
   const result=await send(JSON.parse(body));
   return {ok:true,json:async()=>({result})};
  };
  // 将首个请求挂起，等到同轮其他请求都已排队后再释放。
  const results=Promise.allSettled(['first','second','third'].map(action=>erpMatchingRequest({action})));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(started,['first'],transport);
  first.reject(Error('模拟瞬态错误'));
  const [failure,second,third]=await results;
  assert.match(failure.reason.message,/模拟瞬态错误/);
  assert.deepEqual([second.value,third.value],['second','third']);
  assert.deepEqual(started,['first','second','third']);
 }
});
test('三店首次预览使用各自固定明细，显式保存空表优先，恢复表单互不共享',()=>{
 const expected={intel:['29369','131060','7031','56020','50681'],gigabyte:['29369','131060','7031','56020','186552','46383'],jonsbo:['29369','131060','7031']};
 for(const [shopId,ids] of Object.entries(expected)){
  const defaults=defaultErpExtrasForShop(shopId);
  assert.deepEqual(defaults.map(row=>row.goodsId),ids);
  assert.ok(defaults.every(row=>row.qty===1&&row.name));
  assert.deepEqual(matchingSnapshot({...config,shopId},{}).extras,defaults);
  assert.deepEqual(matchingSnapshot({...config,shopId},{erpDefaultExtras:[]}).extras,[]);
  defaults[0].qty=9;assert.equal(defaultErpExtrasForShop(shopId)[0].qty,1);
 }
});
test('每店固定附加按精确 GoodID 合并正整数数量，不修改输入',()=>{
 const extras=[{goodsId:'12',qty:2,name:'电源线'},{goodsId:12,qty:3,name:'电源线'}],before=structuredClone(extras);
 assert.deepEqual(normalizeErpDefaultExtras(extras),[{goodsId:'12',qty:5,name:'电源线'}]);assert.deepEqual(extras,before);
 for(const value of [null,{},[{goodsId:1.5,qty:1,name:'x'}],[{goodsId:'1',qty:0,name:'x'}],[{goodsId:'1',qty:1,name:'\0'}]])assert.throws(()=>normalizeErpDefaultExtras(value));
});
test('冻结已保存实际配件、店铺与 SPU/SKU，特殊件只留排除标记',()=>{
 const snapshot=matchingSnapshot(config,{erpDefaultExtras:[{goodsId:'9',qty:1,name:'固定附加'}]},{version:'7'});
 assert.equal(snapshot.shopId,'76');assert.equal(snapshot.spu,'001');assert.equal(snapshot.sku,'002');assert.equal(snapshot.savedVersion,'7');assert.equal(snapshot.actualParts[1].special,true);
 assert.equal(snapshot.actualParts[0].qty,2);assert.deepEqual(snapshot.extras,[{goodsId:'9',qty:1,name:'固定附加'}]);
 for(const changes of [{skuId:''},{actualParts:[{specialComponent:true}]},{actualParts:[{goodsId:'1',qty:0,name:'CPU'}]}])assert.throws(()=>matchingSnapshot({...config,...changes},{}));
 assert.throws(()=>matchingSnapshot(config,{erpShopId:'99'}));
});

test('快照移除实际配件空槽位，兼容只有 parts 的旧配置',()=>{
 const blanks=['配件1','配件3','配件4','风扇'].map(slot=>({slot,name:'',goodsId:'',qty:1}));
 blanks[2].name='  ';blanks[3].goodsId='\t';
 const before=[...config.actualParts,...blanks],expected=matchingSnapshot(config,{}).actualParts;
 const {actualParts,...legacy}=config;
 assert.deepEqual(matchingSnapshot({...config,actualParts:before},{}).actualParts,expected);
 assert.deepEqual(matchingSnapshot({...legacy,parts:before},{}).actualParts,expected);
 assert.equal(before.length,actualParts.length+4);
 assert.throws(()=>matchingSnapshot({...config,actualParts:[...blanks,actualParts[1],actualParts[2]]},{}),/没有实际出货配件/);
});

test('无效出货配件精确显示槽位、名称、字段和值',()=>{
 const base={...config,product:'合成链接'};
 const part={slot:'显卡',name:'合成显卡',goodsId:'12',qty:1};
 const cases=[
  [{goodsId:''},/缺少有效 GoodID（当前为空；如不出货请设为特殊配件）/],
  [{goodsId:'ABC'},/GoodID「ABC」无效（须为 1–20 位正整数）/],
  [{goodsId:'0'},/GoodID「0」无效/],
  [{goodsId:'123456789012345678901'},/GoodID「123456789012345678901」无效/],
  ...[0,-1,1.5,NaN].map(qty=>[{qty},new RegExp(`数量「${String(qty).replace('.','\\.')}」无效（须为正整数）`)]),
  [{goodsId:'BAD',qty:0},/GoodID「BAD」无效.*数量「0」无效/],
 ];
 for(const [fields,reason] of cases)assert.throws(()=>matchingSnapshot({...base,actualParts:[{...part,...fields}]},{}),error=>{
  assert.equal(error.code,'MATCHING_VALIDATION');
  assert.match(error.message,/合成链接 \/ 配置1 \/ 简称 \/ SPU 001 \/ SKU 002.*槽位「显卡」 配件「合成显卡」/);
  assert.match(error.message,reason);
  return true;
 });
});

test('汇总所有不合规配置、配件和编号，保留已保存配置身份',()=>{
 const first={...config,product:'链接 A',spu:'bad-spu',skuId:'',actualParts:[
  {slot:'显卡',name:'旧显卡',goodsId:'',qty:1},{slot:'配件2',name:'线材',goodsId:'100',qty:0},
 ]};
 const second={...config,id:'c2',product:'链接 B',name:'配置2',shortName:'配置2',spu:'',skuId:'sku!',actualParts:[
  {slot:'风扇',name:'机箱风扇',goodsId:'NaN',qty:-1},
 ]};
 const entries=[{config:first,settings:{}},{config,settings:{}},{config:second,settings:{erpShopId:'99'}}];
 assert.throws(()=>matchingSnapshots(entries),error=>{
  assert.equal(error.code,'MATCHING_VALIDATION');
  assert.match(error.message,/2 套配置、共 8 处.*链接 A \/ 配置1.*SPU「bad-spu」无效/);
  const [a,b]=error.issues;
  assert.deepEqual(error.issues.map(issue=>[issue.configId,issue.name,issue.shortName]),[['c','配置1','简称'],['c2','配置2','']]);
  assert.match(a.problems[1].message,/缺少 SKU（当前为空）/);
  assert.deepEqual(a.problems.slice(2).map(part=>[part.slot,part.partName]),[['显卡','旧显卡'],['配件2','线材']]);
  assert.match(b.problems[0].message,/ERP 店铺 ID「99」无效/);
  assert.match(b.problems[1].message,/缺少 SPU（当前为空）/);
  assert.match(b.problems[2].message,/SKU「sku!」无效/);
  assert.match(b.problems[3].message,/GoodID「NaN」无效.*数量「-1」无效/);
  return true;
 });
 assert.throws(()=>matchingSnapshot(first,{}),/槽位「显卡」.*槽位「配件2」/);
});

test('同店预览保留绑定和更新动作，旧组件回执无法提交',()=>{
 const job={matchingProtocol:2,supportsShopMatching:true,phase:'preview',previewDigest:'d',total:2,hasConflicts:false,
  actionCounts:{updateBind:1,update:1},supportsUpdateOnly:true};
 assert.deepEqual(matchingExecutionScope(job,['a','b']),['a','b']);
 for(const patch of [{matchingProtocol:undefined},{supportsShopMatching:undefined}]){
  assert.equal(matchingExecutionScope({...job,...patch},['a','b']),null);
 }
 const snap=matchingSnapshot({...config,shopId:'gigabyte'},{erpDefaultExtras:[{goodsId:'50681',qty:1,name:'自选附加'}]});
 assert.deepEqual(snap.extras.map(r=>r.goodsId),['50681']);
});

import {matchingAdvice,rowAdvice,renderMatchRow} from '../../public/workbench/erp-matching-view.js';

// 原因分类只产出固定提示，不能把异常里的敏感原文带入建议。
test('匹配指引区分连接、权限、过期快照和未确认订单',()=>{
 for(const [message,code,pattern] of [
  ['','SESSION_EXPIRED',/原账号/],['','AUTH_FAILED',/连接 ERP/],['','PERMISSION_DENIED',/权限/],
  ['','NETWORK_ERROR',/网络/],['','PACKAGE_UNAVAILABLE',/组件/],['','ERP_OPERATION_BUSY',/等待/],
  ['连接超时或中断','',/网络/],['','PREVIEW_EXPIRED',/旧快照/],['组件版本过旧','',/配套组件/],
  ['订单修复回执未确认','',/逐单/],['原批配置版本、身份或明细变化','',/保存/],
  ['同店套餐存在其他已知绑定或绑定冲突','',/所有关联/],['','REVIEW_REQUIRED',/原任务/]
 ]){
  const tip=matchingAdvice(message+' secret-test',code);
  assert.match(tip,pattern);assert.doesNotMatch(tip,/secret-test/);
 }
 assert.equal(matchingAdvice('总数、权限或分页状态无法核实。'),'');
});

test('核验结果取代首次故障建议，结束后不再提示重试',()=>{
 const row={state:'needs_review',firstFailure:'连接超时或中断'};
 assert.match(rowAdvice(row),/网络/);
 for(const [reviewResult,expected] of [['远端已改绑到套餐 #2',/逐项/],['核验异常：登录失效',/连接 ERP/],['核验异常：未知',/勿重写/]]){
  const tip=rowAdvice({...row,reviewResult});
  assert.match(tip,expected);assert.doesNotMatch(tip,/网络/);
 }
 for(const state of ['verified','manual_closed'])assert.equal(rowAdvice({...row,state}),'');
 assert.match(rowAdvice({state:'not_run',blockCode:'BINDING_CONFLICT',reason:'冲突'}),/所有关联/);
 assert.doesNotMatch(rowAdvice({state:'failed',code:'TIMEOUT'}),/网络/);
 assert.match(rowAdvice({state:'failed',reason:'未知'}),/保留回执/);
 assert.match(rowAdvice({state:'needs_review'}),/原账号只读核验/);
});

test('同页未绑定跳过提示只展开一次，换页重新展示',()=>{
 const seen=new Set(),row={state:'skipped',action:'unbound',configId:'a'};
 const render=set=>renderMatchRow(row,()=>'',true,set);
 assert.match(render(seen),/本次不新建/);
 assert.match(render(seen),/查看同类处理建议/);
 assert.doesNotMatch(render(new Set()),/查看同类处理建议/);
});
