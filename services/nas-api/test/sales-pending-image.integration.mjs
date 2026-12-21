// node test/sales-pending-image.integration.mjs <合成 SQL 目录>
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createLanSalesSnapshot} from '../src/lan-sales-snapshot.mjs';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';

const fixture=process.argv[2],shops=['intel','gigabyte','jonsbo'],dependencies={sources:{},costs:{}};
const migration=new URL('../sql/038-sales-pending-image.sql',import.meta.url);
const part={lineId:'cpu',slot:'CPU',name:'处理器',goodsId:'880011',qty:1};
const document=(shop,link,suffix,overrides={})=>({
 id:link+'-'+suffix,shopId:shop,productId:link,product:'图片验收 '+link,name:'配置'+suffix,shortName:'简称'+suffix,
 spu:'880001',skuId:'8801'+suffix,price:6999,workspaceOrder:Number(suffix),overviewFeeRate:2.5,installment:12,
 parts:[part],actualParts:[part],addons:[],coupon:100,layout:{note:'海报布局'},...overrides,
});

test('三店 038 迁移与待同步、复核发布事务',async t=>{
 assert.ok(fixture,'需要合成 fixture');
 const errors=[];
 const api=await startSourceAcceptance({fixture,root:join(fixture,'pending-image-test-uploads'),
  authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace}),verifyError:error=>errors.push(error.message)});
 t.after(()=>api.close());
 const snapshots=createLanSalesSnapshot(api.databases,{refreshMs:0});
 async function call(shop,path,{body,method=body?'POST':'GET',status=200,query=''}={}){
  const response=await fetch(api.url+'/api/v1/operations/'+path+'?shop_id='+shop+query,{method,
   headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const result=await response.json();
  assert.equal(response.status,status,JSON.stringify({shop,path,result,sqlError:errors.at(-1)}));
  return result.data??result.error;
 }
 const create=(shop,doc,status=201)=>call(shop,'configurations',{status,body:{operation_id:randomUUID(),document:doc,dependencies}});
 const read=(shop,id)=>call(shop,'configurations/'+id);
 const catalog=shop=>call(shop,'workspace-catalog');
 const write=(shop,body,status=200)=>call(shop,'workspace/configurations',{body,status});
 const publish=(shop,body,status=200)=>call(shop,'workspace/sales-publish',{body,status});
 const locate=async(shop,link)=>(await catalog(shop)).pendingImageFreezes.find(row=>row.productId===link);
 const sale=async(shop,link)=>JSON.parse((await snapshots.latest()).data).configurations.filter(row=>row.shop_id===shop&&row.product_id===link);
 const members=rows=>rows.map(row=>({id:row.id,expected_version:row.version}));
 const review=({settingsVersion,sourceDigest})=>({settingsVersion,sourceDigest});
 async function replace(shop,id,patch){
  const old=await read(shop,id);
  return {id,action:'replace',expected_version:old.version,document:{...old.document,...patch},dependencies:old.dependencies};
 }
 function hold(operation_id,changes,products,meta={}){
  return {operation_id,changes,hold_sales_products:{source:'global_batch',products,...meta}};
 }
 const bytes=(ns,link)=>api.db.query(`SELECT operation_id,content_text,content_sha256,sort_keys,frozen_at,frozen_configs FROM ${ns}.sales_link_freezes WHERE product_id=$1`,[link]).then(r=>r.rows[0]);
 const skus=(ns,link)=>api.db.query(`SELECT spu,sku_id FROM ${ns}.sales_frozen_skus WHERE product_id=$1 ORDER BY sku_id`,[link]).then(r=>r.rows);

 const sql=await readFile(migration,'utf8');
 await t.test('已安装 038 的三店数据库连续执行两次迁移',async()=>{
  await api.db.exec(sql);
  await api.db.exec(sql);
  for(const shop of shops)assert.deepEqual((await catalog(shop)).pendingImageFreezes,[]);
 });
 for(const shop of shops)await t.test(shop+' 跨批保留旧图、草稿往返与逐链发布',async()=>{
  const ns=shop+'_live',a='pending-a',b='pending-b',c='pending-members',d='pending-dep',e='pending-projection';
  const [a1,a2,b1,c1,c2,d1,e1]=[[a,'01'],[a,'02'],[b,'03'],[c,'04'],[c,'05'],[d,'06'],[e,'07']].map(([link,suffix])=>document(shop,link,suffix));
  for(const doc of [a1,a2,b1,c1,c2,d1,e1])await create(shop,doc);
  const oldSale=await sale(shop,a),op1=randomUUID(),op2=randomUUID(),planId=randomUUID();
  const first=hold(op1,[await replace(shop,a1.id,{price:7099})],
   [{product_id:a,config_ids:[a1.id],config_short_names:[a1.shortName],batch_operation_ids:[op1,op2],summary:'第一批'}],
   {batch_id:planId,plan_id:planId,batch_label:'首次挂起'});
  const firstReceipt=await write(shop,first);
  assert.deepEqual(await write(shop,first),firstReceipt);
  assert.equal(await write(shop,{...first,hold_sales_products:{...first.hold_sales_products,batch_label:'另一批'}},409),'OPERATION_REUSED');
  const saved=await bytes(ns,a),originalSkus=await skus(ns,a);
  const pending=await locate(shop,a);
  assert.deepEqual([pending.productId,pending.productName,pending.spu,pending.inDraft,pending.operationId],
   [a,a1.product,a1.spu,false,op1]);
  assert.equal(new Date(pending.frozenAt).toISOString(),pending.frozenAt);
  assert.deepEqual(review(pending),review(await catalog(shop)));
  assert.deepEqual(pending.frozenConfigs.map(row=>[row.id,row.price,row.nasVersion]),[[a1.id,6999,'1'],[a2.id,6999,'1']]);
  assert.deepEqual(pending.frozenConfigs[0].actualParts,[part]);
  assert.deepEqual([pending.frozenConfigs[0].overviewFeeRate,pending.frozenConfigs[0].installment,pending.frozenConfigs[0].coupon],[2.5,12,100]);
  assert.equal(Object.hasOwn(pending.frozenConfigs[0],'layout'),false);
  assert.deepEqual(pending.frozenMeta.batch_operation_ids,[op1,op2]);
  assert.deepEqual(pending.frozenMeta.confirmed_batch_operation_ids,[op1]);
  assert.deepEqual(await sale(shop,a),oldSale);

  // 错误版本整批回滚。确认标记随实际配置写入提交，失败与重放都不能提前解除锁定。
  const second=hold(op2,[await replace(shop,a2.id,{price:7499,skuId:'880191'})],
   [{product_id:a,config_ids:[a1.id,a2.id],config_short_names:[a1.shortName,a2.shortName],batch_operation_ids:[op1,op2],summary:'第二批'}],
   {batch_id:planId,plan_id:planId,batch_label:'最新批次',source:'batch_price'});
  assert.equal(await write(shop,{...second,changes:[{...second.changes[0],expected_version:'999'}]},409),'VERSION_CONFLICT');
  assert.deepEqual((await locate(shop,a)).frozenMeta,pending.frozenMeta);
  await write(shop,second);
  const merged=await locate(shop,a);
  assert.deepEqual(await bytes(ns,a),saved);
  assert.deepEqual(await skus(ns,a),originalSkus);
  assert.deepEqual(merged.frozenMeta.confirmed_batch_operation_ids,[op1,op2]);
  assert.deepEqual(merged.frozenMeta.config_ids,[a1.id,a2.id]);
  assert.deepEqual(merged.frozenMeta.config_short_names,[a1.shortName,a2.shortName]);
  assert.deepEqual(merged.frozenMeta.sources,['global_batch','batch_price']);
  assert.equal(merged.frozenMeta.batches.length,1);
  assert.equal(merged.frozenMeta.batches[0].summary,'第一批');
  assert.deepEqual([merged.frozenMeta.source,merged.frozenMeta.summary,merged.frozenMeta.batch_label],['global_batch','第二批','最新批次']);
  assert.deepEqual(merged.members.map(row=>[row.id,row.skuId,row.price,row.version,row.workspaceOrder]),
   [[a1.id,a1.skuId,7099,'2',1],[a2.id,'880191',7499,'2',2]]);

  // 未绑定身份的真实运行角色能读当前销售快照，更新与删除均被 RLS 阻止。
  await api.db.exec('BEGIN; SET LOCAL ROLE diy_api_'+shop+'_production');
  try{
   const update=await api.db.query(`UPDATE ${ns}.sales_link_freezes SET frozen_meta='{}' WHERE product_id=$1 RETURNING product_id`,[a]);
   assert.equal(update.rows.length,0);
   const remove=await api.db.query(`DELETE FROM ${ns}.sales_link_freezes WHERE product_id=$1 RETURNING product_id`,[a]);
   assert.equal(remove.rows.length,0);
   const other=shops[(shops.indexOf(shop)+1)%shops.length];
   await assert.rejects(api.db.query('SELECT * FROM '+other+'_live.sales_link_freezes'),{code:'42501'});
  }finally{await api.db.exec('ROLLBACK');}

  const zone=(action,pending)=>call(shop,'workspace/link-zone',{body:{operation_id:randomUUID(),product_id:a,
   action,members:members(pending.members),...review(pending)}});
  const selection=(pending,extra={})=>({product_id:pending.productId,members:members(pending.members),...extra});
  await zone('freeze',merged);
  const inDraft=await locate(shop,a);
  assert.equal(inDraft.inDraft,true);
  const draftResult=await publish(shop,{operation_id:randomUUID(),...review(inDraft),products:[selection(inDraft)]});
  assert.equal(draftResult.results[0].code,'LINK_IN_DRAFT');
  await zone('thaw',inDraft);
  const reviewed=await locate(shop,a);
  assert.equal(reviewed.inDraft,false);
  assert.deepEqual(reviewed.frozenMeta,merged.frozenMeta);
  assert.deepEqual(await bytes(ns,a),saved);

  // 复核 A 的 7099 元后普通保存改成 7199；同批 B 可以发布，成员/依赖/投影冲突各自保留。
  await write(shop,{operation_id:randomUUID(),changes:[await replace(shop,a1.id,{price:7199})]});
  for(const doc of [b1,c1,d1,e1]){
   await write(shop,hold(randomUUID(),[await replace(shop,doc.id,{price:7799})],[{product_id:doc.productId}]));
  }
  const cReview=await locate(shop,c),c3=document(shop,c,'08');
  await call(shop,'configurations/'+c2.id+'/archive',{body:{operation_id:randomUUID(),
   expected_version:cReview.members.find(row=>row.id===c2.id).version}});
  await create(shop,c3);
  await write(shop,{operation_id:randomUUID(),changes:[await replace(shop,e1.id,{spu:'',skuId:''})]});
  const bReview=await locate(shop,b),dReview=await locate(shop,d),eReview=await locate(shop,e);
  const request={operation_id:randomUUID(),...review(bReview),products:[
   selection(reviewed),selection(eReview),selection(cReview),selection(dReview,{sourceDigest:'0'.repeat(32)}),selection(bReview),
   {product_id:'not-pending',members:[{id:'absent',expected_version:'1'}]},
  ]};
  const receipt=await publish(shop,request);
  assert.deepEqual([receipt.shop_id,receipt.kind,receipt.action],[shop,'configurations','sales_publish']);
  assert.deepEqual(receipt.results.map(row=>[row.product_id,row.status,row.code]),[
   [a,'version_conflict','VERSION_CONFLICT'],[e,'failed','SALES_PROJECTION_EMPTY'],
   [c,'version_conflict','VERSION_CONFLICT'],[d,'version_conflict','DEPENDENCY_CONFLICT'],[b,'published',undefined],
   ['not-pending','failed','NOT_FOUND'],
  ]);
  assert.deepEqual(receipt.results[0].details,{addedIds:[],removedIds:[],changedMembers:[{
   id:a1.id,name:a1.name,shortName:a1.shortName,expectedVersion:reviewed.members[0].version,
   currentVersion:(await read(shop,a1.id)).version,currentPrice:7199,
  }]});
  assert.deepEqual(receipt.results[2].details.addedIds,[c3.id]);
  assert.deepEqual(receipt.results[2].details.removedIds,[c2.id]);
  assert.deepEqual(receipt.results[3].details,{field:'salesReview',currentSettingsVersion:bReview.settingsVersion,currentSourceDigest:bReview.sourceDigest});
  assert.deepEqual(receipt.changes.map(row=>[row.configuration_id,row.version]),[[b1.id,bReview.members[0].version]]);
  assert.deepEqual(await publish(shop,request),receipt);
  assert.deepEqual(await call(shop,'workspace/receipts/'+request.operation_id),receipt);
  assert.equal(await publish(shop,{...request,products:request.products.slice(1)},409),'OPERATION_REUSED');
  assert.deepEqual((await api.db.query(`SELECT resource_id,action,previous_version::text,next_version::text
   FROM ${ns}.workspace_audit WHERE operation_id=$1`,[request.operation_id])).rows,[{
   resource_id:b1.id,action:'sales_publish',previous_version:bReview.members[0].version,next_version:bReview.members[0].version,
  }]);
  assert.equal(await locate(shop,b),undefined);
  assert.deepEqual(await skus(ns,b),[]);
  assert.equal((await sale(shop,b))[0].arrival_price_cents,779900);
  assert.deepEqual(await sale(shop,a),oldSale);
  const confirmed=await locate(shop,a);
  const released=await publish(shop,{operation_id:randomUUID(),...review(confirmed),products:[selection(confirmed)]});
  assert.equal(released.results[0].status,'published');
  assert.equal((await sale(shop,a))[0].arrival_price_cents,719900);
  assert.equal(await locate(shop,a),undefined);

  // 整链删除仍撤回销售内容并释放冻结 SKU。
  await call(shop,'workspace/link-zone',{body:{operation_id:randomUUID(),product_id:d,action:'delete',members:members(dReview.members),...review(dReview)}});
  assert.equal(await locate(shop,d),undefined);
  assert.deepEqual(await sale(shop,d),[]);
 });

 await t.test('链接摘要联动候选与归档，隔离成本和其他链接加购，批量按原回执幂等',async()=>{
  const scoped=row=>({settingsVersion:null,sourceDigest:row.linkSourceDigest});
  for(const shop of shops){
   const ns=shop+'_live',first=document(shop,'scoped-a','21'),second=document(shop,'scoped-b','22',{
    parts:[{...part,goodsId:'880022'}],actualParts:[{...part,goodsId:'880022'}],
   });
   for(const doc of [first,second]){
    await create(shop,doc);
    await write(shop,hold(randomUUID(),[await replace(shop,doc.id,{price:7799})],[{product_id:doc.productId}]));
   }
   const a=await locate(shop,first.productId),b=await locate(shop,second.productId);
   assert.match(a.linkSourceDigest,/^link-v1:[a-f0-9]{64}$/);
   await api.db.query(`UPDATE ${ns}.costs SET version=version+1,erp=erp+1 WHERE goodsid='100001'`);
   await api.db.query(`INSERT INTO ${ns}.intel_settings_overrides(shop_id,settings,version) VALUES($1,$2,1)
    ON CONFLICT(shop_id) DO UPDATE SET settings=${ns}.intel_settings_overrides.settings||excluded.settings,version=${ns}.intel_settings_overrides.version+1`,
    [shop,JSON.stringify({addonPacks:[{id:'b-only',productId:second.productId,mode:'text',name:'另一链接加购',priceCents:100}]})]);
   assert.equal((await locate(shop,first.productId)).linkSourceDigest,a.linkSourceDigest);
   assert.notEqual((await locate(shop,second.productId)).linkSourceDigest,b.linkSourceDigest);
   await api.db.query(`INSERT INTO ${ns}.sources(source_id,owner_shop,shared,goodsid,name,attrs)
    VALUES('scoped-candidate',$1,false,'880011','同货号候选','{}')`,[shop]);
   const aWithCandidate=await locate(shop,first.productId),bWithPack=await locate(shop,second.productId);
   assert.notEqual(aWithCandidate.linkSourceDigest,a.linkSourceDigest);
   const from=row=>({product_id:row.productId,members:members(row.members),...scoped(row)});
   const request={operation_id:randomUUID(),...scoped(a),products:[from(a),from(bWithPack)]};
   const receipt=await publish(shop,request);
   assert.deepEqual(receipt.results.map(row=>row.status),['version_conflict','published']);
   assert.equal(receipt.results[0].code,'DEPENDENCY_CONFLICT');
   assert.deepEqual(await publish(shop,request),receipt);
   await call(shop,'workspace/link-zone',{body:{operation_id:randomUUID(),product_id:first.productId,
    action:'freeze',members:members(aWithCandidate.members),...scoped(aWithCandidate)}});
   const draft=await locate(shop,first.productId);
   await api.db.query(`UPDATE ${ns}.sources SET version=version+1,attrs=attrs||'{"deletedAt":"2026-12-10"}'
    WHERE source_id='scoped-candidate'`);
   const thaw=row=>({operation_id:randomUUID(),product_id:row.productId,action:'thaw',members:members(row.members),...scoped(row)});
   assert.equal(await call(shop,'workspace/link-zone',{body:thaw(draft),status:409}),'DEPENDENCY_CONFLICT');
   const reviewed=await locate(shop,first.productId);
   assert.notEqual(reviewed.linkSourceDigest,draft.linkSourceDigest);
   await call(shop,'workspace/link-zone',{body:thaw(reviewed)});
   assert.equal((await locate(shop,first.productId)).inDraft,false);
  }
 });

 await t.test('共用输出源提交后，三家店的相关链接复核一并失效',async()=>{
  const goods='99002100',link='shared-scoped-review',old=new Map();
  for(const shop of shops){
   const row={...part,goodsId:goods};
   const doc=document(shop,link,'31',{parts:[row],actualParts:[row]});
   await create(shop,doc);
   await write(shop,hold(randomUUID(),[await replace(shop,doc.id,{price:7799})],[{product_id:link}]));
   old.set(shop,await locate(shop,link));
  }
  await call('intel','catalog/shared-sources',{status:201,body:{operation_id:randomUUID(),document:{id:goods,
   edits:{shared:{values:{name:'三店同货号候选',tax:123},restore:[]}}}}});
  for(const shop of shops){
   const previous=old.get(shop),current=await locate(shop,link);
   assert.notEqual(current.linkSourceDigest,previous.linkSourceDigest);
   const result=await publish(shop,{operation_id:randomUUID(),settingsVersion:null,sourceDigest:previous.linkSourceDigest,
    products:[{product_id:link,members:members(previous.members)}]});
   assert.equal(result.results[0].code,'DEPENDENCY_CONFLICT');
  }
 });

 await t.test('普通保存同事务挂起，冲突不留待办，重放与连续保存保留原销售稿',async()=>{
  const shop='intel',link='ordinary-save',doc=document(shop,link,'88',{spu:'881888'});
  await create(shop,doc);
  const old=await read(shop,doc.id),original=await sale(shop,link);
  const put=(body,status=200)=>call(shop,'configurations/'+doc.id,{method:'PUT',body,status});
  const body={operation_id:randomUUID(),queue_shipment:true,expected_version:old.version,
   document:{...old.document,price:7100},dependencies:old.dependencies};
  assert.equal(await put({...body,expected_version:'99'},409),'VERSION_CONFLICT');
  assert.equal(await locate(shop,link),undefined);
  const receipt=await put(body);
  assert.deepEqual(await put(body),receipt);
  assert.equal(await put({...body,queue_shipment:undefined},409),'OPERATION_REUSED');
  const latest=await read(shop,doc.id);
  await put({...body,operation_id:randomUUID(),expected_version:latest.version,dependencies:latest.dependencies,
   document:{...latest.document,price:7200}});
  assert.equal((await read(shop,doc.id)).document.price,7200);
  assert.deepEqual(await sale(shop,link),original);
  const rows=(await catalog(shop)).pendingImageFreezes.filter(row=>row.productId===link);
  assert.equal(rows.length,1);
  assert.equal(rows[0].operationId,body.operation_id);
 });
 await t.test('输入白名单、草稿冻结兼容、空链接跳过和未装迁移回退',async()=>{
  const shop='intel',draft=document(shop,'draft-only','81',{productDraft:true}),
   empty=document(shop,'empty-spu','82',{spu:'',skuId:''}),legacy=document(shop,'legacy-draft','83');
  for(const doc of [draft,empty,legacy])await create(shop,doc);
  const basis=review(await catalog(shop));
  await call(shop,'workspace/link-zone',{body:{...basis,operation_id:randomUUID(),action:'freeze',product_id:legacy.productId,
   members:[{id:legacy.id,expected_version:'1'}]}});
  const original=await bytes('intel_live',legacy.productId);
  const items=await Promise.all([draft,empty,legacy].map(doc=>replace(shop,doc.id,{price:6199})));
  const products=[draft,empty,legacy].map(doc=>({product_id:doc.productId}));
  const body=hold(randomUUID(),items,products);
  for(const bad of [null,[],{products:[]},{products:Array(501).fill(products[0])},{products:[products[0],products[0]]},
   {products:[{product_id:'..'}]},{products:[{...products[0],unknown:1}]},
   {products:[{...products[0],batch_operation_ids:['bad']}]},{products,batch_label:'x'.repeat(201)},{products,unknown:true}]){
   assert.equal(await write(shop,{...body,hold_sales_products:bad},400),'VALIDATION_FAILED');
  }
  await write(shop,body);
  const current=(await catalog(shop)).pendingImageFreezes;
  assert.equal(current.some(row=>products.some(item=>item.product_id===row.productId)),false);
  assert.deepEqual(await bytes('intel_live',legacy.productId),original);
  assert.equal(await bytes('intel_live',draft.productId),undefined);
  assert.equal(await bytes('intel_live',empty.productId),undefined);

  const product={product_id:legacy.productId,members:[{id:legacy.id,expected_version:'1'}]};
  const publishing={...basis,operation_id:randomUUID(),products:[product]};
  for(const bad of [{extra:true},{operation_id:'bad'},{settingsVersion:1},{sourceDigest:'bad'},
   {products:[]},{products:[product,product]},{products:[{...product,members:[...product.members,...product.members]}]},
   {products:[{...product,members:[{...product.members[0],extra:true}]}]},{products:[{...product,settingsVersion:'0'}]}]){
   assert.equal(await publish(shop,{...publishing,...bad},400),'VALIDATION_FAILED');
  }
  assert.equal(await call(shop,'workspace/sales-publish',{status:405}),'METHOD_NOT_ALLOWED');
  assert.equal(await call(shop,'workspace/sales-publish/extra',{body:publishing,status:405}),'METHOD_NOT_ALLOWED');
  assert.equal(await call(shop,'workspace/sales-publish',{body:publishing,status:400,query:'&extra=1'}),'INVALID_REQUEST');
  // 隔离库模拟旧服务仍只有 036，正常保存和目录读取继续可用。
  await api.db.exec('ALTER TABLE intel_live.sales_link_freezes DROP COLUMN freeze_kind');
  assert.deepEqual((await catalog(shop)).pendingImageFreezes,[]);
  assert.equal(await publish(shop,publishing,503),'NAS_SALES_PENDING_IMAGE_NOT_INSTALLED');
  const change=await replace(shop,empty.id,{price:6299});
  assert.equal(await write(shop,hold(randomUUID(),[change],[{product_id:empty.productId}]),503),'NAS_SALES_PENDING_IMAGE_NOT_INSTALLED');
  await write(shop,{operation_id:randomUUID(),changes:[change]});
 });
});
