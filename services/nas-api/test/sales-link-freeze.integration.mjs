// 三店使用独立内存 PostgreSQL、真实店铺角色和 NAS HTTP 写入口，通过 TLS 读取匿名销售快照。
// node test/sales-link-freeze.integration.mjs <合成 SQL 目录> <测试 key> <测试 cert> <测试 CA>
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {request} from 'node:https';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {serve} from '../src/http.mjs';
import {createLanSalesSnapshot} from '../src/lan-sales-snapshot.mjs';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';

const [fixture,keyFile,certFile,caFile]=process.argv.slice(2);
const product='sales-freeze-fixture',spu='860001',oldSku='860101',nextSku='860102';
const emptyDeps={sources:{},costs:{}};
function draftDocument(shop,id,overrides={}){
 const part={lineId:'fixture-cpu',slot:'CPU',name:'原配 CPU',goodsId:'860111',qty:1};
 return {id,shopId:shop,productId:product,product:'待审核整机',name:'配置1',spu,skuId:oldSku,workspaceOrder:3.5,price:5999,
  parts:[part],actualParts:[part],addons:[{slot:'CPU',text:'+300元升级处理器',goodsId:'860222',qty:1,
   priceCents:30000,items:[{goodsId:'860222',qty:1}]}],...overrides};
}

test('三店销售冻结、草稿保存及整链移回，以真实角色读写独立数据库',async t=>{
 assert.ok(fixture&&keyFile&&certFile&&caFile,'需要合成 fixture 和本机测试 TLS 文件');
 const tls={key:await readFile(keyFile),cert:await readFile(certFile),network:'127.0.0.1',prefix:32},ca=await readFile(caFile);
 const errors=[],api=await startSourceAcceptance({fixture,root:join(fixture,'freeze-test-uploads'),
  authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace}),verifyError:error=>errors.push(error.message)});
 let sales;
 async function restartSales(){
  if(sales)await new Promise(resolve=>sales.close(resolve));
  sales=serve({lanSalesSnapshot:createLanSalesSnapshot(api.databases,{refreshMs:0})},tls);
  await new Promise((resolve,reject)=>{sales.once('error',reject);sales.listen(0,'127.0.0.1',resolve);});
 }
 const getSales=path=>new Promise((resolve,reject)=>{
  const req=request({hostname:'127.0.0.1',port:sales.address().port,path,ca,headers:{'accept-encoding':'gzip'}},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);res.on('end',()=>{
    const buffer=Buffer.concat(chunks);
    if(res.statusCode!==200)return reject(Error('销售接口 '+res.statusCode+': '+buffer.toString()));
    resolve(buffer);
   });
  });req.on('error',reject);req.end();
 });
 async function readSales(stage=null){
  const manifest=JSON.parse(await getSales('/sales-snapshot/v1/manifest'));
  const gzip=await getSales('/sales-snapshot/v1/snapshot?revision='+encodeURIComponent(manifest.revision));
  const raw=gunzipSync(gzip),hash=b=>createHash('sha256').update(b).digest('hex');
  assert.equal(hash(raw),manifest.snapshot_sha256);assert.equal(hash(gzip),manifest.gzip_sha256);
  assert.equal(gzip.length,manifest.gzip_size_bytes);
  // 显式指定时导出实际 HTTPS 返回的合成测试包，供大象的独立 SQLite/报价验收使用。
  if(stage&&process.env.NAS_FREEZE_TEST_PACKAGES){
   const dest=join(process.env.NAS_FREEZE_TEST_PACKAGES,stage);await mkdir(dest,{recursive:true});
   await writeFile(join(dest,'manifest.json'),JSON.stringify(manifest));
   await writeFile(join(dest,'snapshot.json.gz'),gzip);
  }
  return JSON.parse(raw);
 }
 async function call(shop,path,{body,method=body?'POST':'GET',status=200}={}){
  const r=await fetch(api.url+'/api/v1/operations/'+path+'?shop_id='+shop,{method,
   headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  const v=await r.json();assert.ok([].concat(status).includes(r.status),JSON.stringify({shop,path,status:r.status,expected:status,v,sqlError:errors.at(-1)}));return v.data??v.error;
 }
 const create=(shop,doc,status=201)=>call(shop,'configurations',{body:{operation_id:randomUUID(),document:doc,dependencies:emptyDeps},status});
 const read=(shop,id)=>call(shop,'configurations/'+id);
 const save=(shop,detail,changes,status=200)=>call(shop,'configurations/'+detail.document.id,{method:'PUT',status,body:{
  operation_id:randomUUID(),expected_version:detail.version,document:{...detail.document,...changes},dependencies:detail.dependencies}});
 const zone=(shop,body,status=200)=>call(shop,'workspace/link-zone',{body,status});
 const makeZone=async(shop,action,ids,link=product)=>{
  const {settingsVersion,sourceDigest}=await call(shop,'workspace-catalog');
  assert.match(sourceDigest,/^[a-f0-9]{32}$/);
  const members=[];
  for(const id of ids)members.push({id,expected_version:(await read(shop,id)).version});
  return {operation_id:randomUUID(),product_id:link,action,members,settingsVersion,sourceDigest};
 };
 const visible=(snapshot,shop,link=product)=>snapshot.configurations.filter(row=>row.shop_id===shop&&row.product_id===link);
 try{
  await restartSales();
  for(const shop of ['intel','gigabyte','jonsbo'])await t.test(shop+' 锁住旧报价，移回采用整组新版',async()=>{
   const id='sale-1',removed='sale-remove',added='sale-new',historical='old-draft';
   await create(shop,draftDocument(shop,historical,{productId:'historical',productDraft:true,skuId:'860199'}));
   await create(shop,draftDocument(shop,id));
   await create(shop,draftDocument(shop,removed,{name:'配置2',skuId:'860103',workspaceOrder:4}));
   const baseline=await readSales(shop+'-baseline'),oldRows=visible(baseline,shop);
   assert.equal(visible(baseline,shop,'historical').length,0);
   assert.deepEqual(oldRows.map(c=>c.configuration_id),[id,removed]);
   assert.equal(oldRows[0].arrival_price_cents,599900);
   assert.equal(oldRows[0].addons[0].additional_price_cents,30000);
   assert.deepEqual(oldRows[0].addons[0].original_targets,[{line_id:'fixture-cpu',goods_id:'860111',qty:1}]);
   assert.deepEqual(oldRows[0].display_parts[0].addon_keys,[oldRows[0].addons[0].addon_key]);

   const freeze=await makeZone(shop,'freeze',[id,removed]);
   freeze.members[0].workspaceOrder=12;freeze.members[1].workspaceOrder=13;
   const receipt=await zone(shop,freeze);
   assert.deepEqual(await zone(shop,freeze),receipt);
   assert.deepEqual(await call(shop,'workspace/receipts/'+freeze.operation_id),receipt);
   // 未绑定运营身份的店铺运行角色可见冻结内容，但不能撤销记录。
   const anonymous=await api.databases.get(shop).connect();
   try{
    await anonymous.query('BEGIN');
    const stored=await anonymous.query('SELECT content_text FROM intel_live.sales_link_freezes WHERE product_id=$1',[product]);
    assert.deepEqual(JSON.parse(stored.rows[0].content_text),oldRows);
    assert.equal((await anonymous.query('DELETE FROM intel_live.sales_link_freezes WHERE product_id=$1 RETURNING product_id',[product])).rows.length,0);
   }finally{await anonymous.query('ROLLBACK');anonymous.release();}
   await restartSales();
   assert.equal((await readSales(shop+'-frozen')).revision,baseline.revision);
   const detail=await read(shop,id);assert.equal(detail.document.productDraft,true);
   const changedPart={...detail.document.actualParts[0],goodsId:'860333',name:'新配 CPU',qty:2};
   await save(shop,detail,{price:6199,skuId:nextSku,parts:[changedPart],actualParts:[changedPart],
    addons:detail.document.addons.map(a=>({...a,priceCents:20000,text:'+200元升级处理器'}))});
   const archived=await read(shop,removed);
   const archivedReceipt=await call(shop,'configurations/'+removed+'/archive',{body:{operation_id:randomUUID(),expected_version:archived.version}});
   // 模拟回收站已清理：底表的配置 ID 空出来，冻结版本的销售 ID 仍归属于原链。
   const purged=await call(shop,'workspace/configurations',{body:{operation_id:randomUUID(),changes:[
    {id:removed,action:'purge',expected_version:archivedReceipt.version}]}});
   assert.equal(purged.changes[0].purged,true);
   assert.equal(await create(shop,draftDocument(shop,removed,{productId:'id-competitor',skuId:'860105'}),409),'CONFIGURATION_EXISTS');
   await restartSales();
   assert.deepEqual(visible(await readSales(),shop),oldRows);
   // 直接新建也应继承目标链区域；即使同时填齐销售字段，新增套在组长确认前不可见。
   await create(shop,draftDocument(shop,added,{skuId:'860104',name:'配置2',productDraft:false,workspaceOrder:13}));
   assert.equal((await read(shop,added)).document.productDraft,true);
   assert.equal(await create(shop,draftDocument(shop,'competing',{productId:'another',skuId:oldSku}),409),'SKU_ALREADY_USED');
   const oldAfterEdits=await readSales(shop+'-edits');
   assert.deepEqual(visible(oldAfterEdits,shop),oldRows);assert.equal(oldAfterEdits.revision,baseline.revision);
   const thaw=await makeZone(shop,'thaw',[id,added]);
   // 读取复核依据后在独立目录修改来源版本；快照仍然保留原价，原复核请求须报冲突。
   await api.db.exec("UPDATE "+shop+"_live.sources SET version=version+1 WHERE source_id='fixture-local'");
   await zone(shop,thaw,409);
   assert.deepEqual(visible(await readSales(),shop),oldRows);
   const fresh=await makeZone(shop,'thaw',[id,added]);
   await zone(shop,{...fresh,members:[fresh.members[0]]},409);
   // 模拟历史脏数据：第二套的商品标识齐全但名称失效，大象会跳过它，整组切换必须回滚。
   await api.db.query("UPDATE "+shop+"_live.configurations SET name='',fields=fields-'shortName' WHERE configuration_id=$1",[added]);
   await zone(shop,fresh,409);
   assert.deepEqual(visible(await readSales(),shop),oldRows);
   await api.db.query("UPDATE "+shop+"_live.configurations SET name='配置2' WHERE configuration_id=$1",[added]);
   await zone(shop,fresh);
   const live=await readSales(shop+'-thaw'),newRows=visible(live,shop),next=newRows.find(c=>c.configuration_id===id);
   assert.notEqual(live.revision,baseline.revision);
   assert.deepEqual(newRows.map(c=>c.configuration_id),[id,added]);
   assert.deepEqual([next.sku_id,next.arrival_price_cents,next.actual_parts[0].goods_id,next.actual_parts[0].qty,
    next.addons[0].additional_price_cents],[nextSku,619900,'860333',2,20000]);
   assert.equal(next.workspace_order,12);
   assert.equal((await read(shop,id)).document.productDraft,false);
   assert.equal(visible(live,shop,'historical').length,0);
   // 再冻结和显式整链删除覆盖下一轮生命周期；恢复的第一套必须仍待审核。
   await zone(shop,await makeZone(shop,'freeze',[id,added]));
   assert.deepEqual(visible(await readSales(),shop),newRows);
   const del=await makeZone(shop,'delete',[id,added]);
   await call(shop,'workspace/configurations',{status:409,body:{operation_id:randomUUID(),changes:del.members.map(m=>({...m,action:'archive'}))}});
   await zone(shop,del);
   assert.equal(visible(await readSales(),shop).length,0);
   const version=(await call(shop,'workspace/receipts/'+del.operation_id)).changes.find(row=>row.configuration_id===id).version;
   await call(shop,'configurations/'+id+'/restore',{body:{operation_id:randomUUID(),expected_version:version}});
   assert.equal((await read(shop,id)).document.productDraft,true);
   assert.equal(visible(await readSales(),shop).length,0);
  });
  await t.test('三店套模板、跨区域恢复和版本冲突后仍完整供数',async()=>{
   for(const shop of ['intel','gigabyte','jonsbo']){
    const link='region-regression',root='region-a',sibling='region-b',fromTemplate=randomUUID();
    await create(shop,draftDocument(shop,root,{productId:link,skuId:'880501'}));
    await create(shop,draftDocument(shop,sibling,{productId:link,skuId:'880502'}));
    const archive=async id=>call(shop,'configurations/'+id+'/archive',{body:{
     operation_id:randomUUID(),expected_version:(await read(shop,id)).version}});
    const restore=(id,version)=>call(shop,'configurations/'+id+'/restore',{body:{operation_id:randomUUID(),expected_version:version}});
    // 从链接区归档的成员，恢复时目标链已进草稿；从草稿归档的成员随后恢复到链接区。
    const wasLive=await archive(sibling),before=await readSales();
    const freeze=await makeZone(shop,'freeze',[root],link);await zone(shop,freeze);
    assert.equal(await zone(shop,{...freeze,action:'thaw'},409),'OPERATION_REUSED');
    await restore(sibling,wasLive.version);assert.equal((await read(shop,sibling)).document.productDraft,true);
    const template=await call(shop,'catalog/templates/fixture-template'),target=await read(shop,root);
    const applied=await call(shop,'catalog/templates/fixture-template/apply',{body:{operation_id:randomUUID(),expected_version:template.version,
     target_product_id:link,target_configuration_id:root,expected_target_version:target.version,selection:[{source_id:'fixture-overlap',id:fromTemplate}]}});
    assert.deepEqual(applied.document.configuration_ids,[fromTemplate]);
    assert.equal((await read(shop,fromTemplate)).document.productDraft,true);
    const wasDraft=await archive(sibling),stale=await makeZone(shop,'thaw',[root,fromTemplate],link);
    await save(shop,target,{price:6499});
    assert.equal(await zone(shop,stale,409),'VERSION_CONFLICT');
    const settingsChanged=await makeZone(shop,'thaw',[root,fromTemplate],link);
    await call(shop,'workspace/settings',{body:{operation_id:randomUUID(),changes:[{
     id:shop,action:'replace',expected_version:settingsChanged.settingsVersion,fields:{serviceText:'复核期间已更新'}}]}});
    assert.equal(await zone(shop,settingsChanged,409),'DEPENDENCY_CONFLICT');
    assert.deepEqual(visible(await readSales(),shop,link),visible(before,shop,link));
    await zone(shop,await makeZone(shop,'thaw',[root,fromTemplate],link));
    await restore(sibling,wasDraft.version);assert.notEqual((await read(shop,sibling)).document.productDraft,true);
    const publicRows=visible(await readSales(),shop,link);
    assert.deepEqual(new Set(publicRows.map(row=>row.configuration_id)),new Set([root,sibling,fromTemplate]));
   }
  });
  await t.test('两个链接同时争用冻结 SKU，释放后只有一条获得占用',async()=>{
   const shop='jonsbo',link='sku-owner',id='sku-owner-1',sku='881201';
   await create(shop,draftDocument(shop,id,{productId:link,skuId:sku}));
   await zone(shop,await makeZone(shop,'freeze',[id],link));
   await save(shop,await read(shop,id),{skuId:'881202'});
   const candidate=n=>draftDocument(shop,'challenger-'+n,{productId:'challenger-link-'+n,skuId:sku});
   const conflicts=await Promise.all([create(shop,candidate(1),409),create(shop,candidate(2),409)]);
   assert.deepEqual(conflicts,['SKU_ALREADY_USED','SKU_ALREADY_USED']);
   await zone(shop,await makeZone(shop,'thaw',[id],link));
   const results=await Promise.all([create(shop,candidate(1),[201,409]),create(shop,candidate(2),[201,409])]);
   assert.equal(results.filter(r=>r==='SKU_ALREADY_USED').length,1);
   const snapshot=await readSales();
   assert.equal(snapshot.configurations.filter(c=>c.shop_id===shop&&c.spu===spu&&c.sku_id===sku).length,1);
  });
  await t.test('旧版整组移动保留原价，夹带改价被拒绝',async()=>{
   const shop='intel',id='legacy-freeze',productId='legacy-link';
   await create(shop,draftDocument(shop,id,{productId,skuId:'880101'}));
   const legacy=(detail,productDraft,extra={})=>({operation_id:randomUUID(),
    group:{product_id:productId,configuration_ids:[id]},changes:[{id,action:'replace',expected_version:detail.version,
     dependencies:detail.dependencies,document:{...detail.document,productDraft,...extra}}]});
   const before=await readSales(),detail=await read(shop,id);
   await call(shop,'workspace/configurations',{body:legacy(detail,true)});
   assert.equal((await readSales()).revision,before.revision);
   const frozen=await read(shop,id);
   await call(shop,'workspace/configurations',{body:legacy(frozen,false,{price:111}),status:409});
   assert.deepEqual(visible(await readSales(),shop,productId),visible(before,shop,productId));
   await call(shop,'workspace/configurations',{body:legacy(frozen,false)});
   assert.equal((await read(shop,id)).document.productDraft,false);
  });
  await t.test('101 套超过 1 MiB 的整链通过一次轻量请求切换',async()=>{
   const shop='gigabyte',link='large-fixture';
   // SQL 只用来准备大样本；两个切区都走与菜单、拖拽相同的 HTTP 写入口。
   await api.db.query('INSERT INTO gigabyte_live.products VALUES($1,$2)',[shop,link]);
   await api.db.query(`INSERT INTO gigabyte_live.configurations(configuration_id,shop_id,product_id,name,spu,sku,workspace_order,workbench_price_cents,fields,design)
    SELECT 'large-'||n,$1,$2,'配置'||n,'890001',('890000'::int+n)::text,40+n,500000,
      jsonb_build_object('internalTestNote',repeat('x',12000)),'{}'::jsonb FROM generate_series(1,101) n`,[shop,link]);
   const original=await readSales(),expected=visible(original,shop,link);assert.equal(expected.length,101);
   const rawDocs=await api.db.query(`SELECT SUM(octet_length(document::text)) AS bytes FROM gigabyte_live.configuration_documents
     WHERE document->>'productId'=$1`,[link]);assert.ok(Number(rawDocs.rows[0].bytes)>1048576);
   const ids=expected.map(value=>value.configuration_id),freeze=await makeZone(shop,'freeze',ids,link);
   assert.ok(Buffer.byteLength(JSON.stringify(freeze))<16384);
   const receipt=await zone(shop,freeze);assert.equal(receipt.changes.length,101);
   assert.equal((await readSales()).revision,original.revision);
   await zone(shop,await makeZone(shop,'thaw',ids,link));
   assert.deepEqual(visible(await readSales(),shop,link).map(c=>c.configuration_id),ids);
  });
 }finally{
  if(sales)await new Promise(resolve=>sales.close(resolve));await api.close();
 }
});
