import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {plan,formatDetailLabError} from '../../../apps/desktop/public/workbench/detail-map-model.js';

// 复用 startNasService 的公司身份测试，数据库及商品编号均为合成数据。
export async function exerciseOperatorTransfer({db,base,deploymentId,uid,setIntel,revokeOnCommit}){
 for(const name of ['036-sales-link-freeze','038-sales-pending-image','042-detail-maps'])
  await db.exec(await readFile(new URL('../sql/'+name+'.sql',import.meta.url),'utf8'));
 let external='9700000000000000517';
 async function link(id,count){
  await db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel',$1)",[id]);
  await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
   SELECT $1::text||n,'intel',$1,'配置'||n,($2::integer*100+n)::text,$3,n,1000,'{"product":"合成 GT502白"}','{}' FROM generate_series(1,$2::integer) n`,[id,count,external]);
  return {source_kind:'manual_ui',expected_version:null,record_version:'fixture',body:{
   schema:'doudian.detail-map.v1',shopId:'intel',shop:'合成英特尔',workbenchProductId:id,productId:external,spu:external,
   reviewedDifferences:true,confirmedAt:'合成',start:10,counts:[count,0],
   skus:Array.from({length:count},(_,i)=>({skuId:String(count*100+i+1)})),
   detail:plan(Array.from({length:36},(_,i)=>({url:'https://fixture.invalid/'+id+'/'+i})),10,[count,0])
    .map(r=>({...r,configId:r.number?id+r.number:null}))}};
 }
 const old=await link('former',16),next=await link('current',15);
 async function call(path,input,status,shop='intel'){
  const res=await fetch(base+'/api/v1/operations/workspace/detail-maps/'+path+'?shop_id='+shop,{
   method:input?'PUT':'GET',headers:{'x-workbench-deployment':deploymentId,authorization:'Bearer sample.valid.token',apikey:'fixture-key','content-type':'application/json'},
   body:input?JSON.stringify(input):undefined});
  const result=await res.json();
  assert.equal(res.status,status,path+' '+JSON.stringify(result).slice(0,250));
  return result;
 }
 const snapshot=async()=>JSON.stringify((await db.query(`SELECT
  (SELECT jsonb_agg(m ORDER BY internal_id) FROM intel_live.detail_maps m) AS maps,
  (SELECT count(*) FROM intel_live.workspace_receipts) AS receipts,
  (SELECT count(*) FROM intel_live.workspace_audit) AS audit`)).rows);
 await call('former',old,200);
 const active=await call('current/inspect',next,409);
 assert.equal(active.details.pending_review,false);
 // 模拟整链归档后的保留键和版本，真实归档事务另由生命周期用例覆盖。
 await db.exec(`UPDATE intel_live.configurations SET archived_at=now() WHERE product_id='former';
  UPDATE intel_live.detail_maps SET external_id='archived:'||external_id||':former',version=3 WHERE internal_id='former'`);
 const before=await snapshot();
 const blocked=await call('current',next,409);
 assert.equal(blocked.details.pending_review,true);
 assert.match(formatDetailLabError({...blocked,code:blocked.error}),/归属尚待核对/);
 const forged={...next,uid:'other',review:{uid:'other',actor_uid:'other'}};
 for(const phase of ['inspect','approve','takeover']){
  const denied=await call('current/'+phase,forged,403,'gigabyte');
  assert.match(formatDetailLabError({...denied,code:denied.error}),/无本店详情图定位操作权限/);
  setIntel(false);
  await call('current/'+phase,forged,403);
  setIntel(true);
 }
 const {data:info}=await call('current/inspect',forged,200);
 assert.equal(info.count,15);
 const review={...forged.review,fingerprint:info.fingerprint,method:'manual_v1',manualReviewed:true};
 // 未确认只可预检。新旧协议不可混用，防止回执伪造其他电脑已核查。
 const preview={...next,body:{...next.body,reviewedDifferences:false},review:{method:'manual_v1'}};
 assert.equal((await call('current/inspect',preview,200)).data.fingerprint,info.fingerprint);
 await call('current/approve',{...preview,review},409);
 await call('current/approve',{...next,review:{...review,manualReviewed:false}},409);
 await call('current/approve',{...next,review:{...review,method:'unknown'}},409);
 await call('current/approve',{...next,review:{...review,noOutstanding:false}},409);
 revokeOnCommit();
 await call('current/approve',{...next,review},403);
 assert.equal(await snapshot(),before);
 const {data:grant}=await call('current/approve',{...forged,review},200);
 const {rows:[{result}]}=await db.query('SELECT result FROM intel_live.workspace_receipts WHERE operation_id=$1',[grant.grant]);
 assert.equal(result.method,'manual_v1');
 assert.equal(result.manualReviewed,true);
 assert.deepEqual([result.spu,result.start,result.end,result.count],[external,10,24,15]);
 for(const key of ['allMachinesChecked','noOutstanding','oldClientsStopped'])assert.ok(!(key in result));
 const approved=await snapshot();
 const consume={...forged,review:{...grant,uid:'other'}};
 revokeOnCommit();
 await call('current/takeover',consume,403);
 assert.equal(await snapshot(),approved);
 await call('current/takeover',consume,200);
 const {data:saved}=await call('current',null,200);
 assert.equal(saved.updated_by_uid,uid);
 assert.deepEqual(saved.body,next.body);
 assert.deepEqual(saved.body.detail.filter(r=>r.configId).map(r=>r.position),Array.from({length:15},(_,i)=>i+10));
 assert.equal((await call('former',null,200)).data,null);
 const actors=await db.query(`SELECT r.actor_uid AS signer,a.actor_uid AS auditor,a.action FROM intel_live.workspace_receipts r
  JOIN intel_live.workspace_audit a USING(workspace_id,operation_id) WHERE r.result->>'target'='current' ORDER BY a.action`);
 assert.deepEqual(actors.rows,['detail_transfer_approved','detail_transfer_consumed'].map(action=>({signer:uid,auditor:uid,action})));
 const done=await snapshot();
 await call('current/takeover',consume,409);
 assert.equal(await snapshot(),done);

 // 第二个合成商品保留 23 号原图，旧归属先归档。用实际 HTTP 三阶段及回读验证，而非只比预览。
 external='9700000000000000520';
 const previous=await link('history',19),candidate=await link('replacement',20);
 await call('history',previous,200);
 await db.exec(`UPDATE intel_live.configurations SET archived_at=now() WHERE product_id='history';
  UPDATE intel_live.detail_maps SET external_id='archived:'||external_id||':history',version=4 WHERE internal_id='history'`);
 const body=candidate.body;
 body.start=9;
 body.layoutBands=[{count:14,gapAfter:1},{count:6,gapAfter:0}];
 body.detail=plan(Array.from({length:50},(_,i)=>({url:'https://fixture.invalid/gap/'+i})),9,body.layoutBands)
  .map(r=>({...r,configId:r.number?'replacement'+r.number:null}));
 const unchanged=await snapshot();
 for(const mutate of [
  b=>delete b.layoutBands,b=>b.detail[22].role='original',b=>b.detail[23].number=16,
  b=>b.detail[24].configId='replacement15',b=>b.skus[0].skuId=b.skus[1].skuId,
  b=>b.skippedConfigIds=['replacement2'],b=>b.layoutBands[0].gapAfter=200,
  b=>b.detail[29].role='gap',b=>b.detail[23].position=23,b=>b.detail[22].configId='replacement15'
 ]){
  const bad=structuredClone(candidate);mutate(bad.body);
  await call('replacement/inspect',bad,409);
 }
 assert.equal(await snapshot(),unchanged);
 const inspect=async input=>(await call('replacement/inspect',input,200)).data;
 const first=await inspect(candidate);
 const approve=info=>({...candidate,review:{method:'manual_v1',manualReviewed:true,fingerprint:info.fingerprint}});
 // 并发改动使旧预检失效，即使图序没有变化也必须重新核对。
 await db.exec("UPDATE intel_live.configurations SET version=version+1 WHERE product_id='replacement'");
 await call('replacement/approve',approve(first),409);
 const {data:ticket}=await call('replacement/approve',approve(await inspect(candidate)),200);
 const take={...candidate,review:ticket};
 await call('replacement/takeover',take,200);
 await call('replacement/takeover',take,409);
 const row=(await call('replacement',null,200)).data;
 assert.deepEqual(row.body,body);
 assert.deepEqual(row.body.detail.filter(r=>r.configId).map(r=>r.position),Array.from({length:20},(_,i)=>9+i+(i>=14?1:0)));
 const evidence=await db.query(`SELECT result FROM intel_live.workspace_receipts r JOIN intel_live.workspace_audit a
  USING(workspace_id,operation_id) WHERE r.result->>'target'='replacement'`);
 assert.equal(evidence.rows.length,2);
 for(const {result:r} of evidence.rows)assert.deepEqual([r.start,r.end,r.count,r.gaps],[9,29,20,[23]]);
}
