// 正式库管理员创建新浏览账号。密码从标准输入读取，原账号及运营组不参与变更。
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {hashPassword,normalizeUsername} from '../src/local-auth.mjs';

const workspace='workbench-main',group='workbench-viewers';
export async function createWorkbenchViewer(client,{username,name,password}){
 const key=normalizeUsername(username);
 if(typeof name!=='string'||!name.trim()||typeof password!=='string'||Array.from(password).length<12)
  throw Error('invalid account');
 const {salt,hash}=await hashPassword(password);
 const uid=randomUUID();
 const {rows:[target]}=await client.query('SELECT current_database() AS database');
 if(target.database!=='diy_workbench')throw Error('database mismatch');
 await client.query('BEGIN');
 try{
  await client.query('INSERT INTO nas_business.members(workspace_id,uid) VALUES($1,$2)',[workspace,uid]);
  await client.query(`INSERT INTO nas_auth.accounts(workspace_id,uid,username_key,member_id,display_name,password_salt,password_hash)
   VALUES($1,$2,$3,$2,$4,$5,$6)`,[workspace,uid,key,name,salt,hash]);
  await client.query('INSERT INTO nas_business.operation_group_members(workspace_id,group_code,uid) VALUES($1,$2,$3)',[workspace,group,uid]);
  const {rows}=await client.query(`SELECT shop_id,role FROM (
   SELECT * FROM intel_access.shop_roles UNION ALL SELECT * FROM gigabyte_access.shop_roles
   UNION ALL SELECT * FROM jonsbo_access.shop_roles
  ) roles WHERE workspace_id=$1 AND uid=$2 ORDER BY shop_id`,[workspace,uid]);
  if(rows.map(row=>row.shop_id+':'+row.role).join(',')!=='gigabyte:viewer,intel:viewer,jonsbo:viewer')
   throw Error('viewer grants mismatch');
  await client.query('COMMIT');
 }catch(error){
  await client.query('ROLLBACK').catch(()=>{});
  throw error;
 }
}

async function readPassword(){
 const chunks=[];
 let size=0;
 for await(const chunk of process.stdin){
  size+=chunk.length;
  if(size>4098)throw Error('invalid password size');
  chunks.push(chunk);
 }
 const bytes=Buffer.concat(chunks);
 const password=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\r?\n$/,'');
 bytes.fill(0);
 for(const chunk of chunks)chunk.fill(0);
 return password;
}

if(import.meta.main){
 const [username,name]=process.argv.slice(2);
 let client;
 try{
  if(process.argv.length!==4||!name||process.env.PGDATABASE!=='diy_workbench')throw Error('invalid arguments');
  const password=await readPassword();
  client=new pg.Client({connectionTimeoutMillis:5000,statement_timeout:10000});
  await client.connect();
  await createWorkbenchViewer(client,{username,name,password});
  console.log('已创建新账号，三店生效权限均为工作台只读。');
 }catch{
  console.error('创建失败。请核对正式数据库、浏览角色迁移、管理员权限、用户名是否已占用及密码长度。');
  process.exitCode=1;
 }finally{if(client)await client.end().catch(()=>{});}
}
