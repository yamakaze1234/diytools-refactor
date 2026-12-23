/** 隔离 Edge、三店 PGlite 和真实 XLSB 共同验收完成态，不访问正式工作台。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile,execFileSync,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';
import {createLanSalesSnapshot} from '../../../services/nas-api/src/lan-sales-snapshot.mjs';
import {clickWorkbenchControl} from './review-frontend-visible-ui.mjs';

const desktop=fileURLToPath(new URL('../',import.meta.url)),root=path.resolve(desktop,'../..');
const sandbox=await fs.realpath(path.join(root,'sandbox'));
const exe=process.env.WORKBENCH_REVIEW_HOST||path.join(desktop,'src-tauri/target/debug/workbench-review-host.exe');
await fs.access(exe);
const directory=await fs.mkdtemp(path.join(sandbox,'pending-image-ui-'));
const fixture=path.join(directory,'fixture'),service=path.join(root,'services/nas-api');
const toolDir=path.join(root,'services/erp-worker/.venv/Scripts');
const python=process.env.PYTHON_FOR_TESTS||path.join(toolDir,'python.exe');
const evidence=process.env.PENDING_IMAGE_EVIDENCE;
const serviceErrors=[],pageErrors=[],calls=[],sheetCalls=[];
let api,host,server,browser,page,stopHost,excelLock,bumpCostOnSubmit;
let blockStage;
let beforeSalesFinish, beforeSalesRestage;
const waiting=[];
const deploy=fixtureDeployment,spu=i=>String(37192840000+i),pid=i=>'round2-link-'+String(i).padStart(3,'0'),cid=i=>'round2-config-'+i;
const old={sourceId:'round2-cpu-old',goodsId:'908101',name:'Round2 原处理器',slot:'CPU',qty:1,tax:200,erp:180};
const next={sourceId:'round2-cpu-new',goodsId:'908102',name:'Round2 新处理器',slot:'CPU',qty:1,tax:250,erp:235};
const third={sourceId:'round2-cpu-stock',goodsId:'908103',name:'Round2 有库存处理器',slot:'CPU',qty:1,tax:290,erp:270};
const part=source=>({...source,lineId:'round2-cpu',upgrade:'原加购说明'});
const conf=(i,source=old,price=6999)=>{
 const c=blankConfig(null,{id:pid(i),shopId:'intel',name:`批量验收链接 ${String(i).padStart(3,'0')} · 处理器与显示名称示例`,spu:spu(i),installment:0},'配置1');
 return {...c,id:cid(i),shortName:'配置1',shortNameAuto:false,skuId:String(800001+i),price,
  workspaceOrder:i+100,parts:[part(source)],actualParts:[part(source)],addons:[],installment:0};
};
const dep={sources:{[old.sourceId]:'1'},costs:{[old.goodsId]:'1'}};
const online='/api/v1/operations/';
async function nas(route,body,method=body?'POST':'GET'){
 const url=new URL(online+route,api.url);url.searchParams.set('shop_id','intel');
 const options={method,headers:{'Content-Type':'application/json','x-workbench-deployment':deploy,Connection:'close'},body:body&&JSON.stringify(body)};
 const res=await fetch(url,options).catch(error=>{
  if(error.cause?.code==='ECONNRESET')return fetch(url,options);
  throw Error(`隔离 NAS 请求失败 ${method} ${route}：${error.cause?.code||error.message}`,{cause:error});
 });
 const json=await res.json();
 assert.ok(res.ok,JSON.stringify({route,status:res.status,error:json.error,details:json.details,sql:serviceErrors.at(-1)}));
 return json.data;
}
async function write(changes,hold,operation_id=randomUUID()){
 return nas('workspace/configurations',{operation_id,changes,...(hold?{hold_sales_products:hold}:{})});
}
function operation(row,document){
 return {id:row.document.id,action:'replace',expected_version:row.version,dependencies:row.dependencies,document};
}
function holdRows(changes,metadata={}){
 return {source:'global_batch',batch_label:'合成密集任务',summary:'更换处理器与到手价',
  products:changes.map(({document:c})=>({product_id:c.productId,config_ids:[c.id],config_short_names:[c.shortName]})),...metadata};
}
async function seed(from,count){
 const docs=Array.from({length:count},(_,index)=>conf(from+index));
 for(let i=0;i<docs.length;i+=8)await Promise.all(docs.slice(i,i+8).map(document=>
  nas('configurations',{operation_id:randomUUID(),document,dependencies:dep})));
 return docs;
}
const detail=id=>nas('configurations/'+id);
const ico=()=>page.locator('#pending-image-bar');
const row=i=>ico().locator(`[data-pending-row="${pid(i)}"]`);
const check=i=>row(i).locator('[data-pending-check]');
const action=name=>ico().locator(`[data-pending-action="${name}"]`);
const completeLine=()=>ico().locator('.pib-line.pib-good');
async function assertCompletionCollapsed(){
 assert.equal(await action('toggle').textContent(),'展开清单');
 assert.equal(await action('toggle').getAttribute('aria-expanded'),'false');
 assert.equal(await ico().locator('.pib-scroll').count(),0);
 assert.equal(await action('dismiss').isVisible(),true);
 assert.equal(await action('dismiss').textContent(),'关闭');
}
async function assertPendingBarHidden(){
 assert.deepEqual(await ico().evaluate(el=>({hidden:el.hidden,
  height:document.body.style.getPropertyValue('--pending-image-height')})),{hidden:true,height:'0px'});
}
const filter=()=>ico().locator('#pending-image-search');
const sheet=()=>page.locator('#lite-maintenance-dialog');
const sheetAction=name=>sheet().locator(`[data-act="${name}"]`).last();
const sheetSettled=async()=>page.waitForFunction(()=>!document.querySelector('.lms-close')?.disabled,null,{timeout:120000});
const savePending=length=>page.waitForFunction(n=>document.querySelector('#pending-image-bar .pib-line')?.textContent.includes(`剩余 ${n} /`),length);
const waitText=(selector,text)=>page.waitForFunction(([s,t])=>document.querySelector(s)?.textContent.includes(t),[selector,text]);
const toBytes=value=>Buffer.from(value);
const opens=async(selector)=>{await page.locator(selector).evaluate(el=>el.click());};
const setTheme=theme=>page.evaluate(theme=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-change',{detail:theme})),theme);
const closeMain=()=>page.locator('#dialog .close').click();
const workbookFile=()=>sheetCalls.findLast(c=>c.command==='lite_maintenance_publish')?.args.expectedPath;
const native=(command,args={})=>new Promise((resolve,reject)=>{
 waiting.push({resolve,reject});host.stdin.write(JSON.stringify({probe:'lite-maintenance',command,args})+'\n');
});
const excelPreamble=`
 $ErrorActionPreference='Stop'
 Add-Type -Name Window -Namespace Round2 -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);'
 $old=@(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
 $xl=New-Object -ComObject Excel.Application
 [uint32]$id=0
 [void][Round2.Window]::GetWindowThreadProcessId([IntPtr]$xl.Hwnd,[ref]$id)
 if(!$id -or $old -contains $id){throw '缺少独立测试 Excel 实例'}
 $xl.DisplayAlerts=$false
`;
async function excelWork(file,code,readOnly=true){
 const {stdout}=await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-Command',excelPreamble+`
 try {
  $book=$xl.Workbooks.Open($env:ROUND2_FILE,0,$${readOnly?'true':'false'})
  $tab=$book.Worksheets.Item('综合表')
  ${code}
 } finally {if($book){$book.Close($false)};$xl.Quit()}
 `],{env:{...process.env,ROUND2_FILE:file},windowsHide:true,encoding:'utf8'});
 return stdout.trim();
}
function openExcelLock(file){
 const processRef=spawn('pwsh.exe',['-NoProfile','-NonInteractive','-Command',excelPreamble+`
 try{
  $book=$xl.Workbooks.Open($env:ROUND2_FILE,0,$false)
  if($book.ReadOnly){throw '隔离工作簿以只读方式打开，无法验证占用'}
  [Console]::WriteLine('LOCKED')
  $null=[Console]::ReadLine()
 } finally {if($book){$book.Close($false)};$xl.Quit()}
 `],{env:{...process.env,ROUND2_FILE:file},windowsHide:true,stdio:['pipe','pipe','inherit']});
 const lines=createInterface({input:processRef.stdout});
 const done=new Promise(resolve=>processRef.once('exit',resolve));
 const ready=new Promise((resolve,reject)=>{
  lines.on('line',line=>{if(line.trim()==='LOCKED')resolve();});
  processRef.once('error',reject);done.then(code=>reject(Error('测试 Excel 提前关闭 '+code)));
 });
 return {ready,async close(){processRef.stdin.end('\n');assert.equal(await done,0);}};
}
async function readWorkbook(file){
 return JSON.parse(await excelWork(file,`
 $key=$tab.Rows.Item(2).Find('_配置键').Column
 $cpu=$tab.Rows.Item(2).Find('CPU_id').Column
 $price=$tab.Rows.Item(2).Find('到手价').Column
 $tail=$tab.UsedRange.Rows.Count
 $records=@(for($i=3;$i -le $tail;$i++){
  $configKey=$tab.Cells.Item($i,$key).Value2
  if($configKey -like 'round2-config-*'){
   [pscustomobject]@{id=$configKey;goods=$tab.Cells.Item($i,$cpu).Value2;price=$tab.Cells.Item($i,$price).Value2}
  }
 })
 ConvertTo-Json -InputObject $records -Compress
 `));
}
async function verifyWorkbook(file,newCount,first=7099){
 const rows=new Map((await readWorkbook(file)).map(row=>[row.id,row]));
 assert.equal(rows.size,30);
 for(let i=0;i<30;i++){
  const row=rows.get(cid(i));
  assert.equal(String(row.goods),i<newCount?next.goodsId:old.goodsId,`表格 BOM ${i}`);
  assert.equal(row.price,i===0?first:i<newCount?7099:6999,`表格到手价 ${i}`);
 }
}

try{
 execFileSync(python,['-B',path.join(service,'tools/build-production-three-fixture.py'),'--output',fixture],{windowsHide:true});
 await fs.mkdir(path.join(directory,'workbench-assets'));
 await fs.writeFile(path.join(directory,'source.json'),JSON.stringify({dataVersion:3,revision:0,configs:[conf(0)],templates:[],costSource:[],sourceCatalog:[],caseGallery:[],shopSettings:{},logs:[]}));
 api=await startSourceAcceptance({fixture,root:path.join(directory,'uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace}),
  verifyError:error=>serviceErrors.push(error.message)});
 for(const file of ['027-quotation-identity-invalidation.sql','028-cross-shop-cost-sync.sql','030-incoming-stock.sql','038-sales-pending-image.sql'])
  await api.db.exec(await fs.readFile(path.join(service,'sql',file),'utf8'));
 for(const [source,stock] of [[old,0],[next,0],[third,100]]){
  await api.db.query('INSERT INTO intel_live.sources (source_id,owner_shop,shared,goodsid,name,attrs) VALUES ($1,$2,false,$3,$4,$5)',
   [source.sourceId,'intel',source.goodsId,source.name,JSON.stringify({...source,shopId:'intel'})]);
  await api.db.query('INSERT INTO intel_live.costs (goodsid,owner_shop,shared,erp,tax,attrs) VALUES ($1,$2,false,$3,$4,$5)',
   [source.goodsId,'intel',source.erp,source.tax,JSON.stringify({name:source.name,erpCategory:'CPU',stockAvailable:stock})]);
 }
 await seed(0,30);
 const sales=createLanSalesSnapshot(api.databases,{refreshMs:0});
 const salesRows=async()=>JSON.parse((await sales.latest()).data).configurations.filter(row=>row.product_id.startsWith('round2-link-'));
 host=spawn(exe,[],{windowsHide:true,env:{...process.env,DIYTOOLS_REVIEW_DIRECTORY:directory},stdio:['pipe','pipe','inherit']});
 createInterface({input:host.stdout}).on('line',line=>waiting.shift()?.resolve(JSON.parse(line)));
 stopHost=new Promise(resolve=>host.once('exit',code=>{while(waiting.length)waiting.shift().reject(Error('隔离宿主退出 '+code));resolve();}));
 server=await createServer({root:desktop,server:{host:'127.0.0.1',port:0,hmr:false},logLevel:'error'});
 await server.listen();
 const origin=new URL(server.resolvedUrls.local[0]).origin;
 const markup=await fs.readFile(path.join(desktop,'public/workbench/index.html'),'utf8');
 const html=markup.replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
  import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
  window.__vite_plugin_react_preamble_installed__=true;
  const {installWorkbenchBridge}=await import('/src/legacy/local-bridge.ts');
  await installWorkbenchBridge(window,{invoke:window.round2Invoke});
  const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
  window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
  await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`);
 browser=await chromium.launch({channel:'msedge',headless:true});
 const context=await browser.newContext({viewport:{width:1450,height:960},bypassCSP:true,permissions:['clipboard-read','clipboard-write']});
 page=await context.newPage();page.setDefaultTimeout(20000);page.on('pageerror',error=>pageErrors.push(error.message));
 await page.exposeFunction('round2Invoke',async(command,args={})=>{
  if(command.startsWith('lite_maintenance_')){
   sheetCalls.push({command,args:{...args,bytesBase64:undefined}});
   const reply=await native(command,args),value=JSON.parse(reply.body);
   if(reply.status!==200)throw Error(value.error);return value;
  }
  if(command==='nas_native_request'){
   if(args.route==='/settings')return {status:200,body:JSON.stringify({configured:true,main_editor:true,endpoint_id:'round2-isolated',deployment_id:deploy})};
   if(args.route.startsWith('/api/v1/')){
    if(blockStage&&args.route.includes('/workspace/sales-publish')&&JSON.parse(args.body).mode==='stage'){
     const wait=blockStage;blockStage=null;await wait;
    }
    if(args.route.includes('/workspace/sales-publish')){
     const {mode}=JSON.parse(args.body);
     if(mode==='finish'&&beforeSalesFinish){
      const check=beforeSalesFinish;beforeSalesFinish=null;await check();
     }else if(mode==='stage'&&beforeSalesRestage){
      const check=beforeSalesRestage;beforeSalesRestage=null;await check();
     }
    }
    if(bumpCostOnSubmit&&args.method==='POST'&&args.route.includes('/workspace/configurations')){
     const goodsId=bumpCostOnSubmit;bumpCostOnSubmit=null;
     await api.db.query('UPDATE intel_live.costs SET version=version+1,erp=erp+1 WHERE goodsid=$1',[goodsId]);
    }
    const response=await fetch(api.url+args.route,{method:args.method,body:args.body??undefined,
     headers:{'Content-Type':'application/json','x-workbench-deployment':deploy}});
    calls.push({route:args.route,body:args.body&&JSON.parse(args.body),status:response.status});
    return {status:response.status,body:await response.text()};
   }
  }
  return {status:200,body:'{}'};
 });
 await page.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin!==origin)return route.abort();
  if(url.pathname==='/workbench/round2-fixture')return route.fulfill({contentType:'text/html',body:html});
  if(url.pathname==='/catalog.json')return route.fulfill({json:[]});
  return route.continue();
 });
 await page.goto(origin+'/workbench/round2-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady);
 await ico().waitFor({state:'hidden'});
 const publishCount=mode=>calls.filter(call=>call.route.includes('/sales-publish')&&call.body?.mode===mode).length;
 await opens('#global-batch-open');
 const dialog=page.locator('#dialog');
 await dialog.locator('.gb-grid').waitFor();
 assert.equal(await dialog.locator('.gb-grid').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),2);
 assert.ok(await dialog.locator('#global-hold').isChecked());
 await dialog.locator('#global-addons').click();
 assert.match(await dialog.locator('.batch-text-warning').innerText(),/仅局部手工覆写、会脱离输出源跟随/);
 await dialog.locator('[data-global-text-mode="displayName"]').click();
 assert.match(await dialog.locator('#global-text').getAttribute('placeholder'),/恢复原配件名称/);
 await dialog.locator('#global-back-replace').click();
 await dialog.locator('#global-query').fill(old.goodsId);
 await dialog.locator('[data-global-part]').click();
 assert.equal(await dialog.locator('#global-zone').inputValue(),'live');
 assert.equal(await dialog.locator('[data-global-link]:checked').count(),30);
 await dialog.locator('#global-new-query').fill(next.goodsId);
 await dialog.locator(`[data-product-id="${next.sourceId}"]`).click();
 assert.equal(await dialog.locator('#global-new-query').inputValue(),next.name);
 assert.match(await dialog.locator('#global-compare').innerText(),/ERP 价差.*55/);
 assert.match(await dialog.locator('#global-compare').innerText(),/核算价差.*50/);
 await dialog.locator('[data-global-price="fixed"]').click();
 await dialog.locator('#global-fixed').fill('100');
 await dialog.locator('#global-export-scope').selectOption('changed');
 await dialog.locator('#global-sku-mode').selectOption('dedicated');
 assert.equal(await dialog.locator('#global-export-scope').inputValue(),'changed');
 await dialog.locator('#global-preview').click();
 assert.match(await dialog.locator('#global-diff').innerText(),/到手价 6999 → 7099/);
 await dialog.locator('#global-save').click();
 await savePending(30);await closeMain();
 await action('toggle').click();
 await check(0).click();await check(7).click({modifiers:['Shift']});
 assert.equal(await action('sync').textContent(),'同步至销售端 (8)');
 const switchShop=async shop=>{
  await page.locator('#shop-picker').selectOption(shop);
  await page.waitForURL(url=>url.searchParams.get('nas_shop')===shop);
  await page.waitForFunction(()=>window.workbenchReady);
 };
 await switchShop('gigabyte');
 await ico().waitFor({state:'hidden'});
 await switchShop('intel');
 await action('toggle').click();
 assert.equal(await action('sync').textContent(),'同步至销售端 (8)');
 let releaseStage;
 blockStage=new Promise(resolve=>releaseStage=resolve);
 await action('sync').click();
 try{
  await ico().getByText(/正在检查/).waitFor();
  await page.locator('#shop-picker').selectOption('gigabyte');
  assert.equal(await page.locator('#shop-picker').inputValue(),'intel');
  assert.match(await page.locator('#toast').textContent(),/先完成当前操作/);
 }finally{releaseStage();}
 await ico().getByRole('button',{name:'去绑定路径'}).waitFor();
 assert.equal(publishCount('stage'),8);
 assert.equal(publishCount('finish'),0);
 const checkSales=async count=>{
  const rows=new Map((await salesRows()).map(row=>[row.configuration_id,row]));
  for(let i=0;i<30;i++){
   const row=rows.get(cid(i));assert.equal(row.arrival_price_cents,i<count?709900:699900);
   assert.equal(row.actual_parts[0].goods_id,i<count?next.goodsId:old.goodsId);
  }
 };
 await checkSales(0);
 await action('bind').click();await sheet().waitFor();
 await sheetAction('pick').click();await sheetSettled();
 const bound=await sheet().locator('.lms-file-path').textContent();
 await sheetAction('pull').click();await sheetSettled();
 await sheetAction('close').click();
 await action('sync').click();
 await ico().getByText(/已同步 8 条链接和本机轻量维护表/).waitFor({timeout:120000});
 assert.equal(publishCount('finish'),1);assert.equal(workbookFile(),bound);await verifyWorkbook(bound,8);
 await checkSales(8);

 await opens('#topbar-lite-maintenance');await sheet().waitFor();
 await sheetAction('pull').click();await sheetSettled();
 assert.match(await sheet().locator('.lms-message').textContent(),/同步/);
 assert.equal(workbookFile(),bound);await verifyWorkbook(bound,8);
 await excelWork(bound,`
 $price=$tab.Rows.Item(2).Find('到手价').Column
 $key=$tab.Rows.Item(2).Find('_配置键').Column
 foreach($change in @(@('${cid(0)}',7299),@('${cid(12)}',9999))){
  $at=$tab.Columns.Item($key).Find($change[0]).Row
  $tab.Cells.Item($at,$price).Formula=[string]$change[1]
 }
 $book.Save()
 `,false);
 await sheetAction('diff').click();await sheetSettled();
 assert.match(await sheet().locator('.lms-diff-table').innerText(),/版本冲突跳过/);
 await sheetAction('push').click();await sheetSettled();
 assert.match(await sheet().locator('.lms-message').textContent(),/已刷新本机表格/);
 assert.equal(workbookFile(),bound);await verifyWorkbook(bound,8,7299);
 assert.equal((await salesRows()).find(row=>row.configuration_id===cid(0)).arrival_price_cents,729900);
 await savePending(22);
 console.log('通过：30 选 8、普通拉表与试改写回使用同一真实 XLSB');
 assert.equal((await detail(cid(12))).document.price,7099);
 await sheetAction('close').click();

 await check(8).click();await check(9).click();
 const advanced=await detail(cid(8));
 await write([operation(advanced,{...advanced.document,price:7199})]);
 const unselected=await detail(cid(0));
 await write([operation(unselected,{...unselected.document,price:7399})]);
 const staleWorkbook=await fs.readFile(bound);
 await action('sync').click();
 await row(8).getByText(/未勾选且版本不一致/).waitFor();
 assert.deepEqual(await fs.readFile(bound),staleWorkbook);
 assert.equal(publishCount('finish'),1);
 assert.equal((await salesRows()).find(row=>row.configuration_id===cid(8)).arrival_price_cents,699900);
 assert.equal((await salesRows()).find(row=>row.configuration_id===cid(0)).arrival_price_cents,739900);
 await opens('#topbar-lite-maintenance');await sheet().waitFor();
 await sheetAction('pull').click();await sheetSettled();
 await sheetAction('close').click();
 const checkedWorkbook=await fs.readFile(bound);
 beforeSalesFinish=async()=>{
  assert.equal((await salesRows()).find(row=>row.configuration_id===cid(8)).arrival_price_cents,699900);
  const current=await detail(cid(8));
  await write([operation(current,{...current.document,price:7299})]);
  beforeSalesRestage=async()=>assert.deepEqual(await fs.readFile(bound),checkedWorkbook);
 };
 await action('sync').click();
 await ico().getByText(/已同步 2 条链接和本机轻量维护表/).waitFor({timeout:120000});
 assert.equal(publishCount('finish'),3);
 await ico().getByRole('button',{name:/已同步/}).click();
 await row(8).getByText('已同步',{exact:true}).waitFor();
 await row(9).getByText('已同步',{exact:true}).waitFor();
 await ico().getByRole('button',{name:/待同步 \(/}).click();

 const beforeLock=toBytes(await fs.readFile(bound));
 excelLock=openExcelLock(bound);await excelLock.ready;
 await ico().locator('#pending-image-all').check();
 await action('sync').click();
 await ico().locator('.pib-notice').filter({hasText:'20 条未完成'}).waitFor({timeout:120000});
 await row(29).getByText(/销售端继续保留冻结版本/).waitFor();
 assert.deepEqual(toBytes(await fs.readFile(bound)),beforeLock);
 assert.equal(publishCount('finish'),3);
 await savePending(20);
 await excelLock.close();excelLock=null;
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);
 await action('toggle').click();
 await action('sync').click();
 await completeLine().waitFor({timeout:120000});
 assert.match(await ico().locator('.pib-line').textContent(),/批量任务已完成，数据已更新至销售端/);
 await assertCompletionCollapsed();
 if(evidence)await page.screenshot({path:path.join(evidence,'native-after-batch.png')});
 await action('dismiss').click();
 await assertPendingBarHidden();
 assert.equal(publishCount('finish'),4);
 assert.equal(workbookFile(),bound);
 if(evidence)await fs.copyFile(bound,path.join(evidence,'native-verified.xlsb'));
 const finished=new Map((await readWorkbook(bound)).map(row=>[row.id,row]));
 assert.equal(finished.get(cid(0)).price,7399);
 assert.equal((await salesRows()).find(row=>row.configuration_id===cid(0)).arrival_price_cents,739900);
 assert.equal(finished.get(cid(8)).price,7299);
 assert.equal(finished.get(cid(29)).goods,next.goodsId);
 await switchShop('gigabyte');
 await ico().waitFor({state:'hidden'});
 await switchShop('intel');
 await ico().waitFor({state:'hidden'});
 console.log('通过：批量前后切店保留各店视图，批量进行中禁止切店');
 console.log('通过：排队改价自动使用最新版本、Excel 占用保留待办及重载后重试');

 async function queueAgentPrice(i,price){
  const agent=await detail(cid(i));
  const ai=await page.evaluate(async({doc,price,previewId,operationId})=>{
   const request={shopId:'intel',action:{type:'configFields'},targets:[{configId:doc.id,expected:{spu:doc.spu,shortName:doc.shortName,price:doc.price},changes:{price}}]};
   const {plan}=await window.workbenchAgentExecute({method:'changes.preview',params:{request,operationId:previewId}});
   return window.workbenchAgentExecute({method:'changes.apply',params:{operationId,plan}});
  },{doc:agent.document,price,previewId:randomUUID(),operationId:randomUUID()});
  assert.equal(ai.nasSave,'saved');
  await savePending(1);
 }

 // 写入下一批真实任务，用浏览器时钟推进倒计时，无需等待默认的 5 秒。
 const hideMs=2400;
 await page.clock.install();
 await page.evaluate(ms=>{window.__PENDING_IMAGE_COMPLETE_HIDE_MS=ms;},hideMs);
 await queueAgentPrice(29,7100);
 assert.equal(await action('dismiss').count(),0);
 await action('toggle').click();
 await check(29).click();
 await action('sync').click();
 await completeLine().waitFor({timeout:45000});
 await assertCompletionCollapsed();
 await page.clock.fastForward(hideMs/2);
 await action('toggle').click();
 assert.equal(await action('toggle').textContent(),'收起清单');
 await ico().getByRole('button',{name:/已同步/}).click();
 await row(29).getByText('已同步',{exact:true}).waitFor();
 await page.clock.fastForward(hideMs+100);
 assert.equal(await completeLine().isVisible(),true);
 assert.equal(await action('dismiss').isVisible(),true);
 for(const width of [1450,760,540]){
  await page.setViewportSize({width,height:960});
  for(const theme of ['light','dark']){
   await setTheme(theme);
   const layout=await completeLine().evaluate(line=>{
    const center=el=>{const {top,height}=el.getBoundingClientRect();return top+height/2;};
    return {noX:line.scrollWidth<=line.clientWidth,oneLine:[...line.children].every(el=>Math.abs(center(el)-center(line))<=1)};
   });
   assert.deepEqual(layout,{noX:true,oneLine:true},`完成条 ${width}px ${theme}`);
  }
 }
 await page.setViewportSize({width:1450,height:960});
 await setTheme('light');
 await action('toggle').click();
 await assertCompletionCollapsed();
 await page.clock.fastForward(hideMs*0.7);
 assert.equal(await completeLine().isVisible(),true);
 await page.clock.fastForward(hideMs*0.3+100);
 await assertPendingBarHidden();
 await page.evaluate(()=>{delete window.__PENDING_IMAGE_COMPLETE_HIDE_MS;});

 // 自动隐藏后，通过真实 Agent 回调写入新任务，清单无需刷新即可恢复。
 await queueAgentPrice(1,7399);
 assert.equal(await completeLine().count(),0);
 assert.match(await ico().locator('.pib-line').textContent(),/批量任务待同步/);
 assert.equal(await action('dismiss').count(),0);
 if(await action('toggle').textContent()==='展开清单')await action('toggle').click();
 await row(1).getByText(/AI 批量调价/).waitFor();
 console.log('通过：完成后自动收起、手动关闭、展开暂停及收起重新计时，新任务恢复待同步条');


 // 从实际导航入口提交链接级换件、文案、库存和输出源跟随。
 async function locate(i){
  await page.locator(`[data-product-toggle="${pid(i)}"]`).click();
  await page.locator(`[data-continuous-config="${cid(i)}"]`).first().waitFor();
 }
 async function expectHold(id,source){
  const data=await nas('workspace-catalog');
  const task=data.pendingImageFreezes.find(row=>row.productId===id);
  assert.ok(task?.frozenMeta.sources.includes(source),`${id} 应进入 ${source} 任务清单`);
  return task;
 }
 // 同一入口分别保留初值和主动勾选，核对实际请求、配置详情与待传图任务。
 for(const [i,hold] of [[6,false],[2,true]]){
  await locate(i);
  await clickWorkbenchControl(page,'#link-parts');
  const checkbox=dialog.locator('#link-part-hold'),save=dialog.locator('#link-part-save');
  await checkbox.waitFor();
  assert.equal(await checkbox.isChecked(),false);
  if(hold)await checkbox.check();
  assert.equal((await save.textContent()).includes('进入任务清单'),hold);
  await dialog.locator('#link-part-query').fill(next.name);
  await dialog.locator('#link-part-match').selectOption('id:'+next.goodsId);
  await dialog.locator('#link-part-new-query').fill(old.goodsId);
  await dialog.locator(`#link-part-new [data-product-id="${old.sourceId}"]`).click();
  await dialog.locator('#link-part-preview').click();
  const from=calls.length;
  await save.click();await waitText('#link-part-status','已保存到服务端');
  const writes=calls.slice(from).filter(c=>c.body?.changes&&c.route.includes('/workspace/configurations'));
  assert.equal(writes.length,1);
  assert.equal(Object.hasOwn(writes[0].body,'hold_sales_products'),hold);
  assert.equal((await detail(cid(i))).document.parts[0].goodsId,old.goodsId);
  if(hold)await expectHold(pid(i),'link_parts');
  else assert.ok(!(await nas('workspace-catalog')).pendingImageFreezes.some(row=>row.productId===pid(i)));
  await closeMain();
 }

 await locate(3);
 await clickWorkbenchControl(page,'#link-upgrades');await dialog.locator('#upgrade-batch-query').waitFor();
 assert.match(await dialog.locator('.batch-text-warning').innerText(),/会脱离输出源跟随/);
 await dialog.locator('#upgrade-batch-query').fill(next.goodsId);
 await dialog.locator('[data-upgrade-part]').check();
 assert.ok(await dialog.locator('#upgrade-batch-hold').isChecked());
 await dialog.locator('#upgrade-batch-text').fill('测试独立加购描述');
 await dialog.locator('#upgrade-batch-preview').click();
 await waitText('#upgrade-batch-diff','测试独立加购描述');
 bumpCostOnSubmit=next.goodsId;
 await dialog.locator('#upgrade-batch-save').click();
 await waitText('#upgrade-batch-status','预览使用的配件成本已变化');
 assert.equal(calls.filter(row=>row.body&&row.route.includes('/workspace/configurations')).at(-1).status,409);
 assert.notEqual((await detail(cid(3))).document.parts[0].upgrade,'测试独立加购描述');
 await dialog.locator('#upgrade-batch-preview').click();await dialog.locator('#upgrade-batch-save').click();
 await waitText('#upgrade-batch-status','已保存到服务端');
 await expectHold(pid(3),'text_override');await closeMain();

 await clickWorkbenchControl(page,'#link-display-names');
 await dialog.locator('#upgrade-batch-query').fill(next.goodsId);
 await dialog.locator('[data-upgrade-part]').check();
 await dialog.locator('#upgrade-batch-text').fill('隔离展示名称');
 await dialog.locator('#upgrade-batch-preview').click();
 await waitText('#upgrade-batch-diff','隔离展示名称');
 bumpCostOnSubmit=next.goodsId;
 await dialog.locator('#upgrade-batch-save').click();
 await waitText('#upgrade-batch-status','预览使用的配件成本已变化');
 assert.equal(calls.filter(row=>row.body&&row.route.includes('/workspace/configurations')).at(-1).status,409);
 assert.notEqual((await detail(cid(3))).document.parts[0].displayName,'隔离展示名称');
 await closeMain();
 console.log('批量加购描述与展示名称的预览后成本变更均拦截，数据库未改写');

 await locate(4);
 await opens('#product-stock-check');
 const stock=page.locator('#inventory-check-page');
 await waitText('#stock-message','检查完成');
 await stock.locator('.stock-issue').filter({hasText:next.name}).locator('[data-stock-edit]').click();
 await stock.locator('#stock-select-all').click();
 await stock.locator('#stock-new-query').fill(third.goodsId);
 await stock.locator(`#stock-picker [data-product-id="${third.sourceId}"]`).click();
 assert.ok(await stock.locator('#stock-hold-sales').isChecked());
 await stock.locator('#stock-preview').click();
 await page.evaluate(()=>{
  const remove=IDBObjectStore.prototype.delete;
  window.stockPlanDeleteAttempts=0;
  IDBObjectStore.prototype.delete=function(...args){
   if(this.name==='plans'&&++window.stockPlanDeleteAttempts===1){
    this.transaction.abort();
    throw new DOMException('模拟库存换件首次结束计划落盘失败','AbortError');
   }
   return remove.apply(this,args);
  };
 });
 bumpCostOnSubmit=next.goodsId;
 await stock.locator('#stock-apply').click();
 await waitText('#stock-message','预览使用的配件成本已变化');
 const stockText=await stock.locator('#stock-message').innerText();
 assert.match(stockText,/908102.*本次没有配置保存成功.*0 \/ 1.*核对原回执并点击「结束计划」/);
 assert.doesNotMatch(stockText,/DEPENDENCY_CONFLICT|草稿已保留|保存待确认/);
 const rejectedStock=calls.filter(row=>row.body&&row.route.includes('/workspace/configurations')).at(-1);
 const stockQueue=await page.evaluate(async()=>{
  const {nasPlanStorage}=await import('/workbench/nas-operation-plan.js');
  return {attempts:window.stockPlanDeleteAttempts,plan:await nasPlanStorage().get(
   JSON.stringify(['round2-isolated:main','workbench-main','fixture_existing01']))};
 });
 assert.equal(stockQueue.attempts,1);
 assert.equal(rejectedStock.status,409);
 assert.equal(stockQueue.plan.batches[0].body.operation_id,rejectedStock.body.operation_id);
 assert.equal((await detail(cid(4))).document.actualParts[0].goodsId,next.goodsId);
 await page.locator('#nas-workspace-plan').click();
 await dialog.locator('#nas-plan-clear').click();
 console.log('库存换件 409 界面中文和首次结束计划落盘失败保留原操作号通过');
 // 按页面提示结束原计划，刷新后重新选择库存任务并预览当前版本。
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);await locate(4);
 await opens('#product-stock-check');
 await waitText('#stock-message','检查完成');
 await stock.locator('.stock-issue').filter({hasText:next.name}).locator('[data-stock-edit]').click();
 await stock.locator('#stock-select-all').click();
 await stock.locator('#stock-new-query').fill(third.goodsId);
 await stock.locator(`#stock-picker [data-product-id="${third.sourceId}"]`).click();
 await stock.locator('#stock-preview').click();await stock.locator('#stock-apply').click();
 await waitText('#stock-message','已保存 1 套配置');
 const stockHold=await expectHold(pid(4),'inventory_replace');
 assert.match(stockHold.frozenMeta.summary,/Round2 新处理器.*Round2 有库存处理器/);
 await stock.locator('#stock-back').click();

 // 准备一套明确跟随本店真实输出源的配置，后续两次采用走屏幕上的确认框与待确认差异。
 const linked=await detail('fixture-overlap'),catalogBefore=await nas('workspace-catalog');
 const source=catalogBefore.sourceCatalog.find(row=>row.sourceId===linked.document.parts[0].sourceId);
 assert.ok(source);
 const following={...linked.document.parts[0],name:source.name,sourceFollow:{sourceId:source.sourceId,
  name:{mode:'follow',value:source.name,sourceValue:source.name}}};
 await write([operation(linked,{...linked.document,parts:[following]})]);
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);
 await opens('[data-nav="source"]');
 const sourcePage=page.locator('#source-sheet-page');
 await sourcePage.locator('#source-sheet-filter').fill(source.goodsId);
 await sourcePage.locator('[data-sheet-action="stores"]').click();
 const sourceField=sourcePage.locator(`[data-sheet-row="${source.goodsId}"] [data-sheet-field="name"][data-scope="intel"]`);
 const editSource=async name=>{
  await sourceField.fill(name);await sourceField.press('Enter');
  await sourcePage.locator('[data-sheet-action="save"]').click();
  await page.locator('#modal-save-prompt').waitFor();
 };
 await editSource('Round2 已确认输出源名称');
 const prompt=page.locator('#modal-save-prompt');
 assert.ok(await prompt.locator('#prompt-hold-sales').isChecked());
 await prompt.locator('#prompt-export-toggle').uncheck();
 await prompt.locator('#btn-update-now').click();await prompt.waitFor({state:'hidden'});
 await expectHold(linked.document.productId,'source_follow');
 await editSource('Round2 待确认输出源名称');
 await prompt.locator('#btn-defer-update').click();await prompt.waitFor({state:'hidden'});
 await sourcePage.locator('[data-sheet-action="differences"]').click();
 await dialog.locator('#review-hold-sales').waitFor();assert.ok(await dialog.locator('#review-hold-sales').isChecked());
 await dialog.locator('#diff-select-follow').click();await dialog.locator('[data-review-export]').uncheck();
 await dialog.locator('#source-apply').click();
 await waitText('#dialog [data-source-sync-message]','已更新 1 套配置');
 assert.equal((await expectHold(linked.document.productId,'source_follow')).frozenMeta.batches.length,2);
 await dialog.locator('[data-close]').click();
 await sourcePage.locator('[data-sheet-action="back"]').click();

 // 同一调价入口确认一次挂起，以及取消挂起后 >10 套草稿经队列统一写盘。
 await locate(0);
 const openPrice=async(target,hold)=>{
  await opens('#batch-profit-price');await dialog.locator('#bpp-target').waitFor();
  assert.ok(await dialog.locator('#bpp-hold-sales').isChecked());
  if(!hold)await dialog.locator('#bpp-hold-sales').uncheck();
  await dialog.locator('input[name="bpp-scope"][value="all"]').check();
  await dialog.locator('input[name="bpp-kind"][value="erp"]').check();
  await dialog.locator('#bpp-target').fill(String(target));
  await page.waitForFunction(()=>!document.querySelector('#bpp-apply')?.disabled);
  await dialog.locator('#bpp-apply').click();
  await dialog.waitFor({state:'hidden'});
 };
 await openPrice(7100,true);
 await expectHold(pid(0),'batch_price');
 const priceWrite=calls.findLast(c=>c.body?.hold_sales_products?.source==='batch_price');
 assert.ok(priceWrite?.body.changes.length>=30);
 await openPrice(7200,false);
 const configuredWrites=()=>calls.filter(c=>c.route.includes('/workspace/configurations')&&c.body?.changes);
 const previousWrites=configuredWrites().length;
 await page.locator('#save').click();
 await page.waitForFunction(()=>document.querySelector('#save')?.disabled&&document.querySelector('#save-status')?.textContent==='已载入服务端配置');
 const draftWrites=configuredWrites().slice(previousWrites);
 assert.equal(draftWrites.length,1);assert.ok(draftWrites[0].body.changes.length>=30);
 assert.equal(Object.hasOwn(draftWrites[0].body,'hold_sales_products'),false);
 // 同一链接的第二批从原操作号回读；最后用真实目录载入 128 条做密集列表测试。
 let waitingId;
 for(const [start,count] of [[100,100],[200,28]]){
  const docs=await seed(start,count);
  const changes=[];
  for(let i=0;i<docs.length;i+=8)changes.push(...await Promise.all(docs.slice(i,i+8).map(c=>detail(c.id).then(row=>operation(row,{...row.document,price:7099})))));
  const operationId=randomUUID(),hold=holdRows(changes);
  if(start===100){waitingId=randomUUID();hold.products[0].batch_operation_ids=[operationId,waitingId];}
  await write(changes,hold,operationId);
 }
 await api.db.query("UPDATE intel_live.sales_link_freezes SET frozen_at=now()-interval '25 hours' WHERE product_id=$1",[pid(227)]);
 const draftReview=(await nas('workspace-catalog')).pendingImageFreezes.find(item=>item.productId===pid(226));
 await nas('workspace/link-zone',{operation_id:randomUUID(),product_id:pid(226),action:'freeze',
  members:draftReview.members.map(member=>({id:member.id,expected_version:member.version})),
  settingsVersion:draftReview.settingsVersion,sourceDigest:draftReview.sourceDigest});
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);
 await action('toggle').click();
 // 等目录中两批配置均已实际展开，避免冷启动时向仍在替换的搜索框发送输入。
 await check(100).waitFor();await check(227).waitFor();
 await filter().fill('更换处理器与到手价');
 console.log('密集任务筛选',await filter().inputValue(),await ico().locator('[data-pending-row]').count());
 await page.waitForFunction(()=>document.querySelectorAll('#pending-image-bar [data-pending-row]').length===128);
 assert.equal(await ico().locator('[data-pending-row]').count(),128);
 assert.equal(await check(226).isDisabled(),true);
 assert.equal(await row(226).locator('.pib-tag').textContent(),'草稿区');
 assert.match(await ico().locator('.pib-line').textContent(),/1 条超 24 小时/);
 assert.equal(await check(100).isDisabled(),true);
 await row(100).getByText(/跨多批保存待确认，请先查回执/).waitFor();
 const locked=await detail(cid(100));
 await write([operation(locked,{...locked.document,price:7199})],null,waitingId);
 await action('unlock').click();
 await check(100).waitFor();
 await page.waitForFunction(()=>!document.querySelector('[data-pending-check="round2-link-100"]')?.disabled);
 assert.ok(calls.some(call=>call.route.includes(waitingId)));
 for(const width of [1450,760,540]){
  await page.setViewportSize({width,height:960});
  for(const theme of ['light','dark']){
   await setTheme(theme);
   const layout=await page.evaluate(()=>{
    const bar=document.getElementById('pending-image-bar'),el=bar.querySelector('.pib-scroll');
    return {noX:el.scrollWidth<=el.clientWidth,scrollY:el.scrollHeight>el.clientHeight,
     color:getComputedStyle(el).color,background:getComputedStyle(bar).backgroundColor};
   });
   assert.equal(layout.noX,true);assert.equal(layout.scrollY,true);assert.notEqual(layout.color,layout.background);
  }
 }
 await page.setViewportSize({width:1450,height:960});
 await row(100).locator('[data-pending-copy]').click();
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),spu(100));
 assert.equal(await row(100).locator('td').nth(4).textContent(),'配置1');
 assert.match(await row(100).locator('td').nth(4).getAttribute('title'),/SKU/);
 await check(100).click();await check(109).click({modifiers:['Shift']});
 assert.equal(await action('sync').textContent(),'同步至销售端 (10)');
 await row(100).locator('[data-pending-locate]').click();
 await page.locator(`[data-continuous-config="${cid(100)}"]`).first().waitFor();
 assert.deepEqual(pageErrors,[]);
 console.log(JSON.stringify({passed:['双栏换件与价差/调价','30 选 8 与真实 XLSB','三入口同一工作簿与 22 条旧版','待绑路径','7099→7199 自动发布最新保存版本','Excel 占用后刷新再补写原表','批量前中后切店隔离','链接内换件与独立文案','库存换件','输出源确认框及差异页','全店调价与超 10 套草稿','AI 接入','原操作号解锁','128 条布局、主题、SPU 复制与 Shift 连选','完成条自动收起、手动关闭、倒计时与新任务恢复']}));
}catch(error){
 if(page)console.error('页面状态',await page.locator('#save-status').textContent().catch(()=>''),await page.locator('#toast').textContent().catch(()=>''),pageErrors,
  serviceErrors.slice(-3),{bar:await page.locator('.pib-line,.pib-notice').allTextContents().catch(()=>[]),
   dialog:await page.locator('#dialog[open] [role="status"],#stock-message,[data-sheet-message]').allTextContents().catch(()=>[]),
   workbook:sheetCalls.slice(-5).map(x=>x.command),requests:calls.slice(-8).map(x=>[x.route,x.status])});
 throw error;
}finally{
 await excelLock?.close();
 await browser?.close();await server?.close();await api?.close();
 if(host){host.stdin.end();await stopHost;}
 // 只回收本次独立创建的验收目录。
 if(path.dirname(await fs.realpath(directory))===sandbox)execFileSync('pwsh.exe',['-NoProfile','-Command',
  "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:ROUND2_UI_DIR,'OnlyErrorDialogs','SendToRecycleBin')"],
 {env:{...process.env,ROUND2_UI_DIR:directory},windowsHide:true});
}
