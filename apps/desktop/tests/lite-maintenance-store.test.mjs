import test from 'node:test';
import assert from 'node:assert/strict';
import {saveLiteChanges} from '../public/workbench/lite-maintenance-store.js';
import {installWorkbenchBridge} from '../src/legacy/local-bridge.ts';
import {batchSalesHold} from '../public/workbench/pending-image-bar.js';
import {buildLiteWorkbookModel} from '../public/workbench/lite-maintenance-workbook.js';

test('本机和 NAS 工作区都只将六种轻量表操作转发给当前桌面宿主',async()=>{
 for(const nasMain of [true,false]){
  const target={location:new URL('http://localhost/workbench/'),fetch:async()=>new Response('')},calls=[];
  await installWorkbenchBridge(target,{nasMain,invoke:(cmd,args)=>{calls.push([cmd,args]);return Promise.resolve({});}});
  const actions=['status','read','verify','publish','open','pick_file'];
  for(const action of actions)await target.workbenchLiteMaintenance('lite_maintenance_'+action,{shop:'intel'});
  assert.deepEqual(calls.map(([cmd])=>cmd),actions.map(action=>'lite_maintenance_'+action));
  await assert.rejects(target.workbenchLiteMaintenance('workbench_request',{}),/未知/);
  assert.equal(calls.length,actions.length);
 }
});

test('三店维护表保留商品草稿，销售清单跳过草稿，两者均排除模板',async()=>{
 for(const shop of ['intel','gigabyte','jonsbo']){
  const common={shopId:shop,spu:'00010',skuId:'000101',price:30,parts:[],actualParts:[],addons:[],nasVersion:'5'};
  const regular={...common,id:'normal',name:'普通生成配置',productId:'p',product:'测试名称含主机模板',productDraft:true};
  const legacy={...common,id:'legacy',productId:'t1',productCategory:'主机模板'};
  const marked={...common,id:'flag',productId:'t2',isTemplate:true};
  const configs=[legacy,regular,marked];
  // 同时放入已转正的配置，验证销售清单只收正式链接。
  const published={...regular,id:'published',productId:'live',productDraft:false};
  const hold=batchSalesHold([...configs,published],{source:'source_follow',batchLabel:'输出源变化'});
  assert.deepEqual(hold.products.map(row=>row.configIds),[['published']]);
  const model=buildLiteWorkbookModel({plan:true,shopId:shop,configs});
  const flat=JSON.stringify(model);
  assert.match(flat,/普通生成配置/);assert.doesNotMatch(flat,/"(?:legacy|flag)"/);
  const documents=new Map(configs.map(c=>[c.id,c]));
  const sent=[],result=await saveLiteChanges(shop,configs.map(c=>({id:c.id,version:'5',fields:{price:31}})),
   {mode:'nas',shopId:shop,documents},{
    hasDrafts:()=>false,
    nas:{maintenanceDetail:id=>({version:'5',document:documents.get(id),dependencies:{}})},
    submitNas:async plan=>{
     const changes=plan.batches[0].body.changes;
     sent.push(...changes.map(row=>row.id));
     return changes.map(row=>({configuration_id:row.id,version:'6'}));
    },
   });
  assert.deepEqual(sent,['normal']);
  assert.deepEqual(result.conflicts.map(row=>row.id),['legacy','flag']);
  assert.ok(result.conflicts.every(row=>row.reason.includes('主机模板')));
 }
});

test('NAS 调价只编辑原始文档三个字段，版本冲突后单独提交仍有效的配置',async()=>{
 const shopId='intel',drafts=['a','b','c'].map(id=>({id,shopId,productId:'link',nasVersion:'8',
  price:30,actualParts:[],parts:[{goodsId:'poster-only'}],skuId:'00012',poster:{legacy:1}}));
 const snapshot={mode:'nas',shopId,documents:new Map(drafts.map(row=>[row.id,row]))};
 const detail=id=>{const {nasVersion,...document}=snapshot.documents.get(id);return {version:nasVersion,document,dependencies:{sources:{},costs:{}}};};
 const saved=[];
 const api={nas:{maintenanceDetail:detail},hasDrafts:()=>false,submitNas:async plan=>{
  const batch=plan.batches[0].body.changes;
  // 模拟预览后另一工作站抢先保存，服务端整批回滚。
  if(batch.some(row=>row.id==='b'))throw Object.assign(Error('version'),{code:'VERSION_CONFLICT'});
  for(const row of batch){
   assert.equal(row.expected_version,'8');assert.deepEqual(row.document,{...detail(row.id).document,price:null,installment:12,overviewFeeRate:2.1234});
   saved.push(row.id);
  }
  return batch.map(row=>({configuration_id:row.id,version:'9'}));
 }};
 const patches=drafts.map(({id})=>({id,version:'8',fields:{price:null,installment:12,overviewFeeRate:2.1234}}));
 const result=await saveLiteChanges(shopId,patches,snapshot,api);
 assert.deepEqual(saved,['a','c']);assert.deepEqual(result.conflicts.map(r=>r.id),['b']);
 assert.deepEqual(result.applied,[{id:'a',version:'9'},{id:'c',version:'9'}]);
 await assert.rejects(saveLiteChanges(shopId,[...patches.slice(0,1),{id:'b',fields:{shortName:'9'}}],snapshot,api),/字段/);
 assert.deepEqual(saved,['a','c']);
 let attempts=0;
 await assert.rejects(saveLiteChanges(shopId,patches,snapshot,{...api,submitNas:()=>{
  attempts++;throw Object.assign(Error('回执未知'),{code:'SAVE_STATUS_UNKNOWN'});
 }}),/回执未知/);
 assert.equal(attempts,1);
});

test('NAS 以同一操作号和完整成员锁提交 SPU，冲突、报价保护、SKU 占用及超限都不能拆开写',async()=>{
 const shop='intel',documents=new Map(),plans=[];
 const add=id=>documents.set(id,{id,shopId:shop,productId:'link',spu:'01',skuId:id,nasVersion:'1'});
 add('001');add('002');
 const patches=()=>[...documents.values()].map(c=>({id:c.id,version:'1',fields:{spu:'000123'}}));
 let rejection=null;
 const api={hasDrafts:()=>false,nas:{maintenanceDetail:id=>({version:'1',document:documents.get(id),dependencies:{}})},submitNas:async plan=>{
  const {group,changes}=plan.batches[0].body;plans.push(plan.id);
  assert.deepEqual(group,{product_id:'link',configuration_ids:[...documents.keys()]});
  if(rejection)throw Object.assign(Error('合成冲突'),{code:rejection});
  return changes.map(c=>({configuration_id:c.id,version:'2'}));
 }};
 const save=rows=>saveLiteChanges(shop,rows,{shopId:shop,mode:'nas',documents},api);
 assert.equal((await save(patches())).applied.length,2);
 for(const [code,message] of [['VERSION_CONFLICT',/版本/],['SKU_ALREADY_USED',/其他配置使用此 SKU/],['QUOTATION_REVIEW_REQUIRED',/报价单复核/]]){
  rejection=code;const count=plans.length,result=await save(patches());
  assert.equal(plans.length,count+1);assert.equal(result.applied.length,0);assert.ok(result.conflicts.every(c=>message.test(c.reason)));
 }
 const partial=await save(patches().slice(0,1));assert.match(partial.conflicts[0].reason,/缺少整链/);
 const small=plans.length;
 for(let n=3;n<=101;n++)add(String(n).padStart(3,'0'));
 const large=await save(patches());assert.equal(large.conflicts.length,101);assert.match(large.conflicts[0].reason,/单次服务端请求上限/);assert.equal(plans.length,small);
});
