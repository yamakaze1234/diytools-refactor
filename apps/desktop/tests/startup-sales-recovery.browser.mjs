// 用真实启动模块、工作台权限初始化和隔离桥接复验两个启动结果。
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {salesRecoveryStorageKey} from '../public/workbench/sales-recovery-record.js';

const output=process.argv[2];
assert.ok(output,'需要隔离证据目录');
await mkdir(output,{recursive:true});
const root=new URL('../public/workbench/',import.meta.url),deployment='synthetic',actor=['workbench-main','fixture'];
const operation='16c39822-bd08-479b-8ad8-69170b268e3d';
const key=salesRecoveryStorageKey({scope:JSON.stringify(['fixture-endpoint:main',JSON.stringify(actor)]),shop:'intel',deployment,actor});
const record={phase:'finish',body:{operation_id:operation,protocol:3,mode:'finish',products:[{product_id:'synthetic-link'}]}};
const requests=[],nativeCalls=[];
let otherShop=false,outcome='prepared',missing=true;
const send=(res,status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
const server=createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');
 if(url.pathname==='/'){
  res.setHeader('content-type','text/html; charset=utf-8');
  return res.end('<script>window.installWorkbenchBridge=async target=>{ target.workbenchLiteMaintenance=(command,args)=>window.syntheticFile(command,args); };</script><iframe src="/workbench/index.html?workspace=nas" title="fixture" width="1150" height="700"></iframe>');
 }
 if(url.pathname==='/api/native-nas/settings')return send(res,200,{configured:true,main_editor:true,endpoint_id:'fixture-endpoint',deployment_id:deployment});
 if(url.pathname==='/api/native-nas/sales-recovery-context')return send(res,200,{endpoint_id:'fixture-endpoint',deployment_id:deployment,actor});
 if(url.pathname==='/api/native-nas/api/v1/me'){
  const shops=otherShop?[{shop_id:'intel',role:'sales'},{shop_id:'gigabyte',role:'operations'}]:[{shop_id:'intel',role:'sales'}];
  const capabilities={gigabyte:{data_source:'gigabyte_live',workspace_writes:true,configuration_writes:true}};
  return send(res,200,{ok:true,uid:actor[1],workspace_id:actor[0],deployment_id:deployment,shops,shop_capabilities:capabilities});
 }
 if(url.pathname.startsWith('/api/native-nas/api/v1/')){
  requests.push([req.method,url.pathname,url.search]);
  if(url.pathname!=='/api/native-nas/api/v1/operations/workspace/sales-recovery/'+operation||
      url.search!=='?shop_id=intel'||decodeURIComponent(req.headers['x-workbench-nas-owner']??'')!==JSON.stringify(actor))
   return send(res,403,{error:'FORBIDDEN'});
  if(missing)return send(res,404,{error:'NOT_FOUND'});
  if(req.method==='POST'&&outcome==='prepared')outcome='canceled';
  return send(res,200,{ok:true,data:{operation_id:operation,shop_id:'intel',outcome}});
 }
 // 编辑区用小型宿主替代，启动和身份判断继续走正式模块。
 if(url.pathname==='/workbench/app.js'){
  res.setHeader('content-type','application/javascript');
  return res.end([
   "import {createNasMainWorkspace} from './nas-main-workspace.js';",
   "const editor=createNasMainWorkspace({nativeRequest:(path,opts)=>fetch('/api/native-nas'+path,opts),storage:localStorage,detailCache:null,planStorage:localStorage,requestedShop:'intel'});",
   "try{await editor.initialize();window.workbenchReady=true;document.body.dataset.authorizedShop=editor.shop();}",
   "catch(error){const message=document.createElement('p');message.className='error';message.textContent='工作台权限不足';document.querySelector('#editor').replaceChildren(message);window.workbenchReady=false;}",
  ].join('\n'));
 }
 const path=url.pathname.slice('/workbench/'.length);
 if(!url.pathname.startsWith('/workbench/')||!/^[a-z0-9_/.\-]+$/i.test(path)||path.includes('..'))return res.writeHead(404).end();
 try{
  const type=path.endsWith('.html')?'text/html':path.endsWith('.js')?'application/javascript':path.endsWith('.css')?'text/css':'application/octet-stream';
  res.setHeader('content-type',type);
  return res.end(await readFile(new URL(path,root)));
 }catch{return res.writeHead(404).end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try{
 browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-gpu','--renderer-process-limit=1']});
 const context=await browser.newContext({viewport:{width:1190,height:740}});
 await context.exposeFunction('syntheticFile',(command,args)=>{nativeCalls.push({command,args});return {pending:false};});
 await context.addInitScript(({key,record})=>{if(window.parent===window)localStorage.setItem(key,JSON.stringify(record));},{key,record});
 const page=await context.newPage();
 const errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 const launch=()=>page.goto('http://127.0.0.1:'+server.address().port);
 await launch();
 const frame=page.frameLocator('iframe'),dialog=frame.getByRole('dialog',{name:'恢复原销售同步'});
 const entry=frame.getByRole('button',{name:'恢复原销售同步',exact:true});
 await frame.getByText('工作台权限不足',{exact:true}).first().waitFor();
 await entry.waitFor();
 await page.screenshot({path:join(output,'recovery-entry-on-startup.png')});
 await entry.click();
 assert.equal(await frame.locator('body.login-required').count(),1);
 assert.deepEqual(requests,[]);
 await dialog.getByRole('button',{name:'查询原操作'}).click();
 await dialog.getByText(/暂未确认原操作状态/).waitFor();
 assert.equal(await dialog.getByRole('button',{name:'确认撤销原操作'}).count(),0);
 assert.deepEqual(nativeCalls,[]);
 assert.equal(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).body.operation_id,key),operation);
 missing=false;
 await dialog.getByRole('button',{name:'查询原操作'}).click();
 const confirmCancel=dialog.getByRole('button',{name:'确认撤销原操作'});
 await confirmCancel.waitFor();
 assert.ok(requests.every(([method])=>method==='GET'));
 for(const theme of ['light','dark']){
  await frame.locator('html').evaluate((node,theme)=>{node.dataset.workbenchTheme=theme;},theme);
  const contrast=await confirmCancel.evaluate(button=>{
   const luminance=color=>color.match(/\d+/g).slice(0,3).map(channel=>Number(channel)/255)
    .map(channel=>channel<=0.04045?channel/12.92:((channel+0.055)/1.055)**2.4)
    .reduce((result,channel,i)=>result+channel*[0.2126,0.7152,0.0722][i],0);
   const style=getComputedStyle(button),ink=luminance(style.color),paper=luminance(style.backgroundColor);
   return (Math.max(ink,paper)+0.05)/(Math.min(ink,paper)+0.05);
  });
  assert.ok(contrast>=4.5,theme+' 确认按钮的对比度 '+contrast);
  await page.screenshot({path:join(output,theme==='light'?'recovery-after-forbidden.png':'recovery-after-forbidden-dark.png')});
 }
 await confirmCancel.click();
 await dialog.getByText('已按原操作回执恢复维护表。').waitFor();
 assert.deepEqual(nativeCalls,[{command:'lite_maintenance_sales_settle',
  args:{shop:'intel',operationId:operation,action:'rollback',expectedActor:actor}}]);
 assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),null);
 assert.equal(requests.filter(([method])=>method==='POST').length,1);
 await page.screenshot({path:join(output,'recovery-after-cancel.png')});

 otherShop=true;outcome='complete';
 await launch();
 await frame.locator('body[data-authorized-shop="gigabyte"]:not(.login-required)').waitFor();
 await entry.click();
 await dialog.getByRole('button',{name:'查询原操作'}).click();
 await dialog.getByRole('button',{name:'按回执核验维护表'}).click();
 await dialog.getByText('原销售操作和维护表已核验完成。').waitFor();
 assert.equal(nativeCalls.at(-1).args.action,'commit');
 assert.equal(requests.filter(([method])=>method==='POST').length,1);
 assert.ok(requests.every(([,path,search])=>path.endsWith(operation)&&search==='?shop_id=intel'));
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({blockedEditorRecovery:true,otherAuthorizedShopRecovery:true,unknownRetained:true,cancelRequests:1,confirmedWithoutSecondWrite:true}));
}finally{
 await browser?.close();
 await new Promise(resolve=>server.close(resolve));
}
