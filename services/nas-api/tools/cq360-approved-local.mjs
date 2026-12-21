// 原批准样本在核验当前员工、店铺与项目组后才按店导入。原档永远只读。
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {readFile,mkdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:https';
import {isDeepStrictEqual} from 'node:util';
import {Fault} from '../src/config.mjs';
import {createCompanyIdentity} from '../src/company-identity.mjs';
import {startSourceAcceptance} from './shared-sources-acceptance.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
// 不接受来自历史私有试用目录的业务样本。
const sampleDigest='disabled';
const shops=['intel','gigabyte','jonsbo'];
const workspace='workbench-main';
const costs=/^(?:erp|tax|defaultTax|nasManualTax|nasTaxOverride|taxOverride|cost|(?:erp|tax)(?:Price|Cost|Profit|Missing|Unknown|UnitCents)|unitCost|profit|margin)$/i;
const stock=/^stock(?:Available|IncomingAvailable|UpdatedAt|Source|Status|Missing|Quantity)?$/i;
function projectFields(value,allow){
 if(Array.isArray(value))return value.map(row=>projectFields(row,allow));
 if(!value||typeof value!=='object')return value;
 return Object.fromEntries(Object.entries(value).filter(([field])=>(allow.cost||!costs.test(field))&&(allow.inventory||!stock.test(field)))
  .map(([field,val])=>[field,projectFields(val,allow)]));
}
export function filterApprovedSnapshot(snapshot,rights){
 return {format:snapshot.format,scope:snapshot.scope,shops:Object.fromEntries(shops
  .filter(shop=>rights[shop]?.includes('read')).map(shop=>{
   const origin=snapshot.shops[shop];
   const allow={cost:rights[shop].includes('cost'),inventory:rights[shop].includes('inventory')};
   // 未核权的成本列和库存字段不会进入 SQLite/WASM 回环库；名称与实际 BOM 保留原样。
   return [shop,projectFields(origin,allow)];
  }))};
}
export function sampleRights(identity){
 return Object.fromEntries(shops.flatMap(shop=>{
  const row=identity.local_permissions?.shops[shop];
  if(!row)return [];
  return [[shop,['read',...(row.cost?['cost']:[]),...(row.inventory?['inventory']:[]),
   ...(row.edit?['edit','sync']:[]),...(row.edit&&row.cost?['export']:[])]]];
 }));
}
function sampleScope(identity,rights=sampleRights(identity)){
 const {groups,allProjectGroups}=identity.local_permissions??{};
 if(identity.issuer!=='cq360'||!Object.keys(rights).length||!Array.isArray(groups)||
  typeof allProjectGroups!=='boolean'||(!groups.length&&!allProjectGroups))return null;
 // 组名沿用公司核权的精确校验，仅统一顺序；旧的无组键不会再被选中。
 return hash(JSON.stringify([identity.issuer,workspace,identity.subject,sampleDigest,rights,[...groups].sort(),allProjectGroups]));
}
function compareSecret(value,secret){
 const a=Buffer.from(value??''),b=Buffer.from('Bearer '+secret);
 return a.length===b.length&&timingSafeEqual(a,b);
}
async function readLocalSample(path){
 const entry=path&&await stat(path).catch(error=>{if(error.code!=='ENOENT')throw error;return null;});
 if(!entry?.isFile())throw new Fault('APPROVED_SAMPLE_UNAVAILABLE',403);
 if(entry.size!==24896710)throw new Fault('APPROVED_SAMPLE_MISMATCH',403);
 const raw=await readFile(path);
 if(hash(raw)!==sampleDigest)throw new Fault('APPROVED_SAMPLE_MISMATCH',403);
 const parsed=JSON.parse(raw);
 if(parsed.format!==1||parsed.scope!=='saved-three-shop-export'||
   ![1981,1475,2570].every((n,i)=>parsed.shops?.[shops[i]]?.configurations?.length===n))
  throw new Fault('APPROVED_SAMPLE_MISMATCH',403);
 return parsed;
}
async function readCommand(req){
 const chunks=[];let bytes=0;
 for await(const part of req){
  bytes+=part.length;if(bytes>16384)throw new Fault('INVALID_REQUEST',400);
  chunks.push(part);
 }
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
 catch{throw new Fault('INVALID_REQUEST',400);}
}

export async function startApprovedLocal({fixture,data,tls,deploymentId,secret,samplePath,createDemoAccess,companyFixture,
 verify=createCompanyIdentity({includeLocalPermissions:true}),loadSample=readLocalSample,onStartupError=()=>{}}) {
 let active=null,operation=Promise.resolve(),generation=0;
 const send=(res,status,value)=>{
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-workbench-deployment':deploymentId});
  res.end(JSON.stringify(value));
 };
 const recheck=async member=>{
  if(active!==member||!member.headers)throw new Fault('FORBIDDEN',403);
  const verified=await verify(member.headers);
  if(active!==member||sampleScope(verified)!==member.scope)throw new Fault('FORBIDDEN',403);
 };
 const dispose=async()=>{
  const member=active;
  active=null;
  if(member){await member.inner.close();member.demo.close();}
 };
 async function grant(body,requestGeneration){
  const headers={authorization:['Bearer '+(body.ticket??'')],apikey:[body.apikey??'']};
  const verified=await verify(headers),uid='cq360-local:'+hash(verified.subject);
  const rights=sampleRights(verified),scope=sampleScope(verified,rights);
  if(!scope||uid!==body.uid||
   !isDeepStrictEqual(rights,body.rights)||generation!==requestGeneration)throw new Fault('FORBIDDEN',403);
  // 续票时刷新本机访问凭据，同一员工及同一店铺/字段范围保持原副本。
  if(active?.scope===scope){
   active.headers=headers;
   return active.demo.policy.command('company-sample',{uid,shops:Object.keys(rights),rights},'Bearer '+secret);
  }
  await dispose();
  const snapshot=filterApprovedSnapshot(await loadSample(samplePath),rights);
  if(generation!==requestGeneration)throw new Fault('FORBIDDEN',403);
  const directory=join(data,'approved',scope);
  await mkdir(directory,{recursive:true});
  const demo=await createDemoAccess({data:directory,secret,samples:snapshot,company:companyFixture(snapshot)});
  const member={scope,headers,demo};
  let inner;
  try{
   inner=await startSourceAcceptance({fixture,folder:join(directory,'pg'),root:join(directory,'uploads'),
    tls,deploymentId,localAuth:demo.localAuth,accessPolicy:demo.policy,prepareAccess:demo.prepare,approvedSample:snapshot,
    mountOnly:true,sharedSources:true,authenticate:async(...args)=>({...await demo.localAuth.authenticate(...args),sampleScope:scope}),
    beforeCommit:async()=>recheck(member)});
   if(sampleScope(await verify(headers))!==scope||generation!==requestGeneration)throw new Fault('FORBIDDEN',403);
   member.inner=inner;
   const credentials=await demo.policy.command('company-sample',{uid,shops:Object.keys(rights),rights},'Bearer '+secret);
   if(generation!==requestGeneration)throw new Fault('FORBIDDEN',403);
   active=member;
   return credentials;
  }catch(error){if(inner)await inner.close();demo.close();throw error;}
 }
 const server=createServer({key:tls.key,cert:tls.cert,minVersion:'TLSv1.2'},async(req,res)=>{
  try{
   if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.origin)throw new Fault('FORBIDDEN',403);
   // 回环业务以本机样本票据认证，健康响应沿用旧版的部署标识与认证模式合同。
   if(req.method==='GET'&&req.url==='/healthz')return send(res,200,{ok:true,checks:{process:true},deployment_id:deploymentId,auth_mode:'local'});
   if(req.headers['x-workbench-deployment']!==deploymentId)throw new Fault('NAS_DEPLOYMENT_MISMATCH',409);
   if(['/api/v1/dingtalk-test/company-sample','/api/v1/dingtalk-test/company-sample-clear'].includes(req.url)){
    if(req.method!=='POST'||!compareSecret(req.headers.authorization,secret))throw new Fault('UNAUTHENTICATED',401);
    if(req.url.endsWith('-clear')){
     generation++;
     const task=operation.then(dispose);operation=task.catch(()=>{});
     await task;return send(res,200,{ok:true});
    }
    const epoch=generation,body=await readCommand(req);
    const task=operation.then(()=>grant(body,epoch));operation=task.catch(()=>{});
    return send(res,200,await task);
   }
   const current=active;
   if(!current)throw new Fault('UNAUTHENTICATED',401);
   // 每次业务读取以及事务提交前重新核对公司会话，故障或范围变动均拒绝。
   await recheck(current);
   const route=new URL(req.url,'https://127.0.0.1'),scopes=route.searchParams.getAll('sample_scope');
   // 旧编辑器提交时即使原生已经换发新票，原范围的操作也不能写入当前副本。
   if((scopes.length||route.pathname.startsWith('/api/v1/operations/')&&req.method!=='GET')&&
      (scopes.length!==1||scopes[0]!==current.scope))throw new Fault('FORBIDDEN',403);
   if(scopes.length){route.searchParams.delete('sample_scope');req.url=route.pathname+route.search;}
   return current.inner.handle(req,res);
  }catch(error){
   if(!(error instanceof Fault))onStartupError(error);
   return send(res,error instanceof Fault?error.status:503,{error:error instanceof Fault?error.code:'APPROVED_SAMPLE_UNAVAILABLE'});
  }
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 return {url:'https://127.0.0.1:'+server.address().port,async close(){
  generation++;
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  await operation;await dispose();
 }};
}
