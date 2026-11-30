/** 用真实 NAS API 与合成三店数据验证跳号复制、插入及精准撤销。 */
import assert from 'node:assert/strict';
import {readFile,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const fixture=process.argv[2];
if(!fixture)throw Error('请指定合成 NAS fixture 目录');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5236';
const root=await mkdtemp(join(process.env.CONTINUOUS_REGRESSION_OUTPUT||tmpdir(),'diy-duplicate-nas-'));
const api=await startSourceAcceptance({fixture,root,authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
const product='v24-numbered-link',ids=['v24-original-1','v24-original-3','v24-original-4','v24-original-5','v24-showcase'];
let browser;
try{
 for(const migration of ['027-quotation-identity-invalidation.sql','028-cross-shop-cost-sync.sql','030-incoming-stock.sql'])
  await api.db.exec(await readFile(new URL('../../../services/nas-api/sql/'+migration,import.meta.url),'utf8'));
 // 现有普通配置跳号，末尾为不展示配件的升级页。简称和两种海报副标题分别保留旧文案。
 await api.db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel',$1)",[product]);
 for(const [index,name] of ['配置1','配置3','配置4','配置5','颜值升级包'].entries()){
  const fields={product:'跳号验收链接',shortName:name+' 简称',shortNameAuto:false,posterSubtitle:name+' 详情副标题'};
  const design={modules:[{id:'p',type:'parts',visible:index<4}],textStyles:{'header.subtitle':{text:name+' 大图',size:18}},skuTextStyles:{'header.subtitle':{text:name+' 小图',size:15}}};
  await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,fields,design)
   VALUES($1,'intel',$2,$3,'','',$4,$5,$6)`,[ids[index],product,name,100*(index+1),JSON.stringify(fields),JSON.stringify(design)]);
 }
 const readRows=async()=> (await api.db.query(`SELECT configuration_id AS id,name,workspace_order AS "order",
   fields->>'shortName' AS "shortName",fields->>'posterSubtitle' AS subtitle,
   design#>>'{textStyles,header.subtitle,text}' AS "posterText",design#>>'{skuTextStyles,header.subtitle,text}' AS "skuText",
   design->'modules' AS modules FROM intel_live.configurations WHERE product_id=$1 AND archived_at IS NULL ORDER BY workspace_order,configuration_id`,[product])).rows;
 const readNames=async()=> (await readRows()).map(row=>row.name);
 const original=await readRows();
 browser=await chromium.launch(process.env.PW_CHROMIUM?{headless:true,executablePath:process.env.PW_CHROMIUM}:{channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1700,height:1040},bypassCSP:true});page.setDefaultTimeout(15000);
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8'))
  .replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
   import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
   window.__vite_plugin_react_preamble_installed__=true;
   const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
   window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');
   document.body.classList.remove('login-required');
  </script>`);
 await page.route('**/workbench/v24-numbering-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'isolated-v24-numbering',deployment_id:fixtureDeployment}});
  if(path==='/erp-read')return route.fulfill({json:{ok:true,saved:false,settings:null}});
  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  const response=await fetch(api.url+path+url.search,{method:req.method(),headers:{...req.headers(),'x-workbench-deployment':fixtureDeployment},body:req.postData()??undefined});
  await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});
 });
 await page.goto(base+'/workbench/v24-numbering-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady===true);
 const row=id=>page.locator('.config-item[data-id="'+id+'"]'),table=id=>page.locator('[data-continuous-config="'+id+'"]');
 await page.locator('[data-product-toggle="'+product+'"] .link-arrow').click();
 const open=async id=>{await row(id).click();await table(id).waitFor();};
 const toast=word=>page.waitForFunction(word=>document.querySelector('#toast')?.textContent?.includes(word),word);
 const list=page.locator('[data-list-product="'+product+'"] .config-item[data-id]');
 const waitCount=number=>page.waitForFunction(({product,number})=>document.querySelectorAll('[data-list-product="'+product+'"] .config-item[data-id]').length===number,{product,number});
 const undo=async count=>{await page.locator('#ov-tabs-tools').getByRole('button',{name:'撤销',exact:true}).click();await waitCount(count);};
 const redo=async count=>{await page.locator('#ov-tabs-tools').getByRole('button',{name:'重做',exact:true}).click();await waitCount(count);};
 const copy=async id=>{await open(id);await table(id).getByRole('button',{name:'复制当前配置'}).click();await waitCount(original.length+1);await toast('已复制为');};

 // 第一套复制恰好填补 2 号空位，其它配置原样。归档副本不能自动压缩原编号。
 await copy(ids[0]);
 assert.deepEqual(await readNames(),['配置1','配置2','配置3','配置4','配置5','颜值升级包']);
 const insertedCopy=await list.nth(1).getAttribute('data-id');
 await undo(original.length);assert.deepEqual(await readRows(),original);
 await redo(original.length+1);assert.equal(await list.nth(1).getAttribute('data-id'),insertedCopy);
 await undo(original.length);assert.deepEqual(await readRows(),original);

 // 第二套插入会改动旧编号与副标题，撤销/重做必须精确恢复两端。
 await open(ids[1]);await table(ids[1]).getByRole('button',{name:'＋ 插入空白配置'}).click();await waitCount(original.length+1);await toast('已插入');
 const shifted=await readRows();assert.equal(shifted.find(row=>row.id===ids[1]).name,'配置2');
 await undo(original.length);assert.deepEqual(await readRows(),original);
 await redo(original.length+1);assert.deepEqual(await readRows(),shifted);
 await undo(original.length);assert.deepEqual(await readRows(),original);

 // 从升级页操作批量新增，新增名称按最大号顺延，整批插在升级页之前且显示配件。
 await open(ids[4]);await table(ids[4]).getByRole('button',{name:'批量设定配置数'}).click();
 const count=page.getByRole('spinbutton',{name:'批量设定配置数'});assert.equal(await count.inputValue(),'4');
 await count.fill('6');await count.press('Enter');await waitCount(original.length+2);await toast('已新增 2 套');
 const rows=await readRows();
 assert.deepEqual(rows.map(row=>row.name),['配置1','配置3','配置4','配置5','配置6','配置7','颜值升级包']);
 assert.ok(rows[3].order<rows[4].order&&rows[4].order<rows[5].order&&rows[5].order<rows[6].order);
 for(const row of rows.slice(4,6))assert.equal(row.modules.find(m=>m.type==='parts').visible,true);
 await undo(original.length);assert.deepEqual(await readRows(),original);

 // 配件数量批量修改继续跳过升级展示页。
 await open(ids[0]);await table(ids[0]).getByRole('button',{name:'批量设定配件数'}).click();
 const rowCount=page.getByRole('spinbutton',{name:'批量设定配件数'});await rowCount.fill('6');await rowCount.press('Enter');
 await page.waitForFunction(id=>document.querySelectorAll('[data-continuous-config="'+id+'"] tbody tr').length===15,ids[0]);
 assert.equal(await table(ids[4]).locator('tbody tr').count(),9);
 assert.deepEqual(errors,[]);
 console.log('workbench duplicate NAS browser test passed');
}finally{await browser?.close();await api.close();}
