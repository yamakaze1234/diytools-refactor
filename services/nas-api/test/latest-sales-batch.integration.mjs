// node --test-concurrency=2 test/latest-sales-batch.integration.mjs <合成 SQL 目录>
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createPendingImageSync,salesRecoveryStorageKey} from '../../../apps/desktop/public/workbench/pending-image-bar.js';
import {createNasMainWorkspace} from '../../../apps/desktop/public/workbench/nas-main-workspace.js';
import {createStartupSalesRecovery} from '../../../apps/desktop/public/workbench/startup-sales-recovery.js';
import {createLiteSession} from '../../../apps/desktop/public/workbench/lite-maintenance-sync.js';
import {liteWorkbookBaseline} from '../../../apps/desktop/public/workbench/lite-maintenance-workbook.js';
import {createLanSalesSnapshot} from '../src/lan-sales-snapshot.mjs';
import {fixtureActor,fixtureDeployment,fixtureWorkspace,startSourceAcceptance} from '../tools/shared-sources-acceptance.mjs';

test('原操作断线恢复围栏：撤权后撤销、迟到提交与已提交查询',async t=>{
 const fixture=process.argv[2];
 assert.ok(fixture,'需要合成 fixture');
 const sqlErrors=[];
 const api=await startSourceAcceptance({fixture,root:join(fixture,'sales-recovery-uploads'),
  authenticate:async header=>({uid:header.replace('Bearer ',''),workspaceId:fixtureWorkspace}),
  verifyError:error=>sqlErrors.push(error.message)});
 t.after(()=>api.close());
 const sales=createLanSalesSnapshot(api.databases,{refreshMs:0});
 const id='recovery-config',productId='recovery-link';
 const operation=()=>randomUUID();
 async function call(path,{body,shop='intel',actor=fixtureActor,status=200}={}){
  const response=await fetch(api.url+'/api/v1/operations/'+path+'?shop_id='+shop,
   {method:body?'POST':'GET',headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json',
    authorization:'Bearer '+actor},body:body&&JSON.stringify(body)});
  const result=await response.json();
  assert.equal(response.status,status,JSON.stringify({path,shop,error:result.error,details:result.details,sqlError:sqlErrors.at(-1)}));
  return result.data??result.error;
 }
 const publish=(body,options)=>call('workspace/sales-publish',{body,...options});
 const read=()=>call('workspace-catalog');
 const price=async()=>JSON.parse((await sales.latest()).data).configurations.find(row=>row.product_id===productId).arrival_price_cents;
 const recover=(id,options)=>call('workspace/sales-recovery/'+id,options);
 const part={lineId:'cpu',slot:'CPU',name:'合成处理器',goodsId:'881011',qty:1};
 const document={id,productId,shopId:'intel',name:'配置1',product:'恢复合成链接',spu:'881001',skuId:'881101',
  price:7399,workspaceOrder:1,parts:[part],actualParts:[part],addons:[]};
 const dependencies={sources:{},costs:{}};
 await call('configurations',{status:201,body:{operation_id:operation(),document,dependencies}});
 await call('workspace/configurations',{body:{operation_id:operation(),changes:[{
  id,action:'replace',expected_version:'1',document:{...document,price:7699},dependencies}],
  hold_sales_products:{source:'global_batch',products:[{product_id:productId}]}}});
 const catalog=await read();
 assert.equal(catalog.salesBatchVersion,3);
 const task=catalog.pendingImageFreezes.find(row=>row.productId===productId);
 const product={product_id:productId,freeze_id:task.operationId,task_id:task.taskId,members:[{id,spu:document.spu,sku:document.skuId}]};
 const stage={operation_id:operation(),protocol:3,mode:'stage',products:[product]};
 // 模拟未启用 039 的单店，旧待办保留可读，新收尾协议关闭。
 await api.db.exec('ALTER TABLE intel_live.sales_batch_operations RENAME TO sales_batch_operations_fixture');
 try{
  const legacy=await read();
  assert.equal(legacy.salesBatchVersion,0);
  assert.equal(legacy.pendingImageFreezes.find(row=>row.productId===productId).taskId,task.taskId);
  assert.equal(await publish(stage,{status:503}),'NAS_SALES_RECOVERY_NOT_INSTALLED');
 }finally{
  await api.db.exec('ALTER TABLE intel_live.sales_batch_operations_fixture RENAME TO sales_batch_operations');
 }
 const prepared=(await publish(stage)).results[0];
 const body={operation_id:operation(),protocol:3,mode:'finish',products:[{...product,digest:prepared.digest}]};
 const actor=[fixtureWorkspace,fixtureActor],requests=[],settlements=[],journal=new Map();
 const storage={getItem:key=>journal.get(key)??null,setItem:(key,value)=>journal.set(key,value),removeItem:key=>journal.delete(key)};
 let session=actor,endpoint='qa-restart',deployment=fixtureDeployment,fingerprintChanged=false;
 const nativeRequest=async(route,options={})=>{
  if(route==='/settings')return Response.json({configured:true,main_editor:true,endpoint_id:endpoint,deployment_id:deployment});
  if(route==='/sales-recovery-context')return session?Response.json({endpoint_id:endpoint,deployment_id:deployment,actor:session}):
   Response.json({error:'UNAUTHENTICATED'},{status:401});
  requests.push([options.method,route]);
  if(!session)return Response.json({error:'UNAUTHENTICATED'},{status:401});
  const owner=options.headers?.['x-workbench-nas-owner'];
  if(owner&&decodeURIComponent(owner)!==JSON.stringify(session))return Response.json({error:'MEMBER_CHANGED'},{status:403});
  return fetch(api.url+route,{...options,headers:{...options.headers,'x-workbench-deployment':deployment,authorization:'Bearer '+session[1]}});
 };
 const openEditor=()=>createNasMainWorkspace({nativeRequest,storage,detailCache:null,planStorage:storage,requestedShop:'intel'});
 const openRecovery=()=>createStartupSalesRecovery({nativeRequest,storage,locks:{request:(_key,run)=>run()},
  settleSheet:async args=>{
   if(fingerprintChanged)throw Error('维护表在核对期间已被更改，已保留现有文件与恢复记录');
   settlements.push(args);
   return {pending:false};
  }});
 const originalEditor=openEditor();await originalEditor.initialize();
 const key=salesRecoveryStorageKey({scope:originalEditor.serverDisplayScope(),deployment,shop:'intel',actor});
 const checkpoint=JSON.stringify({body,phase:'finish'});
 storage.setItem(key,checkpoint);
 assert.equal(await price(),739900);
 assert.equal(await recover(body.operation_id,{status:404}),'NOT_FOUND');
 assert.equal(await recover(body.operation_id,{body:{},status:404}),'NOT_FOUND');
 assert.equal(await publish(body,{status:409}),'SALES_OPERATION_NOT_RESERVED');
 assert.equal((await publish({...body,mode:'reserve'})).outcome,'prepared');
 assert.equal((await recover(body.operation_id)).outcome,'prepared');
 assert.equal(await recover(body.operation_id,{actor:'fixture_legacy03',body:{},status:404}),'NOT_FOUND');
 assert.equal(await recover(body.operation_id,{shop:'gigabyte',body:{},status:404}),'NOT_FOUND');
 assert.equal(await publish({...body,products:[{...product,digest:'a'.repeat(64)}]},{status:409}),'SALES_OPERATION_NOT_RESERVED');

 // 用合成授权表撤去运营角色，复现同一账号重启后原收尾返回 403。
 const group=[fixtureWorkspace,'dou-intel-operations',fixtureActor];
 const revoke=()=>api.db.query('DELETE FROM nas_business.operation_group_members WHERE workspace_id=$1 AND group_code=$2 AND uid=$3',group);
 const grant=()=>api.db.query('INSERT INTO nas_business.operation_group_members(workspace_id,group_code,uid) VALUES($1,$2,$3)',group);
 assert.equal((await revoke()).affectedRows,1);
 assert.equal(await publish(body,{status:403}),'FORBIDDEN');
 assert.equal(await call('workspace-catalog',{status:403}),'FORBIDDEN');
 const reboot=openEditor();
 await assert.rejects(reboot.initialize(),{code:'FORBIDDEN'});
 assert.deepEqual(reboot.shops(),[]);assert.equal(reboot.agentActor(),null);
 const launched=await openRecovery();
 assert.deepEqual(launched.shops(),['intel']);
 endpoint='qa-other-endpoint';assert.deepEqual((await openRecovery()).shops(),[]);endpoint='qa-restart';
 deployment='qa-other-deployment';assert.deepEqual((await openRecovery()).shops(),[]);deployment=fixtureDeployment;
 session=[fixtureWorkspace,'fixture_legacy03'];
 await assert.rejects(launched.query('intel'),/账号已切换/);
 assert.deepEqual((await openRecovery()).shops(),[]);
 const copied=salesRecoveryStorageKey({scope:JSON.stringify(['qa-restart:main',JSON.stringify(session)]),deployment,shop:'intel',actor:session});
 storage.setItem(copied,checkpoint);
 await assert.rejects((await openRecovery()).query('intel'),/暂未确认原操作状态/);
 assert.equal(storage.getItem(copied),checkpoint);
 assert.deepEqual(settlements,[]);
 storage.removeItem(copied);
 session=null;
 await assert.rejects(launched.query('intel'),/登录状态已失效/);
 assert.equal(await openRecovery(),null);
 session=actor;
 await api.db.query("DELETE FROM nas_business.shop_roles WHERE workspace_id=$1 AND uid=$2 AND shop_id='intel'",actor);
 await assert.rejects(openEditor().initialize(),{code:'FORBIDDEN'});
 assert.equal((await (await openRecovery()).query('intel')).status,'prepared');
 await api.db.query("INSERT INTO nas_business.shop_roles VALUES($1,$2,'intel','sales')",actor);

 // 仍有其他店运营权限时，编辑器继续走正常选店，恢复模块只访问原店的原操作。
 await grant();
 await api.db.query("DELETE FROM nas_business.operation_group_shops WHERE workspace_id=$1 AND group_code=$2 AND shop_id='intel'",group.slice(0,2));
 const anotherShop=openEditor();await anotherShop.initialize();
 assert.equal(anotherShop.shop(),'gigabyte');assert.ok(!anotherShop.shops().includes('intel'));
 const start=requests.length;
 const ticket=await (await openRecovery()).query('intel');
 assert.equal(ticket.status,'prepared');
 assert.deepEqual(requests.slice(start),[['GET','/api/v1/operations/workspace/sales-recovery/'+body.operation_id+'?shop_id=intel']]);
 assert.equal((await recover(body.operation_id)).outcome,'prepared');
 fingerprintChanged=true;
 await assert.rejects(launched.settle(ticket),/维护表在核对期间已被更改/);
 assert.equal(storage.getItem(key),checkpoint);
 assert.equal((await recover(body.operation_id)).outcome,'canceled');
 fingerprintChanged=false;
 const canceled=await launched.query('intel');
 assert.equal(await launched.settle(canceled),'canceled');
 assert.deepEqual(settlements,[{shop:'intel',operationId:body.operation_id,action:'rollback',expectedActor:actor}]);
 assert.equal(storage.getItem(key),null);
 await assert.rejects(launched.query('intel'),/没有本人待核对/);
 assert.equal((await recover(body.operation_id,{body:{}})).outcome,'canceled');
 assert.equal(await price(),739900);

 await api.db.query("INSERT INTO nas_business.operation_group_shops VALUES($1,$2,'intel','operations')",group.slice(0,2));
 assert.equal(await publish(body,{status:409}),'SALES_OPERATION_RESOLVED');
 assert.equal(await publish({...body,mode:'reserve'},{status:409}),'OPERATION_REUSED');
 assert.equal((await read()).pendingImageFreezes.find(row=>row.productId===productId).taskId,task.taskId);
 assert.equal(await price(),739900);
 // 共用来源事务经过 Intel 的同一店锁。旧摘要必须失效，原冻结仍需保留。
 await call('catalog/shared-sources',{status:201,body:{operation_id:operation(),document:{id:part.goodsId,
  edits:{shared:{values:{name:'合成共享来源',tax:123},restore:[]}}}}});
 const stale={...body,operation_id:operation()};
 await publish({...stale,mode:'reserve'});
 assert.equal((await publish(stale)).results[0].status,'advanced');
 assert.equal((await recover(stale.operation_id)).outcome,'rejected');
 assert.equal(await price(),739900);
 const next=(await publish({...stage,operation_id:operation()})).results[0];
 assert.notEqual(next.digest,prepared.digest);
 const retry={...body,operation_id:operation(),products:[{...product,digest:next.digest}]};
 await publish({...retry,mode:'reserve'});
 assert.equal((await publish(retry)).results[0].status,'complete');
 assert.equal((await recover(retry.operation_id,{body:{}})).outcome,'complete');
 assert.equal(await price(),769900);
 assert.equal((await read()).pendingImageFreezes.some(row=>row.productId===productId),false);
 await revoke();
 storage.setItem(key,JSON.stringify({body:retry,phase:'finish'}));
 const reopened=await openRecovery();
 const complete=await reopened.query('intel');
 assert.equal(complete.status,'complete');
 const startComplete=requests.length;
 assert.equal(await reopened.settle(complete),'complete');
 assert.equal(settlements.at(-1).action,'commit');
 assert.equal(storage.getItem(key),null);
 assert.ok(requests.slice(startComplete).every(([method])=>method==='GET'));
 assert.equal((await recover(retry.operation_id)).outcome,'complete');
 assert.equal((await recover(retry.operation_id,{body:{}})).outcome,'complete');
 assert.deepEqual(sqlErrors,[]);
});

test('24 条原勾选链接以服务端最新保存版本发布，双端核验后同批追补',async t=>{
 const fixture=process.argv[2];
 assert.ok(fixture,'需要合成 fixture');
 const sqlErrors=[];
 const api=await startSourceAcceptance({fixture,root:join(fixture,'latest-sales-uploads'),
  authenticate:async header=>({uid:header?.replace('Bearer ','')??fixtureActor,workspaceId:fixtureWorkspace}),
  verifyError:error=>sqlErrors.push(error.message)});
 t.after(()=>api.close());
 const sales=createLanSalesSnapshot(api.databases,{refreshMs:0});
 const dependencies={sources:{},costs:{}};
 const part={lineId:'cpu',slot:'CPU',name:'合成处理器',goodsId:'881011',qty:1};
 const id=i=>'latest-config-'+i,link=i=>'latest-link-'+i;
 const doc=i=>({id:id(i),productId:link(i),shopId:'intel',name:'配置'+i,product:'验收链接 '+i,
  spu:String(881001+i),skuId:String(881101+i),price:6999,workspaceOrder:i,parts:[part],actualParts:[part],addons:[]});
 async function call(path,{body,shop='intel',status=200,actor=fixtureActor}={}){
  const response=await fetch(api.url+'/api/v1/operations/'+path+'?shop_id='+shop,
   {method:body?'POST':'GET',headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json',
    authorization:'Bearer '+actor},body:body&&JSON.stringify(body)});
  const result=await response.json();
  assert.equal(response.status,status,JSON.stringify({path,shop,error:result.error,sqlError:sqlErrors.at(-1)}));
  return result.data??result.error;
 }
 const catalog=()=>call('workspace-catalog'),pending=async()=> (await catalog()).pendingImageFreezes;
 const read=i=>call('configurations/'+id(i));
 const salesRows=async()=>new Map(JSON.parse((await sales.latest()).data).configurations
  .filter(row=>row.shop_id==='intel').map(row=>[row.product_id,row]));
 const publish=(body,options)=>call('workspace/sales-publish',{body,...options});
 const recovery=(op,cancel=false)=>call('workspace/sales-recovery/'+op,{body:cancel?{}:undefined});
 const finishSaved=async body=>{
  await publish({...body,mode:'reserve'});
  return publish(body);
 };
 async function save(i,patch,hold=false){
  const old=await read(i);
  return call('workspace/configurations',{body:{operation_id:randomUUID(),changes:[{
   id:id(i),action:'replace',expected_version:old.version,document:{...old.document,...patch},dependencies:old.dependencies,
  }],...(hold?{hold_sales_products:{source:'global_batch',products:[{product_id:link(i)}]}}:{})}});
 }
 const asProduct=row=>({product_id:row.productId,freeze_id:row.operationId,task_id:row.taskId,
  members:row.members.map(member=>({id:member.id,spu:member.spu,sku:member.skuId}))});
 const stage=product=>({operation_id:randomUUID(),protocol:3,mode:'stage',products:[product]});
 for(let i=1;i<=25;i++){
  await call('configurations',{status:201,body:{operation_id:randomUUID(),document:doc(i),dependencies}});
  await save(i,{price:7099},true);
 }
 const table=new Map(Array.from({length:25},(_,j)=>[link(j+1),'1']));
 const journal=new Map();
 const storage={getItem:key=>journal.get(key),setItem:(key,value)=>journal.set(key,value),removeItem:key=>journal.delete(key)};
 let originalTable=null;
 const sheetSettle=async(_id,action)=>{
  if(action==='inspect')return {installed:originalTable!==null};
  if(action==='release')return;
  if(action==='rollback'&&originalTable){
   table.clear();
   for(const [key,version] of originalTable)table.set(key,version);
  }
  originalTable=null;
 };
 const draft={price:12345,actualParts:[{...part,goodsId:'999999'}]},sent=[];
 let runs=0,stageOne,originalOne,published;
 const controller=createPendingImageSync({
  refresh:async()=>({freezes:await pending(),salesBatchVersion:3}),salesRecovery:recovery,
  salesPublish:async body=>{
   sent.push(body);
   const result=await publish(body);
   if(body.mode==='stage'&&body.products[0].product_id===link(1)&&!stageOne){
    stageOne=body;originalOne=result;
    assert.equal((await salesRows()).get(link(1)).arrival_price_cents,699900);
   }
   return result;
  },
  publishSheet:async receipt=>{
   runs++;
   published=await salesRows();
   originalTable=new Map(table);
   for(const proof of receipt.products){
    const row=published.get(proof.product_id);
    assert.equal(row.version,'1');
    assert.ok(BigInt(table.get(proof.product_id))<=BigInt(proof.members[0].version));
    if(proof.product_id!==link(24))table.set(proof.product_id,proof.members[0].version);
   }
   // 本机表已写入候选后另一个窗口再保存，收尾必须全组保留冻结并恢复原表。
   if(runs===1)await save(1,{price:7399});
   if(runs===2)await save(2,{price:7599});
   return {products:receipt.products.filter(row=>row.product_id!==link(24)).map(row=>row.product_id)};
  },
  settleSheet:sheetSettle,
 },{shop:'intel',deployment:fixtureDeployment,storage});
 const initial=await pending();
 controller.update(initial);
 controller.select(initial.filter(row=>row.productId!==link(25)).map(row=>row.productId),true);
 assert.equal(controller.state.checked.size,24);
 const swapped={...part,goodsId:'881012',name:'合成换件'};
 await save(2,{price:7299,parts:[swapped],actualParts:[swapped]});
 await controller.sync();
 assert.equal(controller.state.done.size,23,controller.state.message);
 assert.match(controller.state.issues.get(link(24)).text,/回读版本/);
 assert.deepEqual((await pending()).map(row=>row.productId).sort(),[link(24),link(25)].sort());
 assert.equal(table.get(link(25)),'1');
 const after=await salesRows();
 assert.equal(after.get(link(25)).arrival_price_cents,699900);
 assert.equal(after.get(link(1)).arrival_price_cents,739900);
 assert.equal(after.get(link(2)).arrival_price_cents,759900);
 assert.equal(after.get(link(2)).actual_parts[0].goods_id,swapped.goodsId);
 assert.equal(table.get(link(2)),after.get(link(2)).version);
 assert.deepEqual(draft,{price:12345,actualParts:[{...part,goodsId:'999999'}]});
 assert.ok(sent.every(body=>body.products.every(row=>row.product_id!==link(25))));
 assert.deepEqual(await publish(stageOne),originalOne);
 assert.equal((await salesRows()).get(link(1)).version,after.get(link(1)).version);
 await save(1,{price:7699});
 assert.equal((await salesRows()).get(link(1)).arrival_price_cents,769900);
 assert.ok(!(await pending()).some(row=>row.productId===link(1)));
 assert.equal((await api.db.query("SELECT 1 FROM intel_live.sales_link_freezes WHERE shop_id='intel' AND product_id=$1",[link(1)])).rows.length,0);
 for(const action of ['freeze','thaw']){
  const config=await read(1),{settingsVersion,sourceDigest}=await catalog();
  await call('workspace/link-zone',{body:{operation_id:randomUUID(),action,product_id:link(1),settingsVersion,sourceDigest,
   members:[{id:id(1),expected_version:config.version}]}});
 }
 assert.equal((await salesRows()).get(link(1)).arrival_price_cents,769900);
 assert.equal((await api.db.query("SELECT 1 FROM intel_live.sales_link_freezes WHERE shop_id='intel' AND product_id=$1",[link(1)])).rows.length,0);

 await t.test('限次追补、维护表占用和人工恢复',async()=>{
  await save(1,{price:7799},true);
  const effects=[];
  let churn=true,occupied=false;
  const retry=createPendingImageSync({
   refresh:async()=>({freezes:await pending(),salesBatchVersion:3}),salesPublish:publish,settleSheet:sheetSettle,salesRecovery:recovery,
   publishSheet:async ({products})=>{
    if(occupied)throw Error('维护表正被 Excel 占用，请关闭后重试。');
    originalTable=new Map(table);
    for(const proof of products){
     effects.push(proof.members[0].version);
     if(churn)await save(1,{price:7800+effects.length});
    }
    return {products:products.map(row=>row.product_id)};
   },
  },{shop:'intel',deployment:fixtureDeployment,storage});
  retry.update(await pending());retry.select([link(1)],true);await retry.sync();
  assert.equal(effects.length,4);
  assert.match(retry.state.issues.get(link(1)).text,/暂停自动追补/);
  assert.ok((await pending()).some(row=>row.productId===link(1)));
  churn=false;occupied=true;
  retry.select([link(1)],true);await retry.sync();
  assert.match(retry.state.issues.get(link(1)).text,/请关闭/);
  assert.equal(retry.state.done.size,0);
  occupied=false;retry.select([link(1)],true);await retry.sync();
  assert.equal(retry.state.done.size,1);
 });

 await t.test('未选行过期与核表失败组合，两端保持原样，补齐原表后可恢复',async()=>{
  const target=24,unselected=2;
  const asConfig=({document,version})=>({...document,nasVersion:version});
  const asRow=config=>{
   const base=liteWorkbookBaseline(config,'nas');
   return {key:base.key,link:base.link,version:base.version,baseline:JSON.stringify(base),
    name:config.name,...base.fields,sku:base.fields.skuId,spuIsText:true,skuIsText:true,feeIsPercent:false};
  };
  const oldOther=asConfig(await read(unselected));
  const oldTarget={...doc(target),nasVersion:'1'};
  const path='SYNTHETIC.xlsb',sheet={path,deployment:fixtureDeployment,fingerprint:'fixture-before',
   rows:[asRow(oldTarget),asRow(oldOther)]}, calls=[];
  let writes=0,blocked=false,fileRollback=null;
  const sheetApi={
   hasDrafts:async()=>true,
   loadSnapshot:async()=>({shopId:'intel',mode:'nas',deployment:fixtureDeployment,settings:{},sources:[],costs:[],
    configs:[asConfig(await read(target)),asConfig(await read(unselected))],pendingImageFreezes:await pending()}),
   invoke:async (command,args)=>{
    switch(command){
     case 'lite_maintenance_status': return {path,exists:true};
     case 'lite_maintenance_read': return structuredClone(sheet);
     case 'lite_maintenance_publish':
      if(blocked)throw Error('合成维护表正被占用');
      writes++;
      fileRollback=structuredClone(sheet);
      assert.equal(args.salesCheck.versions[link(target)][id(target)],'2');
      sheet.rows[0]=asRow(asConfig(await read(target)));
      sheet.fingerprint='fixture-after';
      return {fingerprint:sheet.fingerprint};
     case 'lite_maintenance_sales_settle':
      if(args.action==='inspect')return {installed:!!fileRollback};
      if(args.action==='release')return;
      if(args.action==='rollback'&&fileRollback)Object.assign(sheet,fileRollback);
      fileRollback=null;
      return {pending:false};
     default: assert.fail(command);
    }
   },
  };
  const session=createLiteSession(sheetApi,'intel');
  const scoped=createPendingImageSync({
   refresh:async()=>({freezes:await pending(),salesBatchVersion:3}),salesRecovery:recovery,
   salesPublish:body=>{calls.push(body.mode);return publish(body);},
   publishSheet:receipt=>session.publishSales(receipt),
   settleSheet:(operationId,action)=>sheetApi.invoke('lite_maintenance_sales_settle',{operationId,action}),
  },{shop:'intel',deployment:fixtureDeployment,storage});
  await save(unselected,{price:7919});
  const original=structuredClone(sheet);
  scoped.update(await pending());scoped.select([link(target)],true);await scoped.sync();
  assert.match(scoped.state.issues.get(link(target)).text,/未勾选且版本不一致/);
  assert.deepEqual(sheet,original);
  assert.equal(writes,0);
  assert.deepEqual(calls,['stage','reserve']);
  assert.equal((await salesRows()).get(link(target)).arrival_price_cents,699900);
  sheet.rows[1]=asRow(asConfig(await read(unselected)));
  blocked=true;await scoped.sync();
  assert.equal(writes,0);
  assert.equal((await salesRows()).get(link(target)).arrival_price_cents,699900);
  blocked=false;await scoped.sync();
  assert.equal(writes,1);
  assert.equal((await salesRows()).get(link(target)).arrival_price_cents,709900);
  assert.equal(scoped.state.done.has(link(target)),true);
 });

 await t.test('准备后共用输出源变化使原候选作废，重新核验完成后解除冻结',async()=>{
  const i=26,goods='99002160',p={...part,goodsId:goods};
  await call('configurations',{status:201,body:{operation_id:randomUUID(),document:{...doc(i),parts:[p],actualParts:[p]},dependencies}});
  await save(i,{price:7899},true);
  const product=asProduct((await pending()).find(row=>row.productId===link(i)));
  const first=(await publish(stage(product))).results[0];
  await call('catalog/shared-sources',{status:201,body:{operation_id:randomUUID(),document:{id:goods,
   edits:{shared:{values:{name:'合成共享来源',tax:123},restore:[]}}}}});
  const finish=digest=>finishSaved({operation_id:randomUUID(),protocol:3,mode:'finish',products:[{...product,digest}]});
  assert.equal((await finish(first.digest)).results[0].status,'advanced');
  assert.equal((await salesRows()).get(link(i)).arrival_price_cents,699900);
  const retry=(await publish(stage(product))).results[0];
  assert.notEqual(retry.digest,first.digest);
  assert.equal((await finish(retry.digest)).results[0].status,'complete');
  assert.equal((await salesRows()).get(link(i)).arrival_price_cents,789900);
  assert.ok(!(await pending()).some(row=>row.productId===link(i)));
 });

 await t.test('登录、跨店、新任务与链接身份保护',async()=>{
  const prior=(await pending()).find(row=>row.productId===link(25));
  const product=asProduct(prior);
  await publish(stage(product),{actor:'fixture_disabled04',status:403});
  const crossed=await publish(stage(product),{shop:'gigabyte'});
  assert.equal(crossed.results[0].code,'LINK_IDENTITY_CHANGED');
  assert.match(crossed.results[0].message,/删除、重建/);
  const prepared=(await publish(stage(product))).results[0];
  await save(25,{price:7999},true);
  assert.equal((await publish(stage(product))).results[0].code,'SALES_TASK_CHANGED');
  const finish={operation_id:randomUUID(),protocol:3,mode:'finish',products:[{...product,digest:prepared.digest}]};
  assert.equal((await finishSaved(finish)).results[0].code,'SALES_TASK_CHANGED');
  const newer=(await pending()).find(row=>row.productId===link(25));
  await save(25,{skuId:'991234'});
  assert.equal((await publish(stage(asProduct(newer)))).results[0].code,'LINK_IDENTITY_CHANGED');
  const current=(await pending()).find(row=>row.productId===link(25));
  await call('workspace/link-zone',{body:{operation_id:randomUUID(),action:'delete',product_id:link(25),
   settingsVersion:current.settingsVersion,sourceDigest:current.sourceDigest,
   members:current.members.map(row=>({id:row.id,expected_version:row.version}))}});
  assert.equal((await publish(stage(asProduct(current)))).results[0].code,'LINK_IDENTITY_CHANGED');
  const rebuilt={...doc(25),id:id(25)+'-rebuilt',skuId:'991235'};
  await call('configurations',{status:201,body:{operation_id:randomUUID(),document:rebuilt,dependencies}});
  const saved=await call('configurations/'+rebuilt.id);
  await call('workspace/configurations',{body:{operation_id:randomUUID(),changes:[{id:rebuilt.id,action:'replace',
   expected_version:saved.version,document:{...saved.document,price:7999},dependencies:saved.dependencies}],
   hold_sales_products:{source:'global_batch',products:[{product_id:rebuilt.productId}]}}});
  assert.equal((await publish(stage(asProduct(current)))).results[0].code,'LINK_IDENTITY_CHANGED');
  assert.ok((await pending()).some(row=>row.productId===rebuilt.productId&&row.members[0].id===rebuilt.id));
 });
});
