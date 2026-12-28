// node test/detail-maps.integration.mjs <合成 SQL 目录>，只使用内存中的 PostgreSQL。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';

test('042 三店受限角色、定位与预设独立 CAS',async t=>{
 const fixture=process.argv[2],errors=[],auth=[];
 const api=await startSourceAcceptance({fixture,root:join(fixture,'detail-uploads'),
  authenticate:async(_,options)=>{auth.push(options.fresh);return {uid:fixtureActor,name:'验收员',workspaceId:fixtureWorkspace};},
  verifyError:e=>errors.push(e.message)});
 t.after(()=>api.close());
 async function call(shop,path='',body,view=''){
  const res=await fetch(api.url+'/api/v1/operations/workspace/detail-maps'+path+(shop?'?shop_id='+shop+view:''),{
   method:body?'PUT':'GET',headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json'},body:JSON.stringify(body)});
  const result=await res.json();
  assert.notEqual(result.error,'SERVICE_UNAVAILABLE',JSON.stringify(errors));
  if(body)assert.equal(auth.at(-1),true);
  return {status:res.status,...result};
 }
 for(const [path,data] of [[''],['/a'],['/a',{}],['/a/preset'],['/a/preset',{}]]){
  const r=await call('intel',path,data);
  assert.equal(r.status,503);assert.equal(r.error,'NAS_DETAIL_MAPS_NOT_INSTALLED');
 }
 assert.equal((await call('')).status,400);
 const migration=await readFile(new URL('../sql/042-detail-maps.sql',import.meta.url),'utf8');
 await api.db.exec(migration);await api.db.exec(migration);
 for(const shop of ['intel','gigabyte','jonsbo']){
  // 脚本保存必须有同店在用配置，缺失成员不再用作有效身份。
  await api.db.exec(`INSERT INTO ${shop}_live.products(shop_id,product_id) VALUES('${shop}','a'),('${shop}','b');
   INSERT INTO ${shop}_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
    SELECT id,'${shop}',id,id,'','888',100,0,'{}','{}' FROM unnest(ARRAY['a','b']) AS x(id)`);
  const request=(id='a',productId='100',expected_version=null)=>({expected_version,record_version:'digest',updated_by_name:'冒名',
   body:{schema:'doudian.detail-map.v1',shopId:shop,workbenchProductId:id,productId,spu:'888',confirmedAt:'test',
    detail:[1,2,3].map(n=>({url:'https://example.org/'+n})),start:2,counts:[1,0]}});
  const put=(v,n)=>call(shop,'/a',{...request('a','100',v),source_kind:'script_bridge',body:{...request().body,n}});
  const created=await put(null,1);
  assert.equal(created.status,200,JSON.stringify(created));
  assert.equal(created.data.updated_by_name,'验收员');assert.equal(created.data.version,'1');
  assert.equal(created.data.anchor_keys.tailAfterEnd,'https://example.org/3');
  const conflict=await call(shop,'/b',request('b'));
  assert.equal(conflict.status,409);assert.equal(conflict.error,'EXTERNAL_ID_CONFLICT');assert.equal(conflict.details.internal_id,'a');
  assert.equal((await call(shop,'/b',request('b','101'))).status,200);
  const stale=await put(null,2);
  assert.equal(stale.error,'VERSION_CONFLICT');assert.equal(stale.details.current.version,'1');
  assert.equal((await call(shop,'/a',{...request(),expected_version:undefined})).status,400);
  for(let i=1;i<=3;i++){
   const both=await Promise.all([put(i,i+1),put(String(i),i+1)]);
   assert.deepEqual(both.map(r=>r.status).sort(),[200,409]);
   assert.equal(both.find(r=>r.ok).data.previous_snapshot.n,i);
  }
  assert.equal((await call(shop,'/a')).data.version,'4');
  const preset={body:{counts:[1,0],skippedConfigIds:[]},expected_version:null};
  assert.equal((await call(shop,'/a/preset',preset)).data.version,'1');
  assert.equal((await call(shop,'/a/preset',preset)).status,409);
  assert.equal((await call(shop,'/a/preset',{...preset,expected_version:'1'})).status,200);
  assert.equal((await call(shop,'/a/preset')).data.version,'2');
  const summary=await call(shop,'',undefined,'&view=summary'),full=await call(shop,'',undefined,'&view=full');
  assert.equal(summary.data.records.length,2);assert.equal(summary.data.records[0].body,undefined);
  assert.equal(full.data.records[0].body.n,4);assert.equal(full.data.presets[0].version,'2');
  // 在同一个受限角色下验证无身份读不到，绑定后仍不能越店写。
  const db=await api.databases.get(shop).connect();
  try{
   await db.query('BEGIN');
   const [role]=(await db.query('SELECT current_user AS name')).rows;
   assert.equal(role.name,'diy_api_'+shop+'_production');
   assert.equal((await db.query('SELECT * FROM intel_live.detail_maps')).rows.length,0);
   await db.query("SELECT set_config('intel_live.catalog_workspace',$1,true),set_config('intel_live.catalog_uid',$2,true)",[fixtureWorkspace,fixtureActor]);
   assert.equal((await db.query('SELECT * FROM intel_live.detail_map_presets')).rows.length,1);
   await assert.rejects(db.query("UPDATE intel_live.detail_maps SET shop_id='other'"),{code:'42501'});
  }finally{await db.query('ROLLBACK');db.release();}
 }
});
