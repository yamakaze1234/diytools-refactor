// 手动在空闲的 18483 运行。替换仅发生在测试专用 Pool，故障由隔离 PostgreSQL 实际执行。
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import pg from 'pg';
import {config,issue} from './trial481.mjs';
import {startNasService} from '../src/main.mjs';

let mode='',intel,probe;
class InstrumentedPool extends pg.Pool {
 constructor(opts){
  super(opts);
  if(opts.application_name==='481-probe')probe=this;
  else if(opts.user==='nas481_intel'&&!opts.application_name)intel=this;
 }
 query(sql,...args){
  if(this===probe&&sql.startsWith('WITH waiting')&&mode){
   return super.query({failed:'SELECT 1/0',timeout:'SELECT pg_sleep(2)',limited:'SELECT 1 FROM pg_catalog.pg_statistic LIMIT 0'}[mode]);
  }
  return super.query(sql,...args);
 }
}
const base='http://127.0.0.1:18483/api/v1/';
const tokens=await issue();
const owner=tokens['mock-481-owner'].access;
const staff=tokens['mock-481-staff'].access;
const disabled=await startNasService(config);
try{await call('database',owner,404);}finally{await disabled.stop();}
const service=await startNasService(config,{Pool:InstrumentedPool,monitorTrial:true});
async function call(path,token,expected=200){
 const response=await fetch(base+path,{headers:{authorization:'Bearer '+token,'x-uid':'mock-481-owner'},redirect:'error'});
 assert.equal(response.status,expected);
 assert.equal(response.headers.get('cache-control'),'no-store');
 const body=await response.text();
 assert.doesNotMatch(body,/pg_sleep|password|SELECT|nasa_|postgres:|division by zero/i);
 return JSON.parse(body);
}
const sample=async()=>(await call('database',owner)).data;
try{
 for(const route of ['database','database/access']){
  await call(route,undefined,401);
  await call(route+'?uid=mock-481-owner',tokens['mock-481-namesake'].access,403);
  await call(route,staff,403);
  await call(route,owner);
 }
 config.monitorGrants.clear();
 await call('database/access',owner,403);
 await call('database',owner,403);
 config.monitorGrants.add('mock-481-owner');
 const role=await probe.query("SELECT current_user, current_setting('transaction_read_only') AS ro,rolsuper,pg_has_role(current_user,'pg_read_all_stats','MEMBER') AS stats,pg_has_role(current_user,'pg_monitor','MEMBER') AS monitor FROM pg_roles WHERE rolname=current_user");
 console.log('probe',role.rows);
 assert.deepEqual(role.rows[0],{current_user:'nas481_intel',ro:'on',rolsuper:false,stats:false,monitor:false});
 const normal=await sample();
 assert.ok(normal.bytes>0&&normal.pools.length===3&&normal.pools.every(row=>!('bytes' in row)));
 console.log('normal',normal);
 const a=await intel.connect(),b=await intel.connect();
 let locked,queued;
 try{
  await a.query('SELECT pg_advisory_lock(481)');
  locked=b.query('SELECT pg_advisory_xact_lock(481)');
  queued=intel.query('SELECT 1');
  await wait(130);
  const data=await sample();
  console.log('real contention',data);
  assert.ok(data.waiting>=1&&data.longestMs>=80);
  assert.deepEqual(data.pools[0],{shop:'intel',used:2,max:2,queue:1});
 }finally{
  await a.query('SELECT pg_advisory_unlock(481)');
  a.release();await locked;b.release();await queued;
 }
 for(mode of ['failed','limited','timeout']){
  const start=performance.now(),task=sample();
  await wait(50);
  const shops=(await call('me',staff)).shops;
  assert.deepEqual(shops,[{shop_id:'intel',role:'operations'}]);
  const ordinary=Math.round(performance.now()-start);
  const data=await task;
  console.log(mode,data,'normal business ms',ordinary);
  assert.equal(data.status,mode==='limited'?'ok':mode);
  if(mode==='limited')assert.ok(data.limited&&!('waiting' in data));
  if(mode==='timeout')assert.ok(ordinary<data.ms&&data.ms<1000);
 }
 mode='';
 const {createHash}=await import('node:crypto');
 const revoke=()=>intel.query('DELETE FROM nas_auth.sessions WHERE access_hash=$1',[createHash('sha256').update(owner).digest()]);
 mode='timeout';
 const held=call('database',owner,401);
 await wait(110);await revoke();await held;
 await call('database/access',owner,401);
 console.log('NAS denied anonymous, namesake, forged and revoked sessions; approved staff scope retained');
}finally{await service.stop();}
