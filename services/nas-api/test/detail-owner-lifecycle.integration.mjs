// 仅向独立合成服务发请求，真实 PG 复验与 PGlite 共用相同业务用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';
import {prepareTrial,trialMap,trialSpuTaken} from './detail-owner-fixture.mjs';
import {plan} from '../../../apps/desktop/public/workbench/detail-map-model.js';

const shop='intel',external='880001',dependencies={sources:{},costs:{}};
const part={lineId:'cpu',slot:'CPU',name:'处理器',goodsId:'880011',qty:1};
const document=(shop,link,suffix,overrides={})=>({
 id:link+'-'+suffix,shopId:shop,productId:link,product:'图片验收 '+link,name:'配置'+suffix,shortName:'简称'+suffix,
 spu:'880001',skuId:'8801'+suffix,price:6999,workspaceOrder:Number(suffix),overviewFeeRate:2.5,installment:12,
 parts:[part],actualParts:[part],addons:[],coupon:100,layout:{note:'海报布局'},...overrides,
});


export async function exercise({url,db,store,fail,race,mirror}){
 assert.equal(new URL(url).hostname,'127.0.0.1');
 async function call(path,body,status=200){
  const res=await fetch(url+'/api/v1/operations/'+path+'?shop_id=intel'+(path==='workspace/detail-maps'?'&view=full':''),{
   method:body?(path.startsWith('workspace/detail-maps/')?'PUT':'POST'):'GET',
   headers:{'x-workbench-deployment':fixtureDeployment,'content-type':'application/json'},body:JSON.stringify(body)});
  const result=await res.json();
  if(status===null)return res.status;
  assert.equal(res.status,status,path+' '+JSON.stringify(result).slice(0,420));
  return result.data;
 }
 const batch=(changes,extra={},status=200)=>call('workspace/configurations',{operation_id:randomUUID(),changes,...extra},status);
 const change=async(id,action)=>({id,action,expected_version:(await db.query(
  'SELECT version::text FROM intel_live.configurations WHERE configuration_id=$1',[id])).rows[0].version});
 const create=doc=>call('configurations',{operation_id:randomUUID(),document:doc,dependencies},201);
 const hold=async id=>{
  const old=await call('configurations/'+id);
  await batch([{id,action:'replace',expected_version:old.version,document:{...old.document,price:7100},dependencies:old.dependencies}],
   {hold_sales_products:{source:'global_batch',products:[{product_id:old.document.productId}]}});
  assert.equal((await db.query('SELECT freeze_kind FROM intel_live.sales_link_freezes WHERE product_id=$1',[old.document.productId])).rows[0].freeze_kind,'pending_image');
 };
 const request=(id,count,base,start)=>({
  expected_version:null,record_version:'synthetic-'+id,body:{schema:'doudian.detail-map.v1',shopId:shop,shop:'合成',
   workbenchProductId:id,productId:external,spu:external,confirmedAt:'合成验收',reviewedDifferences:true,start,counts:[count,0],
   skus:Array.from({length:count},(_,i)=>({skuId:String(base+i+1)})),
   detail:plan(Array.from({length:31},(_,i)=>({url:'https://trial.invalid/'+id+'/'+(i+1)})),start,[count,0])
    .map(r=>({...r,configId:r.number?id+'-'+r.number:null}))}});

 const maps='workspace/detail-maps',old=maps+'/former',target=maps+'/later';
 const check=async()=>{const index=await call(maps);assert(index.records.some(r=>r.internal_id==='former'));
  assert(!index.uncertain.some(r=>r==='former'||r.id==='former'));};
 await create(document(shop,'former',1));await create(document(shop,'former',2));
 const first=request('former',2,88010,2);
 await call(old,first);
 await batch([await change('former-2','archive')]);await check();
 await batch([await change('former-1','archive'),await change('former-2','restore')]);
 // 被恢复的最后一套依原规则进入草稿，归属保留但不可写。
 assert.equal((await call(old)).version,'1');assert((await call(maps)).uncertain.includes('former'));
 const fresh=document(shop,'former',3,{skuId:''});
 await batch([await change('former-2','archive'),{id:fresh.id,action:'create',document:fresh,dependencies}]);await check();
 // 同一事务中曾经没有在用行，只有最终确实归档才能释放。
 const last=[await change('former-3','archive')];
 fail(true);try{assert((await batch(last,{},null))>=500);}finally{fail(false);}
 await check();await batch(last);
 const history=(await call(maps)).archived.find(r=>r.internal_id==='former');
 assert(history.released);assert.deepEqual(history.body,first.body);
 console.log('部分归档、归档再恢复/新建、整链归档及提交前回滚通过');
 await create(document(shop,'later',1,{skuId:'92001'}));await hold('later-1');
 const next=request('later',1,92000,6);
 const review=(mode,review={},status=200)=>call(target+'/'+mode,{...next,source_kind:'manual_ui',review},status);
 const approve=info=>review('approve',{fingerprint:info.fingerprint,allMachinesChecked:true,noOutstanding:true,oldClientsStopped:true});
 const initial=await review('inspect');assert.equal(initial.oldState,'archived');
 const prior=await approve(initial);
 // 只在合成库推进回收站时间，实际清理由店铺运行角色调用既有函数。
 await db.query("UPDATE intel_live.configurations SET archived_at=now()-interval '10 days' WHERE product_id='former'");
 console.log('实际回收站清理',await store.purgeExpiredRetention(fixtureWorkspace));
 assert.equal((await db.query("SELECT 1 FROM intel_live.configurations WHERE product_id='former'")).rows.length,0);
 await review('takeover',prior,409);
 const after=await review('inspect');assert.equal(after.oldState,'released_purged');
 assert.notEqual(after.fingerprint,initial.fingerprint);
 for(const source_kind of ['manual_ui','script_bridge','replace_commit'])await call(target,{...next,source_kind},409);
 if(mirror){
  assert(await trialSpuTaken(db,shop,'later',external));assert(!await trialSpuTaken(db,'jonsbo','later',external));
  const preset={counts:[1,0]};
  await db.transaction(tx=>trialMap(tx,shop,'later',preset,null,null,null,true));
  assert.deepEqual((await call(target+'/preset')).body,preset);
  assert.equal(await trialMap(db,'jonsbo','later',null,null,null,null,true),null);
  await assert.rejects(db.transaction(tx=>trialMap(tx,shop,'later',next.body)),/EXTERNAL_ID_CONFLICT/);
 }
 const mark=value=>db.query("UPDATE intel_live.detail_maps SET external_id=$1 WHERE internal_id='former'",[value]);
 await mark(external);await review('inspect',{},409);
 await mark('archived:'+external+':former');
 await db.query("INSERT INTO intel_live.sales_link_freezes(shop_id,product_id,operation_id,content_text,content_sha256,sort_keys) VALUES('intel','former',$1,'[]',$2,'{}')",[randomUUID(),'0'.repeat(64)]);
 await review('inspect',{},409);
 await db.query("DELETE FROM intel_live.sales_link_freezes WHERE product_id='former'");
 const grant=await approve(await review('inspect'));
 const consume=()=>review('takeover',grant,null);
 fail(true);try{assert((await consume())>=500);}finally{fail(false);}
 assert.equal(await call(target),null);
 const statuses=await (race?race(consume):Promise.all([consume(),consume()]));
 assert.deepEqual(statuses.sort(),[200,409]);
 const index=await call(maps);
 assert(!index.uncertain.some(r=>r==='later'||r.id==='later'));
 for(const source_kind of ['manual_ui','replace_commit','auto_realign']){
  const current=await call(target);
  assert.equal(current.body.start,6);
  await call(target,{...next,expected_version:current.version,source_kind});
 }
 await db.query("UPDATE intel_live.sales_link_freezes SET freeze_kind='draft_link' WHERE product_id='later'");
 assert((await call(maps)).uncertain.includes('later'));
 await call(target,{...next,expected_version:(await call(target)).version},409);
 console.log('旧套已清理、缺证与冻结拒绝、同证并发、核销回滚、待换图可接管及原占主写入通过');
}

if(import.meta.url===pathToFileURL(process.argv[1]).href)test('定位归属只按整批终态释放，清理后依旧要求人工核验',async t=>{
 const fixture=process.argv[2],member={uid:fixtureActor,name:'合成',workspaceId:fixtureWorkspace};
 let failed=false;
 const api=await startSourceAcceptance({fixture,root:join(fixture,'owner-test'),prepareAccess:prepareTrial,
  authenticate:async()=>member,detailReview:{enabled:true,reviewers:[{shop,...member}]},
  beforeCommit:async()=>{if(failed)throw Error('合成事务中断');}});
 t.after(()=>api.close());
 await exercise({...api,store:api.stores.get(shop),fail:v=>failed=v,mirror:true});
});
