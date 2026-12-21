// 在进程内 PostgreSQL 用原成员 UID 演练登记、断开旧认证、三店保存和会话撤销。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {serve} from '../src/http.mjs';
import {createLocalAuth,hashPassword} from '../src/local-auth.mjs';

test('已登记 NAS 账号支持三店保存、刷新与退出，未知账号拒绝登录',async t=>{
 const initial=new PGlite();
 t.after(()=>initial.close());
 await initial.exec('CREATE DATABASE diy_workbench');
 const db=new PGlite({loadDataDir:await initial.dumpDataDir(),database:'diy_workbench'});
 t.after(()=>db.close());
 await db.exec(`
  CREATE ROLE diy_api_intel_production;
  CREATE ROLE diy_api_gigabyte_production;
  CREATE SCHEMA nas_business;
  CREATE TABLE nas_business.members(workspace_id text,uid text,enabled boolean,PRIMARY KEY(workspace_id,uid));
  INSERT INTO nas_business.members VALUES('fixture','original-id',true),('fixture','disabled-id',false);

 `);
 await db.exec(await readFile(new URL('../sql/019-nas-local-auth.sql',import.meta.url),'utf8'));
 const {rows:[rights]}=await db.query("SELECT has_schema_privilege('diy_api_gigabyte_production','nas_auth','USAGE') AS other_shop");
 assert.equal(rights.other_shop,false);
 await db.exec('SET ROLE diy_api_intel_production');
 // 直接预置合成账号，登录本身不能触发登记。
 const config={workspace:'fixture',authMode:'local'};
 const {salt,hash}=await hashPassword('fixture-only-password');
 await db.query("INSERT INTO nas_auth.accounts(workspace_id,uid,username_key,member_id,display_name,password_salt,password_hash) VALUES('fixture','original-id','member','original-member-id','成员样本',$1,$2)",[salt,hash]);
 const auth=createLocalAuth(db,config);
 const originalLogin=()=>auth.login({username:'Member',password:'fixture-only-password'},'127.0.0.1');
 const [member,secondDevice]=await Promise.all([originalLogin(),originalLogin()]);
 assert.equal(member.sub,'original-id');
 assert.equal(secondDevice.sub,member.sub);
 assert.notEqual(secondDevice.refresh_token,member.refresh_token);
 await assert.rejects(auth.login({username:'Disabled',password:'fixture-only-password'},'127.0.0.1'),{code:'UNAUTHENTICATED'});
 await assert.rejects(auth.login({username:'Member',password:'wrong'},'127.0.0.1'),{code:'UNAUTHENTICATED'});
 const local=createLocalAuth(db,config);
 const shops=['intel','gigabyte','jonsbo'],writes=[];
 const stores=new Map(shops.map(shop=>[shop,{writable:true,
  roles:async({uid})=>uid==='original-id'?[{shop_id:shop,role:'operations'}]:[],
  save:async(actor,shopId,id,action)=>{
   writes.push([actor.uid,shopId,id,action]);return {configuration_id:id};
  }
 }]));
 const deployment='intel-production-fixture';
 const server=serve({deploymentId:deployment,shopStores:stores,authMode:'local',localAuth:local,authenticate:local.authenticate});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,{method='POST',access,body={},origin}={})=>{
  const headers={'content-type':'application/json','x-workbench-deployment':deployment,
   ...(access?{authorization:'Bearer '+access}:{}),...(origin?{origin}:{})};
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers,
   ...(method==='GET'?{}:{body:JSON.stringify(body)})});
  return {status:response.status,body:await response.json()};
 };
 assert.equal((await request('/healthz',{method:'GET'})).body.auth_mode,'local');
 assert.equal((await request('/api/v1/auth/login',{origin:'http://invalid.example',body:{}})).status,403);
 assert.equal((await request('/api/v1/auth/login',{body:{username:'Unknown',password:'fixture-only-password'}})).status,401);
 const login=await request('/api/v1/auth/login',{body:{username:'member',password:'fixture-only-password'}});
 assert.equal(login.status,200);
 assert.equal(login.body.sub,member.sub);
 const access=login.body.access_token,refresh=login.body.refresh_token;
 const authSession=await request('/api/v1/auth/session',{access});
 assert.equal(authSession.body.memberId,'original-member-id');
 const me=await request('/api/v1/me',{method:'GET',access});
 assert.deepEqual(me.body.shops.map(row=>row.shop_id),shops);
 for(const shop of shops){
  const result=await request('/api/v1/operations/configurations/example?shop_id='+shop,{method:'PUT',access});
  assert.equal(result.status,200);
 }
 assert.deepEqual(writes,shops.map(shop=>['original-id',shop,'example','replace']));
 assert.equal((await request('/api/v1/operations/configurations/example?shop_id=intel',{method:'PUT',access:'old-cloud-token'})).status,401);
 const renew=()=>request('/api/v1/auth/refresh',{body:{grant_type:'refresh_token',refresh_token:refresh}});
 const results=await Promise.all([renew(),renew()]);
 assert.deepEqual(results.map(row=>row.status).sort(),[200,401]);
 const renewed=results.find(row=>row.status===200).body;
 assert.equal((await request('/api/v1/auth/session',{access})).status,401);
 assert.equal((await request('/api/v1/auth/session',{access:renewed.access_token})).status,200);
 assert.equal((await request('/api/v1/auth/logout',{body:{refresh_token:refresh}})).status,200);
 assert.equal((await request('/api/v1/auth/session',{access:renewed.access_token})).status,401);
 await db.exec("RESET ROLE; UPDATE nas_business.members SET enabled=false WHERE uid='original-id'; SET ROLE diy_api_intel_production");
 assert.equal((await request('/api/v1/auth/session',{access:member.access_token})).status,401);
});
