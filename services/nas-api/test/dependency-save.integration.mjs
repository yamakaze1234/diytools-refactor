/** 合成三店集成：只改变关联来源/成本时自动接续，同配置并发保存仍严格拒绝。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {join} from 'node:path';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';
import {createNasApiClient} from '../../../apps/desktop/public/workbench/nas-api-client.js';
import {createNasDraftController,nasDependencies} from '../../../apps/desktop/public/workbench/nas-draft-controller.js';
const fixture=process.argv[2];if(!fixture)throw Error('请指定合成 fixture 目录');
const memory=()=>{const values=new Map();return {get length(){return values.size;},key:i=>[...values.keys()][i],getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};};
test('三店真实 HTTP：旧草稿、成本/来源更新、跟随新增加购、同配置并发与无效来源',async()=>{
 const api=await startSourceAcceptance({fixture,root:join(fixture,'dependency-integration-uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
 try{
  for(const shopId of ['intel','gigabyte','jonsbo']){
   const client=createNasApiClient({shopId,nativeRequest:(path,options)=>fetch(api.url+path,{...options,headers:{...options.headers,'x-workbench-deployment':fixtureDeployment}})});
   client.bindIdentity(fixtureWorkspace,fixtureActor);
   const id='fixture-overlap',storage=memory(),build=()=>createNasDraftController({client,storage,shopId,endpointId:'integration'});
   const a=build();await a.open(id);const old=a.read();a.edit({...old.document,name:'本机仅修改文案'});
   await api.db.query(`UPDATE ${shopId}_live.costs SET erp=erp+1,version=version+1 WHERE goodsid='100001'`);
   await api.db.query(`UPDATE ${shopId}_live.sources SET version=version+1,attrs=attrs||'{"deletedAt":"2026-11-24T00:00:00Z"}' WHERE source_id='fixture-local'`);
   assert.equal((await client.detail(id)).version,old.version);
   const reopened=build();await reopened.open(id);const receipt=await reopened.save();assert.equal(receipt.dependenciesRefreshed,true);
   assert.equal((await client.detail(id)).document.name,'本机仅修改文案');assert.equal(storage.length,0);
   // 新增跟随组后，来源再新增商品；依赖计算必须包括来源展开的最新商品。
   await api.db.query(`INSERT INTO ${shopId}_live.costs(goodsid,owner_shop,shared,erp,tax,attrs) VALUES('9900553',$1,false,30,31,'{}')`,[shopId]);
   await api.db.query(`UPDATE ${shopId}_live.sources SET version=version+1,attrs=attrs-'deletedAt'||'{"addonText":"新跟随方案","addonGoodsId":"9900553","addonPriceCents":9900,"addonQty":1}' WHERE source_id='fixture-local'`);
   const current=await client.detail(id),document={...current.document,addons:[{sourceId:'fixture-local',followPolicy:'follow',followAll:true,text:'',items:[]}]};
   const dependencies=await nasDependencies(client,document,current.dependencies);assert.ok(dependencies.costs['9900553']);
   await client.save('replace',id,{operation_id:crypto.randomUUID(),expected_version:current.version,document,dependencies:await nasDependencies(client,document)});
   const concurrent=build();await concurrent.open(id);concurrent.edit({...concurrent.read().document,name:'A 的草稿'});
   const b=await client.detail(id);await client.save('replace',id,{operation_id:crypto.randomUUID(),expected_version:b.version,dependencies:b.dependencies,document:{...b.document,name:'B 已保存'}});
   await api.db.query(`UPDATE ${shopId}_live.costs SET version=version+1,erp=erp+1 WHERE goodsid='100001'`);
   await assert.rejects(concurrent.save(),{code:'VERSION_CONFLICT'});assert.equal((await client.detail(id)).document.name,'B 已保存');assert.equal(concurrent.read().document.name,'A 的草稿');
   const otherStorage=memory();
   const fresh=createNasDraftController({client,storage:otherStorage,shopId,endpointId:'invalid'});await fresh.open(id);
   fresh.edit({...fresh.read().document,parts:[...fresh.read().document.parts,{lineId:'new-invalid',slot:'内存',name:'归档来源',goodsId:'',qty:1,sourceId:'invalid-archived'}]});
   await api.db.query(`INSERT INTO ${shopId}_live.sources(source_id,owner_shop,shared,goodsid,name,attrs) VALUES('invalid-archived',$1,false,'','归档来源','{"deletedAt":"2026-11-24T00:00:00Z"}')`,[shopId]);
   await assert.rejects(fresh.save(),{code:'INVALID_DEPENDENCY'});assert.equal(fresh.read().pending,null);
  }
 }finally{await api.close();}
});

test('三店事务校验被换掉的旧件、缺失的新成本、候选变化和独立服务承诺',async()=>{
 const api=await startSourceAcceptance({fixture,root:join(fixture,'observed-integration-uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
 try{
  for(const shopId of ['intel','gigabyte','jonsbo']){
   const ns=shopId+'_live',id='fixture-overlap';
   const client=createNasApiClient({shopId,nativeRequest:(path,options)=>fetch(api.url+path,{...options,headers:{...options.headers,'x-workbench-deployment':fixtureDeployment}})});
   client.bindIdentity(fixtureWorkspace,fixtureActor);
   const initial=await client.detail(id),catalog=await client.workspaceCatalog(),oldCost=catalog.costVersions['100001'];
   assert.equal(catalog.sourceVersions['fixture-local'],initial.dependencies.sources['fixture-local']);
   const newPart={lineId:'new',name:'隔离候选',slot:'CPU',goodsId:'99002101',qty:1};
   const document={...initial.document,parts:[newPart],actualParts:[newPart],addons:[]};
   const empty={sources:{},costs:{}};
   const submit=(observed,dependencies=empty)=>client.workspaceWrite('configurations',{operation_id:crypto.randomUUID(),
    changes:[{id,action:'replace',document,expected_version:initial.version,dependencies,observed}]});
   const changed=()=>client.detail(id).then(row=>assert.equal(row.version,initial.version));
   await api.db.query(`UPDATE ${ns}.costs SET version=version+1 WHERE goodsid='100001'`);
   await assert.rejects(submit({costs:{'100001':oldCost}}),error=>error.code==='DEPENDENCY_CONFLICT'&&error.details.resource_id==='100001');
   await changed();
   await api.db.query(`INSERT INTO ${ns}.costs(goodsid,owner_shop,shared,erp,tax,attrs) VALUES('99002101',$1,false,NULL,NULL,'{}')`,[shopId]);
   await assert.rejects(submit({costs:{'99002101':null}}),{code:'DEPENDENCY_CONFLICT'});
   await changed();
   await api.db.query(`INSERT INTO ${ns}.sources(source_id,owner_shop,shared,goodsid,name,attrs)
    VALUES('new-candidate',$1,false,'99002101','隔离候选','{}')`,[shopId]);
   const latest=await client.workspaceCatalog();
   await assert.rejects(submit({candidates:{'99002101':{}}},{sources:{},costs:{'99002101':latest.costVersions['99002101']}}),{code:'DEPENDENCY_CONFLICT'});
   await changed();
   await api.db.query(`UPDATE ${ns}.sources SET attrs=attrs||'{"deletedAt":"2026-12-01"}',version=version+1 WHERE source_id='fixture-local'`);
   assert.equal((await client.workspaceCatalog()).sourceArchives['fixture-local'],true);
   const originalService='官方直营 | 直播装机 | 顺丰包邮 | 保价双十一';
   await api.db.query(`UPDATE ${ns}.configurations SET design=design||jsonb_build_object('modules',$2::jsonb) WHERE configuration_id=$1`,
    [id,JSON.stringify([{type:'service',text:originalService,visible:false},{type:'service',text:'手工服务'},{type:'parts',visible:true}])]);
   const serviceBody={operation_id:crypto.randomUUID(),changes:[{id,action:'service',expected_version:initial.version,
    previous_service:'官方直营 | 直播装机 | 顺丰包邮 | 保价双11',service:'本店新承诺'}]};
   const result=await client.workspaceWrite('configurations',serviceBody);
   const updated=await client.detail(id);
   assert.deepEqual(updated.document.parts,initial.document.parts);
   assert.deepEqual(updated.document.actualParts,initial.document.actualParts);
   assert.deepEqual(updated.document.modules,[{type:'service',text:'本店新承诺',visible:false},{type:'service',text:'手工服务'},{type:'parts',visible:true}]);
   assert.deepEqual(await client.workspaceWrite('configurations',serviceBody),result);
   await assert.rejects(client.workspaceWrite('configurations',{...serviceBody,operation_id:crypto.randomUUID(),
    changes:[{...serviceBody.changes[0],expected_version:updated.version,document}]}),{code:'VALIDATION_FAILED'});
  }
 }finally{await api.close();}
});
