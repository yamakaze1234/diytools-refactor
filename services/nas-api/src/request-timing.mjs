import {AsyncLocalStorage} from 'node:async_hooks';

// 只记录固定操作类别和分段耗时，禁止输出 URL 参数、SQL、账户、凭据或正文。
const timings=new AsyncLocalStorage();
const routes=new Map([
 ['/api/v1/auth/session','session'],['/api/v1/auth/login','login'],['/api/v1/auth/refresh','refresh'],['/api/v1/me','me'],
 ['/api/v1/operations/workspace-index','index'],['/api/v1/operations/workspace-catalog','catalog']
]);
export function traceNasRequest(req,res,run,{now=()=>performance.now(),report=record=>console.warn(JSON.stringify(record))}={}){
 const path=req.url.split('?')[0];
 const route=routes.get(path)??(path.startsWith('/api/v1/operations/')?'operations':null);
 if(!route||!res.once)return run();
 const start=now();
 const data={event:'nas_slow_request',route,acquireMs:0,queryMs:0,maxQueryMs:0,queries:0};
 // 只认三店固定标识，方便将慢请求与现场反馈的店铺和时间对应起来。
 const shop=new URLSearchParams(req.url.slice(path.length)).get('shop_id');
 if(['intel','gigabyte','jonsbo'].includes(shop))data.shop=shop;
 let done=false;
 // close 可能早于数据库返回，单独标记断开，不能推断写入失败。
 const end=finished=>{
  if(done)return;
  done=true;
  const totalMs=Math.round(now()-start);
  if(totalMs<1000&&finished)return;
  report({...data,at:new Date().toISOString(),totalMs,finished,status:res.headersSent?res.statusCode:null,
   flushMs:data.readyMs==null?null:totalMs-data.readyMs});
 };
 res.once('finish',()=>end(true));
 res.once('close',()=>end(false));
 return timings.run({data,now,start},run);
}
export function markNasResponse(requestId,body){
 const scope=timings.getStore();
 if(!scope)return;
 scope.data.requestId=requestId;
 scope.data.bytes=Buffer.byteLength(body);
 scope.data.readyMs=Math.round(scope.now()-scope.start);
}
// pool.query 的总耗时包含其内部取连接时间。并发查询可能重叠，累计值不能直接相加。
export function timeNasDatabase(kind,run){
 const scope=timings.getStore();
 if(!scope)return run();
 const {now,data}=scope,start=now();
 return (async()=>{
  try{return await run();}
  finally{
   const elapsed=Math.round(now()-start);
   if(kind==='acquire')data.acquireMs+=elapsed;
   else{data.queries++;data.queryMs+=elapsed;data.maxQueryMs=Math.max(data.maxQueryMs,elapsed);}
  }
 })();
}
