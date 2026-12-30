// 只使用 NAS 数据库验证会话。访问令牌和续期令牌分别保存 SHA-256 摘要。
import {createHash,randomBytes,scrypt as derive,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {Fault,requireValue} from './config.mjs';

const scrypt=promisify(derive);
const scryptOptions={N:32768,r:8,p:3,maxmem:64*1024*1024};
const accessSeconds=2*60*60;
const fakeSalt=randomBytes(16);
const token=(prefix)=>prefix+randomBytes(32).toString('base64url');
const digest=value=>createHash('sha256').update(value).digest();
const validAccess=value=>typeof value==='string'&&/^nasa_[A-Za-z0-9_-]{43}$/.test(value);
const validRefresh=value=>typeof value==='string'&&/^nasr_[A-Za-z0-9_-]{43}$/.test(value);
const denied=()=>new Fault('UNAUTHENTICATED',401);

export function normalizeUsername(value){
 requireValue(typeof value==='string'&&value.trim()&&Buffer.byteLength(value.trim())<=192&&!/[\x00-\x1f\x7f]/.test(value));
 return value.trim().toLowerCase();
}
function validPassword(value){
 // 登录按原值校验，包括旧账号可能使用的纯空白。整包大小和并发仍由认证入口限制。
 requireValue(typeof value==='string'&&value.length>0);
}

export async function hashPassword(password,salt=randomBytes(16)){
 validPassword(password);
 return {salt,hash:await scrypt(password,salt,32,scryptOptions)};
}

async function matchesPassword(account,password){
 const {hash}=await hashPassword(password,account?.password_salt??fakeSalt);
 return Boolean(account?.enabled&&timingSafeEqual(hash,account.password_hash));
}

function loginLimiter(now){
 const windowMs=60000,windows=new Map();
 return (source,key)=>{
  const time=now();
  for(const [item,bucket] of windows)if(bucket.until<=time)windows.delete(item);
  for(const [name,limit] of [[JSON.stringify([source]),60],[JSON.stringify([source,key]),8]]){
   if(!windows.has(name)){
    requireValue(windows.size<4096,'AUTH_RATE_LIMITED',429);
    windows.set(name,{until:time+windowMs,count:0});
   }
   requireValue(++windows.get(name).count<=limit,'AUTH_RATE_LIMITED',429);
  }
 };
}

export function createLocalAuth(db,config,{now=Date.now}={}){
 const limit=loginLimiter(now);
 let activeLogins=0;
 const accountFor=async username=>(await db.query(`
   SELECT a.uid,a.password_salt,a.password_hash,m.enabled
   FROM nas_auth.accounts a JOIN nas_auth.members m USING(workspace_id,uid)
   WHERE a.workspace_id=$1 AND a.username_key=$2`,[config.workspace,username])).rows[0];

 async function issue(account){
  const access=token('nasa_'),refresh=token('nasr_');
  const {rows:[session]}=await db.query(`
   INSERT INTO nas_auth.sessions(workspace_id,uid,access_hash,refresh_hash,credential_salt,access_until,refresh_until)
   SELECT a.workspace_id,a.uid,$3,$4,a.password_salt,now()+interval '2 hours',now()+interval '30 days'
   FROM nas_auth.accounts a JOIN nas_auth.members m USING(workspace_id,uid)
   WHERE a.workspace_id=$1 AND a.uid=$2 AND m.enabled AND a.password_hash=$5 RETURNING uid`,
  [config.workspace,account.uid,digest(access),digest(refresh),account.password_hash]);
  if(!session)throw denied();
  // 正常登录时收拢该成员已过期的设备会话，保留仍有效的其他设备。
  await db.query('DELETE FROM nas_auth.sessions WHERE workspace_id=$1 AND uid=$2 AND refresh_until<=now()',
   [config.workspace,account.uid]);
  return {token_type:'Bearer',access_token:access,refresh_token:refresh,sub:session.uid,expires_in:accessSeconds};
 }

 async function login(body,source){
  const key=normalizeUsername(body?.username),password=body.password;
  validPassword(password);
  limit(source,key);
  requireValue(activeLogins<2,'AUTH_RATE_LIMITED',429);
  ++activeLogins;
  try{
   // 密码登录只核对已登记的本地账号，不再按外部返回创建用户。
   const account=await accountFor(key);
   if(!await matchesPassword(account,password))throw denied();
   return await issue(account);
  }finally{--activeLogins;}
 }

 async function refresh(body){
  const refresh=body?.refresh_token;
  requireValue(validRefresh(refresh)&&body.grant_type==='refresh_token','UNAUTHENTICATED',401);
  const access=token('nasa_'),next=token('nasr_');
  // 原续期凭据只能消费一次。上一次摘要只可用于退出时撤销同时轮换的会话。
  const {rows:[result]}=await db.query(`
   UPDATE nas_auth.sessions s SET previous_refresh_hash=s.refresh_hash,
     refresh_hash=$3,access_hash=$4,access_until=now()+interval '2 hours'
   FROM nas_auth.accounts a JOIN nas_auth.members m USING(workspace_id,uid)
   WHERE s.workspace_id=$1 AND s.refresh_hash=$2 AND s.refresh_until>now()
     AND a.workspace_id=s.workspace_id AND a.uid=s.uid AND a.password_salt=s.credential_salt AND m.enabled RETURNING s.uid`,
  [config.workspace,digest(refresh),digest(next),digest(access)]);
  if(!result)throw denied();
  return {token_type:'Bearer',access_token:access,refresh_token:next,sub:result.uid,expires_in:accessSeconds};
 }

 async function logout(body){
  const refresh=body?.refresh_token;
  requireValue(validRefresh(refresh),'UNAUTHENTICATED',401);
  await db.query(`
   DELETE FROM nas_auth.sessions
   WHERE workspace_id=$1 AND (refresh_hash=$2 OR previous_refresh_hash=$2)`,
  [config.workspace,digest(refresh)]);
  return {};
 }

 // 每次都查询当前会话、账号绑定与成员状态。复核函数只保留摘要，不把票据挂在成员或响应上。
 function sessionReader(header){
  const access=typeof header==='string'?header.slice(7):null;
  requireValue(typeof header==='string'&&header.startsWith('Bearer ')&&validAccess(access),'UNAUTHENTICATED',401);
  const hash=digest(access);
  return async(connection=db)=>{
   // 在已有写事务中 now() 固定为事务开始时间，必须以复核语句执行时间判断过期。
   const {rows:[member]}=await connection.query(`
   SELECT s.uid,s.workspace_id AS "workspaceId",a.member_id AS "memberId",a.display_name AS name
   FROM nas_auth.sessions s JOIN nas_auth.accounts a USING(workspace_id,uid)
   JOIN nas_auth.members m USING(workspace_id,uid)
   WHERE s.workspace_id=$1 AND s.access_hash=$2 AND s.access_until>statement_timestamp() AND s.refresh_until>statement_timestamp()
    AND a.password_salt=s.credential_salt AND m.enabled`,
   [config.workspace,hash]);
   if(!member)throw denied();
   return member;
  };
 }
 async function authenticate(header){return sessionReader(header)();}
 return {authenticate,sessionReader,login,refresh,logout};
}
