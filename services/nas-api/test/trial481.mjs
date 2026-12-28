// 仅供本机集成测试读取外部隔离夹具，不提供模拟库初始化或服务启动功能。
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createLocalAuth} from '../src/local-auth.mjs';

const home='D:/OpsTrial481/',workspace='mock-481',host='127.0.0.1';
const shops=['intel','gigabyte','jonsbo'];
const secret=()=>randomBytes(24).toString('hex');
const connection={host,port:56482,database:'nas481_trial',connectionTimeoutMillis:700};
const profile=shopId=>({shopId,pg:{...connection,user:'nas481_'+shopId,max:2}});
export const config={host,port:18483,workspace,dataset:'intel_live',authMode:'local',
 // 独立许可表只存在于本次试用进程中，既有员工店权不自动附带监控权限。
 monitorGrants:new Set(['mock-481-owner']),
 ...profile('intel'),additionalShops:shops.slice(1).map(profile),clientOrigins:[]};
const mockUsers=['mock-481-owner','mock-481-namesake','mock-481-staff'];
export async function issue(){
 const passwords=JSON.parse(readFileSync(home+'mock.json'));
 const db=new pg.Pool(config.pg),auth=createLocalAuth(db,config);
 try{
  const tokens={};
  for(const username of mockUsers){
   const {access_token,sub}=await auth.login({username,password:passwords[username]},host);
   if(sub!==username)throw Error('模拟账号不匹配');
   tokens[sub]={access:access_token,code:secret()};
  }
  return tokens;
 }finally{await db.end();}
}
