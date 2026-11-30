/** 同一组合成数据走真实工作台入口，比较单格提交的同步刷新时间。 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';

const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5236';
const baseline=process.argv.find(arg=>arg.startsWith('--baseline='))?.slice('--baseline='.length);
const revisionRoot=fileURLToPath(new URL('../../../',import.meta.url));
const workbench=new URL('../public/workbench/',import.meta.url);
const load=name=>baseline?execFileSync('git',['show',baseline+':apps/desktop/public/workbench/'+name],{cwd:revisionRoot,encoding:'utf8'}):readFile(new URL(name,workbench),'utf8');
const app=(await load('app.js'))
 .replace('function presentNasConfig(raw,addons,costs,sources,settings){','function presentNasConfig(raw,addons,costs,sources,settings){window.priceTiming.projections++;')
 .replace('function renderList(){','function renderList(){window.priceTiming.sidebar++;')
 .replace('function schedulePreview(){','function schedulePreview(){window.priceTiming.poster++;')
 .replace('setTimeout(()=>save().catch(()=>{}),950)','setTimeout(()=>save().catch(()=>{}),600000)')+
 `\nwindow.observeConfigDraw=()=>{const draw=continuousWorkbench.draw;continuousWorkbench.draw=(...args)=>{window.priceTiming.overview++;return draw(...args);};};`;
const priceUi=(await load('price-profit-ui.js')).replace(' function refresh({',` function refresh(options){
  const probe=window.priceTiming,start=performance.now();
  try{return measuredRefresh(options);}finally{if(probe.measuring)probe.refresh.push(performance.now()-start);}
 }
 function measuredRefresh({`);
const browser=await chromium.launch({channel:'msedge',headless:true});
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];

try{
 for(const count of [1000,2000]){
  const costs=['CPU','显卡','内存','硬盘','主板','机箱','电源','散热'].map((slot,i)=>({
   sourceId:'part-'+i,shopId:'intel',goodsId:String(5000+i),slot,name:'验收'+slot,erp:120+i*37,tax:150+i*41,
   stockAvailable:25,stockIncomingAvailable:31,
  }));
  const configs=Array.from({length:count},(_,i)=>{
   const group=Math.floor(i/10),product={id:'p'+group,shopId:'intel',name:'合成链接 '+group,spu:String(1000+group),installment:6};
   const c=blankConfig(null,product,'配置'+(i%10+1));
   return {...c,id:'perf-'+i,skuId:String(10000+i),price:3200+i*2,parts:costs.map(part=>({...part,qty:1})),actualParts:costs.map(part=>({...part,qty:1}))};
  });
  const {configs:rows,...metadata}=normalizeWorkspaceState({configs,sourceCatalog:costs,costSource:costs,templates:[],caseGallery:[],shopSettings:{intel:{coupon:120}},revision:1},[]);
  const indexed=new Map(rows.map(row=>[row.id,row]));
  const summaries=rows.map(summaryOf);
  for(const nas of [true,false]){
   const page=await browser.newPage({viewport:{width:1550,height:960},bypassCSP:true});
   const errors=[];page.on('pageerror',error=>errors.push(error.message));
   try{
    await page.addInitScript(()=>{window.priceTiming={projections:0,sidebar:0,overview:0,poster:0,refresh:[]};});
    const index=(await load('index.html')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
     import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
     window.__vite_plugin_react_preamble_installed__=true;
     const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
     await import('/workbench/app.js');document.body.classList.remove('login-required');
    </script>`);
    await page.route('**/workbench/perf-fixture*',route=>route.fulfill({contentType:'text/html',body:index}));
    await page.route('**/workbench/app.js',route=>route.fulfill({contentType:'text/javascript',body:app}));
    await page.route('**/workbench/price-profit-ui.js',route=>route.fulfill({contentType:'text/javascript',body:priceUi}));
    if(baseline)for(const name of ['price-profit-model.js','nas-main-workspace.js','nas-draft-controller.js']){
     const source=await load(name);
     await page.route('**/workbench/'+name,route=>route.fulfill({contentType:'text/javascript',body:source}));
    }
    await page.route('**/catalog.json',route=>route.fulfill({json:[]}));
    // 模拟服务只返回合成正文，草稿控制器、价格计算、提交与 DOM 更新仍走实际代码。
    const nasIndex={revision:'1',updatedAt:metadata.updatedAt,summaries:summaries.map(row=>({...row,nasVersion:'1'}))};
    await page.route('**/api/**',async route=>{
     const req=route.request(),path=new URL(req.url()).pathname.replace(/^\/api\/native-nas/,'');
     const ok=data=>route.fulfill({json:{ok:true,data}});
     if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'perf-isolated'}});
     if(path==='/api/v1/me')return route.fulfill({json:{ok:true,uid:'perf-user',workspace_id:'perf-space',data_source:'intel_live',configuration_writes:true,workspace_writes:true,shared_sources:true,shops:[{shop_id:'intel',role:'operations'}]}});
     if(path==='/api/v1/operations/workspace-index')return ok(nasIndex);
     if(path==='/api/v1/operations/workspace-catalog')return ok({...metadata,sharedSources:true});
     const id=path.match(/^\/api\/v1\/operations\/configurations\/([^/]+)$/)?.[1];
     if(id&&req.method()==='GET')return ok({document:indexed.get(id),version:'1',dependencies:{sources:{},costs:{}}});
     if(path==='/api/workspace/index')return route.fulfill({json:{revision:1,updatedAt:metadata.updatedAt,metadata,summaries}});
     if(path==='/api/configs/load')return route.fulfill({json:{revision:1,configs:req.postDataJSON().ids.map(id=>indexed.get(id))}});
     if(path==='/api/state'&&req.method()==='GET')return route.fulfill({json:{...metadata,configs:rows}});
     if(path==='/api/session')return route.fulfill({json:{defaultOperator:'合成验收'}});
     return route.fulfill({json:{ok:true}});
    });
    await page.goto(base+'/workbench/perf-fixture'+(nas?'?workspace=nas':''));
    await page.waitForFunction(()=>window.workbenchReady===true,null,{timeout:45000});
    await page.locator('[data-product-toggle="p0"] .link-arrow').click();
    await page.locator('.config-item[data-id="perf-0"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-config=name]')?.value==='配置1');
    await page.getByRole('button',{name:'价格',exact:true}).click();
    const input=page.locator('[data-row-id="perf-0"][data-pp-cell="price"]');
    await input.waitFor({timeout:60000});await page.evaluate(()=>window.observeConfigDraw());
    for(const sorted of [false,true]){
     if(sorted){
      await page.locator('#pp-flat').click();await page.locator('[data-pp-sort="arrival"]').click();
      assert.equal(await page.locator('[data-pp-row]').count(),count);
     }else assert.equal(await page.locator('[data-pp-row]').count(),10);
     const samples=[];
     for(let i=0;i<10;i++){
      await input.fill(i%2?'3650':'3201');
      const measured=await page.evaluate(async()=>{
       const probe=window.priceTiming;
       Object.assign(probe,{projections:0,sidebar:0,overview:0,poster:0,refresh:[],measuring:true});
       const field=document.activeElement,start=performance.now();
       field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
       // 等到旧顺序的下一格获得焦点，涵盖草稿暂存、增量刷新和行移动。
       const until=start+5000;
       while(document.activeElement===field&&performance.now()<until)await new Promise(resolve=>setTimeout(resolve,0));
       probe.measuring=false;
       return {...probe,commitMs:performance.now()-start,changed:document.activeElement?.dataset.ppCell==='price'&&document.activeElement!==field};
      });
      assert.ok(measured.changed,JSON.stringify(measured));
      if(i>=3)samples.push(measured);
     }
     const result={mode:nas?'NAS':'local',count,view:sorted?'sorted':'collapsed',
      refreshMs:Number(median(samples.map(sample=>Math.max(...sample.refresh))).toFixed(2)),
      commitMs:Number(median(samples.map(sample=>sample.commitMs)).toFixed(2)),
      projections:Math.max(...samples.map(sample=>sample.projections)),
      sidebar:Math.max(...samples.map(sample=>sample.sidebar)),
      overview:Math.max(...samples.map(sample=>sample.overview)),
      poster:Math.max(...samples.map(sample=>sample.poster))};
     console.log(JSON.stringify(result));
     if(!baseline){
      assert.equal(result.projections,0);assert.equal(result.sidebar,0);assert.equal(result.overview,0);assert.equal(result.poster,0);
      for(const sample of samples)assert.ok(sample.refresh.length>0);
      const limit=sorted?(nas?15:10):5;
      if(!sorted||count===1000)assert.ok(result.refreshMs<limit,JSON.stringify({limit,...result}));
     }
    }
    if(!baseline&&nas&&count===1000){
     // 真实展开卡片沿用原业务更新库存和核算价，退出后再同步隐藏工作台。
     await page.locator('#pp-grouped').click();
     await page.locator('[data-pp-expand="perf-0"]').click();
     const card=page.locator('[data-pp-card="perf-0"]');
     const quantity=card.locator('.ov-quantity input').first();
     await quantity.fill('5');await quantity.press('Enter');
     await page.waitForFunction(()=>document.querySelector('[data-pp-row="perf-0"] [data-pp-col="10"]')?.textContent==='5');
     const tax=card.locator('.ov-tax-input').first();
     await tax.fill('151');await tax.press('Enter');
     await page.locator('#pp-tax-banner').getByText('单独核算价：1 套配置',{exact:false}).waitFor();
     const name=page.locator('[data-row-id="perf-0"][data-pp-cell="shortName"]');
     await name.fill('退出价格页同步验收');await name.press('Enter');
     await page.waitForFunction(()=>document.querySelector('[data-row-id="perf-0"][data-pp-cell="shortName"]')?.defaultValue==='退出价格页同步验收');
     const scheduled=await page.evaluate(()=>window.priceTiming.poster);
     await page.locator('.rail-nav-button[title="返回当前配置"]').click();
     await page.waitForFunction(previous=>window.priceTiming.poster>previous&&document.querySelector('[data-config="shortName"]')?.value==='退出价格页同步验收',scheduled);
    }
    assert.deepEqual(errors,[]);
   }catch(error){
    const view=await page.evaluate(()=>({
     status:document.querySelector('#save-status')?.textContent,toast:document.querySelector('#toast')?.textContent,
     visible:window.workbenchPriceProfitView?.visible(),result:document.querySelector('#pp-result-count')?.textContent,
     firstRow:document.querySelector('[data-pp-row]')?.dataset.ppRow,
    })).catch(()=>null);
    console.error(JSON.stringify({nas,count,errors,view}));
    throw error;
   }finally{await page.close();}
  }
 }
}finally{await browser.close();}
