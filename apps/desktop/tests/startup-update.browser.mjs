// 使用已构建的真实桌面宿主、iframe 与本地桥接。仅替换 Tauri IPC，不接触用户目录和 API。
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
test('常驻提醒共享在途检查并保留焦点、草稿和手动入口',{timeout:30000},async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true,args:['--proxy-server=http://127.0.0.1:1']});
 t.after(()=>browser.close());
 const page=await browser.newPage({serviceWorkers:'block'});
 const root=new URL('../dist/',import.meta.url),origin='https://desktop.invalid';
 const calls=[],cancelled=[],writes=[],errors=[];
 const commands=[],checks=[],exports=[];
 // 真实绘图后仅在内存接收 PNG，不打开文件选择器或写入用户目录。
 const exported=Promise.withResolvers();
 const result=(body,status=200)=>({status,body:JSON.stringify(body)});
 const configs=Array.from({length:30},(_,i)=>{
  const link=i;
  const product={id:'link-'+link,name:'合成链接 '+link,shopId:'jonsbo',spu:String(100000+link),configs:[]};
  return {...blankConfig(null,product,'配置'+(i+1),''),id:'cfg-'+i,skuId:String(800000+i),workspaceOrder:i,
   price:2000+i,shortNameAuto:false,shortName:'测试简称',actualParts:[]};
 });
 const summaries=configs.map(row=>({...summaryOf(row),nasVersion:'1'}));
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',route=>{
  const url=new URL(route.request().url()),file=new URL(url.pathname==='/'?'index.html':url.pathname.slice(1),root);
  if(url.origin!==origin||!file.href.startsWith(root.href))return route.abort();
  return route.fulfill({path:fileURLToPath(file)});
 });
 await page.exposeFunction('fixtureInvoke',async(command,args)=>{
  commands.push(command);
  if(command==='workbench_export_folder'){
   const {phase,files}=args.payload;
   if(phase==='begin')return {token:'fixture',directory:'fixture'};
   if(phase==='append')exports.push(...files);
   if(phase==='finish')exported.resolve();
   return {ok:true,directory:'fixture',files:exports.map(file=>file.name)};
  }
  if(command==='updater_check'){
   const check=Promise.withResolvers();
   checks.push(check);
   return check.promise;
  }
  if(command==='erp_runtime_check')return {status:'ready'};
  if(command==='plugin:app|version')return '0.2.76';
  if(command==='nas_identity_request')return result({session:{configured:true,authenticated:true,member:{uid:'operator',workspaceId:'fixture'}}});
  if(command==='nas_cancel_startup'){cancelled.push(args.startupId);return;}
  if(command!=='nas_native_request')return 1;
  if(args.route==='/settings')return result({configured:true,main_editor:true,endpoint_id:'fixture',acceptance:false});
  if(args.method!=='GET')writes.push(args.route);
  calls.push(args);
  const path=args.route.split('?')[0];
  if(path.endsWith('/me')){
   return result({ok:true,uid:'operator',workspace_id:'fixture',shops:[{shop_id:'jonsbo',role:'operations'}],
    shop_capabilities:{jonsbo:{data_source:'jonsbo_live',workspace_writes:true,configuration_writes:true}}});
  }
  if(path.endsWith('/workspace-index')){
   return result({ok:true,data:{revision:'1',summaries}});
  }
  if(path.endsWith('/workspace-catalog')){
   return result({ok:true,data:{shopSettings:{jonsbo:{}},costSource:[],sourceCatalog:[]}});
  }
  const document=configs.find(row=>path.endsWith('/configurations/'+row.id)); return result({ok:true,data:document?{id:document.id,document,version:'1',dependencies:{sources:{},costs:{}}}:[]});
 });
 await page.addInitScript(()=>{
  window.isTauri=true;
  // 只推进半小时定时器，保留编辑器和登录的真实时序。
  const repeat=window.setInterval.bind(window),clear=window.clearInterval.bind(window);
  window.timers=new Map();
  window.setInterval=(callback,delay,...args)=>{
   const id=repeat(callback,delay,...args);
   if(delay===1800000)window.timers.set(id,callback);
   return id;
  };
  window.clearInterval=id=>{window.timers.delete(id);clear(id);};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
   transformCallback:()=>1,unregisterCallback:()=>{},convertFileSrc:()=>location.origin,
   invoke:(command,args)=>window.fixtureInvoke(command,args)};
 });
 page.setDefaultTimeout(5000);
 await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
 const frame=page.frameLocator('.legacy-workbench-frame');
 const notice=page.locator('.startup-update-notice');
 const dialog=page.getByRole('dialog',{name:'检查更新'});
 const tick=async()=>page.evaluate(()=>{
  if(window.timers.size!==1)throw Error('调度数量异常');
  for(const callback of window.timers.values())callback();
 });
 const reply=async(version,available=true)=>{
  checks.at(-1).resolve({currentVersion:'0.2.76',version,available,canInstall:true,source:'Gitea',notes:'合成更新说明',message:'可用'});
  await page.waitForTimeout(100);
 };
 const manual=async()=>{
  await frame.locator('.app-more summary').click();
  await frame.getByRole('button',{name:'检查更新',exact:true}).click();
  await dialog.waitFor();
 };
 const close=()=>dialog.getByLabel('关闭更新窗口').click();
 await frame.locator('[data-product-toggle="link-0"]').waitFor();
 await tick();
 assert.equal(checks.length,1);
 await reply('0.2.76',false);
 assert.equal(await notice.count(),0);
 await tick();
 await reply('0.2.75',false);
 assert.equal(await notice.count(),0);
 await tick();
 checks.at(-1).reject(Error('离线'));
 await page.waitForTimeout(100);
 assert.equal(await notice.count(),0);
 // 在真实工作台模拟未保存输入与脏状态，禁止触发退出保存。
 await frame.locator('[data-product-toggle="link-0"] .link-arrow').click();
 await frame.locator('.config-item[data-id="cfg-0"]').click();
 const input=frame.locator('[data-continuous-config="cfg-0"] .ov-short-name:visible').first();
 await input.fill('未存草稿');
 await input.press('Enter');
 await frame.locator('#save-status').filter({hasText:'本机有'}).waitFor();
 await page.setViewportSize({width:1480,height:900});
 const editor=page.locator('iframe.legacy-workbench-frame');
 const before=await editor.boundingBox();
 const shot=async name=>{
  if(process.env.NOTICE_SHOTS)await page.screenshot({path:process.env.NOTICE_SHOTS+'/'+name+'.png'});
 };
 await input.focus();
 await input.evaluate(el=>{
  window.workbenchBeforeQuit=()=>window.fixtureInvoke('fixture_save');
  el.setSelectionRange(1,3);
 });
 await frame.locator('#dimensions').filter({hasText:'px'}).waitFor();
 await shot('before');
 await tick();
 await reply('0.2.77');
 await notice.waitFor();
 assert.deepEqual(await input.evaluate(el=>[document.activeElement===el,el.value,el.selectionStart,el.selectionEnd]),[true,'未存草稿',1,3]);
 assert.deepEqual(await editor.boundingBox(),before);
 for(const [width,height] of [[1553,923],[980,680],[360,480],[1480,900]]){
  await page.setViewportSize({width,height});
  const box=await notice.boundingBox(),area=await editor.boundingBox();
  console.log({width,height,box,area});
  assert.equal(area.y+area.height,height);
  assert.equal(box.width,300);
  assert.ok(box.height>=90 && box.height<=110);
  assert.equal(width-box.x-box.width,10);
  assert.equal(height-box.y-box.height,10);
  assert.equal(await notice.evaluate(el=>getComputedStyle(el).borderRadius),'12px');
  await shot(width);
 }
 // 浮窗外的真实预览开关仍能使用，收起时提醒不随之消失。
 await frame.locator('#preview-close').click();
 await frame.locator('#download').waitFor({state:'hidden'});
 await notice.waitFor();
 await shot('collapsed');
 await frame.locator('#preview-toggle').click();
 await frame.locator('#image-export-kind').selectOption('long');
 const download=frame.locator('#download');
 const button=await download.boundingBox();
 const x=button.x+button.width/2,y=button.y+button.height/2;
 assert.ok(await notice.evaluate((el,[x,y])=>el.contains(document.elementFromPoint(x,y)),[x,y]));
 await notice.getByText('稍后').click();
 assert.deepEqual(await editor.boundingBox(),before);
 assert.deepEqual(await download.boundingBox(),button);
 await page.mouse.click(x,y);
 await exported.promise;
 assert.equal(exports.length,1);
 assert.match(exports[0].base64,/^iVBORw0KGgo/);
 console.log('PNG',x,y,exports[0].name);
 await shot('dismissed');
 await tick();
 await reply('0.2.77');
 assert.equal(await notice.count(),0);
 await tick();
 await reply('0.2.78');
 await notice.getByText(/0.2.78/).waitFor();
 await notice.getByText('查看更新').click();
 assert.equal(await notice.count(),0);
 await dialog.getByText('0.2.78',{exact:true}).waitFor();
 assert.equal(checks.length,6);
 await tick();
 assert.equal(checks.length,6);
 await close();
 // 手动接管后先关闭，再收到旧回执，不能补弹。
 await tick();
 await manual();
 await close();
 await reply('0.2.79');
 assert.equal(checks.length,7);
 assert.equal(await notice.count(),0);
 await manual();
 await reply('0.2.79');
 await dialog.getByText('0.2.79',{exact:true}).waitFor();
 assert.equal(checks.length,8);
 assert.equal(commands.filter(c=>c==='erp_runtime_check').length,1);
 assert.deepEqual(commands.filter(c=>['updater_download','updater_install','fixture_save'].includes(c)),[]);
 assert.deepEqual(errors,[]);
 assert.deepEqual(writes.filter(path=>!path.includes('/workspace/source-usage')),[]);
 assert.equal(await input.inputValue(),'未存草稿');
 assert.deepEqual(await input.evaluate(async()=> (await window.workbenchCacheStatus()).drafts.map(d=>d.id)),['cfg-0']);
 // 新会话重新提示同版，验证深色卡片和关闭按钮的同版本抑制。
 await page.evaluate(()=>localStorage.setItem('diytools.workbench.endfield.theme.v1','dark'));
 await page.reload();
 await frame.locator('[data-product-toggle="link-0"]').waitFor();
 await reply('0.2.77');
 await notice.waitFor();
 await tick();
 await reply('0.2.77');
 assert.equal(await notice.count(),1);
 assert.equal(checks.length,10);
 await frame.locator('[data-product-toggle="link-0"] .link-arrow').click();
 await frame.locator('.config-item[data-id="cfg-0"]').click();
 await frame.locator('#dimensions').filter({hasText:'px'}).waitFor();
 await shot('dark');
 await notice.getByRole('button',{name:'关闭版本提醒'}).click();
 await tick();
 await reply('0.2.77');
 assert.equal(checks.length,11);
 assert.equal(await notice.count(),0);
 assert.deepEqual(errors,[]);
});
