/** 价格页、桌面桥、真实本地存储与 Excel 往返。测试宿主把文件选择固定在临时目录。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';

const desktop=fileURLToPath(new URL('../',import.meta.url));
const nasMode=process.argv.includes('--nas');
const exe=process.env.WORKBENCH_REVIEW_HOST||path.join(desktop,'src-tauri/target/debug/workbench-review-host.exe');
await fs.access(exe);
const sandbox=await fs.realpath(path.join(desktop,'../../sandbox'));
const directory=await fs.mkdtemp(path.join(sandbox,'lite-ui-'));
const config=blankConfig(null,{id:'product',shopId:'intel',name:'测试链接',spu:'00111',installment:0},'测试配置');
Object.assign(config,{price:1000,skuId:'00222',shortName:'主机甲',actualParts:[],parts:[]});
await fs.mkdir(path.join(directory,'workbench-assets'));
await fs.writeFile(path.join(directory,'source.json'),JSON.stringify({dataVersion:3,revision:0,configs:[config],templates:[],sourceCatalog:[],costSource:[],shopSettings:{},caseGallery:[],logs:[]}));
const host=spawn(exe,[],{windowsHide:true,env:{...process.env,DIYTOOLS_REVIEW_DIRECTORY:directory},stdio:['pipe','pipe','inherit']});
const queue=[];
createInterface({input:host.stdout}).on('line',s=>queue.shift()?.resolve(JSON.parse(s)));
const stopped=new Promise(resolve=>host.once('exit',code=>{while(queue.length)queue.shift().reject(Error('隔离宿主退出 '+code));resolve();}));
const run=input=>new Promise((resolve,reject)=>{queue.push({resolve,reject});host.stdin.write(JSON.stringify(input)+'\n');});
const server=await createServer({root:desktop,server:{host:'127.0.0.1',port:0,hmr:false},logLevel:'error'});
let browser,nas,nasSend,original;
try{
 if(nasMode){
  // 合成三店 API 只监听回环地址，PGlite 全部在内存中；不读取工作台连接或正式业务数据。
  const {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment}=await import('../../../services/nas-api/tools/shared-sources-acceptance.mjs');
  const service=path.resolve(desktop,'../../services/nas-api'),fixtureDir=path.join(directory,'fixture');
  execFileSync(path.resolve(desktop,'../../services/erp-worker/.venv/Scripts/python.exe'),['-B',path.join(service,'tools/build-production-three-fixture.py'),'--output',fixtureDir],{windowsHide:true});
  nas=await startSourceAcceptance({fixture:fixtureDir,root:path.join(directory,'uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
  for(const file of ['027-quotation-identity-invalidation.sql','028-cross-shop-cost-sync.sql','030-incoming-stock.sql'])
   await nas.db.exec(await fs.readFile(path.join(service,'sql',file),'utf8'));
  nasSend=(route,method='GET',body)=>fetch(nas.url+route,{method,body:body??undefined,headers:{'Content-Type':'application/json','x-workbench-deployment':fixtureDeployment}});
  original=(await (await nasSend('/api/v1/operations/configurations/fixture-overlap?shop_id=intel')).json()).data.document;
 }
 await server.listen();
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1440,height:900},bypassCSP:true});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.exposeFunction('reviewInvoke',async(command,args={})=>{
  if(command==='nas_native_request'&&nasMode){
   if(args.route==='/settings')return {status:200,body:JSON.stringify({configured:true,main_editor:true,endpoint_id:'lite-isolated',deployment_id:'intel-production-acceptance'})};
   const response=await nasSend(args.route,args.method,args.body);
   return {status:response.status,body:await response.text()};
  }
  if(command.startsWith('lite_maintenance_')){
   const r=await run({probe:'lite-maintenance',command,args});
   const value=JSON.parse(r.body);if(r.status!==200)throw Error(value.error);return value;
  }
  if(command==='workbench_request'){
   if(args.path==='/api/session')return {status:200,body:'{"defaultOperator":"隔离验收"}'};
   return run(args);
  }
  return {status:200,body:'{}'};
 });
 const markup=await fs.readFile(path.join(desktop,'public/workbench/index.html'),'utf8');
 const fixture=`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);
 window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {installWorkbenchBridge}=await import('/src/legacy/local-bridge.ts');
 await installWorkbenchBridge(window,{invoke:window.reviewInvoke});
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`;
 await page.route('**/workbench/lite-fixture*',r=>r.fulfill({contentType:'text/html',body:markup.replace('<script type="module" src="./bootstrap.js"></script>',fixture)}));
 await page.goto(new URL('/workbench/lite-fixture'+(nasMode?'?workspace=nas':''),server.resolvedUrls.local[0]).href);
 await page.waitForFunction(()=>window.workbenchReady);
 await page.getByRole('button',{name:'价格',exact:true}).click();
 if(!nasMode)await page.locator('#pp-shop').selectOption('all');
 await page.locator('#pp-lite-maintenance').click();
 const dialog=page.locator('#lite-maintenance-dialog'),act=id=>dialog.locator('[data-act="'+id+'"]').last();
 assert.equal(await dialog.locator('.lms-shop-picker').inputValue(),'intel');
 assert.equal(await dialog.locator('.lms-shop-picker').isVisible(),!nasMode);
 await act('pick').click();await act('pull').click();
 const settle=async()=>{await page.waitForFunction(()=>!document.querySelector('.lms-close').disabled,null,{timeout:120000});};
 await settle();
 assert.match(await dialog.locator('.lms-message').innerText(),/同步 1 套/);
 const file=await dialog.locator('.lms-file-path').textContent();
 const files=path.join(directory,'workbooks'),backups=path.join(directory,'lite-maintenance-backups');
 assert.equal(path.dirname(await fs.realpath(file)),files);
 assert.deepEqual(await fs.readdir(files),[path.basename(file)]);
 // 模拟运营同事在 Excel 中编辑金额和文本编号，独立实例按其窗口 PID 核实后关闭。
 execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command',`
 $ErrorActionPreference='Stop'
 Add-Type -Name Window -Namespace SheetTest -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);'
 $old=@(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
 $xl=New-Object -ComObject Excel.Application
 [uint32]$id=0
 [void][SheetTest.Window]::GetWindowThreadProcessId([IntPtr]$xl.Hwnd,[ref]$id)
 if(!$id -or $old -contains $id){throw '缺少独立的测试 Excel 实例'}
 try{
  $xl.DisplayAlerts=$false
  $b=$xl.Workbooks.Open($env:LITE_UI_TEST_FILE,0,$false)
  $s=$b.Worksheets.Item('综合表')
  foreach($pair in @(@('到手价',1200.45),@('运营费率',0.055),@('分期',12))){
   $col=$s.Rows.Item(2).Find($pair[0]).Column
   $s.Cells.Item(3,$col).Formula=[string]$pair[1]
  }
  foreach($pair in @(@('SPU','000000000000000000000000000003'),@('SKU','000000000000000000000000000004'))){
   $cell=$s.Cells.Item(3,$s.Rows.Item(2).Find($pair[0]).Column)
   $cell.NumberFormat='@'
   $cell.Value2=$pair[1]
  }
  $b.Save()
 }finally{if($b){$b.Close($false)};$xl.Quit()}
 `],{env:{...process.env,LITE_UI_TEST_FILE:file},windowsHide:true});
 await act('pull').click();await settle();
 assert.match(await dialog.locator('.lms-message').innerText(),/5 项本地调价/);
 await dialog.getByRole('button',{name:'先看调价差异'}).click();await settle();
 await dialog.locator('input[value="overviewFeeRate"]').uncheck();
 assert.equal(await dialog.locator('input[value="spu"]').isChecked(),false);
 assert.equal(await dialog.locator('input[value="skuId"]').isChecked(),false);
 await dialog.locator('input[value="spu"]').check();await dialog.locator('input[value="skuId"]').check();
 assert.match(await act('push').innerText(),/\(4\)/);
 await act('push').click();await settle();
 assert.match(await dialog.locator('.lms-message').innerText(),/已刷新本机表格/);
 const result=nasMode?(await (await nasSend('/api/v1/operations/configurations/fixture-overlap?shop_id=intel')).json()).data.document:
  JSON.parse((await run({method:'GET',path:'/api/state'})).body).configs[0];
 assert.equal(result.price,1200.45);assert.equal(result.installment,12);
 const before=nasMode?original:config;
 assert.deepEqual(result.overviewFeeRate,before.overviewFeeRate);
 assert.equal(result.shortName,before.shortName);assert.equal(result.spu,'000000000000000000000000000003');assert.equal(result.skuId,'000000000000000000000000000004');
 assert.deepEqual(result.actualParts,before.actualParts);assert.deepEqual(result.parts,before.parts);
 assert.equal(await dialog.locator('.lms-diff-table tbody tr').count(),1);
 assert.match(await dialog.locator('.lms-diff-table tbody').innerText(),/运营费率/);
 await dialog.locator('#lms-tab-history').click();
 assert.equal(await dialog.locator('[data-backup]').count(),1);
 const [backup]=await fs.readdir(backups);
 assert.match(backup,/\.lite-[\da-f-]{36}\.xlsb$/);
 assert.deepEqual(await fs.readdir(files),[path.basename(file)]);
 await act('close').click();
 const cell=page.locator('[data-pp-cell="price"]').first();
 await cell.focus();assert.equal(await cell.inputValue(),'1200.45');
 assert.deepEqual(errors,[]);
 console.log('通过：价格页入口 → 真实 XLSB → 防覆盖 → 部分写回 → '+(nasMode?'隔离三店 NAS API':'SQLite')+' / 价格页回读 → 保留未选调价与备份。');
}finally{
 await browser?.close();await server.close();await nas?.close();host.stdin.end();await stopped;
 // 只回收本次创建的、已核实位于验收根目录内的文件夹。
 if(path.dirname(await fs.realpath(directory))===sandbox)execFileSync('pwsh.exe',['-NoProfile','-Command',
  "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:LITE_UI_DIR,'OnlyErrorDialogs','SendToRecycleBin')"],
  {env:{...process.env,LITE_UI_DIR:directory},windowsHide:true});
}
