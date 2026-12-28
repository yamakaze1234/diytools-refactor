import {createLocalAuth} from './local-auth.mjs';
import {requireValue} from './config.mjs';

// 只统计本运行角色在当前数据库中真实可见的锁等待，绝不把其他角色的隐藏状态当作无等待。
const metrics=`WITH waiting AS (
 SELECT l.pid,min(l.waitstart) AS since FROM pg_catalog.pg_locks l
 JOIN pg_catalog.pg_stat_activity a USING(pid)
 WHERE NOT l.granted AND a.datname=current_database() AND a.usename=current_user
 GROUP BY l.pid)
 SELECT pg_catalog.pg_database_size(current_database())::float8 AS bytes,
 count(*)::int AS waiting,
 CASE WHEN count(*)=count(since) THEN
 round(extract(epoch FROM clock_timestamp()-min(since))*1000)::float8 END AS "longestMs"
 FROM waiting`;

export function trialMonitor(config,profiles,pools,connect){
 // 只能从隔离启动器注入，不接受环境变量、请求头或正式配置打开模拟许可。
 requireValue(config.host==='127.0.0.1'&&config.port===18483&&config.workspace==='mock-481'&&
  config.authMode==='local'&&!config.companyAccess&&!config.tls&&profiles.length===3&&
  profiles.every(p=>p.pg.database==='nas481_trial'&&p.pg.host===config.host&&p.pg.port===56482&&
  p.pg.user==='nas481_'+p.shopId&&!p.pg.connectionString),'INVALID_MONITOR_TRIAL');
 const stores=profiles.map(({shopId},i)=>[shopId,pools[i]]);
 const dedicated=(name,max)=>connect({...config.pg,application_name:name,max,
  options:'-c default_transaction_read_only=on',statement_timeout:450,query_timeout:600,connectionTimeoutMillis:400});
 const auth=createLocalAuth(dedicated('481-identity',2),config);
 const probe=dedicated('481-probe',1);
 let active=0,inflight;
 async function verify(header){
  const member=await auth.authenticate(header);
  requireValue(member.workspaceId==='mock-481'&&member.uid==='mock-481-owner'&&
   config.monitorGrants?.has(member.uid)===true,'FORBIDDEN',403);
 }
 async function sample(){
  const start=performance.now();
  let status='ok',data={};
  try{
   await probe.query('SELECT 1');
   try{data=(await probe.query(metrics)).rows[0];}
   catch(e){
    if(e.code!=='42501')throw e;
    data={limited:true};
   }
  }catch(e){
   status=e.code==='42501'?'denied':e.code==='57014'||/timeout/i.test(e.message)?'timeout':'failed';
  }
  return {status,...data,ms:Math.round(performance.now()-start),at:new Date().toISOString(),
   pools:stores.map(([shop,pool])=>({shop,used:pool.totalCount-pool.idleCount,max:pool.options.max,queue:pool.waitingCount}))};
 }
 return async(header,accessOnly)=>{
  requireValue(active<8,'BUSY',503);
  active++;
  try{
   await verify(header);
   if(accessOnly)return {ok:true};
   // 多窗口只共享在途采样，返回前逐个复核会话。独立的验票连接不会排在探测后面。
   inflight??=sample().finally(()=>{inflight=null;});
   const data=await inflight;
   await verify(header);
   return {ok:true,data};
  }finally{active--;}
 };
}
