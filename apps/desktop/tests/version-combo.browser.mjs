import {resolveConfigMemory} from '../public/workbench/memory-consistency.js';
/** 本机回环 Vite + 全拦截内存 API。先跑真实桌面组件，再拿相同的文档生成维护表行。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {artifact,saveUi,undoUi,redoUi} from './continuous-regression-helper.mjs';
import {sample,verifySku,versions} from './version-fixture.mjs';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {configurationSummaryText} from '../public/workbench/configuration-summary.js';

let state=normalizeWorkspaceState({revision:1,updatedAt:new Date().toISOString(),configs:[0,1,2,3,8].map(sample),
 templates:[],sourceCatalog:[],costSource:[],caseGallery:[],shopSettings:{intel:{coupon:0}},logs:[]},[]);
const server=await createServer({server:{host:'127.0.0.1',port:5287,strictPort:true},logLevel:'error'});
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 await server.listen();
 const base='http://127.0.0.1:5287',errors=[];
 const page=await browser.newPage({viewport:{width:2220,height:980},bypassCSP:true,serviceWorkers:'block'});
 page.setDefaultTimeout(5500);page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack);});
 await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const html=(await fs.readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 await page.route('**/workbench/version-fixture',r=>r.fulfill({contentType:'text/html',body:html}));
 let source=await fs.readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 // 总表聚焦即激活本行。非当前行通过单卡编辑，并用总表已有的 field 入口测试没有独立控件的 name。
 source=source.replace('render:(container,model)=>reactWorkbench.continuous(container,model)',
  'render:(container,model)=>{window.grid=model;const field=model.field;model.field=(...args)=>{window.fieldCount=(window.fieldCount||0)+1;return field(...args)};return reactWorkbench.continuous(container,model)}')
  .replace('isViewer:()=>nasMain&&!nasWorkspace.canWrite()','isViewer:()=>window.readOnly');
 await page.route('**/workbench/app.js',r=>r.fulfill({contentType:'text/javascript',body:source+`
 window.memoryProbe={
  historyState:()=>({undo:history.length,redo:redoHistory.length,counter:changeCounter,calls:window.fieldCount||0}),
  painted:()=>!previewBusy&&previewFrame===null&&previewConfigId===active,rows:()=>structuredClone(state.configs),active:()=>active,draw:()=>continuousWorkbench.draw(),
  card:id=>{const node=document.createElement('div');node.dataset.ppCard=id;node.style.cssText='position:fixed;inset:20px;z-index:5000;background:white;overflow:auto';
   document.body.append(node);continuousWorkbench.renderCard(node,id);},
  close:()=>{const node=document.querySelector('[data-pp-card]');continuousWorkbench.releaseCard(node);node.remove();}
 };`}));
 await page.route('**/catalog.json',r=>r.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname,payload=req.method()==='POST'?req.postDataJSON():null;
  let value={};
  if(path==='/api/workspace/index'){const {configs,...metadata}=state;value={revision:state.revision,updatedAt:state.updatedAt,metadata,summaries:configs.map(summaryOf)};}
  else if(path==='/api/configs/load')value={revision:state.revision,configs:state.configs.filter(c=>payload.ids.includes(c.id))};
  else if(path==='/api/state'&&req.method()==='GET')value=state;
  else if(path==='/api/state'&&req.method()==='POST'){state={...state,...Object.fromEntries(['caseGallery','configs','templates','sourceCatalog','costSource','shopSettings'].map(key=>[key,structuredClone(payload[key])])),revision:state.revision+1,updatedAt:new Date().toISOString()};value={...state,state:structuredClone(state)};}
  else if(['/api/configs/patch','/api/configs/batch'].includes(path)){const saved=payload.changes.map(c=>structuredClone(c.after));state.configs=state.configs.map(c=>saved.find(s=>s.id===c.id)||c);state.revision++;value={configs:saved,revision:state.revision,updatedAt:new Date().toISOString(),activityDelta:[]};}
  else if(path==='/api/cost-sync/settings')value=state.costSync||{mode:'cloud',path:'',sheet:'库存数据',goodsColumn:54,taxColumn:67};
  else if(path==='/api/session')value={defaultOperator:'内存隔离验收'};
  else if(path==='/api/native-cloud/status')value={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
  else if(path==='/api/derived/status')value={images:[],running:false};
  await route.fulfill({json:value});
 });
 const side=id=>page.locator('.config-item[data-id="'+id+'"]');
 const row=id=>page.locator('#continuous-workbench [data-continuous-config="'+id+'"]');
 const combo=root=>root.locator('.ov-version input:visible');
 const arrow=root=>root.locator('.ov-version button:visible');
 const list=page.locator('.ov-version-menu'),sheet=page.locator('.ov-sheet-scroll');
 const history=()=>page.evaluate(()=>window.memoryProbe.historyState());
 const rows=()=>page.evaluate(()=>window.memoryProbe.rows());
 async function select(id,product='p0'){
  if(!await side(id).count())await page.locator('[data-product-toggle="'+product+'"] .link-arrow').click();
  await side(id).click();
  await combo(row(id)).waitFor();
  await page.waitForFunction(id=>window.grid?.active===id,id);
 }
 async function open(){
  await page.goto(base+'/workbench/version-fixture');
  await page.waitForFunction(()=>window.workbenchReady);
  await select('c0');await combo(row('c1')).waitFor();
  await page.waitForFunction(()=>window.grid.configs.every(c=>!c.loading));
 }
 await open();
 const input=combo(row('c0'));
 assert.equal(await input.getAttribute('aria-label'),'配置1版本');
 assert.equal(await combo(row('c3')).inputValue(),'');
 for(const dark of [false,true]){
  await page.evaluate(dark=>{document.documentElement.dataset.workbenchTheme=dark?'dark':'light';document.documentElement.classList.toggle('dark',dark);},dark);
  const theme=dark?'dark':'light';
  await arrow(row('c0')).click();
  await list.waitFor();
  assert.equal(await list.evaluate(n=>getComputedStyle(n).backgroundColor),dark?'rgb(35, 39, 44)':'rgb(255, 255, 255)');
  assert.deepEqual(await list.locator('[role=option]').allTextContents(),versions);
  assert.equal(await list.evaluate(n=>n.parentNode===document.body),true);
  await list.locator('[role=option]').nth(3).hover();
  await page.screenshot({path:artifact(theme+'-preset.png')});
  await arrow(row('c0')).click();await input.fill('电竞版');
  await input.press('Enter');await page.waitForFunction(()=>[...document.querySelectorAll('.ov-short-name')].some(n=>n.value.endsWith('丨电竞版')));
  await page.waitForFunction(()=>window.memoryProbe.painted());
  await page.screenshot({path:artifact(theme+'-custom.png')});
  await undoUi(page);await page.waitForFunction(()=>window.grid.configs[0].version==='进阶版');
  await input.fill('放弃');
  await input.press('Escape');assert.equal(await input.inputValue(),'进阶版');
 }
 const start=await history();
 await input.click();assert.equal(await input.evaluate(n=>n.selectionEnd-n.selectionStart),3);await input.press('Control+a');await input.pressSequentially('abc');
 await input.press('Control+z');assert.notEqual(await input.inputValue(),'abc');
 await input.press('Control+y');assert.equal(await input.inputValue(),'abc');
 await input.dispatchEvent('compositionstart');
 await input.fill('组合中');
 await input.press('Enter');await input.press('Escape');
 await input.dispatchEvent('compositionend');
 for(const init of [{key:'Enter',keyCode:229},{key:'Escape',isComposing:true}])await input.dispatchEvent('keydown',init);
 assert.equal(await input.inputValue(),'组合中');await input.press('Escape');
 await input.focus();await input.press('Enter');assert.deepEqual(await history(),start);
 console.log('主题、取消、输入撤销和组合键通过');
 const report=['# 隔离样本逐例核对','','同一动作的前后两行取自页面和相应配置文档。SKU 为合成样本 skuId，末列取轻量维护表主表。','',
  '|店铺|配置 ID|SKU|激活状态|动作|阶段|配置名|版本|黑条简称|左侧标题|硬件摘要|海报简称|维护表复制|维护表导出|',
  '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
 const snapshot=async id=>{
  const c=(await rows()).find(x=>x.id===id);
  const left=side(id),title=await left.locator('strong').textContent(),hardware=await left.locator('.config-hardware-summary').textContent();
  assert.equal(title,c.name+' · '+c.version);assert.equal(hardware,configurationSummaryText(c));
  await page.waitForFunction(c=>{
   const root=document.querySelector('#continuous-workbench [data-continuous-config="'+c.id+'"]');
   const visible=q=>[...root.querySelectorAll(q)].find(n=>n.offsetWidth);
   return visible('.ov-config-badge label')?.textContent===c.name&&visible('.ov-version input')?.value===c.version.trim()&&visible('.ov-short-name')?.value===(c.shortName||c.name);
  },c).catch(async error=>{console.log(c.name,c.version,c.shortName,await combo(row(id)).inputValue(),await row(id).locator(".ov-short-name:visible").inputValue(),await page.evaluate(()=>document.activeElement.className));throw error;});
  return [c.name,c.version,c.shortName||c.name,title,hardware,...verifySku(c)];
 };
 // 对照版本编辑的三个边界，真实 Tab 进入黑条时同步取样，不能等下一次 React 绘制。
 await saveUi(page);
 const original=structuredClone(state);
 const short=row('c0').locator('.ov-short-name:visible');
 const enterVersion=async value=>{await input.fill(value);await input.press('Enter');};
 const readFirst=async()=>(await rows()).find(c=>c.id==='c0');
 const reopen=async()=>{await saveUi(page);await open();return readFirst();};
 await enterVersion('第一版');
 await page.waitForFunction(()=>[...document.querySelectorAll('.ov-short-name')].some(n=>n.value.endsWith('丨第一版')));
 const beforeQuick=await snapshot('c0');
 await input.fill('第二版');
 await short.evaluate(n=>n.ownerDocument.addEventListener('focusin',()=>{window.focusValue=n.value;},{once:true}));
 await page.keyboard.press('Tab');
 await page.keyboard.press('End');
 await page.keyboard.insertText('附加');
 await page.keyboard.press('Enter');
 const focusValue=await page.evaluate(()=>window.focusValue);
 const quick=await reopen();
 console.log('快速切入',focusValue,quick.version,quick.shortName,quick.shortNameAuto);
 const record=(c,active,action,before,after)=>{
  for(const [phase,values] of [['前',before],['后',after]])report.push('|'+[c.shopId,c.id,c.skuId,active,action,phase,...values].join('|')+'|');
 };
 assert.ok(focusValue.endsWith('丨第二版'));
 assert.equal(quick.version,'第二版');assert.equal(quick.shortName,focusValue+'附加');assert.equal(quick.shortNameAuto,false);
 record(quick,'当前','快速 Tab 追加',beforeQuick,await snapshot('c0'));
 await page.screenshot({path:artifact('fast-tab.png')});
 for(const raw of ['  旗舰版  ','   ','高级版','']){
  const before=await snapshot('c0');
  await enterVersion(raw);const c=await reopen();
  assert.equal(c.version,raw.trim());
  assert.equal(await input.inputValue(),raw.trim());
  if(!c.version)assert.ok(await input.evaluate(n=>n.matches(':placeholder-shown')&&n.placeholder==='未设置'));
  record(c,'当前','输入 '+JSON.stringify(raw),before,await snapshot('c0'));
  await arrow(row('c0')).click();
  assert.deepEqual(await list.locator('[role=option]').allTextContents(),versions);
  console.log('空格与清空',JSON.stringify([raw,c.version]),'仅五项');
  if(raw.includes(' '))await page.screenshot({path:artifact(c.version?'dedup.png':'blank.png')});
  await input.press('Escape');
 }
 for(const raw of ['  旗舰版  ','   ','  典藏版  ']){
  state=structuredClone(original);
  Object.assign(state.configs[0],{version:raw,shortNameAuto:false});
  await open();
  const count=await history();
  await input.focus();await input.press('Tab');
  await arrow(row('c0')).click();
  assert.deepEqual(await list.locator('[role=option]').allTextContents(),raw.includes('典藏')?[...versions,'典藏版']:versions);
  await input.press('Escape');
  assert.deepEqual(await history(),count);
  assert.equal((await readFirst()).version,raw);
  await open();assert.equal((await readFirst()).version,raw);
  console.log('历史原值保留',JSON.stringify(raw));
 }
 for(const name of ['DDR5 无容量','DDR5 16G / 32G']){
  state=structuredClone(original);
  state.configs[0].parts.find(p=>p.slot==='内存').name=name;
  await open();
  const c=await readFirst();
  assert.equal(resolveConfigMemory(c,{side:'display'}).status,'unknown');
  assert.match(c.shortName,/32G.*进阶版/);
  const before=await snapshot('c0');
  await enterVersion('旗舰版');
  await page.evaluate(()=>window.grid.field('c0','name','配置17'));
  const updated=await reopen();
  assert.equal(updated.shortNameAuto,true);assert.equal(updated.shortName,c.shortName);
  assert.equal(updated.version,'旗舰版');assert.equal(updated.name,'配置17');
  record(updated,'当前',name+' 改名和版本',before,await snapshot('c0'));
  console.log(name,'受保护的四处简称一致',updated.shortName);
  await page.screenshot({path:artifact(name.includes('/')?'ambiguous.png':'unknown.png')});
 }
 const beforeClear=await snapshot('c0');
 await short.fill('');await short.press('Enter');
 const empty=await reopen();assert.equal(empty.shortName,'');assert.equal(empty.shortNameAuto,false);
 record(empty,'当前','手动清空简称',beforeClear,await snapshot('c0'));
 console.log('清空手动简称后黑条与轻量导出回退配置名，海报空白，复制拒绝');
 state=original;await open();
 const resetHistory=await history();
 const saved=new Map();
 // 确认预设同值不会调用 model.field，历史自定义值重绘后仍在选项末尾。
 await arrow(row('c0')).click();await list.getByRole('option',{name:'进阶版'}).click();
 assert.deepEqual(await history(),resetHistory);
 await arrow(row('c2')).click();await page.evaluate(()=>window.memoryProbe.draw());
 assert.deepEqual(await list.locator('[role=option]').allTextContents(),[...versions,'典藏版']);
 await combo(row('c2')).press('Escape');
 for(const id of ['c0','c1','c2','c3']){
  const current=id==='c0',active=current?'当前':'非当前';
  await select('c0');
  const actions=id==='c2'||id==='c3'?[['version','尊享版'],['name','旧款'+id]]:[
   ...versions.map(v=>['version',v]),['version','至尊版'],['name',current?'配置11':'配置12'],
   ['version','高级版'],['shortName','人工简称'+id],['version','专属版'],['name','新名称'+id],['version',current?'旗舰版':'电竞版']];
  for(const [key,value] of actions){
   const before=await snapshot(id),all=await rows(),c=all.find(x=>x.id===id);
   const other=items=>items.filter(x=>x.id!==id).map(x=>[x.id,x.skuId,x.name,x.version,x.shortName,x.shortNameAuto]);
   const previous=await history();
   if(key==='name')await page.evaluate(({id,value})=>window.grid.field(id,'name',value),{id,value});
   else{
    if(!current)await page.evaluate(id=>window.memoryProbe.card(id),id);
    const root=current?row(id):page.locator('[data-pp-card="'+id+'"]');
    const field=key==='version'?combo(root):root.locator('.ov-short-name:visible');
    if(key==='version'&&versions.includes(value)){
     await arrow(root).click();
     await list.getByRole('option',{name:value,exact:true}).click();
    }else{
     await field.fill(value);await field.press(value==='至尊版'?'Tab':'Enter');
    }
    if(!current)await page.evaluate(()=>window.memoryProbe.close());
   }
   assert.equal(await page.evaluate(()=>window.memoryProbe.active()),'c0');
   const next=await rows(),updated=next.find(x=>x.id===id);
   assert.equal(updated[key],value);assert.equal(updated.skuId,c.skuId);
   assert.deepEqual(other(next),other(all));assert.equal((await history()).counter,previous.counter+1);if(current)assert.equal((await history()).calls,previous.calls+1);
   if(key!=='shortName'&&c.shortNameAuto!==true)assert.equal(updated.shortName,c.shortName);
   const after=await snapshot(id);
   record(c,active,key+' → '+value,before,after);
   console.log(id,key,value,after[2]);saved.set(id,after);
   await sheet.press('Control+z');
   await page.waitForFunction(({id,key,old})=>window.memoryProbe.rows().find(x=>x.id===id)[key]===old,{id,key,old:c[key]});
   assert.deepEqual(await snapshot(id),before);
   await sheet.press('Control+y');
   await page.waitForFunction(({id,key,value})=>window.memoryProbe.rows().find(x=>x.id===id)[key]===value,{id,key,value});
   assert.deepEqual(await snapshot(id),after);
   await saveUi(page);
   await select(id);await select('c8','p1');await select('c0');
   await page.locator('#search').fill(value);
   await side(id).waitFor();assert.deepEqual(await snapshot(id),after);
   await page.locator('#search').fill('');
   await open();assert.deepEqual(await snapshot(id),after);
  }
 }
 await fs.writeFile(artifact('sku.md'),report.join('\n')+'\n');

 // 切配置、切链接、按新名称/版本/人工简称过滤，与内存接口保存重开。
 await saveUi(page);

 for(const [id,values] of saved)assert.deepEqual(await snapshot(id),values);
 for(const q of ['新名称c1','电竞版','人工简称c1']){
  await page.locator('#search').fill(q);
  await side('c0').waitFor({state:'detached'});
  assert.deepEqual(await snapshot('c1'),saved.get('c1'));
  await page.locator('#search').fill('');await side('c0').waitFor();
 }
 await open();
 for(const [id,values] of saved)assert.deepEqual(await snapshot(id),values);
 console.log('搜索、切换与保存重开通过');

 // 历史项在末尾，上下双向循环并用键盘选取新增的两项。
 const custom=combo(row('c1'));
 await custom.focus();
 for(const [key,sequence] of [['ArrowDown',[...versions,'电竞版']],['ArrowUp',[...versions].reverse().concat('电竞版')]]){
  for(const value of sequence){
   await custom.press(key);
   assert.equal(await list.locator('[data-active=true]').textContent(),value);
   assert.equal(await list.locator('[data-active=true]').getAttribute('id'),await custom.getAttribute('aria-activedescendant'));
  }
 }
 await custom.press('ArrowUp');await custom.press('Enter');assert.equal(await custom.inputValue(),'高级版');
 await custom.press('ArrowUp');await custom.press('Enter');assert.equal(await custom.inputValue(),'旗舰版');
 await undoUi(page);await page.waitForFunction(()=>window.grid.configs.find(c=>c.id==='c1').version==='高级版');
 await redoUi(page);await page.waitForFunction(()=>window.grid.configs.find(c=>c.id==='c1').version==='旗舰版');
 await custom.fill('');await custom.press('Enter');assert.equal((await rows()).find(c=>c.id==='c1').version,'');
 await saveUi(page);
 await page.setViewportSize({width:1050,height:780});
 await select('c0');await row('c0').locator('.ov-mobile-head .ov-version input').waitFor();
 await arrow(row('c0')).click();await list.waitFor();await input.press('Escape');
 await page.setViewportSize({width:2220,height:980});
 console.log('双向循环、键盘选项、工具栏、清空及窄屏通过');

 // 实际价格页展开卡片，与上面直接挂载同一控制器的非激活行互补。
 await page.getByRole('button',{name:'价格',exact:true}).click();
 await page.locator('#price-profit-title').waitFor();
 const expand=page.locator('[data-pp-expand="c0"]');
 if(!await expand.isVisible())await page.locator('[data-pp-select-link]').filter({hasText:'隔离链接'}).first().click();
 await expand.click();
 const price=page.locator('[data-pp-card="c0"]');
 await combo(price).fill('价格自定义');await combo(price).press('Enter');
 await page.waitForFunction(()=>window.memoryProbe.rows().find(c=>c.id==='c0').version==='价格自定义');
 await page.waitForFunction(()=>[...document.querySelectorAll('[data-pp-card] .ov-version input')].some(n=>n.value==='价格自定义'));
 assert.equal(await page.locator('[data-row-id="c0"][data-pp-cell="shortName"]').inputValue(),'人工简称c0');
 console.log('价格页实际展开卡片通过');

 // 加入同链接配置触发虚拟列表。第二行靠近底部时弹层向上，滚动/缩放后仍贴住输入框。
 state.configs.push(...[4,5,6,7].map(sample));
 await open();
 await sheet.evaluate(el=>{
  const anchor=[...el.querySelectorAll('[data-continuous-config="c1"] .ov-version input')].find(n=>n.offsetWidth);
  el.scrollTop+=anchor.getBoundingClientRect().bottom-el.getBoundingClientRect().bottom+20;});
 await arrow(row('c1')).click();await list.waitFor();console.log('定位',await custom.boundingBox(),await list.boundingBox());
 const aligned=()=>page.waitForFunction(()=>{
  const field=document.activeElement.parentElement.getBoundingClientRect(),menu=document.querySelector('.ov-version-menu').getBoundingClientRect();
  return menu.height>0&&menu.top>=0&&menu.bottom<=innerHeight&&Math.abs(menu.bottom+4-field.top)<2;
 });
 await aligned();await sheet.evaluate(el=>el.scrollTop+=25);await aligned();
 await page.setViewportSize({width:2180,height:1000});await aligned();
 await custom.press('Escape');
 await page.evaluate(()=>{window.readOnly=true;window.memoryProbe.draw();window.memoryProbe.card('c0');});
 await page.locator('#continuous-workbench .ov-version').first().waitFor({state:'detached'});
 for(const root of [page.locator('#continuous-workbench'),price]){
  await root.locator('.ov-config h2').first().waitFor();
  assert.equal(await root.locator('.ov-version, .ov-short-name').count(),0);
 }
 assert.deepEqual(errors,[]);
 console.log('虚拟滚动、翻转、缩放、只读总表及只读单卡通过');
}finally{await browser.close();await server.close();}
