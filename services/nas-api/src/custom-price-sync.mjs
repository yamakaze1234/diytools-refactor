import {createHash,randomUUID} from 'node:crypto';
import {readFile,realpath,stat,chmod,writeFile,rename,unlink} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {createManualTaxReader} from './internal-host-tax.mjs';
import {skuCode} from './lan-sales-snapshot.mjs';
import {defaultCustomPriceWho} from './config.mjs';
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const finitePrice=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
const validWho=value=>Array.isArray(value)&&value.every(name=>typeof name==='string');
const ordered=items=>Object.entries(items).sort(([a],[b])=>a<b?-1:a>b?1:0);
const priceEntry=({name,price,who,scope})=>({name,price,who,scope});
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const localTime=now=>new Date(Number(now)+8*3600*1000).toISOString().slice(0,19).replace('T',' ');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const validEntry=it=>plain(it)&&typeof it.name==='string'&&finitePrice(it.price)&&validWho(it.who)&&['host','erp','both'].includes(it.scope);
const validState=it=>plain(it)&&finitePrice(it.price)&&typeof it.synced_at==='string';

function validateDocument(document){
 if(document!==null&&(!plain(document)||document.v!==1||typeof document.enabled!=='boolean'||
    !plain(document.items)||!Object.values(document.items).every(validEntry)))throw Error('INVALID_CUSTOM_PRICE_DOCUMENT');
}

function validateState(state){
 if(state!==null&&(!plain(state)||state.v!==1||!plain(state.managed_gids)||
    !Object.entries(state.managed_gids).every(([gid,item])=>skuCode(gid)&&validState(item))))throw Error('INVALID_CUSTOM_PRICE_STATE');
}

function priceProjection(document,gid){
 const entry=document?.items[gid];
 return entry?[entry.price,entry.scope]:null;
}

function documentFingerprint(document,touched){
 return document===null?null:digest(touched.map(gid=>[gid,priceProjection(document,gid)]));
}

export function mergeCustomPriceDocument(existingDoc,stateDoc,manualItems,{defaultWho=defaultCustomPriceWho,now=Date.now()}={}){
 validateDocument(existingDoc);
 validateState(stateDoc);
 if(!validWho(defaultWho)||!defaultWho.length)throw Error('INVALID_CUSTOM_PRICE_DEFAULT_WHO');
 const at=localTime(now),original=Object.fromEntries(ordered(existingDoc?.items??{}).map(([gid,it])=>[gid,priceEntry(it)]));
 const items=new Map(Object.entries(original)),previous=stateDoc?.managed_gids??{},managed=new Map();
 const stats={added:0,updated:0,removed:0,kept:0};
 // 此清单只存在旁路状态。大象保存原 JSON 即使清洗字段，也不影响托管归属。
 for(const item of manualItems){
  const {goods_id:gid,cost_cents:cents}=item;
  if(!skuCode(gid)||!Number.isSafeInteger(cents)||cents<0||managed.has(gid))throw Error('INVALID_MANUAL_TAX_ITEM');
  const prior=items.get(gid),price=cents/100;
  const name=typeof item.name==='string'?Array.from(item.name.trim()).slice(0,80).join(''):'';
  const next={name:prior?.name.trim()?prior.name:name||gid,price,who:prior?.who??[...defaultWho],scope:'host'};
  if(!prior)stats.added++;
  else if(!same(prior,next))stats.updated++;
  items.set(gid,next);
  const priorManaged=Object.hasOwn(previous,gid)?previous[gid]:null;
  managed.set(gid,{price,synced_at:priorManaged?.price===price?priorManaged.synced_at:at});
 }
 for(const gid of Object.keys(previous)){
  if(!managed.has(gid)&&items.delete(gid))stats.removed++;
 }
 stats.kept=items.size-stats.added-stats.updated;
 const nextItems=Object.fromEntries(ordered(Object.fromEntries(items)));
 const managed_gids=Object.fromEntries(ordered(Object.fromEntries(managed)));
 const changed=existingDoc===null||!same(original,nextItems);
 const summary=digest(Object.entries(managed_gids).map(([gid,item])=>[gid,item.price]));
 const stateChanged=stateDoc?.digest!==summary||!same(ordered(previous),ordered(managed_gids));
 return {changed,nextDoc:{v:1,at:changed?at:existingDoc.at,enabled:existingDoc?.enabled??true,items:nextItems},
  nextState:stateChanged?{v:1,at,digest:summary,managed_gids}:stateDoc,stats};
}

async function readText(path){
 try{return await readFile(path,'utf8');}
 catch(error){if(error.code==='ENOENT')return null;throw error;}
}

function parse(text,errorCode){
 if(text===null)return null;
 try{const value=JSON.parse(text);if(plain(value))return value;}catch{}
 throw Error(errorCode);
}

async function writeAtomic(path,document,expected,mode=0o600){
 const temporary=join(dirname(path),'.'+basename(path)+'.'+randomUUID()+'.tmp');
 try{
  await writeFile(temporary,JSON.stringify(document,null,1),{encoding:'utf8',flag:'wx',mode,flush:true});
  if(expected!==null)await chmod(temporary,(await stat(path)).mode&0o777);
  // 大象管理员在读和写之间改了文件时，下轮重读并合并。
  if(await readText(path)!==expected)throw Error('CUSTOM_PRICE_RETRY_CONCURRENT_EDIT');
  await rename(temporary,path);
 }finally{
  try{await unlink(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}
 }
}

export function createCustomPriceSync({databases,filePath,statePath,defaultWho=defaultCustomPriceWho,
 intervalMs=60000,initialDelayMs=15000,debounceMs=1500,readManual=createManualTaxReader(databases),
 logger=message=>console.error(message)}){
 let running=false,pending=false,inFlight,aligned;
 let initial,timer,debounce;
 async function sync(){
  const manual=await readManual();
  // 同一个读取结果代表成本指纹未变；已经对齐时不打开文件。
  if(manual===aligned)return;
  const statePending=statePath+'.pending';
  // 即使父目录经过挂载别名，也不得让状态或恢复记录覆盖价格文件。
  const samePath=await Promise.all([filePath,statePath,statePending].map(async path=>{
   let resolved;
   try{resolved=await realpath(path);}
   catch(error){if(error.code!=='ENOENT')throw error;resolved=join(await realpath(dirname(path)),basename(path));}
   return process.platform==='win32'?resolved.toLowerCase():resolved;
  }));
  if(new Set(samePath).size!==samePath.length)throw Error('INVALID_CUSTOM_PRICE_SYNC_PATHS');
  const fileText=await readText(filePath);
  const existing=parse(fileText,'INVALID_CUSTOM_PRICE_DOCUMENT');
  validateDocument(existing);
  let stateText=await readText(statePath);
  let state=parse(stateText,'INVALID_CUSTOM_PRICE_STATE');
  validateState(state);
  const pendingText=await readText(statePending);
  const intent=parse(pendingText,'INVALID_CUSTOM_PRICE_PENDING');
  if(intent){
   if(intent.v!==1||!plain(intent.nextState)||typeof intent.after!=='string'||
     !(intent.before===null||typeof intent.before==='string')||
     !Array.isArray(intent.touched)||!intent.touched.every(skuCode))throw Error('INVALID_CUSTOM_PRICE_PENDING');
   validateState(intent.nextState);
   const current=documentFingerprint(existing,intent.touched);
   if(!same(state,intent.nextState)){
    if(current===intent.after){
     await writeAtomic(statePath,intent.nextState,stateText);
     state=intent.nextState;
     stateText=JSON.stringify(state,null,1);
    }else if(current!==intent.before){
     // 无法确认价格替换是否成功，不推断人工维护项的归属。
     throw Error('CUSTOM_PRICE_PENDING_REQUIRES_REVIEW');
    }
   }
   await unlink(statePending);
  }
  const merged=mergeCustomPriceDocument(existing,state,manual.items,{defaultWho});
  const stateChanged=merged.nextState!==state;
  if(merged.changed&&stateChanged){
   // 旁路恢复记录不进入大象文件，且正式状态仍在价格替换成功后提交。
   const touched=[...new Set([...Object.keys(state?.managed_gids??{}),...Object.keys(merged.nextState.managed_gids)])].sort()
    .filter(gid=>!same(priceProjection(existing,gid),priceProjection(merged.nextDoc,gid)));
   await writeAtomic(statePending,{v:1,touched,before:documentFingerprint(existing,touched),
    after:documentFingerprint(merged.nextDoc,touched),nextState:merged.nextState},null);
  }
  if(merged.changed)await writeAtomic(filePath,merged.nextDoc,fileText,0o644);
  if(stateChanged)await writeAtomic(statePath,merged.nextState,stateText);
  if(merged.changed&&stateChanged)await unlink(statePending);
  aligned=manual;
 }
 function queue(){
  if(!running)return;
  if(inFlight){pending=true;return;}
  inFlight=(async()=>{
   do{
    pending=false;
    try{await sync();}
    catch(error){logger('自定义价格同步失败：'+(error.code??error.message));}
   }while(running&&pending);
  })().finally(()=>{inFlight=null;});
 }
 return {
  start(){
   if(running)return;
   running=true;
   initial=setTimeout(()=>{queue();timer=setInterval(queue,intervalMs);},initialDelayMs);
  },
  trigger(){
   if(!running)return;
   if(inFlight){pending=true;return;}
   clearTimeout(debounce);
   debounce=setTimeout(queue,debounceMs);
  },
  async stop(){
   running=false;
   clearTimeout(initial);
   clearInterval(timer);
   clearTimeout(debounce);
   await inFlight;
  },
 };
}
