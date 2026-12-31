// 只连接本进程的合成 PostgreSQL 和随机环回端口。成功证明仅在测试作用域内注入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {attach} from '../tools/detail-map-acceptance.mjs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';
import {prepareTrial,trialMap} from './detail-owner-fixture.mjs';
import {bridgeLookup,bridgeDecision,formatDetailLabError,ownerOf,plan} from '../../../apps/desktop/public/workbench/detail-map-model.js';

test('同店定位归属 · 旧 20 套归档，新 13 套只选当前 31 图的第 6–18 张',async t=>{
 const fixture=process.argv[2],member={uid:fixtureActor,name:'合成',workspaceId:fixtureWorkspace};
 let fail=false;
 const api=await startSourceAcceptance({fixture,root:join(fixture,'owner-uploads'),prepareAccess:prepareTrial,
  authenticate:async()=>member,beforeCommit:async()=>{if(fail)throw Error('合成事务中断');}});
 t.after(()=>api.close());
 const {db}=api,external='970063',shop='intel';
 const setup=async(id,count,base)=>db.exec(`INSERT INTO intel_live.products(shop_id,product_id) VALUES ('intel','${id}');
  INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
   SELECT '${id}-'||n,'intel','${id}','配置'||n,(${base}+n)::text,'970063',n,1000,'{"product":"合成 G63 ${id}"}','{}' FROM generate_series(1,${count}) n`);
 const request=(id,count,base,start,total=31)=>({
  expected_version:null,record_version:'synthetic-'+id,body:{schema:'doudian.detail-map.v1',shopId:shop,shop:'合成',
   workbenchProductId:id,productId:external,spu:external,confirmedAt:'合成验收',reviewedDifferences:true,start,counts:[count,0],
   skus:Array.from({length:count},(_,i)=>({skuId:String(base+i+1)})),
   detail:plan(Array.from({length:total},(_,i)=>({url:'https://trial.invalid/'+id+'/'+(i+1)})),start,[count,0])
    .map(r=>({...r,configId:r.number?id+'-'+r.number:null}))}});
 const old=request('old',20,1000,2),next=request('new',13,2000,6);
 async function call(path,body,method='PUT',target=shop){
  const res=await fetch(api.url+'/api/v1/operations/workspace/'+path+'?shop_id='+target+(path==='detail-maps'?'&view=full':''),{
   method:body?method:'GET',headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json'},body:JSON.stringify(body)});
  return {status:res.status,...await res.json()};
 }
 const get=async()=>{
  const data=(await call('detail-maps')).data;
  for(const key of ['records','archived'])data[key]=data[key].filter(r=>!r.internal_id.startsWith('pipe'));
  return data;
 };
 const snapshot=async()=>JSON.stringify((await db.query(`SELECT * FROM intel_live.detail_maps WHERE internal_id IN ('old','new') ORDER BY internal_id`)).rows);
 const post=(path,b)=>call(path,b,'POST');
 const summaries=(id,n)=>Array.from({length:n},(_,i)=>({id:id+'-'+(i+1),shopId:shop,productId:id,product:id,name:'配置'+(i+1),
  spu:external,skuId:String((id==='old'?1000:2000)+i+1),workspaceOrder:i+1}));
 const bridge=data=>({shopId:shop,payload:next.body,records:Object.fromEntries(data.records.map(r=>[r.internal_id,r.body])),uncertain:data.uncertain});
 // 只带布尔类型的旧模板也必须出现在工作区摘要，供定位端明确排除。
 await setup('template',1,3000);
 await db.exec(`UPDATE intel_live.configurations SET fields='{"isTemplate":true}',spu='' WHERE product_id='template'`);
 const index=await fetch(api.url+'/api/v1/operations/workspace-index?shop_id=intel',{
  headers:{'x-workbench-deployment':fixtureDeployment}});
 assert.equal(index.status,200);
 assert.equal((await index.json()).data.summaries.find(row=>row.productId==='template').isTemplate,true);
 await setup('old',20,1000);
 const stored=await call('detail-maps/old',old);
 assert.equal(stored.status,200,JSON.stringify(stored).slice(0,240));
 await setup('new',13,2000);
 const busy=await call('detail-maps/new',next);
 assert.equal(busy.status,409);assert.match(formatDetailLabError({...busy,code:busy.error}),/合成 G63 old/);
 assert.equal((await call('detail-maps/old/preset',{body:{counts:[20,0]},expected_version:null})).status,200);
 const all=[...summaries('old',20),...summaries('new',13)];
 assert.equal(bridgeLookup(bridge(await get()),all).productName,'old');
 assert.equal(bridgeLookup(bridge({records:[]}),all).status,'ambiguous');
 await db.exec("INSERT INTO jonsbo_live.products(shop_id,product_id) VALUES('jonsbo','old'); INSERT INTO jonsbo_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design) VALUES('cross','jonsbo','old','跨店','999','970063',1,0,'{}','{}')");
 const cross=structuredClone(old);cross.body.shopId='jonsbo';
 assert.equal((await call('detail-maps/old',cross,'PUT','jonsbo')).status,200);
 const one=(action,version,id='old-1')=>post('configurations',{operation_id:randomUUID(),changes:[{id,action,expected_version:version}]});
 const part=await one('archive','1');
 assert.equal(part.status,200,JSON.stringify(part));
 const partial=await get();
 assert.equal(partial.records.length,1);assert.equal(bridgeLookup(bridge(partial),all.slice(1)).productName,'old');
 // 旧链仍是唯一归属；新链的 SKU 和图序与之不符，不能自动写入。
 const decision=bridgeDecision(bridge(partial),all.slice(1));
 assert.equal(decision.id,'old');assert.equal(decision.status,'pending_review');
 const members=async()=>(await db.query("SELECT configuration_id AS id,version::text AS expected_version FROM intel_live.configurations WHERE product_id='old' AND archived_at IS NULL ORDER BY configuration_id")).rows;
 const deletion={operation_id:randomUUID(),action:'delete',product_id:'old',sourceDigest:'0'.repeat(32),settingsVersion:null,
  members:await members()};
 const before=await snapshot();
 fail=true;const interrupted=await post('link-zone',deletion);fail=false;assert.ok(interrupted.status>=500,JSON.stringify(interrupted));assert.deepEqual(await members(),deletion.members);
 assert.equal(await snapshot(),before);assert.equal((await get()).records.length,1);
 const removed=await post('link-zone',deletion);assert.equal(removed.status,200,JSON.stringify(removed));
 let after=await snapshot();assert.equal((await post('link-zone',deletion)).status,200);
 const history=await get();
 assert.equal(history.records.length,0);assert.equal(history.archived[0].external_id,external);
 assert.deepEqual(history.archived[0].body,old.body);assert.equal(history.archived[0].released,true);
 assert.equal(history.presets.length,1);assert.equal((await call('detail-maps/old')).data,null);
 assert.equal(await trialMap(db,shop,'old'),null);
 assert.equal((await call('detail-maps/old',undefined,'GET','jonsbo')).data.external_id,external);
 assert.equal(bridgeLookup(bridge(history),summaries('new',13)).configs.length,13);
 for(const source_kind of ['manual_ui','script_bridge','local_import','replace_commit']){
  const blocked=await call('detail-maps/new',{...next,source_kind,cleared:true,verify:true});
  assert.equal(blocked.status,409);assert.equal(blocked.details.pending_review,true);
 }
 assert.equal(await snapshot(),after);
 const review=(mode,review={},v=next)=>call('detail-maps/new/'+mode,{...v,source_kind:'manual_ui',review});
 const flags={allMachinesChecked:true,noOutstanding:true,oldClientsStopped:true};
 // 客户端自报身份无法替代当前认证成员。
 member.uid='unknown';assert.equal((await review('inspect',{uid:fixtureActor})).status,403);member.uid=fixtureActor;
 const inspection=await review('inspect');
 assert.equal(inspection.status,200,JSON.stringify(inspection));
 const approve=async()=>{
  const info=await review('inspect');
  const issued=await review('approve',{fingerprint:info.data.fingerprint,...flags});
  assert.equal(issued.status,200,JSON.stringify(issued));return issued.data;
 };
 assert.equal((await review('approve',{...inspection.data,...flags,noOutstanding:false})).status,409);
 const wrong=structuredClone(next);wrong.body.detail[5].configId='old-1';
 assert.equal((await review('inspect',{},wrong)).status,409);
 // 既有未标记归档也只投影为历史；读取不触碰任何版本，归档后冻结仍属待核。
 await db.exec("UPDATE intel_live.detail_maps SET external_id='970063' WHERE internal_id='old'");
 const staleSnapshot=await snapshot();
 assert.equal((await get()).archived[0].released,false);assert.equal(await snapshot(),staleSnapshot);
 await db.query("INSERT INTO intel_live.sales_link_freezes(shop_id,product_id,operation_id,content_text,content_sha256,sort_keys) VALUES('intel','old',$1,'[]',$2,'{}')",[randomUUID(),'0'.repeat(64)]);
 assert.equal((await review('inspect')).status,409);
 assert.equal(bridgeLookup(bridge(await get()),all).status,'ambiguous');
 await db.exec("DELETE FROM intel_live.sales_link_freezes WHERE product_id='old'; UPDATE intel_live.detail_maps SET external_id='archived:970063:old' WHERE internal_id='old'");
 // 浏览器实际使用隔离 IndexedDB、人工核验对话框和试用包同一管道，仅接管独立合成样本。
 await exerciseBrowser(api,request,setup);after=await snapshot();
 const expired=await approve();
 await db.query("UPDATE intel_live.workspace_receipts SET created_at=now()-interval '5 minutes' WHERE operation_id=$1",[expired.grant]);
 assert.equal((await review('takeover',expired)).status,409);
 const stale=await approve();
 await db.exec("UPDATE intel_live.configurations SET version=version+1 WHERE configuration_id='new-3'");
 assert.equal((await review('takeover',stale)).status,409);
 const restoredGrant=await approve();
 // 模拟审批后并发恢复原链接，及恢复后再次归档，均不能使用原确认。
 const restoreVersion=async()=>(await db.query("SELECT version::text FROM intel_live.configurations WHERE configuration_id='old-1'")).rows[0].version;
 assert.equal((await one('restore',await restoreVersion())).status,200);
 assert.equal((await review('takeover',restoredGrant)).status,409);
 assert.equal((await one('archive',await restoreVersion())).status,200);
 assert.equal((await review('takeover',restoredGrant)).status,409);
 const grant=await approve();
 const tampered=structuredClone(next);tampered.body.detail[5].url='https://trial.invalid/different';
 assert.equal((await review('takeover',grant,tampered)).status,409);
 assert.equal((await review('takeover',{...grant,grant:randomUUID()})).status,409);
 const revoked=await db.query("UPDATE nas_business.members SET enabled=false WHERE uid=$1 RETURNING uid",[fixtureActor]);
 assert.equal(revoked.rows.length,1);
 assert.equal((await review('takeover',grant)).status,403);
 await db.query("UPDATE nas_business.members SET enabled=true WHERE uid=$1",[fixtureActor]);
 assert.equal((await call('detail-maps/new',{...next,review:grant})).status,409);
 assert.equal((await call('receipts/'+grant.grant)).status,404);
 const consumed=async()=>(await db.query("SELECT * FROM intel_live.workspace_receipts WHERE result->>'detailTransfer'='detail_transfer_consumed' AND result->>'target'='new'")).rows.length;
 fail=true;assert.ok((await review('takeover',grant)).status>=500);fail=false;
 assert.equal(await consumed(),0);assert.equal(await snapshot(),after);
 const raced=await Promise.all([review('takeover',grant),review('takeover',grant)]);
 assert.deepEqual(raced.map(r=>r.status).sort(),[200,409],JSON.stringify(raced.map(r=>r.error)));
 assert.equal((await review('takeover',grant)).status,409);assert.equal(await consumed(),1);
 const saved=(await get()).records[0].body;
 assert.deepEqual(saved.detail.filter(r=>r.configId).map(r=>r.position),Array.from({length:13},(_,i)=>i+6));
 assert.deepEqual(saved,next.body);
 const restore=await one('restore',await restoreVersion());assert.equal(restore.status,200,JSON.stringify(restore));
 const restored=await get();assert.equal(restored.records.length,1);assert.equal(restored.archived.length,1);
 assert.equal(bridgeLookup(bridge(restored),all).productName,'new');
 const a={shopId:shop,workbenchProductId:'old',spu:external},b={...a,workbenchProductId:'new',record:saved};
 assert.equal(ownerOf([a,b],b,external),undefined);assert.equal(ownerOf([a,b],a,external),b);
 assert.equal((await call('detail-maps/old',{...old,expected_version:'1'})).status,409);
 assert.equal((await call('detail-maps/old',{...old,expected_version:'2'})).status,409);
 assert.deepEqual((await get()).records[0].body,saved);
});

async function exerciseBrowser(api,request,setup){
 const {chromium}=createRequire(new URL('../../../apps/desktop/package.json',import.meta.url))('playwright');
 const browser=await chromium.launch({channel:'msedge',headless:true});
 const input=new PassThrough(),output=new PassThrough();
 try{
  // 浏览器实点复核，验证 20 张配置图跨过第 23 张原图，确认框与 NAS 正文一致。
  const oldId='pipeOld',id='pipeNew',external='9700000000000000517';
  await setup(oldId,16,1000);await setup(id,20,2000);
  await api.db.query("UPDATE intel_live.configurations SET spu=$1 WHERE product_id IN ('pipeOld','pipeNew')",[external]);
  const sample=(key,n,base)=>({...request(key,n,base,10,36).body,productId:external,spu:external});
  const map={...request(id,20,2000,9,50).body,productId:external,spu:external,
   layoutBands:[{count:14,gapAfter:1},{count:6,gapAfter:0}]};
  map.detail=plan(map.detail,map.start,map.layoutBands).map(r=>({...r,configId:r.number?id+'-'+r.number:null}));
  await trialMap(api.db,'intel',oldId,sample(oldId,16,1000));
  await api.db.exec("UPDATE intel_live.configurations SET archived_at=now() WHERE product_id='pipeOld'");
  await attach({...api,input,output,trial:await import('./detail-owner-fixture.mjs')});
  const lines=createInterface({input:output})[Symbol.asyncIterator]();
  const page=await browser.newPage();
  const calls=[];
  await page.exposeFunction('pipeCall',async(action,item,extra)=>{
   calls.push(action);
   input.write(JSON.stringify({...extra,action,shopId:item.shopId,workbenchProductId:item.workbenchProductId})+'\n');
   const reply=JSON.parse((await lines.next()).value);
   if(!reply.ok)throw Error(reply.error);
   return reply.value;
  });
  await page.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.host!=='test.invalid')return route.abort();
   if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:'<body></body>'});
   return route.fulfill({contentType:'application/javascript',body:await readFile(new URL('../../../apps/desktop/public/workbench'+u.pathname,import.meta.url))});
  });
  await page.goto('https://test.invalid/');
  const blocked=await page.evaluate(async({oldId,id,external})=>{
   const {checkLocalTransfer}=await import('/detail-map-transfer.js');
   const {createReplaceStore}=await import('/detail-replace-store.js');
   const store=createReplaceStore('intel');
   const scope={shop:'intel',target:id,old:oldId,external};
   const results=[];
   const check=async(invoke=async()=>({intents:[]}))=>{
    try{await checkLocalTransfer(scope,invoke,store);results.push(false);}catch{results.push(true);}
   };
   for(const status of ['preflight','replacing','reconcile_only','unknown_outcome','under_review','ready_for_takeover','submitted_pending_verify']){
    for(const key of [{workbenchProductId:oldId},{workbenchProductId:'other',doudianProductId:external}]){
     await store.saveJob({shopId:'intel',id:'pending',links:[{...key,status}]});
     await check();
    }
   }
   // 在途任务不能删除。模拟人工核实后结案，再清掉此合成任务。
   let refused=false;
   try{await store.deleteJob('pending');}catch{refused=true;}
   if(!refused||!(await store.getJob('pending')))throw Error('在途任务被误删');
   await store.saveJob({shopId:'intel',id:'pending',links:[{workbenchProductId:oldId,status:'committed'}]});
   await store.deleteJob('pending');
   await check(async()=>{throw Error('凭证不可读');});
   await check(async()=>({intents:[{shopId:'intel',workbenchProductId:oldId,doudianProductId:'other'}]}));
   await check(async()=>({intents:[{shopId:'intel',workbenchProductId:'other',doudianProductId:external}]}));
   return results;
  },{oldId,id,external});
  assert.deepEqual(blocked,Array(17).fill(true));
  const result=page.evaluate(async({id,map,oldId})=>{
   const {transferMap}=await import('/detail-map-transfer.js');
   const item={name:'合成 GT502白',shopId:'intel',workbenchProductId:id,configs:map.detail.filter(r=>r.configId).map(r=>({id:r.configId,skuId:map.skus[r.number-1].skuId}))};
   return transferMap(item,map,window.pipeCall,async()=>({intents:[]}),()=>true,oldId);
  },{id,map,oldId});
  const button=page.getByRole('button',{name:/确认并更新定位/});
  await Promise.race([button.waitFor({timeout:5000}),result]);
  const notice=await page.locator('dialog').innerText();
  assert.match(notice,/第 9–29 张，共 20 套，间隔原图 23/);
  assert.match(notice,/合成 GT502白/);
  assert.doesNotMatch(notice,/签发|接管|pipeOld|pipeNew/);
  assert.equal(await page.getByRole('checkbox').count(),0);
  assert.ok(await button.isEnabled());
  await button.click();
  assert.deepEqual(await result,map);
  assert.deepEqual(calls,['transfer-inspect','transfer-approve','transfer-takeover']);
  assert.equal(await trialMap(api.db,'intel',oldId),null);
  assert.deepEqual((await trialMap(api.db,'intel',id)).body,map);
 }finally{input.end();output.end();await browser.close();}
}
