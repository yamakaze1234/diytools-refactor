// 仅拦截到本地静态资源，ERP 和导出回执均由测试提供。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const root=fileURLToPath(new URL('../public/workbench/',import.meta.url));
const styles=fs.readFileSync(path.join(root,'index.html'),'utf8').match(/<link rel="stylesheet"[^>]*>/g).join('');
const out=process.env.TASK_CARD_SHOTS;
test('常驻卡片并行布局、导出面板及悬浮窗增量更新',async()=>{
 const browser=await chromium.launch({channel:'msedge'});
 try{
  const page=await browser.newPage({reducedMotion:'no-preference'});
  await page.route('**/*',route=>{
   const url=new URL(route.request().url());
   if(url.origin!=='https://fixture.test'||!url.pathname.startsWith('/workbench/'))return route.abort();
   const file=path.resolve(root,url.pathname.slice(11));
   if(file===path.resolve(root))return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN" data-workbench-design="endfield"><meta charset="utf-8">'+styles+'<body><div class="workspace"></div><div id="workbench-background-tasks"></div></body></html>'});
   return file.startsWith(root)&&fs.existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  await page.goto('https://fixture.test/workbench/');
  await page.evaluate(async()=>{
   const {createErpMatchingUi}=await import('./erp-matching-ui.js');
   const {startImageExportTask}=await import('./image-export-tasks.js');
   const {createTaskCard}=await import('./task-card.js');
   const job={id:'demo',active:true,phase:'running',finished:10,total:84,items:[],message:'已绑定候选 84 套 · 未绑定 52 套 · 异常 11 套'};
   window.erp=createErpMatchingUi({storage:null,request:async()=>({job}),errorText:String,selectedIds:()=>[]});
   // 模拟三张已交付，第四张仍在绘制，永不触达文件系统。
   let n=0;
   window.exportTask=startImageExportTask({entries:Array.from({length:12},(_,i)=>({config:{},name:i+'.png'})),name:'demo',
    openFolder:async()=>({append:async({name})=>({ok:true,files:[name]})}),
    renderImage:async()=>++n===4?new Promise(resolve=>{window.finishImage=()=>resolve({canvas:document.createElement('canvas')});}):{canvas:document.createElement('canvas')}});
   const host=document.createElement('aside');
   host.className='dd-replace-floating-host';
   const shadow=host.attachShadow({mode:'open'});
   shadow.innerHTML='<link rel="stylesheet" href="./detail-map.css"><div class="dd-replace-floating"></div>';
   document.querySelector('#workbench-background-tasks').append(host);
   const card=createTaskCard(shadow.querySelector('div'),{prefix:'dd-replace-floating'});
   card.update({kind:'running',title:'抖店自动换图 · 12/39',sub:'「Z20」 · 正在检查商品信息、详情图顺序…',pill:'后台运行中',pct:30});
  });
  const dock=page.locator('#workbench-background-tasks');
  await page.waitForFunction(()=>document.querySelector('#image-task-center-toggle')?.textContent.includes('3/12'),null,{timeout:3500});
  for(const [width,theme] of [[1440,'light'],[1100,'dark'],[390,'light'],[360,'dark']]){
   await page.setViewportSize({width,height:800});
   await page.evaluate(theme=>{
    document.documentElement.dataset.workbenchTheme=theme;
    document.documentElement.classList.toggle('dark',theme==='dark');
    document.querySelector('.dd-replace-floating-host').dataset.workbenchTheme=theme;
   },theme);
   await page.waitForTimeout(250);
   const report=await dock.evaluate(el=>{
    const rounded=[...el.querySelectorAll('.erp-match-floating,#image-task-center-toggle')].every(c=>getComputedStyle(c).borderRadius==='10px');
    const boxes=[...el.children].filter(c=>!c.hidden).map(c=>c.getBoundingClientRect());
    return [rounded,boxes.length,el.scrollWidth<=el.clientWidth,boxes.every((a,i)=>boxes.slice(i+1).every(b=>a.right<=b.left||a.bottom<=b.top||a.left>=b.right||a.top>=b.bottom)),document.querySelector('.workspace').getBoundingClientRect().bottom<=el.getBoundingClientRect().top+1,boxes.every(b=>b.width>0&&b.height>0)];
   });
   assert.deepEqual(report,[true,3,true,true,true,true]);
   if(out)await dock.screenshot({path:path.join(out,theme+'-'+width+'.png')});
  }
  await page.click('#image-task-center-toggle');
  await page.getByText('取消任务',{exact:true}).waitFor({timeout:1500});
  // 使用模拟任务验证取消后仍可继续，面板焦点不因生成进度丢失。
  await page.getByText('取消任务',{exact:true}).click();
  await page.evaluate(()=>window.finishImage());
  await page.getByText('继续未完成项',{exact:true}).waitFor({timeout:2000});
  assert.match(await page.locator('#image-task-center-toggle').textContent(),/已取消/);
  await page.getByText('收起',{exact:true}).click();
  assert.ok(await page.locator('#image-task-center').isHidden());
  await page.evaluate(()=>window.erp.dispose());
  await page.goto('https://fixture.test/workbench/');
  await page.addStyleTag({url:'./floating-tasks.css'});
  const result=await page.evaluate(async()=>{
   const {createBackgroundTasksFloatHub}=await import('./background-tasks-float-hub.js');
   const {mountFloatingTasksView}=await import('./floating-tasks-view.js');
   let count=0,now=1000,clicked,closed;
   const view=mountFloatingTasksView(document.body,{onAction:t=>clicked=t.taskId,onDismiss:t=>closed=t.signature});
   const hub=createBackgroundTasksFloatHub({now:()=>now,sync:snapshot=>{count++;view.setState({snapshot});}});
   const send=(id,p,kind='running',taskId=id)=>{now+=200;hub.publish(id,{taskId,kind,title:id+' '+p,progress:p});};
   send('a',null);send('b',2);
   const q=s=>document.querySelector(s),btn=q('.ft-action-btn'),row=q('.ft-item'),animation=q('.ft-fill').getAnimations()[0];
   btn.focus();
   const observer=new MutationObserver(()=>{});
   observer.observe(row,{childList:true,subtree:true,attributes:true});
   send('b',3);send('a',null);send('b',3);
   const checks=[count===3,observer.takeRecords().length===0,document.activeElement===btn,!!animation&&animation===q('.ft-fill').getAnimations()[0]];
   q('[data-ft-collapse]').click();
   const open=q('.ft-capsule-btn');
   send('b',5);send('a',6,'running','new');open.click();
   checks.push(clicked==='new',open.isConnected);
   send('b',8,'attention');q('.ft-capsule-btn').click();
   checks.push(clicked==='b');
   q('[data-ft-expand]').click();q('[data-ft-dismiss]').click();
   checks.push(closed===hub.getSnapshot().signature);
   hub.dispose();view.dispose();
   return checks;
  });
  assert.ok(result.every(Boolean),JSON.stringify(result));
 }finally{await browser.close();}
});
