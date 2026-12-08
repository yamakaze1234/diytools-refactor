/** 在回环 HTTP 上运行完整价格页。基线可用 --baseline=697b6bc，--output 指定仓库外的 JSON。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';

const desktop=fileURLToPath(new URL('../',import.meta.url));
const repo=path.resolve(desktop,'../..');
const arg=key=>process.argv.find(value=>value.startsWith('--'+key+'='))?.slice(key.length+3);
const baseline=arg('baseline'),output=arg('output'),compare=arg('compare');
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'workbench-price-nas-'));
let workbench=path.join(desktop,'public/workbench');
let server,context;
const total=2001,changedId='fixture-1998';
const part={sourceId:'cpu-a',goodsId:'1001',name:'合成处理器',slot:'CPU',qty:1,tax:400,erp:381,shopId:'intel'};
const fixtures=new Map(Array.from({length:total},(_,i)=>{
 const group=Math.floor(i/10),product={id:'link-'+group,shopId:'intel',name:'价格验收链接 '+group,spu:String(100000+group)};
 const row=blankConfig(null,product,'配置 '+i);
 Object.assign(row,{id:'fixture-'+i,workspaceOrder:i,skuId:String(900000+i),price:2000+i,parts:[{...part}],actualParts:[{...part}],addons:[]});
 return [row.id,row];
}));
const meta={sourceCatalog:[part],costSource:[{...part,stockAvailable:90}],shopSettings:{intel:{coupon:0}},sharedSources:true,addonPacksSupported:true,costVersions:{'1001':'1'},settingsVersion:'1'};
let revision=1,details=[],me=0,indexReads=0,catalogReads=0;
const writes=[],errors=[];
const bridge=`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 window.workbenchLiteMaintenance=async cmd=>{if(cmd!=='lite_maintenance_status')throw Error('不支持的验收命令 '+cmd);return {shop:'intel',path:null,exists:false,backups:[],records:[]};};
 await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`;

function mockApi(req,res,url){
 const route=url.pathname.replace(/^\/api\/native-nas/,'');
 function reply(data){res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');res.end(JSON.stringify(data));}
 // 这两个查询接口通过 POST 传筛选参数，只返回本机合成数据。
 if(req.method==='POST'&&route==='/api/v1/operations/workspace/source-usage')return reply({ok:true,data:[]});
 if(req.method==='POST'&&route==='/api/erp-matching')return reply({ok:true,data:[]});
 if(req.method!=='GET'){writes.push([req.method,route]);res.statusCode=405;return reply({error:'READ_ONLY_FIXTURE'});}
 if(route==='/settings')return reply({configured:true,main_editor:true,endpoint_id:'price-perf',deployment_id:'intel-production-price-perf'});
 if(route==='/api/v1/me'){me++;return reply({ok:true,uid:'operator',data_source:'intel_live',workspace_id:'price-perf',deployment_id:'intel-production-price-perf',configuration_writes:true,workspace_writes:true,shared_sources:true,shops:[{shop_id:'intel',role:'operations'}]});}
 if(route==='/api/session')return reply({defaultOperator:'价格验收'});
 if(route==='/catalog.json')return reply([]);
 if(route.endsWith('/workspace-index')){indexReads++;return reply({ok:true,data:{revision:String(revision),updatedAt:null,summaries:[...fixtures.values()].map(c=>({...summaryOf(c),nasVersion:c.id===changedId?String(revision):'1'}))}});}
 if(route.endsWith('/workspace-catalog')){catalogReads++;return reply({ok:true,data:meta});}
 const id=route.match(/\/configurations\/([^/]+)$/)?.[1];
 if(id&&fixtures.has(id)){details.push(id);return reply({ok:true,data:{document:fixtures.get(id),version:id===changedId?String(revision):'1',dependencies:{sources:{},costs:{'1001':'1'}}}});}
 reply({ok:true,data:[]});
}

async function runRound(warm=false){
 details=[];me=0;indexReads=0;catalogReads=0;
 // 关闭整个浏览器进程再用同一临时 profile 重启，保留真实 IndexedDB。
 context=await chromium.launchPersistentContext(path.join(temp,'edge'),{channel:'msedge',headless:true,bypassCSP:true,
  viewport:{width:1440,height:900},args:['--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1;localhost']});
 await context.addInitScript(()=>{
  window.priceProbeDraftReads={};
  window.priceProbeMeCalls=0;
  const originalFetch=window.fetch;
  window.fetch=function(resource,...options){
   if(new URL(resource.url||resource,location.href).pathname.endsWith('/api/v1/me'))window.priceProbeMeCalls++;
   return originalFetch.call(this,resource,...options);
  };
  for(const method of ['get','getAll','getKey','getAllKeys','openCursor','openKeyCursor','count']){
   const original=IDBObjectStore.prototype[method];
   IDBObjectStore.prototype[method]=function(...args){
    if(this.transaction.db.name==='diy-nas-drafts'&&this.name==='drafts'){
     const counts=window.priceProbeDraftReads;counts[method]=(counts[method]||0)+1;
    }
    return original.apply(this,args);
   };
  }
 });
 const page=context.pages()[0]||await context.newPage();
 page.on('pageerror',error=>errors.push(error.message));
 await page.goto(new URL('/workbench/price-nas-perf?workspace=nas',server.resolvedUrls.local[0]).href);
 await page.waitForFunction(()=>window.workbenchReady||document.querySelector('#editor .error'));
 assert.ok(await page.evaluate(()=>window.workbenchReady),await page.locator('#editor').innerText());
 const before={details:details.length,me,indexReads,catalogReads,draftReads:await page.evaluate(()=>({...window.priceProbeDraftReads}))};
 assert.equal(before.details,0,'冷启动不得预先加载首屏配置详情');
 const timing=await page.evaluate(({total,optimized})=>new Promise((resolve,reject)=>{
  const now=()=>Math.round(performance.now()-start);
  const root=document.getElementById('price-profit-page'),nav=document.getElementById('price-profit-open');
  let shellMs=null,firstPriceMs=null,firstGroupMs=null,firstGroupCount=0,openedGroup=false,gated=false,placeholder=false;
  let firstVisibleGroups=null,visibleGroupsReadyMs=null,editing=null;
  const start=performance.now();
  nav.click();
  function frame(){
   try{
    if(now()>180000)throw Error('价格页超时 '+document.getElementById('save-status')?.textContent+' '+document.getElementById('pp-result-count')?.textContent);
    const active=!root.hidden&&!root.closest('[inert]')&&root.getBoundingClientRect().height>0;
    if(active){
     shellMs??=now();
     const loading=root.querySelector('#pp-loading-progress');
     if(loading&&!loading.hidden){
      const gates=['#pp-batch','#pp-lite-maintenance','#pp-stock-check','#pp-export-price-template','#pp-part-filter','#pp-status-filter','[data-pp-filter="loss"]'];
      if(gates.every(s=>root.querySelector(s)?.disabled===true))gated=true;
      for(const row of root.querySelectorAll('[data-pp-loading]')){
       if(row.querySelector('input:enabled,select:enabled,button:enabled,[contenteditable=true]'))throw Error('未加载行可以编辑');
       placeholder=true;
      }
     }
     if(!firstVisibleGroups){
      const visible=[...root.querySelectorAll('[data-pp-group]')].filter(el=>{
       const rect=el.getBoundingClientRect();return rect.top>=0&&rect.top<innerHeight&&rect.height>0;
      }).map(el=>el.dataset.ppGroup);
      if(visible.length)firstVisibleGroups=visible;
     }
     if(firstVisibleGroups&&visibleGroupsReadyMs===null&&firstVisibleGroups.every(key=>{
      const rate=root.querySelector('[data-pp-link-rate="'+CSS.escape(key)+'"]');return rate&&!rate.disabled;
     }))visibleGroupsReadyMs=now();
     const first=root.querySelector('[data-pp-row]:not([data-pp-loading]) [data-pp-cell="price"]:enabled');
     if(first&&firstPriceMs===null&&Number(first.value.replaceAll(',',''))>=2000){
      first.focus({preventScroll:true});
      if(document.activeElement===first)firstPriceMs=now();
      if(optimized&&loading&&!loading.hidden){
       editing={node:first,original:first.value};first.value='7351';first.setSelectionRange(1,3);
      }
     }
     if(!openedGroup&&!root.querySelector('[data-pp-row]')){
      const expand=root.querySelector('[data-pp-collapse][aria-expanded="false"]');
      if(expand){openedGroup=true;expand.click();}
     }
     const firstGroup=root.querySelector('[data-pp-group]');
     if(firstGroupMs===null&&firstGroup){
      let row=firstGroup.nextElementSibling,n=0,complete=true;
      while(row&&!row.hasAttribute('data-pp-group')){
       if(row.hasAttribute('data-pp-row')){
        n++;complete&&=!row.hasAttribute('data-pp-loading')&&Number(row.querySelector('[data-pp-cell="price"]:enabled')?.value.replaceAll(',',''))>=2000;
       }
       row=row.nextElementSibling;
      }
      if(n&&complete){firstGroupMs=now();firstGroupCount=n;}
     }
     const count=root.querySelector('#pp-result-count')?.textContent||'';
     if(firstPriceMs!==null&&firstGroupMs!==null&&visibleGroupsReadyMs!==null&&count.includes(String(total))&&!root.querySelector('#pp-batch').disabled&&(!optimized||!loading||loading.hidden)){
      if(editing){
       const cell=editing.node;
       if(!cell.isConnected||document.activeElement!==cell||cell.value!=='7351'||cell.selectionStart!==1||cell.selectionEnd!==3)throw Error('后台更新丢失调价输入或选区');
       cell.value=editing.original;
      }
      return resolve({shellMs,firstPriceMs,firstGroupMs,firstGroupCount,visibleGroupsReadyMs,visibleGroupCount:firstVisibleGroups.length,allReadyMs:now(),gated,placeholder,retainedEdit:!!editing,count});
     }
    }
    requestAnimationFrame(frame);
   }catch(error){reject(error);}
  }
  requestAnimationFrame(frame);
 }),{total,optimized:!baseline});
 const reads=await page.evaluate(()=>({...window.priceProbeDraftReads}));
 // 总数覆盖启动和点击；另列点击前与点击期间各自的小计。
 const clickDraftReads=Object.fromEntries(Object.entries(reads).map(([method,count])=>[method,count-(before.draftReads[method]??0)]));
 const clickOnly={details:details.length-before.details,me:me-before.me,indexReads:indexReads-before.indexReads,catalogReads:catalogReads-before.catalogReads,draftReads:clickDraftReads};
 const result={...timing,detailRequests:details.length,uniqueDetails:new Set(details).size,meRequests:me,meFetchCalls:await page.evaluate(()=>window.priceProbeMeCalls),indexReads,catalogReads,draftReads:reads,beforeClick:before,clickOnly,
  changedIds:warm&&details.length<12?[...details]:undefined};
 assert.equal(details.length,warm&&!baseline?1:total);assert.equal(new Set(details).size,details.length);
 assert.equal(result.firstGroupCount,10,'首个可交互链接应加载完整 10 套配置');
 if(!baseline){
  assert.equal(result.draftReads.get??0,0,'不得逐套读取本机草稿');
  assert.equal(clickOnly.draftReads.openCursor,1,'冷读和缓存命中均须检查一次当前账号的草稿快照');
  assert.equal(clickOnly.me,1,'冷读和缓存命中均须在批次开始核验一次当前身份');
  if(!warm)assert.equal(result.retainedEdit,true,'后台加载应保留焦点、输入值和选区');
 }
 if(warm&&!baseline){
  assert.deepEqual(details,[changedId]);
  await page.locator('#pp-search').fill('901998');
  const changed=page.locator('[data-pp-row="'+changedId+'"] [data-pp-cell="price"]');
  if(!await changed.count())await page.locator('[data-pp-collapse][aria-expanded="false"]').first().click();
  assert.equal((await changed.inputValue()).replaceAll(',',''),'4098');
  const {verifyPriceProgressiveLifecycle}=await import('./price-progressive-lifecycle.mjs');
  await verifyPriceProgressiveLifecycle(page);
 }
 if(!warm){
  if(!baseline){
   assert.equal(result.gated,true,'后台补齐期间须禁用全店批量操作');
   assert.equal(result.placeholder,true,'首屏补齐前应显示不可编辑占位行');
  }
  await page.locator('#pp-lite-maintenance').click();
  await page.locator('#lite-maintenance-dialog').waitFor();
 }
 await context.close();context=null;
 return result;
}
try{
 if(baseline){
  // 从 Git 对象提取旧页面，保留当前工作树与各分支位置。
  const archive=path.join(temp,'baseline.tar');
  execFileSync('git',['archive','--format=tar','-o',archive,baseline,'apps/desktop/public/workbench'],{cwd:repo,windowsHide:true});
  execFileSync('tar',['-xf',archive,'-C',temp],{windowsHide:true});
  workbench=path.join(temp,'apps/desktop/public/workbench');
 }
 const index=(await fs.readFile(path.join(workbench,'index.html'),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',bridge);
 // 不载入本机预览插件；所有 API 只进入上面的合成 HTTP 实现。
 server=await createServer({root:desktop,configFile:false,resolve:{alias:{'@':path.join(desktop,'src')}},server:{host:'127.0.0.1',port:0,hmr:false},logLevel:'error',
  plugins:[react(),{name:'synthetic-price-nas',configureServer(vite){
   vite.middlewares.use((req,res,next)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    if(url.pathname==='/workbench/price-nas-perf'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(index);}
    if(url.pathname.startsWith('/api/')||url.pathname==='/catalog.json')return mockApi(req,res,url);
    if(url.pathname.startsWith('/workbench/')){
     const name=url.pathname.slice('/workbench/'.length);
     if(/^[\w.-]+\.js$/.test(name)){fs.readFile(path.join(workbench,name)).then(data=>{res.setHeader('Content-Type','text/javascript');res.setHeader('Cache-Control','no-store');res.end(data);},next);return;}
    }
    next();
   });
  }}]});
 await server.listen();
 const cold=await runRound();
 revision++;fixtures.get(changedId).price+=100;
 const warm=await runRound(true);
 assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
 // 未提交的候选版也保留源码指纹，方便在提交之后复核实测使用的实现。
 const sourceSha256={};
 for(const filename of ['app.js','nas-main-workspace.js','nas-draft-controller.js','nas-detail-cache.js','price-profit-ui.js']){
  try{const bytes=await fs.readFile(path.join(workbench,filename));sourceSha256[filename]=createHash('sha256').update(bytes).digest('hex');}
  catch(error){if(error.code!=='ENOENT')throw error;}
 }
 const report={commit:execFileSync('git',['rev-parse',baseline||'HEAD'],{cwd:repo,encoding:'utf8'}).trim(),sourceSha256,rows:total,links:201,fixture:'loopback-http',cold,warm};
 if(output){
  const result=compare?{environment:{platform:os.platform(),release:os.release(),node:process.version,browser:'Microsoft Edge, headless',viewport:'1440x900',network:'synthetic HTTP on 127.0.0.1'},baseline:JSON.parse(await fs.readFile(compare,'utf8')),optimized:report}:report;
  await fs.writeFile(output,JSON.stringify(result,null,2)+'\n');
 }
 console.log(JSON.stringify(report));
}finally{
 await context?.close();await server?.close();
 // 只回收本次新建的 profile 和 Git 快照。
 if(path.dirname(await fs.realpath(temp))===await fs.realpath(os.tmpdir())){
  execFileSync('pwsh.exe',['-NoProfile','-Command',"[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:PRICE_TEST_TEMP,'OnlyErrorDialogs','SendToRecycleBin')"],{env:{...process.env,PRICE_TEST_TEMP:temp},windowsHide:true});
 }
}
