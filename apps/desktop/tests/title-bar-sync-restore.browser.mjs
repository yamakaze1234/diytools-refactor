/**
 * 主卡 504 端到端隔离浏览器与实图导出验收：
 * - 本地回环 Vite + 无头 Edge + 内存隔离 API（不写用户库、不联网、不触发线上抖店换图）；
 * - 验证黑色标题栏编辑编号/版本、三类预览同步、一次 Ctrl+Z 撤销、保存重开持久还原；
 * - 验证真实导出入口落盘 PNG + 导出清单.json、PNG 文件头/尺寸/SHA-256 及 matchExternalExportFolder 校验；
 * - 验证「更多链接操作 → 恢复自动编号」预览、跳过升级页、手写与自定义标题保护、应用与撤销。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {blankConfig} from '../public/workbench/core.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {suggestedName} from '../public/workbench/legacy-names.js';
import {isUpgradePage} from '../public/workbench/config-order.js';
import {matchExternalExportFolder} from '../public/workbench/detail-replace-model.js';

const outputDir=path.resolve(process.env.VERIFY_504_OUTPUT||'sandbox/title-bar-sync-restore');
await fs.rm(outputDir,{recursive:true,force:true});
await fs.mkdir(outputDir,{recursive:true});

/** 解压工作台 zip.js 生成的无压缩（store）ZIP 文件，提取文件名与原始字节。 */
function parseStoreZip(buffer){
 const view=new DataView(buffer.buffer,buffer.byteOffset,buffer.byteLength);
 const decoder=new TextDecoder('utf-8');
 const files=[];
 let offset=0;
 while(offset+30<=buffer.length){
  const sig=view.getUint32(offset,true);
  if(sig!==0x04034b50)break;
  const method=view.getUint16(offset+8,true);
  assert.equal(method,0,'工作台导出 ZIP 应为无压缩 store 模式');
  const compSize=view.getUint32(offset+18,true);
  const nameLen=view.getUint16(offset+26,true);
  const extraLen=view.getUint16(offset+28,true);
  const nameStart=offset+30;
  const dataStart=nameStart+nameLen+extraLen;
  const name=decoder.decode(buffer.subarray(nameStart,nameStart+nameLen));
  const bytes=Buffer.from(buffer.subarray(dataStart,dataStart+compSize));
  files.push({name,bytes});
  offset=dataStart+compSize;
 }
 return files;
}

/** 校验 PNG 魔数并读取 IHDR 像素尺寸与 SHA-256。 */
function inspectPng(bytes){
 const magic=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
 assert.equal(bytes.subarray(0,8).equals(magic),true,'PNG 文件头魔数必须合法');
 assert.equal(bytes.subarray(12,16).toString('ascii'),'IHDR','PNG 首块必须为 IHDR');
 const width=bytes.readUInt32BE(16);
 const height=bytes.readUInt32BE(20);
 assert.ok(width>0&&height>0,'PNG 宽高必须大于 0');
 const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
 return {width,height,bytes:bytes.length,sha256};
}

function buildSampleConfigs(){
 const product={id:'p0',name:'隔离主卡504链接',shopId:'intel',spu:'3799000000000000504',configs:[]};
 const fillParts=c=>{
  const map={CPU:'i5 14600KF',显卡:'RTX 5060 Ti 16GB',内存:'DDR5 16G',硬盘:'SSD 1TB',主板:'B760M 迫击炮',电源:'750W 金牌',机箱:'海景房白色'};
  for(const p of c.parts){
   if(map[p.slot])Object.assign(p,{name:map[p.slot],goodsId:String(200+c.parts.indexOf(p)),qty:p.slot==='内存'?2:1,erp:500,tax:550});
  }
  c.actualParts=structuredClone(c.parts);
 };

 const c0=blankConfig(null,product,'配置1');
 Object.assign(c0,{
  id:'c0',version:'豪华版',skuId:'0870000000000000501',price:5499,workspaceOrder:1,shortNameAuto:true,nameFormat:'compact',skuMode:'padded',skuExportMode:'padded',
  textStyles:{'header.version':{text:'配置1 · 豪华版',size:21,color:'#111111'}},
  skuTextStyles:{'header.version':{text:'配置1 · 豪华版',size:36,color:'#111111'}},
 });
 fillParts(c0);
 c0.shortName=suggestedName(c0,'compact');
 c0.posterSubtitle=c0.shortName;

 const up1=blankConfig(null,product,'颜值升级包');
 Object.assign(up1,{id:'up1',version:'',skuId:'',price:0,workspaceOrder:2,shortName:'颜值升级包展示',shortNameAuto:false});
 up1.modules=up1.modules.map(m=>m.type==='parts'?{...m,visible:false}:m);
 assert.equal(isUpgradePage(up1),true);

 const c1=blankConfig(null,product,'配置2');
 Object.assign(c1,{id:'c1',version:'进阶版',skuId:'0870000000000000502',price:5199,workspaceOrder:3,shortNameAuto:true,nameFormat:'compact',skuMode:'dedicated',skuExportMode:'dedicated'});
 fillParts(c1);
 c1.shortName=suggestedName(c1,'compact');

 const c2=blankConfig(null,product,'配置3');
 Object.assign(c2,{
  id:'c2',version:'豪华版',skuId:'0870000000000000503',price:5899,workspaceOrder:4,shortNameAuto:false,nameFormat:'compact',
  shortName:'配置3：手写旗舰主机丨豪华版',
  posterSubtitle:'配置3：手写旗舰主机丨豪华版',
  textStyles:{'header.version':{text:'年终特惠',size:22,color:'#cc0000'}},
  skuTextStyles:{'header.version':{text:'年终特惠',size:36,color:'#cc0000'}},
 });
 fillParts(c2);

 return [c0,up1,c1,c2];
}

let state=normalizeWorkspaceState({
 revision:1,
 updatedAt:new Date().toISOString(),
 configs:buildSampleConfigs(),
 templates:[],
 sourceCatalog:[],
 costSource:[],
 caseGallery:[],
 shopSettings:{intel:{coupon:0}},
 logs:[],
},[]);

const originalBindings=Object.fromEntries(state.configs.map(c=>[c.id,{skuId:c.skuId,spu:c.spu,workspaceOrder:c.workspaceOrder}]));
const server=await createServer({server:{host:'127.0.0.1',port:0},logLevel:'error'});
const browser=await chromium.launch({channel:'msedge',headless:true});

try{
 await server.listen();
 const address=server.httpServer.address();
 const base=`http://127.0.0.1:${address.port}`;
 const errors=[];
 const page=await browser.newPage({viewport:{width:1680,height:1020},bypassCSP:true,serviceWorkers:'block',acceptDownloads:true});
 page.setDefaultTimeout(10000);
 page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack);});
 // 严禁任何非本机回环请求，杜绝线上接口或换图触发
 await page.route('**/*',r=>{
  const url=r.request().url();
  if(url.startsWith('data:')||url.startsWith('blob:')||new URL(url).origin===base)return r.continue();
  return r.abort();
 });

 const html=(await fs.readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace(
  '<script type="module" src="./bootstrap.js"></script>',
  `<script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`
 );
 await page.route('**/workbench/verify-504',r=>r.fulfill({contentType:'text/html',body:html}));
 const appSource=await fs.readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 // 仅注入只读探针用于读取预览文字区域与内存配置，不改变业务逻辑
 await page.route('**/workbench/app.js',r=>r.fulfill({
  contentType:'text/javascript',
  body:appSource+`\nwindow.verify504={
   configs:()=>structuredClone(state.configs),
   active:()=>active,
   historyLen:()=>history.length,
   previewReady:()=>!previewBusy&&previewFrame===null&&previewConfigId===active&&Boolean(previewResult),
   previewTexts:()=>previewResult?Object.fromEntries((previewResult.textRegions||[]).map(r=>[r.key,r.value])):{},
   previewMeta:()=>previewResult?{padding:!!previewResult.padding,width:previewResult.canvas?.width||0,height:previewResult.canvas?.height||0,dimensions:document.querySelector('#dimensions')?.textContent||'',hash:previewResult.canvas?.toDataURL('image/png').slice(-48)||''}:null,
   saveNow:()=>save(),
  };`,
 }));
 await page.route('**/catalog.json',r=>r.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),pathname=new URL(req.url()).pathname,payload=req.method()==='POST'?req.postDataJSON():null;
  let value={};
  if(pathname==='/api/workspace/index'){
   const {configs,...metadata}=state;
   value={revision:state.revision,updatedAt:state.updatedAt,metadata,summaries:configs.map(summaryOf)};
  }else if(pathname==='/api/configs/load'){
   value={revision:state.revision,configs:state.configs.filter(c=>payload.ids.includes(c.id))};
  }else if(pathname==='/api/state'&&req.method()==='GET'){
   value=state;
  }else if(pathname==='/api/state'&&req.method()==='POST'){
   state={
    ...state,
    ...Object.fromEntries(['caseGallery','configs','templates','sourceCatalog','costSource','shopSettings'].map(k=>[k,structuredClone(payload[k])])),
    revision:state.revision+1,
    updatedAt:new Date().toISOString(),
   };
   value={...state,state:structuredClone(state)};
  }else if(['/api/configs/patch','/api/configs/batch'].includes(pathname)){
   const saved=payload.changes.map(c=>structuredClone(c.after));
   state.configs=state.configs.map(c=>saved.find(s=>s.id===c.id)||c);
   state.revision++;
   value={configs:saved,revision:state.revision,updatedAt:new Date().toISOString(),activityDelta:[]};
  }else if(pathname==='/api/cost-sync/settings'){
   value={mode:'cloud',path:'',sheet:'库存数据',goodsColumn:54,taxColumn:67};
  }else if(pathname==='/api/session'){
   value={defaultOperator:'504隔离验收'};
  }else if(pathname==='/api/native-cloud/status'){
   value={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
  }else if(pathname==='/api/derived/status'){
   value={images:[],running:false};
  }
  await route.fulfill({json:value});
 });

 const side=id=>page.locator(`.config-item[data-id="${id}"]`);
 const row=id=>page.locator(`#continuous-workbench [data-continuous-config="${id}"]`);
 const shortInput=id=>row(id).locator('.ov-short-name:visible');
 const versionInput=id=>row(id).locator('.ov-version input:visible');

 async function openWorkbench(targetId='c0'){
  await page.goto(base+'/workbench/verify-504');
  await page.waitForFunction(()=>window.workbenchReady);
  if(!await side(targetId).count())await page.locator('[data-product-toggle="p0"] .link-arrow').click();
  await side(targetId).click();
  await shortInput(targetId).waitFor();
  await page.waitForFunction(id=>window.verify504.active()===id&&window.verify504.previewReady(),targetId);
 }

 async function checkAllPreviewModes(expectedHeader,expectedSubtitle){
  const modes={};
  for(const mode of ['long','padded','dedicated']){
   await page.locator(`[data-ov-preview="${mode}"]`).click();
   await page.waitForFunction(
    ({mode,expectedHeader,expectedSubtitle})=>{
     const btn=document.querySelector(`[data-ov-preview="${mode}"]`);
     if(btn?.getAttribute('aria-pressed')!=='true')return false;
     if(!window.verify504.previewReady())return false;
     const meta=window.verify504.previewMeta();
     if(mode==='padded')return meta?.padding===true&&meta.width>0&&meta.width===meta.height&&/1:1 详情补白/.test(meta.dimensions);
     const texts=window.verify504.previewTexts();
     return texts['header.version']===expectedHeader&&texts['header.subtitle']===expectedSubtitle;
    },
    {mode,expectedHeader,expectedSubtitle}
   );
   modes[mode]=mode==='padded'
    ? await page.evaluate(()=>window.verify504.previewMeta())
    : await page.evaluate(()=>window.verify504.previewTexts());
  }
  // 切回默认清单图模式
  await page.locator('[data-ov-preview="long"]').click();
  await page.waitForFunction(()=>window.verify504.previewReady());
  return modes;
 }

 await openWorkbench('c0');

 // 1. 核对左侧黄色区（.ov-config-badge）保持原样不加输入框（仅勾选框 + VersionCombo combobox）
 const extraYellowInputs=await row('c0').locator('.ov-config-badge:visible input:not([type="checkbox"]):not([role="combobox"]), .ov-config-badge:visible textarea').count();
 assert.equal(extraYellowInputs,0,'黄色区不得新增任何输入框');

 // 2. 黑色栏改「配置1：...丨豪华版」→「主推A：...丨旗舰版」，校验四处即时同步与三类预览
 const newShortC0='主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版';
 const histBefore=await page.evaluate(()=>window.verify504.historyLen());
 await shortInput('c0').fill(newShortC0);
 await shortInput('c0').press('Enter');
 await page.waitForFunction(
  ({name,version,shortName})=>{
   const cfg=window.verify504.configs().find(c=>c.id==='c0');
   const sideTitle=document.querySelector('.config-item[data-id="c0"] strong')?.textContent;
   const root=document.querySelector('#continuous-workbench [data-continuous-config="c0"]');
   const badge=[...root.querySelectorAll('.ov-config-badge label')].find(n=>n.offsetWidth)?.textContent;
   const ver=[...root.querySelectorAll('.ov-version input')].find(n=>n.offsetWidth)?.value;
   return cfg?.name===name&&cfg?.version===version&&cfg?.shortName===shortName&&sideTitle===`${name} · ${version}`&&badge===name&&ver===version;
  },
  {name:'主推A',version:'旗舰版',shortName:newShortC0}
 );
 assert.equal(await page.evaluate(()=>window.verify504.historyLen()),histBefore+1,'单次黑色栏编辑只能写入 1 条撤销记录');
 const c0Modes=await checkAllPreviewModes('主推A · 旗舰版',newShortC0);
 const c0AfterEdit=(await page.evaluate(()=>window.verify504.configs())).find(c=>c.id==='c0');
 assert.equal(c0AfterEdit.shortNameAuto,true,'自动简称仅改编号和版本应保持 shortNameAuto=true');
 await page.screenshot({path:path.join(outputDir,'ui-01-c0-synced.png')});

 // 3. 一次 Ctrl+Z 撤销全部回退（黑色栏、黄色区、左侧列表、右侧画布预览）
 await page.locator('.ov-sheet-scroll').focus();
 await page.keyboard.press('Control+z');
 await page.waitForFunction(()=>{
  const cfg=window.verify504.configs().find(c=>c.id==='c0');
  const sideTitle=document.querySelector('.config-item[data-id="c0"] strong')?.textContent;
  const root=document.querySelector('#continuous-workbench [data-continuous-config="c0"]');
  const badge=[...root.querySelectorAll('.ov-config-badge label')].find(n=>n.offsetWidth)?.textContent;
  const ver=[...root.querySelectorAll('.ov-version input')].find(n=>n.offsetWidth)?.value;
  return cfg?.name==='配置1'&&cfg?.version==='豪华版'&&sideTitle==='配置1 · 豪华版'&&badge==='配置1'&&ver==='豪华版';
 });
 await checkAllPreviewModes('配置1 · 豪华版','配置1：14600KF+5060Ti 16G+32G+1T丨豪华版');

 // 4. 重新应用 c0 -> 「主推A · 旗舰版」，并改 c1 -> 「配置8 · 至尊版」，以及验证 c2 自定义画布标题保护 + 黄色区版本同步手工简称
 await shortInput('c0').fill(newShortC0);
 await shortInput('c0').press('Enter');
 await page.waitForFunction(()=>window.verify504.configs().find(c=>c.id==='c0')?.name==='主推A');

 await side('c1').click();
 await page.waitForFunction(()=>window.verify504.active()=== 'c1'&&window.verify504.previewReady());
 const newShortC1='配置8：14600KF+5060Ti 16G+32G+1T丨至尊版';
 await shortInput('c1').fill(newShortC1);
 await shortInput('c1').press('Enter');
 await page.waitForFunction(
  ({name,version})=>{
   const sideTitle=document.querySelector('.config-item[data-id="c1"] strong')?.textContent;
   const root=document.querySelector('#continuous-workbench [data-continuous-config="c1"]');
   const badge=[...root.querySelectorAll('.ov-config-badge label')].find(n=>n.offsetWidth)?.textContent;
   const ver=[...root.querySelectorAll('.ov-version input')].find(n=>n.offsetWidth)?.value;
   return sideTitle===`${name} · ${version}`&&badge===name&&ver===version;
  },
  {name:'配置8',version:'至尊版'}
 );
 const c1Modes=await checkAllPreviewModes('配置8 · 至尊版',newShortC1);

 await side('c2').click();
 await page.waitForFunction(()=>window.verify504.active()==='c2'&&window.verify504.previewReady());
 await shortInput('c2').fill('主推C：手写旗舰主机丨旗舰版');
 await shortInput('c2').press('Enter');
 await page.waitForFunction(()=>window.verify504.configs().find(c=>c.id==='c2')?.name==='主推C');
 // 自定义画布标题「年终特惠」必须原样保护，但蓝色简称行同步更新
 await checkAllPreviewModes('年终特惠','主推C：手写旗舰主机丨旗舰版');

 // 黄色区 VersionCombo 修改手工简称配置版本 -> 精准同步末尾版本段并保留手写正文
 await versionInput('c2').fill('至尊版');
 await versionInput('c2').press('Enter');
 await page.waitForFunction(()=>window.verify504.configs().find(c=>c.id==='c2')?.shortName==='主推C：手写旗舰主机丨至尊版');
 await checkAllPreviewModes('年终特惠','主推C：手写旗舰主机丨至尊版');

 // 5. 保存后重新加载页面，验证 100% 持久还原
 await page.locator('#save').click();
 await page.waitForFunction(()=>!window.workbenchHasPendingChanges?.());
 await page.reload();
 await page.waitForFunction(()=>window.workbenchReady);
 if(!await side('c0').count())await page.locator('[data-product-toggle="p0"] .link-arrow').click();
 await side('c0').click();
 await page.waitForFunction(()=>window.verify504.active()==='c0'&&window.verify504.previewReady());
 const reloaded=await page.evaluate(()=>window.verify504.configs());
 assert.equal(reloaded.find(c=>c.id==='c0').name,'主推A');
 assert.equal(reloaded.find(c=>c.id==='c0').version,'旗舰版');
 assert.equal(reloaded.find(c=>c.id==='c1').name,'配置8');
 assert.equal(reloaded.find(c=>c.id==='c1').version,'至尊版');
 assert.equal(reloaded.find(c=>c.id==='c2').name,'主推C');
 assert.equal(reloaded.find(c=>c.id==='c2').version,'至尊版');
 assert.equal(reloaded.find(c=>c.id==='c2').shortName,'主推C：手写旗舰主机丨至尊版');
 assert.equal(reloaded.find(c=>c.id==='c2').textStyles['header.version'].text,'年终特惠');
 await checkAllPreviewModes('主推A · 旗舰版',newShortC0);

 // 6. 实际调用现有导出入口落盘 PNG + 导出清单.json（含清单图、SKU 补白、SKU 专用）
 const exportSummary=[];
 async function exportCurrentToFolder(configId,expectedSkuMode,subFolder){
  await side(configId).click();
  await page.waitForFunction(id=>window.verify504.active()===id&&window.verify504.previewReady(),configId);
  await page.locator('#image-export-kind').selectOption('both');
  await page.locator('#image-export-sku-mode').selectOption('saved');
  const downloadPromise=page.waitForEvent('download',{timeout:10000}).catch(async err=>{
   const diag=await page.evaluate(()=>({
    toast:document.querySelector('#toast')?.textContent,
    dialogOpen:document.querySelector('#dialog')?.open,
    dialogTitle:document.querySelector('#dialog-title')?.textContent,
    dialogBody:document.querySelector('#dialog-body')?.innerText?.slice(0,300),
    bgTasks:document.querySelector('#workbench-background-tasks')?.innerText?.slice(0,300),
   }));
   throw Error(`${err.message} | diag=${JSON.stringify(diag)}`);
  });
  await page.locator('#download').click();
  const download=await downloadPromise;
  const zipPath=path.join(outputDir,`${subFolder}.zip`);
  await download.saveAs(zipPath);
  const zipBytes=await fs.readFile(zipPath);
  const files=parseStoreZip(zipBytes);
  const dir=path.join(outputDir,subFolder);
  await fs.mkdir(dir,{recursive:true});
  let manifest=null;
  const images=[];
  const pngMeta=[];
  for(const file of files){
   const target=path.join(dir,file.name);
   await fs.mkdir(path.dirname(target),{recursive:true});
   await fs.writeFile(target,file.bytes);
   if(file.name==='导出清单.json'){
    manifest=JSON.parse(file.bytes.toString('utf8'));
   }else if(file.name.toLowerCase().endsWith('.png')){
    const info=inspectPng(file.bytes);
    images.push({relPath:file.name,sha256:info.sha256,bytes:info.bytes,width:info.width,height:info.height});
    pngMeta.push({relPath:file.name,diskPath:target,...info});
   }
  }
  assert.ok(manifest,'导出 ZIP 必须包含导出清单.json');
  assert.equal(manifest.schemaVersion,2,'导出清单应为 schemaVersion 2');
  assert.equal(manifest.entries.length,2,'应同时导出配置图和 SKU 图两张 PNG');
  assert.equal(manifest.entries.find(e=>e.kind==='sku')?.skuMode,expectedSkuMode,`SKU 图模式应为 ${expectedSkuMode}`);
  for(const entry of manifest.entries){
   const hit=pngMeta.find(p=>p.relPath===entry.file);
   assert.ok(hit,`清单文件应已落盘：${entry.file}`);
   assert.equal(hit.sha256,entry.sha256,`落盘 PNG SHA-256 必须与清单一致：${entry.file}`);
  }
  // 使用真实 matchExternalExportFolder 验证带导出清单.json 的清单匹配通过且不触发线上换图
  const liveConfigs=await page.evaluate(()=>window.verify504.configs());
  const productRecord={
   shopId:'intel',
   workbenchProductId:'p0',
   spu:'3799000000000000504',
   name:'隔离主卡504链接',
   configs:liveConfigs,
   record:{simulated:false,productId:'3799000000000000504',skippedConfigIds:['up1']},
  };
  const matched=matchExternalExportFolder({
   shopId:'intel',
   products:[productRecord],
   fullConfigs:liveConfigs,
   folderName:subFolder,
   manifests:[{relPath:'导出清单.json',data:manifest}],
   images,
  });
  assert.equal(matched.ok,true,`matchExternalExportFolder 必须通过：${JSON.stringify(matched)}`);
  assert.equal(matched.usedV2Manifest,true,'必须命中 schemaVersion 2 导出清单');
  assert.equal(matched.usedFallbackScan,false,'不得降级目录扫描');
  assert.equal(matched.hasAmbiguity,false,`不得存在歧义或阻断：${JSON.stringify(matched.warnings)}`);
  assert.equal(matched.blockedItems.length,0,`matchExternalExportFolder 不得有阻断项：${JSON.stringify(matched.blockedItems)}`);
  assert.equal(matched.diagnostics.matchedImages,2,`应精确匹配 2 张导出图：${subFolder}`);
  assert.equal(matched.totals.detailImages,1,'应精确匹配 1 张配置图');
  assert.equal(matched.totals.skuImages,1,'应精确匹配 1 张 SKU 图');
  const bucket=matched.matchedByProduct.get('p0');
  assert.equal(bucket?.detailByConfigId?.has(configId),true,`配置图应精确归属 ${configId}`);
  assert.equal(bucket?.skuByConfigId?.has(configId),true,`SKU 图应精确归属 ${configId}`);
  // 主卡 507 实图复验：同一批真实落盘 PNG 若缺失导出清单.json，因链接含「主推A」等自定义编号必须整链停止匹配
  const withoutManifest=matchExternalExportFolder({
   shopId:'intel',
   products:[productRecord],
   fullConfigs:liveConfigs,
   folderName:'隔离主卡504链接_配置图和SKU图',
   manifests:[],
   images,
  });
  assert.equal(withoutManifest.ok,true);
  assert.equal(withoutManifest.totals.links,0,'含自定义编号链接缺失导出清单时必须整链阻断（0 匹配）');
  assert.ok(withoutManifest.blockedItems.some(b=>b.code==='custom_name_requires_manifest'&&b.workbenchProductId==='p0'),'必须返回 custom_name_requires_manifest 阻断项');
  exportSummary.push({configId,skuMode:expectedSkuMode,dir,manifestPath:path.join(dir,'导出清单.json'),pngs:pngMeta,matchedImages:matched.diagnostics.matchedImages,usedV2Manifest:matched.usedV2Manifest,blockedWithoutManifest:true});
 }

 await exportCurrentToFolder('c0','padded','export-c0-padded');
 await exportCurrentToFolder('c1','dedicated','export-c1-dedicated');

 // 7. 「更多链接操作 → 恢复自动编号」位置、搜索/勾选隔离、预览、跳过升级页、应用与撤销
 const menuButtons=await page.locator('.ov-link-more > .action-menu-body > button').evaluateAll(nodes=>nodes.map(n=>({id:n.id,text:n.textContent.trim()})));
 const renumberIdx=menuButtons.findIndex(b=>b.id==='renumber');
 assert.ok(renumberIdx>=0,'应存在原「一键重新编号」按钮');
 assert.equal(menuButtons[renumberIdx+1]?.id,'renumber-restore','「恢复自动编号」必须紧接「一键重新编号」正下方');
 assert.equal(menuButtons[renumberIdx+1]?.text,'恢复自动编号');

 // 即使搜索框筛选且仅勾选 1 套，恢复自动编号仍按整条链接顺序执行
 await page.locator('#search').fill('主推A');
 const more=page.locator('.page-heading .heading-actions > details.ov-link-more');
 await more.locator('summary').click();
 await more.locator('#renumber-restore').click();
 assert.equal(await more.evaluate(n=>n.open),false,'点击菜单项后下拉菜单应自动收起');
 await page.locator('#renumber-restore-apply').waitFor();
 const previewText=await page.locator('#dialog-body').innerText();
 assert.match(previewText,/跳过 1 套升级展示页/);
 assert.match(previewText,/主推A[\s\S]*→ 配置1/);
 assert.match(previewText,/颜值升级包[\s\S]*→ 颜值升级包（跳过升级页）/);
 assert.match(previewText,/配置8[\s\S]*→ 配置2/);
 assert.match(previewText,/主推C[\s\S]*→ 配置3/);
 await page.screenshot({path:path.join(outputDir,'ui-02-restore-preview.png')});

 await page.locator('#renumber-restore-apply').click();
 await page.waitForFunction(()=>!document.querySelector('#dialog')?.open);
 await page.locator('#search').fill('');

 const restored=await page.evaluate(()=>window.verify504.configs());
 assert.equal(restored.find(c=>c.id==='c0').name,'配置1');
 assert.equal(restored.find(c=>c.id==='c0').shortName,'配置1：14600KF+5060Ti 16G+32G+1T丨旗舰版');
 assert.equal(restored.find(c=>c.id==='c0').shortNameAuto,true);
 assert.equal(restored.find(c=>c.id==='up1').name,'颜值升级包');
 assert.equal(restored.find(c=>c.id==='c1').name,'配置2');
 assert.equal(restored.find(c=>c.id==='c1').shortName,'配置2：14600KF+5060Ti 16G+32G+1T丨至尊版');
 assert.equal(restored.find(c=>c.id==='c2').name,'配置3');
 assert.equal(restored.find(c=>c.id==='c2').shortName,'配置3：手写旗舰主机丨至尊版');
 assert.equal(restored.find(c=>c.id==='c2').textStyles['header.version'].text,'年终特惠');
 // 验证全部 SKU / SPU / workspaceOrder 绑定纹丝未动
 for(const c of restored){
  assert.deepEqual({skuId:c.skuId,spu:c.spu,workspaceOrder:c.workspaceOrder},originalBindings[c.id],`配置 ${c.id} 的 SKU/SPU/顺序不得变化`);
 }
 await page.screenshot({path:path.join(outputDir,'ui-03-after-restore.png')});

 // 一次撤销回退整链恢复自动编号
 await page.locator('#ov-tabs-tools .ov-history button').nth(0).click();
 await page.waitForFunction(()=>window.verify504.configs().find(c=>c.id==='c0')?.name==='主推A');
 const undone=await page.evaluate(()=>window.verify504.configs());
 assert.equal(undone.find(c=>c.id==='c1').name,'配置8');
 assert.equal(undone.find(c=>c.id==='c2').name,'主推C');

 // 再次重做并确认恢复自动编号幂等（按钮禁用）
 await page.locator('#ov-tabs-tools .ov-history button').nth(1).click();
 await page.waitForFunction(()=>window.verify504.configs().find(c=>c.id==='c0')?.name==='配置1');
 await more.locator('summary').click();
 await more.locator('#renumber-restore').click();
 await page.locator('#renumber-restore-apply').waitFor();
 assert.equal(await page.locator('#renumber-restore-apply').isDisabled(),true,'全部连续编号后确认按钮应禁用');
 await page.locator('#dialog .close').click();

 // 校验原「一键重新编号」按钮仍正常工作
 await more.locator('summary').click();
 await more.locator('#renumber').click();
 await page.locator('#renumber-apply').waitFor();
 await page.locator('#dialog .close').click();

 assert.deepEqual(errors,[],'验收全程不得产生页面脚本错误');
 const report={status:'passed',outputDir,c0Modes,c1Modes,exports:exportSummary,errors};
 await fs.writeFile(path.join(outputDir,'report.json'),JSON.stringify(report,null,2),'utf8');
 console.log(JSON.stringify(report,null,2));
}finally{
 await browser.close();
 await server.close();
}
