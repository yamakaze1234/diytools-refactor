// 仅使用合成账号、进程内 PostgreSQL 和回环 HTTP，覆盖两种管理工具与真实登录请求。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {serve} from '../src/http.mjs';
import {createLocalAuth,hashPassword} from '../src/local-auth.mjs';
import {createWorkbenchViewer} from '../tools/create-workbench-viewer.mjs';
import {readPassword} from '../tools/local-password-input.mjs';
import {setLocalPassword} from '../tools/set-local-password.mjs';

const workspace='workbench-main',name='合成成员',deploymentId='password-fixture';
const input=(text)=>readPassword('member',[Buffer.from(text)]);

test('标准输入不截断分块中文、首尾空格和特殊字符，只去掉行结束符',async()=>{
 const password='\ufeff 甲"\\Aa'+'中'.repeat(1700)+' ';
 const bytes=Buffer.from(password+'\r\n');
 assert.equal(await readPassword('member',[bytes.subarray(0,5),bytes.subarray(5)]),password);
 assert.ok(bytes.every(value=>value===0));
 assert.equal(await input('字\n'),'字');
 for(const invalid of ['', ' \t\u3000\u0085\n','\r\n','a'.repeat(16385),'"'.repeat(8192)])
  await assert.rejects(input(invalid),/新密码/);
 await assert.rejects(readPassword('member',[Buffer.from([0xff])]),TypeError);
});

test('标准输入至多去掉一个 LF 或 CRLF，拒绝剩余回车换行',async()=>{
 const password=' 甲\tAa乙 ';
 assert.equal(await input(password),password);
 assert.equal(await input(password+'\n'),password);
 assert.equal(await readPassword('member',[Buffer.from(password+'\r'),Buffer.from('\n')]),password);
 for(const text of ['甲\n乙','甲\r乙','甲\r\n乙','\n甲','甲\r','甲\n\n','甲\r\n\r\n','甲\r\r\n','甲\n\r\n'])
  await assert.rejects(input(text),/换行/);
});

test('原生 JSON 不能表示的孤立代理项在建号、改密发出 SQL 前拒绝',async()=>{
 let queries=0;
 const client={query(){queries++;throw Error('不应接触数据库');}};
 for(const [username,password] of [['member','甲\ud800'],['member','\udfff'],['a\ud800','字']]){
  const account={workspace,uid:'fixture',username,password,name};
  await assert.rejects(createWorkbenchViewer(client,account),/Unicode/);
  await assert.rejects(setLocalPassword(client,account),/Unicode/);
 }
 assert.equal(queries,0);
});

test('建号和改密保留密码原值、旧会话撤销和登录请求预算',async t=>{
 const initial=new PGlite();
 await initial.exec('CREATE DATABASE diy_workbench');
 const db=new PGlite({loadDataDir:await initial.dumpDataDir(),database:'diy_workbench'});
 await initial.close();
 t.after(()=>db.close());
 await db.exec('CREATE ROLE diy_api_intel_production; CREATE SCHEMA nas_business;'+
  'CREATE TABLE nas_business.members(workspace_id text,uid text,enabled boolean DEFAULT true,PRIMARY KEY(workspace_id,uid));'+
  'CREATE TABLE nas_business.operation_group_members(workspace_id text,group_code text,uid text)');
 for(const shop of ['intel','gigabyte','jonsbo']){
  await db.exec('CREATE SCHEMA '+shop+'_access; CREATE VIEW '+shop+'_access.shop_roles AS SELECT workspace_id,uid,'+
   "'"+shop+"' AS shop_id,'viewer' AS role FROM nas_business.operation_group_members WHERE group_code='workbench-viewers'");
 }
 await db.exec(await readFile(new URL('../sql/019-nas-local-auth.sql',import.meta.url),'utf8'));
 const localAuth=createLocalAuth(db,{workspace});
 const server=serve({deploymentId,authMode:'local',localAuth,authenticate:localAuth.authenticate});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const call=async(path,body,status,access)=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/auth/'+path,{
   method:'POST',headers:{'content-type':'application/json','x-workbench-deployment':deploymentId,
    ...(access?{authorization:'Bearer '+access}:{})},body:JSON.stringify(body)});
  assert.equal(response.status,status);
  return response.json();
 };
 const login=(username,password,status=200)=>call('login',{username,password},status);
 const create=(username,password)=>createWorkbenchViewer(db,{username,name,password});
 const reset=(uid,username,password)=>setLocalPassword(db,{workspace,uid,username,name,password});
 const original=' 旧Aa"\\ 密码𠀀123456 ';
 await create(' Member ',original);
 const {sub:uid,access_token:access}=await login('MEMBER',original);
 await login('member',original.trim(),401);
 await login('member',original.toLowerCase(),401);
 // 直接调用没有标准输入的行尾约定。拒绝时不能新增账号或撤销原会话。
 for(const password of [undefined,null,0,'',' ',' \t\u3000',' '.repeat(12),'甲\n乙','甲\r乙','甲\r\n乙','甲\n','甲\r\n']){
  await assert.rejects(create('unused',password),/新密码/);
  await assert.rejects(reset(uid,'member',password),/新密码/);
  if(!password)await login('member',password,400);
 }
 await assert.rejects(create('MEMBER','x'),{code:'23505'});
 await assert.rejects(reset(uid,'different','x'),/mismatch/);
 await call('session',{},200,access);
 await reset(uid,'member','字');
 await call('session',{},401,access);
 await login('member',original,401);
 assert.equal((await login('member','字')).sub,uid);
 // 旧工具曾允许整串空格，模拟既有校验值，仍按原文登录。
 const blank=' '.repeat(12),{salt,hash}=await hashPassword(blank);
 await db.query('UPDATE nas_auth.accounts SET password_salt=$1,password_hash=$2 WHERE uid=$3',[salt,hash,uid]);
 assert.equal((await login('member',blank)).sub,uid);
 await login('member',blank+' ',401);
 for(const length of [1,11,12,13,4095,4096,4097]){
  const username='length'+length,password=await input('x'.repeat(length)+'\r\n');
  await create(username,password);
  const session=await login(username,password);
  if(length===4097)await login(username,password.slice(0,4096),401);
  const changed=' 中'+password+' ';
  await reset(session.sub,username,changed);
  await login(username,password,401);
  assert.equal((await login(username,changed)).sub,session.sub);
 }
 // 桌面请求包含 remember，恰好达到 16 KiB 仍可提交，多一字节即拒绝且不覆盖。
 const username='边界',prefix='"'.repeat(5000);
 const password=prefix+'a'.repeat(16384-Buffer.byteLength(JSON.stringify({username,password:prefix,remember:false})));
 assert.equal(await readPassword(username,[Buffer.from(password+'\r\n')]),password);
 await create(username,password);
 const session=await login(username,password);
 await assert.rejects(reset(session.sub,username,password+'x'),/16 KiB/);
 await assert.rejects(create('另名',password+'x'),/16 KiB/);
 // 原生转发给 NAS 的 JSON 去掉了 remember，仍由 HTTP 独立执行整包限制。
 const httpPassword=prefix+'a'.repeat(16384-Buffer.byteLength(JSON.stringify({username,password:prefix})));
 await login('未建',httpPassword,401);
 await login('未建',httpPassword+'x',413);
 await login(username,password);
 // 同一来源同一账号第九次有效格式尝试仍受限。
 for(let i=0;i<6;i++)await login(username,'wrong',401);
 await login(username,password,429);
});
