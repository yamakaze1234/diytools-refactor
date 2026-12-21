import test from 'node:test';
import assert from 'node:assert/strict';
import {batchSalesHold,createPendingImageSync} from '../public/workbench/pending-image-bar.js';

function fixture(count=2,{
 shop='intel',deployment='local-fixture',scope='host-a',memory=new Map(),
}={}){
 const storage={getItem:key=>memory.get(key),setItem:(key,value)=>memory.set(key,value),removeItem:key=>memory.delete(key)};
 const rows=Array.from({length:count},(_,i)=>({
  productId:'link-'+i,settingsVersion:'1',sourceDigest:'ab'.repeat(16),frozenAt:new Date().toISOString(),
  operationId:'first-'+i,taskId:'first-'+i,frozenMeta:{batch_label:'验收换件'},
  members:[{id:'config-'+i,spu:'500'+i,skuId:'600'+i,shortName:'配置1',version:'2',price:7099}],
 }));
 const source={freezes:rows,plan:null,salesBatchVersion:3,writeError:null,publishError:null,conflict:null,
  calls:[],sheet:[],lookups:[],receipts:new Map(),recovery:new Map(),recoveryCalls:[],installed:false,settlements:[]};
 let tail=Promise.resolve();
 const api={
  lock(run){const next=tail.then(run);tail=next.catch(()=>{});return next;},
  confirmCancel:()=>source.confirmCancel??true,
  refresh:async()=>({freezes:source.freezes,plan:source.plan,salesBatchVersion:source.salesBatchVersion}),
  salesReceipt:async id=>{
   const value=source.receipts.get(id);
   if(!value)throw Object.assign(Error('没有原回执'),{status:404});
   return value;
  },
  verify:async ids=>{source.lookups.push(ids);return new Set(ids);},
  async salesRecovery(id,cancel){
   source.recoveryCalls.push({id,cancel});
   if(source.recoveryError)throw source.recoveryError;
   if(cancel&&source.recovery.get(id)==='prepared')source.recovery.set(id,'canceled');
   if(cancel&&source.loseCancelReply)throw Error('撤销回执断线');
   return {operation_id:id,shop_id:shop,outcome:source.recovery.get(id)};
  },
  async salesPublish(body){
   source.calls.push(structuredClone(body));
   if(source.publishError)throw source.publishError;
   if(body.mode==='reserve'){
    source.recovery.set(body.operation_id,'prepared');
    return {shop_id:shop,operation_id:body.operation_id,outcome:'prepared'};
   }
   if(body.mode==='finish'){
    await source.beforeFinish?.();
    if(source.finishError)throw source.finishError;
    assert.equal(source.recovery.get(body.operation_id),'prepared');
   }
   if(source.receipts.has(body.operation_id)){
    if(body.mode==='finish'&&source.loseFinishReply)throw Error('收尾回执断线');
    return source.receipts.get(body.operation_id);
   }
   const results=body.products.map(({product_id})=>{
    const row=source.freezes.find(x=>x.productId===product_id);
    if(source.conflict===product_id){
     return {product_id,status:'failed',code:'LINK_IDENTITY_CHANGED',message:'链接的配置成员、SPU 或 SKU 身份已变化，请核对。'};
    }
    if(body.mode==='finish')source.freezes=source.freezes.filter(x=>x!==row);
    return {product_id,status:body.mode==='finish'?'complete':'staged',digest:'c'.repeat(64),
     members:row.members.map(({id,version})=>({id,version})),addons:[]};
   });
   const receipt={shop_id:shop,operation_id:body.operation_id,results};
   source.receipts.set(body.operation_id,receipt);
   if(body.mode==='finish')source.recovery.set(body.operation_id,'complete');
   if(body.mode==='finish'&&source.loseFinishReply)throw Error('收尾回执断线');
   return receipt;
  },
  publishSheet:async receipt=>{
   source.sheet.push(receipt);
   const error=typeof source.writeError==='function'?source.writeError(receipt):source.writeError;
   if(error)throw error;
   source.installed=true;
   return {products:receipt.productIds};
  },
  settleSheet:async (id,action)=>{
   source.settlements.push({id,action});
   if(action==='inspect')return {installed:source.installed};
   if(action==='release')return;
   assert.ok(action==='commit'?source.recovery.get(id)==='complete':['canceled','rejected'].includes(source.recovery.get(id)));
   source.installed=false;
  },
 };
 const connect=(next={})=>{
  const controller=createPendingImageSync(api,{shop,deployment,scope,storage,viewStorage:storage,...next});
  controller.update(source.freezes,source.plan);return controller;
 };
 return {source,connect,storage,shop,deployment,scope,api};
}

test('普通保存保留勾选、无需重做复核；未知回执按相同请求重放',async()=>{
 const {source,connect}=fixture();
 const digest=c=>'link-v1:'+c.repeat(64);
 source.freezes=source.freezes.map((row,i)=>({...row,linkSourceDigest:digest(i?'b':'a')}));
 const controller=connect();
 controller.select(['link-0','link-1'],true);
 source.freezes=source.freezes.map((row,i)=>({...row,settingsVersion:'2',sourceDigest:'cd'.repeat(16),linkSourceDigest:digest(i?'b':'c')}));
 controller.update(source.freezes,source.plan);
 assert.deepEqual(controller.rows().map(row=>[row.productId,row.checked,!!row.issue]),[
  ['link-0',true,false],['link-1',true,false],
 ]);
 source.publishError=Object.assign(Error('连接超时，请核对原回执'),{code:'REQUEST_TIMEOUT',status:504});
 await controller.sync();
 const original=source.calls[0];
 assert.deepEqual(original.products[0].members,[{id:'config-0',spu:'5000',sku:'6000'}]);
 assert.deepEqual(source.calls[1],original);
 assert.equal(controller.state.checked.size,2);
 source.publishError=null;
 await controller.sync();
 assert.equal(controller.state.done.size,2);
});

test('Excel 占用后待办与本店勾选跨刷新保留，重新核验后完成',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0','link-1'],true);
 source.writeError=Error('Excel 正在占用');await controller.sync();
 assert.match(controller.state.issues.get('link-0').text,/继续保留冻结版本/);
 assert.equal(controller.state.pending.size,2);
 assert.equal(controller.state.complete,false);
 const blocked=structuredClone(controller.state);
 controller.dismiss();
 assert.deepEqual(controller.state,blocked);
 assert.equal(connect({scope:'host-b'}).state.checked.size,0);
 assert.equal(connect({shop:'gigabyte'}).state.checked.size,0);
 assert.equal(connect({deployment:'other-db'}).state.checked.size,0);
 const recreated=connect();
 source.writeError=Object.assign(Error('请先绑定轻量维护表路径'),{code:'LITE_PATH_REQUIRED'});
 await recreated.sync();assert.equal(recreated.state.needsBinding,true);
 source.writeError=null;await recreated.sync();
 assert.equal(source.calls.filter(row=>row.mode==='finish').length,1);
 assert.equal(source.sheet.length,3);
 assert.match(recreated.state.message,/已同步 2 条链接和本机轻量维护表/);
 assert.equal(connect().state.checked.size,0);
});

test('旧 NAS 待办可继续查看，缺少安全协议时零销售请求和零写表',async()=>{
 const {source,connect}=fixture(1);
 source.salesBatchVersion=undefined;
 delete source.freezes[0].taskId;
 delete source.freezes[0].members[0].spu;
 const controller=connect();
 controller.select(['link-0'],true);
 await controller.sync();
 assert.match(controller.state.message,/配套更新服务端与桌面工作台/);
 assert.equal(controller.state.checked.size,1);
 assert.equal(source.calls.length,0);
 assert.equal(source.sheet.length,0);
});

test('收尾网络未知时保留原操作，重启后只读查回执并确认维护表',async()=>{
 const {source,connect}=fixture(1);
 const controller=connect();
 controller.select(['link-0'],true);
 // 服务端已提交，只有收尾响应丢失。
 source.loseFinishReply=true;
 await controller.sync();
 assert.equal(controller.state.latest.phase,'finish');
 assert.equal(source.installed,true);
 assert.equal(source.settlements.some(row=>row.action==='rollback'),false);
 const restored=connect();
 await restored.sync();
 assert.equal(restored.state.latest,null);
 assert.equal(source.calls.filter(row=>row.mode==='finish').length,1);
 assert.deepEqual(source.recoveryCalls,[{id:source.calls.at(-1).operation_id,cancel:false}]);
 assert.match(restored.state.message,/原操作已核验完成/);
});

test('收尾未送达且撤去发布权限，核对并收到服务端撤销后才恢复原表',async()=>{
 const {source,connect}=fixture(1);
 const controller=connect();
 controller.select(['link-0'],true);
 source.finishError=Object.assign(Error('当前账号无发布权限'),{status:403,code:'FORBIDDEN'});
 await controller.sync();
 assert.deepEqual(source.settlements.map(row=>row.action),['inspect','release']);
 assert.equal(source.installed,true);
 const original=controller.state.latest.body.operation_id;
 const reopened=connect();
 await reopened.sync();
 assert.equal(source.recovery.get(original),'canceled');
 assert.deepEqual(source.settlements.map(row=>row.action),['inspect','release','rollback']);
 assert.equal(source.installed,false);
 assert.equal(reopened.state.latest,null);
 assert.equal(reopened.state.done.size,0);
 assert.ok(reopened.state.pending.has('link-0'));
 assert.match(reopened.state.message,/维护表已恢复/);
});

test('运营面板取消确认时只读原操作，原号和候选表继续保留',async()=>{
 const {source,connect}=fixture(1);
 const controller=connect();controller.select(['link-0'],true);
 source.finishError=Error('收尾未送达');
 await controller.sync();
 const original=controller.state.latest.body.operation_id;
 source.confirmCancel=false;
 const restored=connect();
 await restored.sync();
 assert.equal(restored.state.latest.body.operation_id,original);
 assert.equal(source.recovery.get(original),'prepared');
 assert.deepEqual(source.recoveryCalls,[{id:original,cancel:false}]);
 assert.ok(source.installed);
 assert.ok(source.settlements.every(row=>row.action!=='rollback'));
});

test('两个同账号控制器排队，第二个进入锁后保留原操作号，未知回执不覆盖也不误清',async()=>{
 const {source,connect}=fixture();
 const actor=['synthetic-workspace','same-actor'];
 const first=connect({actor}),second=connect({actor});
 first.select(['link-0'],true);second.select(['link-1'],true);
 const entered=Promise.withResolvers(),release=Promise.withResolvers();
 source.beforeFinish=()=>{entered.resolve();return release.promise;};
 source.finishError=Error('首次收尾断线未送达');
 const a=first.sync();await entered.promise;
 const b=second.sync();
 source.recoveryError=Object.assign(Error('暂时无法看到'),{status:404});
 release.resolve();
 await Promise.all([a,b]);
 const original=first.state.latest.body.operation_id;
 assert.equal(second.state.latest.body.operation_id,original);
 assert.equal(source.calls.filter(row=>row.mode==='reserve').length,1);
 assert.deepEqual(source.sheet.map(row=>row.productIds),[['link-0']]);
 for(const status of [403,504]){
  source.recoveryError=Object.assign(Error('原回执未知'),{status});
  const reconnect=connect({actor});
  await reconnect.sync();
  assert.equal(reconnect.state.latest.body.operation_id,original);
  assert.match(reconnect.state.message,/状态尚未确认/);
 }
 assert.deepEqual(source.settlements.map(row=>row.action),['inspect','release','release','release','release']);
 assert.ok(source.recoveryCalls.every(row=>!row.cancel&&row.id===original));
 source.recoveryError=null;source.loseCancelReply=true;
 await second.sync();
 assert.equal(second.state.latest.body.operation_id,original);
 assert.equal(source.recovery.get(original),'canceled');
 assert.equal(source.installed,true);
 source.loseCancelReply=false;
 const restarted=connect({actor});
 await restarted.sync();
 assert.equal(restarted.state.latest,null);
 assert.equal(source.calls.filter(row=>row.mode==='finish').length,1);
 assert.equal(source.settlements.at(-1).action,'rollback');
 assert.equal(source.recoveryCalls.filter(row=>row.cancel).length,1);
 assert.equal(restarted.state.pending.size,2);
});

test('旧版收尾缺少确定回执，保留原号和文件，不发送新协议撤销或重放收尾',async()=>{
 const {source,connect,storage,scope,shop,deployment}=fixture(1);
 const key='diy-sales-sheet-receipt:'+JSON.stringify([scope,deployment,shop])+'null:view:sales-operation';
 const body={operation_id:crypto.randomUUID(),protocol:2,mode:'finish',products:[{product_id:'link-0'}]};
 source.installed=true;
 storage.setItem(key,JSON.stringify({body,phase:'finish'}));
 const restarted=connect();
 await restarted.sync();
 assert.deepEqual(restarted.state.latest.body,body);
 assert.match(restarted.state.message,/状态尚未确认/);
 assert.deepEqual(source.calls,[]);
 assert.deepEqual(source.recoveryCalls,[]);
 assert.deepEqual(source.settlements,[{id:body.operation_id,action:'release'}]);
 assert.equal(source.installed,true);
});

test('撤权后只读面板给出原操作结果，保留可关闭的提示',async()=>{
 const {source,connect}=fixture(1);
 const editor=connect();
 editor.select(['link-0'],true);
 source.loseFinishReply=true;
 await editor.sync();
 source.salesBatchVersion=0;
 const reader=connect();
 await reader.sync();
 assert.equal(reader.state.complete,false);
 assert.match(reader.state.message,/原操作已核验完成，共 1 条链接/);
 reader.dismiss();
 assert.equal(reader.state.message,'');
});

test('完成后关闭清空展示状态，新任务到达后正常回到待同步',async()=>{
 const {source,connect}=fixture(1),[next]=source.freezes;
 const controller=connect();controller.select(['link-0'],true);await controller.sync();
 const {state}=controller;
 assert.equal(state.complete,true);
 assert.deepEqual([...state.done.keys()],['link-0']);
 assert.match(state.message,/已同步 1 条链接和本机轻量维护表/);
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

test('目录已无待同步链接时，关闭仍保留升级前待核对的原操作号',async()=>{
 const {source,connect,storage,shop,deployment,scope}=fixture();
 const original={entries:[source.freezes[1]],body:{operation_id:'original'}};
 storage.setItem('diy-sales-sheet-receipt:'+JSON.stringify([scope,deployment,shop])+':attempt',JSON.stringify(original));
 const controller=connect();
 controller.update([]);
 const {state}=controller;
 assert.equal(state.pending.size,0);
 assert.deepEqual(state.attempt,original);
 const unconfirmed=structuredClone(state);
 controller.dismiss();
 assert.deepEqual(state,unconfirmed);
 assert.deepEqual(connect().state.attempt,JSON.parse(JSON.stringify(unconfirmed.attempt)));
});

test('旧版已发布回执只读确认和补写，不重复发送销售发布',async()=>{
 const {source,connect,storage,scope,shop,deployment}=fixture(1);
 const body={operation_id:'legacy-operation'};
 storage.setItem('diy-sales-sheet-receipt:'+JSON.stringify([scope,deployment,shop])+':attempt',
  JSON.stringify({entries:source.freezes,body}));
 source.receipts.set(body.operation_id,{...body,shop_id:shop,results:[{product_id:'link-0',status:'published'}]});
 source.salesBatchVersion=undefined;
 source.freezes=[];
 const controller=connect();
 await controller.sync();
 assert.deepEqual(source.calls,[]);
 assert.equal(source.sheet.length,1);
 assert.equal(controller.state.attempt,null);
 assert.equal(controller.state.receipt,null);
});

test('整链身份冲突保留待办，其余链接按最新已保存版本完成',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0','link-1'],true);source.conflict='link-0';
 source.freezes[1].members[0].version='3';
 await controller.sync();
 assert.equal(controller.state.complete,false);
 assert.deepEqual([...controller.state.pending.keys()],['link-0']);
 assert.equal(controller.state.checked.size,0);
 assert.match(controller.rows().find(row=>row.productId==='link-0').issue.text,/SPU 或 SKU 身份已变化/);
 assert.deepEqual(source.sheet[0].productIds,['link-1']);
 assert.equal(source.sheet[0].products[0].members[0].version,'3');
 source.conflict=null;
 controller.select(['link-0'],true);await controller.sync();
 assert.match(controller.state.message,/已同步 1 条链接和本机轻量维护表/);
});

test('回读发现一条链接持续推进时，只消耗该链接的追补次数',async()=>{
 const {source,connect}=fixture();
 const controller=connect();
 controller.select(['link-0','link-1'],true);
 source.writeError=({productIds})=>productIds.includes('link-0')?
  Object.assign(Error('销售端快照已推进'),{code:'LITE_SALES_ADVANCED',products:['link-0']}):null;
 await controller.sync();
 const staged=source.calls.filter(body=>body.mode==='stage').map(body=>body.products[0].product_id);
 assert.equal(staged.filter(id=>id==='link-0').length,4);
 assert.equal(staged.filter(id=>id==='link-1').length,1);
 assert.match(controller.state.issues.get('link-0').text,/暂停自动追补/);
 assert.equal(controller.state.done.has('link-1'),true);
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

test('勾选后移入草稿，刷新时跳过且不提交空批次',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0','link-1'],true);
 source.freezes=source.freezes.map(row=>({...row,inDraft:true}));
 await controller.sync();
 assert.equal(source.calls.length,0);
 assert.equal(source.sheet.length,0);
 assert.match(controller.state.message,/跳过草稿 2/);
});

test('预约后移入草稿先撤销原预约，仅核验正式链接',async()=>{
 const {source,connect}=fixture();
 const controller=connect();controller.select(['link-0','link-1'],true);
 source.writeError=receipt=>{
  if(!receipt.productIds.includes('link-1'))return;
  source.freezes[1].inDraft=true;
  return Object.assign(Error('移入草稿'),{code:'LITE_SALES_DRAFT',products:['link-1']});
 };
 await controller.sync();
 assert.equal(source.recovery.get(source.sheet[0].operationId),'canceled');
 assert.deepEqual(source.calls.filter(c=>c.mode==='finish').map(c=>c.products.map(p=>p.product_id)),[['link-0']]);
 assert.equal(controller.state.complete,true);
 assert.match(controller.state.message,/已同步 1.*跳过草稿 1/);
});

test('三店公司回读后才收尾，失败保持冻结且不自动重发',async()=>{
 for(const shop of ['intel','gigabyte','jonsbo']){
  const {source,connect,api}=fixture(1,{shop});
  const attempts=[];
  api.publishCompany=async proof=>{
   attempts.push(proof);
   assert.equal(source.installed,true);
   assert.equal(proof.product_id,'link-0');
   if(attempts.length===1)throw Error('公司回读待查');
  };
  const view=connect();
  view.select(['link-0'],true);
  await view.sync();
  assert.equal(attempts.length,1);
  assert.equal(source.freezes.length,1);
  assert.equal(source.calls.some(row=>row.mode==='finish'),false);
  assert.equal(source.installed,false);
  view.select(['link-0'],true);
  await view.sync();
  assert.equal(attempts.length,2);
  assert.equal(source.freezes.length,0);
  assert.match(view.state.message,/公司商品回读一致/);
 }
});
