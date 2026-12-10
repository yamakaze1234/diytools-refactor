import test from 'node:test';
import assert from 'node:assert/strict';
import {batchSalesHold,createPendingImageSync,salesSheetPending,salesSyncComplete} from '../public/workbench/pending-image-bar.js';

function fixture(count=2,{
 shop='intel',deployment='local-fixture',scope='host-a',memory=new Map(),
}={}){
 const storage={getItem:key=>memory.get(key),setItem:(key,value)=>memory.set(key,value),removeItem:key=>memory.delete(key)};
 const rows=Array.from({length:count},(_,i)=>({
  productId:'link-'+i,settingsVersion:'1',sourceDigest:'ab'.repeat(16),frozenAt:new Date().toISOString(),
  operationId:'first-'+i,frozenMeta:{batch_label:'验收换件'},members:[{id:'config-'+i,shortName:'配置1',version:'2',price:7099}],
 }));
 const source={freezes:rows,plan:null,writeError:null,publishError:null,conflict:null,calls:[],sheet:[],lookups:[]};
 const api={
  refresh:async()=>({freezes:source.freezes,plan:source.plan}),
  verify:async ids=>{source.lookups.push(ids);return new Set(ids);},
  async salesPublish(body){
   source.calls.push(structuredClone(body));
   if(source.publishError)throw source.publishError;
   const results=body.products.map(({product_id})=>{
    const row=source.freezes.find(x=>x.productId===product_id);
    if(source.conflict===product_id){
     source.conflict=null;row.members=[{...row.members[0],price:7199,version:'3'}];
     return {product_id,status:'version_conflict',details:{changedMembers:[{...row.members[0],currentPrice:7199}]}};
    }
    source.freezes=source.freezes.filter(x=>x!==row);
    return {product_id,status:'published'};
   });
   return {shop_id:shop,operation_id:body.operation_id,results};
  },
  publishSheet:async receipt=>{source.sheet.push(receipt);if(source.writeError)throw source.writeError;},
 };
 const connect=(next={})=>{
  const controller=createPendingImageSync(api,{shop,deployment,scope,storage,...next});
  controller.update(source.freezes,source.plan);return controller;
 };
 return {source,connect};
}

test('待同步刷新保留勾选与原操作号，只提示该链接实际复核摘要变化',async()=>{
 const {source,connect}=fixture();
 const digest=c=>'link-v1:'+c.repeat(64);
 source.freezes=source.freezes.map((row,i)=>({...row,linkSourceDigest:digest(i?'b':'a')}));
 const controller=connect();
 controller.select(['link-0','link-1'],true);
 source.freezes=source.freezes.map((row,i)=>({...row,settingsVersion:'2',sourceDigest:'cd'.repeat(16),linkSourceDigest:digest(i?'b':'c')}));
 controller.update(source.freezes,source.plan);
 assert.deepEqual(controller.rows().map(row=>[row.productId,row.checked,!!row.issue]),[
  ['link-0',true,true],['link-1',true,false],
 ]);
 source.publishError=Object.assign(Error('连接超时，请核对原回执'),{code:'REQUEST_TIMEOUT',status:504});
 await controller.sync();
 const original=source.calls[0];
 assert.deepEqual(original.products.map(row=>[row.settingsVersion,row.sourceDigest]),[[null,digest('a')],[null,digest('b')]]);
 controller.update(source.freezes,source.plan);
 assert.equal(controller.state.attempt.body.operation_id,original.operation_id);
 source.publishError=null;
 await controller.sync();
 assert.deepEqual(source.calls[1],original);
});

test('Excel 占用后回执跨刷新保留，单店绑定补写且不会再次发布',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0','link-1'],true);
 source.writeError=Error('Excel 正在占用');await controller.sync();
 assert.match(controller.state.message,new RegExp(salesSheetPending));
 assert.deepEqual(controller.state.receipt.productIds,['link-0','link-1']);
 assert.equal(controller.state.complete,false);
 const blocked=structuredClone(controller.state);
 controller.dismiss();
 assert.deepEqual(controller.state,blocked);
 assert.equal(connect({scope:'host-b'}).state.receipt,null);
 assert.equal(connect({shop:'gigabyte'}).state.receipt,null);
 assert.equal(connect({deployment:'other-db'}).state.receipt,null);
 const recreated=connect();
 source.writeError=Object.assign(Error('请先绑定轻量维护表路径'),{code:'LITE_PATH_REQUIRED'});
 await recreated.sync();assert.equal(recreated.state.needsBinding,true);
 source.writeError=null;await recreated.sync();
 assert.equal(source.calls.length,1);assert.equal(source.sheet.length,3);
 assert.equal(recreated.state.message,salesSyncComplete);assert.equal(connect().state.receipt,null);
});

test('完成后关闭清空展示状态，新任务到达后正常回到待同步',async()=>{
 const {source,connect}=fixture(1),[next]=source.freezes;
 const controller=connect();controller.select(['link-0'],true);await controller.sync();
 const {state}=controller;
 assert.equal(state.complete,true);
 assert.deepEqual([...state.done.keys()],['link-0']);
 assert.equal(state.message,salesSyncComplete);
 assert.equal(state.tone,'success');

 state.busy=true;
 const busy=structuredClone(state);
 controller.dismiss();
 assert.deepEqual(state,busy);
 state.busy=false;

 controller.dismiss();
 assert.equal(state.complete,false);
 assert.equal(state.done.size,0);
 assert.equal(state.message,'');
 assert.equal(state.tone,'');
 assert.deepEqual(controller.rows(),[]);

 controller.update([{...next,productId:'next-link'}]);
 assert.deepEqual([...state.pending.keys()],['next-link']);
 assert.equal(state.complete,false);
 assert.equal(controller.rows()[0].selectable,true);
});

test('有待同步链接时保留状态，仅剩已同步记录时可以关闭',async()=>{
 const {connect}=fixture();
 const controller=connect();controller.select(['link-0'],true);await controller.sync();
 const {state}=controller;
 assert.deepEqual([...state.pending.keys()],['link-1']);
 assert.deepEqual([...state.done.keys()],['link-0']);
 const pending=structuredClone(state);
 controller.dismiss();
 assert.deepEqual(state,pending);

 // 其他窗口发布最后一条链接后，刷新只剩本轮已同步记录。
 controller.update([]);
 assert.equal(state.complete,false);
 controller.dismiss();
 assert.equal(state.done.size,0);
 assert.equal(state.message,'');
 assert.equal(state.tone,'');
});

test('目录已无待同步链接时，关闭仍保留待核对的原操作号',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0'],true);await controller.sync();
 source.publishError=Error('连接中断，回执未知');
 controller.select(['link-1'],true);await controller.sync();
 controller.update([]);
 const {state}=controller;
 assert.equal(state.pending.size,0);
 assert.deepEqual([...state.done.keys()],['link-0']);
 assert.deepEqual(state.attempt.body,source.calls[1]);
 const unconfirmed=structuredClone(state);
 controller.dismiss();
 assert.deepEqual(state,unconfirmed);
 assert.deepEqual(connect().state.attempt,JSON.parse(JSON.stringify(unconfirmed.attempt)));
});

test('整链 7099→7199 版本冲突取消勾选，同批另一条已发布；复核后使用最新版本',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0','link-1'],true);source.conflict='link-0';
 await controller.sync();
 assert.equal(controller.state.complete,false);
 assert.deepEqual([...controller.state.pending.keys()],['link-0']);
 assert.equal(controller.state.checked.size,0);
 assert.match(controller.rows().find(row=>row.productId==='link-0').issue.text,/配置1 价格 7099 → 7199/);
 assert.deepEqual(source.sheet[0].productIds,['link-1']);
 controller.select(['link-0'],true);await controller.sync();
 assert.deepEqual(source.calls[1].products[0].members,[{id:'config-0',expected_version:'3'}]);
 assert.equal(controller.state.message,salesSyncComplete);
});

test('0 条发布成功不写文件；锁定项仅可按原操作号确认后勾选',async()=>{
 const {source,connect}=fixture(1);
 source.plan={holdSales:{productBatches:{'link-0':['first-0','second']}},batches:[]};
 const controller=connect();
 controller.select(['link-0'],true);
 assert.equal(controller.state.checked.size,0);
 assert.equal(controller.rows()[0].locked.pendingOperationIds[0],'second');
 await controller.unlock();assert.deepEqual(source.lookups,[['second']]);
 controller.select(['link-0'],true);source.conflict='link-0';await controller.sync();
 assert.equal(source.sheet.length,0);
 assert.equal(controller.rows()[0].selectable,true);
});

test('统一元数据按链接聚合涉及配置 ID 和简称',()=>{
 const hold=batchSalesHold([
  {id:'one',after:{productId:'p',shortName:'配置1',name:'长标题'}},
  {id:'two',document:{productId:'p',name:'配置2'}},
  {id:'three',productId:'q',name:'配置1'},
 ],{source:'source_follow',batchId:'confirmed',batchLabel:'输出源同步跟随',summary:'展示名/加购更新'});
 assert.deepEqual(hold,{batchId:'confirmed',source:'source_follow',batchLabel:'输出源同步跟随',summary:'展示名/加购更新',products:[
  {productId:'p',configIds:['one','two'],configShortNames:['配置1','配置2']},
  {productId:'q',configIds:['three'],configShortNames:['配置1']},
 ]});
});
