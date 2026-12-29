import test from 'node:test';
import {exerciseOperatorTransfer} from './detail-operator-transfer.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {startNasService} from '../src/main.mjs';
import {createCompanyIdentity} from '../src/company-identity.mjs';
import {parseCompanyAccess} from '../src/company-access.mjs';

// 仅在内存库内切换三个合成业务账号，厂商请求完全由固定响应代替。
test('项目组编号、职位、店铺自动建档和提交前撤权',async t=>{
const fixture=process.argv[2];
assert.ok(fixture);
const db0=new PGlite();
await db0.exec('CREATE DATABASE diy_workbench');
const db=new PGlite({loadDataDir:await db0.dumpDataDir(),database:'diy_workbench'});
await db0.close();
let open,pending=Promise.resolve();
const under=work=>{
 const run=pending.then(work);pending=run.catch(()=>{});return run;
};
class Pool {
 constructor({user}){assert.match(user,/^diy_api_(intel|gigabyte|jonsbo)_production$/);this.role=user;}
 on(){}
 end(){return Promise.resolve();}
 query=(sql,args)=>under(async()=>{
  await db.exec('BEGIN; SET LOCAL ROLE '+this.role);
  try{const result=await db.query(sql,args);await db.exec('COMMIT');return result;}
  catch(error){await db.exec('ROLLBACK');throw error;}
 });
 connect=()=>new Promise((resolve,reject)=>under(()=>new Promise(release=>resolve({release,query:async(sql,args)=>{
  if(sql.startsWith('BEGIN')){await db.exec(sql);return db.exec('SET LOCAL ROLE '+this.role);}
  return db.query(sql,args);
 }}))).catch(reject));
}
t.after(async()=>{await open?.stop();await db.close();});
for(const file of ['intel-fixture.sql','gigabyte/02-gigabyte-import.sql','jonsbo/02-jonsbo-import.sql','access/04-install-three-operations-private.sql'])
 await db.exec(await readFile(join(fixture,file),'utf8'));
for(const file of ['016-shared-case-gallery.sql','019-nas-local-auth.sql','037-workbench-viewers.sql'])
 await db.exec(await readFile(new URL('../sql/'+file,import.meta.url),'utf8'));
const workspace='workbench-main',id=randomUUID();
let deploymentId='intel-production-fixture';
const endpoint='https://supabase.cq360.top:33333/rest/v1/rpc/me';
const names=['DY-英特尔官方旗舰店','DY-技嘉旗舰店','DY-乔思伯官旗'];
const rules=names.map((store,i)=>({groupId:'72',store,position:'合成运营',role:i===1?'viewer':'operations'}));
const mapping={workspace,deploymentId,endpoint,mode:'cq360-project-v1',rules};
const companyAccess=JSON.stringify(mapping);
for(const patch of [{endpoint:'https://invalid.example'},{rules:[...rules,rules[0]]},{rules:[{...rules[0],groupId:'072'}]}])
 assert.throws(()=>parseCompanyAccess(JSON.stringify({...mapping,...patch})),{code:'INVALID_COMPANY_ACCESS_MAPPING'});
let groups=[72],groupNames=['合成组'],positions=['合成运营'],stores=names,calls=0,revokeAt=0;
const verifyCompany=createCompanyIdentity({projectAccess:true,request:async url=>{
 assert.equal(url,endpoint);
 return Response.json({user:{id,name:'同名员工',positions},permissions:{project_group_ids:++calls===revokeAt?[]:groups,
  project_groups:groupNames,all_project_groups:true,store_names:stores,products:{write_stores:names}}});
}});
const profiles=['intel','gigabyte','jonsbo'].map(shopId=>({shopId,pg:{user:'diy_api_'+shopId+'_production',database:'diy_workbench'}}));
const opts={...profiles[0],workspace,authMode:'local',dataset:'intel_live',writable:true,catalogWritable:true,workspaceWritable:true,
 additionalShops:profiles.slice(1),clientOrigins:[],deploymentId,port:0,host:'127.0.0.1',companyLegacyReadOnly:true,companyAccess};
await assert.rejects(startNasService({...opts,deploymentId:'wrong'},{Pool,verifyCompany}),{code:'INVALID_COMPANY_ACCESS_MAPPING'});
await assert.rejects(startNasService(opts,{Pool,verifyCompany}),{code:'COMPANY_MEMBER_SYNC_NOT_INSTALLED'});
await db.exec(await readFile(new URL('../sql/041-company-project-members.sql',import.meta.url),'utf8'));
open=await startNasService(opts,{Pool,verifyCompany});
const call=async(shop,op=randomUUID())=>{
 const path=shop?'/api/v1/operations/workspace/settings?shop_id='+shop:'/api/v1/me';
 const res=await fetch('http://127.0.0.1:'+open.servers[0].address().port+path,{method:shop?'POST':'GET',
  headers:{'x-workbench-deployment':deploymentId,authorization:'Bearer sample.valid.token',apikey:'fixture-key','content-type':'application/json'},
  body:shop?JSON.stringify({operation_id:op,changes:[{id:shop,action:'replace',expected_version:null,fields:{serviceText:'隔离验证'}}]}):undefined});
 return {status:res.status,body:await res.json()};
};
const rows=async()=> (await db.query('SELECT shop_id,role FROM nas_business.company_shop_roles WHERE uid=$1 ORDER BY shop_id',['cq360:'+id])).rows;
for(groups of [[],undefined,[72,'72'],[9007199254740992],[71]])assert.equal((await call()).status,403);
groups=['72'];positions=['全权限'];assert.equal((await call()).status,403);
positions=['合成运营'];stores=['DY-英特尔官旗线下'];assert.equal((await call()).status,403);
assert.deepEqual(await rows(),[]);
stores=names;
const me=await call();
assert.equal(me.status,200,JSON.stringify(me.body));
assert.equal(me.body.uid,'cq360:'+id);
assert.deepEqual(me.body.shops,[{shop_id:'intel',role:'operations'},{shop_id:'gigabyte',role:'viewer'},{shop_id:'jonsbo',role:'operations'}]);
assert.deepEqual((await call()).body.shops,me.body.shops);
assert.equal((await rows()).length,3);
assert.equal((await call('gigabyte')).status,403);
const op=randomUUID();
revokeAt=calls+2;
assert.equal((await call('intel',op)).status,403);
assert.equal((await db.query('SELECT 1 FROM intel_live.workspace_receipts WHERE operation_id=$1',[op])).rowCount,0);
assert.equal((await call('intel')).status,200);
await t.test('GT502白 · 当前本店运营核验接管，拒绝只读、跨店和提交前撤权',()=>exerciseOperatorTransfer({
 db,base:'http://127.0.0.1:'+open.servers[0].address().port,deploymentId,uid:me.body.uid,
 setIntel:enabled=>{stores=enabled?names:[names[1]];},revokeOnCommit:()=>{revokeAt=calls+2;}
}));
stores=[names[1]];
assert.equal((await call('intel')).status,403);
assert.equal((await call()).status,200);
assert.deepEqual(await rows(),[{shop_id:'gigabyte',role:'viewer'}]);
// 可直接传入待部署的只读配置文件，仍只启动内存库、本机服务和模拟公司接口。
if(process.argv[3]){
 await open.stop();
 const candidate=await readFile(process.argv[3],'utf8');
 const policy=JSON.parse(candidate);
 assert.equal(policy.rules.length,6);
 open=await startNasService({...opts,companyAccess:candidate,deploymentId:policy.deploymentId},{Pool,verifyCompany});
 deploymentId=policy.deploymentId;
 stores=names;positions=['全权限'];groups=[];groupNames=[];
 assert.equal((await call()).status,403);
 const {groupId,groupName}=policy.rules[0];
 groups=[groupId,groupId+1];groupNames=['其他项目组',groupName];
 assert.equal((await call()).status,403);
 groups=[groupId];groupNames=[groupName];positions=['销售'];
 assert.equal((await call()).status,403);
 for(const position of ['运营','全权限']){
  positions=[position];
  const granted=await call();
  assert.equal(granted.status,200);
  assert.deepEqual(granted.body.shops,['intel','gigabyte','jonsbo'].map(shop_id=>({shop_id,role:'operations'})));
  stores=[names[2],'DY-英特尔官旗线下'];
  assert.deepEqual((await call()).body.shops,[{shop_id:'jonsbo',role:'operations'}]);
  assert.equal((await call('intel')).status,403);
  stores=names;
 }
 await call();
 for(const shop of ['gigabyte','jonsbo'])assert.equal((await call(shop)).status,200);
 console.log('三店候选通过：运营、全权限、错组、错位、未列职位、撤店和线下店隔离');
}
await db.query('UPDATE nas_business.members SET enabled=false WHERE uid=$1',['cq360:'+id]);
assert.equal((await call()).status,403);
assert.equal((await db.query('SELECT 1 FROM nas_auth.accounts WHERE uid=$1',['cq360:'+id])).rowCount,0);
// 只读回退后公司票不可再使用，旧组的配置和成员保留。
await open.stop();
open=await startNasService({...opts,deploymentId,companyAccess:null},{Pool,verifyCompany});
assert.equal((await call()).status,401);
assert.equal((await db.query("SELECT 1 FROM nas_business.operation_group_members WHERE uid='fixture_existing01'")).rowCount,1);
});
