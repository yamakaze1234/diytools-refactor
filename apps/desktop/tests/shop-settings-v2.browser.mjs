/** 店铺设置 V2 与全店按链接分批导出无头 Edge 端到端验收：真实前端资源 + 真实 Canvas 渲染 + 隔离本地 PNG 落盘 + 阻塞1/2/3全回归 + 真实换图草稿回读。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {blankConfig} from '../public/workbench/core.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');

const workbenchRoot=fileURLToPath(new URL('../public/workbench/',import.meta.url));
const screenshotDir=process.env.WORKBENCH_SCREENSHOTS
 ||path.join(os.tmpdir(),'workbench-499-e2e-screenshots');

const MIME_TYPES={
 '.html':'text/html; charset=utf-8',
 '.js':'text/javascript; charset=utf-8',
 '.mjs':'text/javascript; charset=utf-8',
 '.css':'text/css; charset=utf-8',
 '.json':'application/json; charset=utf-8',
 '.png':'image/png',
 '.svg':'image/svg+xml',
 '.ttf':'font/ttf',
 '.otf':'font/otf',
 '.woff2':'font/woff2'
};

const CUSTOM_LEGACY_SERVICE='该配置单独保存的服务承诺';
const SHOP_DEFAULT_SERVICE='店铺默认服务承诺';

/** 构造合成 31 链接英特尔数据（含旧配置单独保存服务承诺样本）+ 技嘉/乔思伯隔离配置（全部合成数据，绝不含真实生产 SPU）。 */
function buildSyntheticWorkspaceState(){
 const configs=[];
 const makeParts=i=>[
  {lineId:`cpu-${i}`,slot:'CPU',name:`合成处理器 Core-${100+i}`,qty:1,goodsId:`9901${String(i).padStart(3,'0')}`,upgrade:`【+99元升级合成散热版${i+1}】`},
  {lineId:`mb-${i}`,slot:'主板',name:`合成主板 B860M-${i+1}`,qty:1,goodsId:`9902${String(i).padStart(3,'0')}`,upgrade:''},
  {lineId:`ram-${i}`,slot:'内存',name:'合成内存 DDR5 32GB (16G×2)',qty:1,goodsId:'9903001',upgrade:''},
  {lineId:`ssd-${i}`,slot:'硬盘',name:'合成固态 NVMe 1TB',qty:1,goodsId:'9904001',upgrade:''},
  {lineId:`gpu-${i}`,slot:'显卡',name:`合成显卡 RTX-S${(i%4)+1}`,qty:1,goodsId:'9905001',upgrade:''},
  {lineId:`psu-${i}`,slot:'电源',name:'合成电源 750W 金牌全模组',qty:1,goodsId:'9906001',upgrade:''},
  {lineId:`case-${i}`,slot:'机箱',name:`合成海景房机箱 M${i+1}`,qty:1,goodsId:'9907001',upgrade:''}
 ];

 // 英特尔：31 个唯一 SPU 链接（精准验证固定每批 30 链接 -> 30 + 1 两批边界），每链接 1 套共 31 套
 for(let i=0;i<31;i++){
  const spu=`98000000000000${String(i+1).padStart(3,'0')}`;
  const product={id:`syn-intel-link-${i+1}`,name:`合成整机链接-${String(i+1).padStart(2,'0')}`,shopId:'intel',spu,configs:[]};
  const cfg=blankConfig(null,product,`配置${i+1}`);
  // 第二条明确选择浅色，第一条只含自动填入的浅色，应跟随店铺深色默认。
  if(i===1)cfg.productTheme='light';
  if(i===0){
   // 第 1 套模拟旧配置单独保存的服务承诺，用于验证全店导出清单图与 SKU 图均严格保留
   cfg.modules=(cfg.modules||[]).map(m=>m.type==='service'?{...m,text:CUSTOM_LEGACY_SERVICE}:m);
  }
  const parts=makeParts(i);
  configs.push({
   ...cfg,
   id:`syn-intel-cfg-${i+1}`,
   skuId:`981000000000${String(i+1).padStart(4,'0')}`,
   version:i%2===0?'标准版':'旗舰版',
   shortName:`Core-${100+i}+RTX-S${(i%4)+1}+32G+1T`,
   price:5999+i*100,
   parts,
   actualParts:structuredClone(parts),
   addons:[{text:'合成加购定制线套装 +129',note:'全模组理线'}]
  });
 }

 // 技嘉 & 乔思伯各 1 套，用于跨店隔离断言
 for(const [shopId,label] of [['gigabyte','技嘉合成链接'],['jonsbo','乔思伯合成链接']]){
  const spu=shopId==='gigabyte'?'98000000000009001':'98000000000009002';
  const product={id:`syn-${shopId}-link-1`,name:label,shopId,spu,configs:[]};
  const cfg=blankConfig(null,product,'配置1');
  const parts=makeParts(99);
  configs.push({
   ...cfg,
   id:`syn-${shopId}-cfg-1`,
   skuId:spu+'01',
   version:'标准版',
   shortName:'Core-199+RTX-S4+32G+1T',
   price:6899,
   parts,
   actualParts:structuredClone(parts)
  });
 }

 return normalizeWorkspaceState({
  revision:1,
  updatedAt:new Date().toISOString(),
  configs,
  templates:[],
  sourceCatalog:[],
  costSource:[],
  caseGallery:[],
  shopSettings:{
   intel:{coupon:400,erpShopId:'76',erpShopName:'DY-英特尔合成ERP名',serviceText:SHOP_DEFAULT_SERVICE},
   gigabyte:{coupon:200,erpShopId:'32',erpShopName:'DY-技嘉合成ERP名'},
   jonsbo:{coupon:0,erpShopId:'33',erpShopName:'DY-乔思伯合成ERP名'}
  },
  logs:[]
 },[]);
}

/** 启动本地静态服务器托管真实 workbench 资源。 */
function startStaticServer(){
 const server=http.createServer(async(req,res)=>{
  try{
   const urlPath=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname);
   const rel=urlPath.startsWith('/workbench/')?urlPath.slice('/workbench/'.length):urlPath.replace(/^\/+/,'');
   const fullPath=path.resolve(workbenchRoot,rel||'index.html');
   if(!fullPath.startsWith(path.resolve(workbenchRoot))){res.writeHead(403);res.end();return;}
   const data=await fs.readFile(fullPath);
   const ext=path.extname(fullPath).toLowerCase();
   res.writeHead(200,{'content-type':MIME_TYPES[ext]||'application/octet-stream'});
   res.end(data);
  }catch{
   res.writeHead(404);res.end('not found');
  }
 });
 return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve({
  server,
  origin:`http://127.0.0.1:${server.address().port}`
 })));
}

const PNG_MAGIC=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
const sha256Buf=buf=>crypto.createHash('sha256').update(buf).digest('hex');

async function fileExists(p){
 try{await fs.access(p);return true;}catch{return false;}
}

async function main(){
 await fs.mkdir(screenshotDir,{recursive:true});
 const tempExportRoot=await fs.mkdtemp(path.join(os.tmpdir(),'workbench-499-export-'));
 const firstExportDir=path.join(tempExportRoot,'首次所选');
 const wrongRetryDir=path.join(tempExportRoot,'重试所选');
 await fs.mkdir(firstExportDir,{recursive:true});
 await fs.mkdir(wrongRetryDir,{recursive:true});

 // 预先在首次导出目录放入同名旧 PNG，模拟真实目录重名以检验原生 `_2` 避让后缀回执登记
 const collisionOldRel='第1批/合成整机链接-01_98000000000000001_配置图/1_配置1.png';
 const collisionOldAbs=path.join(firstExportDir,...collisionOldRel.split('/'));
 await fs.mkdir(path.dirname(collisionOldAbs),{recursive:true});
 const oldCollisionBytes=Buffer.concat([PNG_MAGIC,Buffer.from('preexisting-old-poster-bytes')]);
 await fs.writeFile(collisionOldAbs,oldCollisionBytes);
 const oldCollisionSha=sha256Buf(oldCollisionBytes);

 const {server,origin}=await startStaticServer();
 let state=buildSyntheticWorkspaceState();
 const errors=[];
 const erpSessionState={connected:false,user:''};
 const exportedDiskFiles=new Map();

 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:920},bypassCSP:true});
  const page=await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror',e=>errors.push('pageerror: '+e.message));
  page.on('console',msg=>{
   if(msg.type()==='error'&&!msg.text().includes('Permissions policy violation: unload')){
    errors.push('console.error: '+msg.text());
   }
  });

  // 严格复刻原生 export_session.rs 行为：累积 saved 列表、direct:true 避让重名追加 _2、支持可控清单失败注入与多目录选择序列
  const activeSessions=new Map();
  let sessionSeq=0;
  let beginCalls=0;
  let failBatch2ManifestOnce=true;
  let customDirQueue=[firstExportDir];

  await page.exposeFunction('__e2eExportSession',async payload=>{
   if(payload.phase==='begin'){
    beginCalls++;
    const token=`tok-${++sessionSeq}`;
    const chosen=customDirQueue.length>1?customDirQueue.shift():customDirQueue[0];
    await fs.mkdir(chosen,{recursive:true});
    activeSessions.set(token,{dir:chosen,files:[],direct:payload.direct===true});
    return {ok:true,token,directory:chosen,files:[]};
   }
   const sess=activeSessions.get(payload.token);
   if(!sess)return {ok:false,error:'导出会话已结束，请重新导出'};
   if(payload.phase==='append'){
    for(const file of payload.files||[]){
     if(file.name==='第2批/导出清单.json'&&failBatch2ManifestOnce){
      failBatch2ManifestOnce=false;
      return {ok:false,directory:sess.dir,files:[...sess.files],error:'隔离测试注入：第2批导出清单写入失败'};
     }
     let actualRel=file.name;
     let target=path.join(sess.dir,...actualRel.split('/'));
     await fs.mkdir(path.dirname(target),{recursive:true});
     if(sess.direct&&await fileExists(target)){
      const slash=actualRel.lastIndexOf('/');
      const dirPart=slash>=0?actualRel.slice(0,slash):'';
      const leaf=slash>=0?actualRel.slice(slash+1):actualRel;
      const dot=leaf.lastIndexOf('.');
      const stem=dot>=0?leaf.slice(0,dot):leaf;
      const ext=dot>=0?leaf.slice(dot):'';
      for(let ord=2;ord<=100;ord++){
       const candidate=dirPart?`${dirPart}/${stem}_${ord}${ext}`:`${stem}_${ord}${ext}`;
       const candAbs=path.join(sess.dir,...candidate.split('/'));
       if(!await fileExists(candAbs)){
        actualRel=candidate;
        target=candAbs;
        break;
       }
      }
     }
     const buf=Buffer.from(file.base64,'base64');
     await fs.writeFile(target,buf);
     sess.files.push(actualRel);
     exportedDiskFiles.set(`${sess.dir}::${actualRel}`,target);
    }
    return {ok:true,directory:sess.dir,files:[...sess.files]};
   }
   if(payload.phase==='finish'){
    activeSessions.delete(payload.token);
    return {ok:true,directory:sess.dir,files:[...sess.files]};
   }
   return {ok:false,error:'未知阶段'};
  });

  // 暴露给浏览器测试驱逐当前活跃原生令牌的能力（模拟 export_session.rs:24,41 令牌失效）
  await page.exposeFunction('__e2eExpireAllSessions',()=>{
   const count=activeSessions.size;
   activeSessions.clear();
   return count;
  });
  await page.exposeFunction('__e2eSetDirQueue',dirs=>{
   customDirQueue=[...dirs];
   return customDirQueue.length;
  });
  await page.exposeFunction('__e2eGetBeginCalls',()=>beginCalls);
  await page.addInitScript(()=>{
   window.pywebview={
    api:{
     export_image_folder_session:payload=>window.__e2eExportSession(payload)
    }
   };
  });

  const rawHtml=await fs.readFile(path.join(workbenchRoot,'index.html'),'utf8');
  const fixtureHtml=rawHtml.replace(
   '<script type="module" src="./bootstrap.js"></script>',
   `<script type="module">await import('./app.js');document.body.classList.remove('login-required');</script>`
  );
  await page.route('**/workbench/e2e-499',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:fixtureHtml}));

  // 仅在隔离测试中注入观测钩子：记录每次真实渲染计数与服务承诺文案，并支持对单套触发一次可控失败（不改产品源码）
  // 使用当前工作台的实际单图导出流程，仅把最终下载替换为读取画布像素。
  const rawApp=await fs.readFile(path.join(workbenchRoot,'app.js'),'utf8');
  const observedApp=rawApp.replace('toast(await exportSingleImage(await toBlob(r.canvas),entry.name,{download:downloadBlob,draft}))',
   'window.__singlePixel=Array.from(r.canvas.getContext("2d").getImageData(Math.floor(r.canvas.width/2),24,1,1).data)')+
   `
   window.__checkTheme=async config=>{
    document.querySelector('#image-export-kind').value='long';
    window.__singlePixel=null;
    await exportConfiguredImages([config],false);
    const template=withShopPosterTemplate({...config,isTemplate:true,productCategory:'主机模板'});
    const {canvas}=await renderPreviewPoster(template,{exportWidth:defaultPosterWidth(template),displayWidth:720,devicePixelRatio:1});
    const preview=Array.from(canvas.getContext('2d').getImageData(Math.floor(canvas.width/2),24,1,1).data);
    return {single:window.__singlePixel,preview};
   };`;
  await page.route('**/workbench/app.js',r=>r.fulfill({contentType:'text/javascript; charset=utf-8',body:observedApp}));
  const rawBatchJs=await fs.readFile(path.join(workbenchRoot,'shop-batch-export.js'),'utf8');
  const instrumentedBatchJs=rawBatchJs
   .replace(
    'const detailRes=await renderImage(detailCfg,detailWidth);',
    `if(window.__e2eFailOnceConfigId&&item.configId===window.__e2eFailOnceConfigId){window.__e2eFailOnceConfigId=null;throw Error('隔离测试注入：单套出图临时失败');}
      window.__e2eRenderCounts=window.__e2eRenderCounts||{};
      window.__e2eRenderCounts[item.configId]=(window.__e2eRenderCounts[item.configId]||0)+1;
      window.__e2eRenderedService=window.__e2eRenderedService||{};
      window.__e2eRenderedService[item.configId]=window.__e2eRenderedService[item.configId]||[];
      window.__e2eRenderedService[item.configId].push({layout:detailCfg.layout,service:detailCfg.modules?.find(m=>m.type==='service')?.text??''});
      const detailRes=await renderImage(detailCfg,detailWidth);`
   )
   .replace(
    'const skuRes=await renderImage(skuCfg,skuWidth);',
    `window.__e2eRenderedService[item.configId].push({layout:skuCfg.layout,service:skuCfg.modules?.find(m=>m.type==='service')?.text??''});
      const skuRes=await renderImage(skuCfg,skuWidth);`
   );
  await page.route('**/workbench/shop-batch-export.js',r=>r.fulfill({contentType:'text/javascript; charset=utf-8',body:instrumentedBatchJs}));

  await page.route('**/catalog.json',r=>r.fulfill({json:[]}));
  await page.route('**/api/**',async route=>{
   const req=route.request();
   const p=new URL(req.url()).pathname;
   const body=req.method()==='POST'?req.postDataJSON():null;
   let out={};
   if(p==='/api/workspace/index'){
    const {configs,...metadata}=state;
    out={revision:state.revision,updatedAt:state.updatedAt,metadata,summaries:configs.map(summaryOf)};
   }else if(p==='/api/configs/load'){
    out={revision:state.revision,configs:state.configs.filter(c=>body.ids.includes(c.id))};
   }else if(p==='/api/state'&&req.method()==='GET'){
    out=state;
   }else if(p==='/api/state'&&req.method()==='POST'){
    state={
     ...state,
     ...Object.fromEntries(['caseGallery','configs','templates','sourceCatalog','costSource','shopSettings'].map(k=>[k,structuredClone(body[k])])),
     revision:state.revision+1,
     updatedAt:new Date().toISOString()
    };
    out={...state,state:structuredClone(state)};
   }else if(p==='/api/session'){
    out={defaultOperator:'隔离E2E验收员'};
   }else if(p==='/api/native-cloud/status'){
    out={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
   }else if(p==='/api/derived/status'){
    out={images:[],running:false};
   }else if(p==='/api/erp/matching'){
    if(body?.action==='status')out={ok:true,result:{...erpSessionState}};
    else out={ok:true,result:{rows:[]}};
   }else{
    out={ok:true};
   }
   await route.fulfill({json:out});
  });

  await page.goto(`${origin}/workbench/e2e-499`);
  await page.waitForFunction(()=>window.workbenchReady===true);

  // 1. 核验左侧「店铺设置」入口按钮
  const entryMetrics=await page.locator('#shop-settings').evaluate(el=>{
   const rect=el.getBoundingClientRect();
   const cs=getComputedStyle(el);
   return {
    width:Math.round(rect.width),
    height:Math.round(rect.height),
    borderRadius:cs.borderRadius,
    hasSvg:Boolean(el.querySelector('svg')),
    text:el.textContent.trim()
   };
  });
  assert.ok(entryMetrics.hasSvg,'入口按钮必须含齿轮 SVG 图标');
  assert.ok(entryMetrics.height>=26&&entryMetrics.height<=32,`入口按钮高度异常：${entryMetrics.height}`);
  assert.equal(entryMetrics.borderRadius,'5px');
  assert.equal(entryMetrics.text,'店铺设置');
  await page.screenshot({path:path.join(screenshotDir,'01-sidebar-entry.png')});

  await page.locator('#shop-settings').click();
  await page.locator('#shop-settings-panel').waitFor({state:'visible'});
  assert.equal(await page.locator('#shop-settings').getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('.shop-settings-tabs [role="tab"]').count(),4);

  const numberCheck=await page.evaluate(()=>{
   const inputs=[...document.querySelectorAll('#dialog.shop-settings-v2-dialog input[type="number"]')];
   return {
    count:inputs.length,
    allTextfield:inputs.every(el=>getComputedStyle(el).appearance==='textfield'||getComputedStyle(el).MozAppearance==='textfield')
   };
  });
  assert.ok(numberCheck.count>=4);
  assert.equal(numberCheck.allTextfield,true);

  // 2. Tab 1 ERP 提示条右侧「登录 ERP」复用现有登录表单
  await page.locator('#shop-extra-banner-login').waitFor({state:'visible'});
  assert.equal(await page.locator('#shop-extra-session').getAttribute('data-connected'),'false');
  await page.locator('#shop-extra-banner-login').click();
  await page.locator('#shop-extra-add').waitFor({state:'visible'});
  await page.locator('#shop-extra-login').waitFor({state:'visible'});
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'shop-extra-user');
  assert.equal(await page.locator('#shop-extra-session').getAttribute('data-connected'),'false');
  await page.screenshot({path:path.join(screenshotDir,'02-tab1-erp-login-entry.png')});

  // 3. Tab 4 真实 Canvas 三版式渲染与改前/改后深色像素对照 + 红框放弃
  await page.locator('#shop-go-poster-name').click();
  await page.locator('#shop-preview-canvas-after').waitFor({state:'visible'});
  await page.waitForFunction(()=>{
   const c=document.querySelector('#shop-preview-canvas-after');
   return c&&c.width>0&&c.height>0;
  });
  await page.screenshot({path:path.join(screenshotDir,'03-tab4-poster-3formats.png')});

  await page.locator('[data-preview-format="padded"]').click();
  await page.waitForFunction(()=>{
   const c=document.querySelector('#shop-preview-canvas-after');
   return c&&c.width>0&&c.width===c.height;
  });
  const paddedUrl=await page.evaluate(()=>document.querySelector('#shop-preview-canvas-after').toDataURL('image/png'));

  await page.locator('[data-preview-format="dedicated"]').click();
  await page.waitForFunction(prev=>{
   const c=document.querySelector('#shop-preview-canvas-after');
   return c&&c.width>0&&c.width===c.height&&c.toDataURL('image/png')!==prev;
  },paddedUrl);

  await page.locator('[data-preview-format="long"]').click();
  // 纯切换不产生修改，两套草稿分别保存，恢复只作用于当前侧。
  const edit=theme=>page.locator('[data-poster-theme="'+theme+'"]').click();
  const defaultTheme=page.locator('#shop-poster-default-theme');
  const bg=page.locator('#shop-pal-bg');
  await edit('dark');
  assert.equal(await defaultTheme.inputValue(),'light');
  assert.equal(await page.locator('#shop-discard-changes').isVisible(),false);
  await bg.fill('#123456');
  await edit('light');
  await bg.fill('#fafaff');
  await edit('dark');
  assert.equal(await bg.inputValue(),'#123456');
  await page.locator('#shop-poster-reset-palette').click();
  assert.equal(await bg.inputValue(),'#102d50');
  await edit('light');
  assert.equal(await bg.inputValue(),'#fafaff');
  await page.locator('[data-shop-tab="base"]').click();
  await page.locator('#shop-service-text').fill('E2E 实时草稿服务承诺 | 顺丰包邮');
  await page.locator('[data-shop-tab="poster"]').click();
  await page.locator('#shop-poster-shop-name').fill('英特尔DIY实测展示馆');
  await page.locator('[data-poster-theme="dark"]').click();
  await bg.fill('#203060');
  await page.locator('#shop-poster-upgrade-size').fill('18');
  await page.locator('[data-preview-compare="compare"]').click();

  await page.locator('#shop-preview-canvas-before').waitFor({state:'visible'});
  await page.waitForFunction(()=>{
   const b=document.querySelector('#shop-preview-canvas-before');
   const a=document.querySelector('#shop-preview-canvas-after');
   return b&&a&&b.width>0&&a.width>0&&b.toDataURL('image/png')!==a.toDataURL('image/png');
  });
  const pixelDiff=await page.evaluate(()=>{
   const sample=id=>{
    const c=document.querySelector(id);
    const ctx=c.getContext('2d');
    const [r,g,b]=ctx.getImageData(Math.floor(c.width/2),24,1,1).data;
    return {w:c.width,h:c.height,r,g,b};
   };
   return {before:sample('#shop-preview-canvas-before'),after:sample('#shop-preview-canvas-after')};
  });
  assert.ok(pixelDiff.before.r===16&&pixelDiff.after.r===32,`改前后均应显示当前编辑的深色模板，实际 before=${JSON.stringify(pixelDiff.before)} after=${JSON.stringify(pixelDiff.after)}`);

  const discardStyle=await page.locator('#shop-discard-changes').evaluate(el=>{
   const cs=getComputedStyle(el);
   return {visible:!el.hidden,color:cs.color,borderColor:cs.borderColor};
  });
  assert.equal(discardStyle.visible,true);
  assert.equal(discardStyle.color,'rgb(179, 38, 30)');
  assert.equal(discardStyle.borderColor,'rgb(220, 38, 38)');
  const mode=page.locator('#shop-brand-mode');
  await mode.selectOption('off');
  await page.screenshot({path:path.join(screenshotDir,'04-tab4-compare-dark-discard.png')});

  await page.locator('#shop-discard-changes').click();
  assert.equal(await page.locator('#shop-discard-changes').isVisible(),false);
  assert.equal(await page.locator('#shop-poster-shop-name').inputValue(),'');

  assert.equal(await bg.inputValue(),'#ffffff');
  await edit('dark');
  assert.equal(await bg.inputValue(),'#102d50');
  await bg.fill('#162840');
  await edit('light');
  await bg.fill('#fafaff');
  await defaultTheme.selectOption('dark');
  assert.equal(await bg.inputValue(),'#fafaff');

  assert.equal(await mode.inputValue(),'default');
  await mode.selectOption('text');
  await page.locator('#shop-poster-brand-text').fill('LIGHT');
  await page.locator('#shop-brand-font').selectOption('抖音美好体');
  await page.locator('#shop-brand-size').fill('34');
  await page.locator('#shop-brand-color').fill('#e80076');
  await edit('dark');
  await mode.selectOption('png');
  const png=await page.evaluate(()=>{
   const canvas=document.createElement('canvas');canvas.width=120;canvas.height=40;
   const ctx=canvas.getContext('2d');ctx.fillStyle='#00f198';ctx.fillRect(0,0,120,40);ctx.clearRect(20,10,80,20);
   return canvas.toDataURL().split(',')[1];
  });
  await page.locator('#shop-brand-file').setInputFiles({name:'mark.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
  await page.waitForSelector('#shop-brand-file[data-ready=true]');
  await edit('light');
  // 4. 跨店隔离核验（未保存 posterTemplate 时全店导出先验证旧配置单独服务承诺保留，再保存并验证持久化）
  await page.locator('#shop-poster-shop-name').fill('英特尔V2持久化店名');
  await page.locator('[data-poster-theme="dark"]').click();
  await page.locator('#shop-poster-upgrade-size').fill('18');
  await page.locator('#shop-save-only').click();
  await page.waitForFunction(()=>document.querySelector('#shop-dirty-badge')?.dataset.dirty==='false');

  await page.locator('#dialog .dialog-title .close').click();
  await page.locator('#dialog').waitFor({state:'hidden'});
  assert.equal(await page.locator('#shop-settings').getAttribute('aria-expanded'),'false');

  await page.locator('#shop-picker').selectOption('gigabyte');
  await page.locator('#shop-settings').click();
  await page.locator('[data-shop-tab="poster"]').click();
  assert.equal(await page.locator('#shop-poster-shop-name').inputValue(),'');
  assert.equal(await mode.inputValue(),'default');
  assert.equal(await page.locator('#shop-poster-brand-text').inputValue(),'AORUS');
  assert.equal(await page.locator('#shop-poster-erp-ref').textContent(),'DY-技嘉合成ERP名');

  // 切回英特尔并打开全店按链接分批导出（31 个唯一 SPU -> 固定 30 + 1 两批）
  await page.locator('#dialog .dialog-title .close').click();
  await page.locator('#shop-picker').selectOption('intel');
  for(const [id,rgba] of [['syn-intel-cfg-1',[22,40,64,255]],['syn-intel-cfg-2',[250,250,255,255]]]){
   const colors=await page.evaluate(config=>window.__checkTheme(config),state.configs.find(c=>c.id===id));
   assert.deepEqual(colors,{single:rgba,preview:rgba});
  }
  await page.locator('#shop-settings').click();
  await page.locator('[data-shop-tab="poster"]').click();
  assert.equal(await defaultTheme.inputValue(),'dark');
  assert.equal(await bg.inputValue(),'#162840');
  await edit('light');
  assert.equal(await bg.inputValue(),'#fafaff');
  assert.equal(await defaultTheme.inputValue(),'dark');
  await page.waitForFunction(()=>document.querySelector('#shop-preview-canvas-after').getContext('2d').getImageData(360,24,1,1).data[0]===250);
  assert.equal(await mode.inputValue(),'text');
  assert.equal(await page.locator('#shop-poster-brand-text').inputValue(),'LIGHT');
  await mode.scrollIntoViewIfNeeded();
  await page.screenshot({path:path.join(screenshotDir,'04b-light-edit-dark-default.png')});
  await edit('dark');
  assert.equal(await mode.inputValue(),'png');
  await page.waitForFunction(()=>document.querySelector('#shop-preview-canvas-after').getContext('2d').getImageData(360,24,1,1).data[0]===22);
  await page.screenshot({path:path.join(screenshotDir,'04c-brand-dark.png')});
  // 按真实渲染结果检查透明孔、等比、位置与关闭，防止仅设置控件回读正确。
  const checks=await page.evaluate(async({config,png})=>{
   const {renderPoster}=await import('/workbench/poster.js');
   const {applyShopPosterTemplateToConfig,defaultShopPosterTemplate}=await import('/workbench/shop-poster-template.js');
   const tpl=defaultShopPosterTemplate('intel');
   const mark={mode:'png',png:'data:image/png;base64,'+png,text:'',size:40,fontFamily:tpl.fontFamily,color:'#000000'};
   tpl.brands={light:mark,dark:{...mark,mode:'off'}};
   const output=[];
   for(const layout of ['long','square']){
    const textTransforms={[layout]:{'header.brand':{x:48,y:23}}};
    for(const previewTheme of ['light','dark']){
     const c=applyShopPosterTemplateToConfig({...config,layout,textTransforms},{posterTemplate:tpl},{previewTheme,skuMode:'dedicated'});
     const r=await renderPoster(c,1000);
     const region=r.textRegions.find(t=>t.key==='header.brand');
     const sample=(x,y)=>Array.from(r.canvas.getContext('2d').getImageData(x*1000/r.base,y*1000/r.base,1,1).data);
     output.push([!!r.textRegions.find(t=>t.key==='header.shop'),region?[region.x,region.top,region.width/region.height,sample(55,28),sample(108,43)]:null]);
    }
   }
   return output;
  },{config:state.configs.find(c=>c.id==='syn-intel-cfg-1'),png});
  for(const i of [0,2]){
   assert.deepEqual(checks[i],[true,[48,23,3,[0,241,152,255],[255,255,255,255]]]);
   assert.deepEqual(checks[i+1],[true,null]);
  }
  for(const format of ['padded','dedicated']){
   const previous=await page.locator('#shop-preview-canvas-after').evaluate(c=>c.toDataURL());
   await page.locator('[data-preview-format="'+format+'"]').click();
   await page.waitForFunction(previous=>{
    const canvas=document.querySelector('#shop-preview-canvas-after');
    if(canvas.width!==canvas.height||canvas.toDataURL()===previous)return false;
    const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
    for(let i=0;i<pixels.length;i+=4)if(pixels[i]===0&&pixels[i+1]===241&&pixels[i+2]===152)return true;
    return false;
   },previous);
   await page.screenshot({path:path.join(screenshotDir,'04-brand-'+format+'.png')});
  }
  await page.locator('[data-preview-format="long"]').click();
  await edit('light');
  await page.locator('#shop-settings-open-batch-export').click();
  await page.locator('#shop-batch-export-dialog').waitFor({state:'visible'});

  const step1Text=await page.locator('#shop-batch-export-dialog').innerText();
  assert.match(step1Text,/31 个/);
  assert.match(step1Text,/2 批/);
  assert.match(step1Text,/满批 30 链接/);
  assert.match(step1Text,/尾批不足30按实际/);
  await page.screenshot({path:path.join(screenshotDir,'05-batch-export-step1-plan.png')});

  // 5. 步骤 2：同时验收阻塞 1（同目录复用）、阻塞 2（清单写失败阻断 + _2 避让重名）、阻塞 3（旧配置单独服务承诺）
  await page.evaluate(()=>{
   window.__e2eFailOnceConfigId='syn-intel-cfg-14';
   window.__e2eRenderCounts={};
   window.__e2eRenderedService={};
  });
  await page.locator('#sbe-start-export').click();
  await page.locator('#sbe-retry-failed').waitFor({state:'visible',timeout:90000});

  const partialText=await page.locator('#shop-batch-export-dialog').innerText();
  assert.match(partialText,/30 \/ 31 套/);
  assert.match(partialText,/部分失败 · 2 项可重试/);
  assert.match(partialText,/清单写入失败/);
  assert.equal(beginCalls,1,'首轮仅调用一次目录选择器');
  // 第 2 批清单失败，断言第 2 批未标完成且不可为第 2 批建草稿
  assert.equal(await page.locator('[data-manifest-error="2"]').isVisible(),true,'第2批清单写入失败须清晰展示');
  await page.screenshot({path:path.join(screenshotDir,'06-batch-export-step2-retry.png')});

  // 校验阻塞 3：第 1 套旧配置单独保存的服务承诺在清单图与 SKU 图均原样保留
  const cfg1Service=await page.evaluate(()=>window.__e2eRenderedService['syn-intel-cfg-1']);
  assert.deepEqual(cfg1Service,[
   {layout:'long',service:CUSTOM_LEGACY_SERVICE},
   {layout:'square',service:CUSTOM_LEGACY_SERVICE}
  ],'全店导出清单图与 SKU 图必须严格保留旧配置单独保存的服务承诺');

  // 点击「仅重试失败项 (2)」：直接复用原目录会话写回 `首次所选`（beginCalls 仍为 1），仅重跑 cfg-14 与补写第 2 批清单
  await page.locator('#sbe-retry-failed').click();
  await page.waitForFunction(()=>document.querySelector('#shop-batch-export-dialog')?.innerText.includes('全部完成'),{timeout:60000});
  assert.equal(beginCalls,1,'失败重试默认直接复用原目录会话，严禁弹出二次选目录');

  const renderCounts=await page.evaluate(()=>window.__e2eRenderCounts);
  for(let i=1;i<=31;i++){
   assert.equal(renderCounts[`syn-intel-cfg-${i}`],1,`配置 syn-intel-cfg-${i} 不应重复成功渲染`);
  }

  // 核对真实落盘文件全部在 `首次所选`，零缺失，且重名避让生成 `1_配置1_2.png` 并正确入清单
  const batch1RetryManifestPath=path.join(firstExportDir,'第1批','导出清单_重试1.json');
  const batch2RetryManifestPath=path.join(firstExportDir,'第2批','导出清单_重试1.json');
  assert.equal(await fileExists(batch1RetryManifestPath),true,'第1批重试清单必须真实落在首次所选目录');
  assert.equal(await fileExists(batch2RetryManifestPath),true,'第2批补写清单必须真实落在首次所选目录');

  const m1=JSON.parse(await fs.readFile(batch1RetryManifestPath,'utf8'));
  assert.equal(m1.schemaVersion,2);
  assert.equal(m1.entries.length,60,'第1批重试清单应含全部60张图');
  for(const entry of m1.entries){
   const abs=path.join(firstExportDir,...entry.file.split('/'));
   assert.equal(await fileExists(abs),true,`清单条目文件必须真实存在于首次所选目录：${entry.file}`);
   const buf=await fs.readFile(abs);
   assert.equal(buf.subarray(0,8).equals(PNG_MAGIC),true);
   // 从实际导出的 PNG 解码抽样，补白图取卡片中线附近的底色。
   if(['syn-intel-cfg-1','syn-intel-cfg-2'].includes(entry.id)){
    const matches=await page.evaluate(async({data,color})=>{
     const image=new Image();
     image.src='data:image/png;base64,'+data;
     await image.decode();
     const canvas=document.createElement('canvas');
     canvas.width=image.width;
     canvas.height=image.height;
     const ctx=canvas.getContext('2d');
     ctx.drawImage(image,0,0);
     const pixels=ctx.getImageData(Math.floor(image.width/2),0,1,image.height).data;
     let count=0;
     for(let i=0;i<pixels.length;i+=4)if(color.every((v,j)=>pixels[i+j]===v))count++;
     const all=ctx.getImageData(0,0,image.width,image.height).data;
     const rgb=color[0]===22?[0,241,152]:[232,0,118];
     for(let i=0;i<all.length;i+=4)if(rgb.every((v,j)=>all[i+j]===v))return count;
     return -1;
    },{data:buf.toString('base64'),color:entry.id.endsWith('-1')?[22,40,64]:[250,250,255]});
    assert.ok(matches>10,entry.file+' 未使用对应模板背景');
   }
   assert.equal(sha256Buf(buf),entry.sha256,`清单 SHA-256 必须与磁盘真实文件一致：${entry.file}`);
  }
  const collisionExpectedNewRel='第1批/合成整机链接-01_98000000000000001_配置图/1_配置1_2.png';
  const cfg1DetailEntry=m1.entries.find(e=>e.id==='syn-intel-cfg-1'&&e.kind==='config');
  assert.equal(cfg1DetailEntry.file,collisionExpectedNewRel,'重名避让时清单必须登记真实落盘的 _2.png');
  assert.notEqual(cfg1DetailEntry.sha256,oldCollisionSha,'清单哈希绝不可指向未覆盖的旧文件');

  // 6. 步骤 3：分别生成第 2 批与第 1 批换图草稿 -> 从 IndexedDB 回读验证 folderPath 与全部磁盘文件存在性
  await page.locator('#sbe-go-handoff').click();
  await page.locator('[data-sbe-filter="2"]').click();
  await page.locator('#sbe-select-visible-ready').click();
  await page.locator('#sbe-create-drafts').click();
  await page.waitForFunction(()=>document.querySelector('#shop-batch-export-dialog')?.innerText.includes('待审核草稿（不自动发布）'));
  await page.screenshot({path:path.join(screenshotDir,'07-batch-export-step3-handoff.png')});

  const persistedDraft=await page.evaluate(async()=>{
   const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const store=createReplaceStore('intel');
   const jobs=await store.listJobs('intel');
   return {
    count:jobs.length,
    mode:jobs[0]?.mode,
    shopId:jobs[0]?.shopId,
    folderPath:jobs[0]?.folderPath,
    spuCount:jobs[0]?.batchExportMeta?.spus?.length||0,
    files:(jobs[0]?.batchExportMeta?.manifestEntries||[]).map(e=>e.file)
   };
  });
  assert.equal(persistedDraft.count,1);
  assert.equal(persistedDraft.mode,'manual-draft');
  assert.equal(persistedDraft.shopId,'intel');
  assert.equal(persistedDraft.folderPath,firstExportDir,'换图草稿目录必须严格指向首次所选目录');
  for(const rel of persistedDraft.files){
   assert.equal(await fileExists(path.join(persistedDraft.folderPath,...rel.split('/'))),true,`换图草稿引用文件必须真实存在：${rel}`);
  }

  // 7. 专项验证阻塞 1 默认 reuseSession:true 下真实 UI 原生令牌失效恢复（先选异目录强阻断 -> 再选原目录完成 + 已成功配置零重渲 + 草稿落原目录）
  await page.locator('#sbe-header-close').click();
  const expiredOrigDir=path.join(tempExportRoot,'令牌失效UI原目录');
  const expiredWrongDir=path.join(tempExportRoot,'令牌失效UI异目录');
  await fs.mkdir(expiredOrigDir,{recursive:true});
  await fs.mkdir(expiredWrongDir,{recursive:true});
  const beginBeforeExpired=beginCalls;
  customDirQueue=[expiredOrigDir,expiredWrongDir,expiredOrigDir];

  // 打开真实全店导出弹窗（直接走真实 UI 与默认 reuseSession: true，仅使用 2 套合成配置提速验收）
  await page.evaluate(async()=>{
   const {openShopBatchExportModal}=await import('/workbench/shop-batch-export-ui.js');
   const {renderPoster}=await import('/workbench/poster.js');
   const makeCfg=(idx)=>({
    id:`exp-ui-cfg-${idx}`,
    shopId:'intel',
    productId:`exp-ui-link-${idx}`,
    product:`令牌失效验证链接-${idx}`,
    spu:`9890000000000000${idx}`,
    skuId:`9891000000000000${idx}`,
    name:`配置${idx}`,
    version:'标准版',
    shortName:`合成-${idx}`,
    price:5999,
    parts:[{lineId:'p1',slot:'CPU',name:'合成处理器',qty:1,goodsId:'10001'}],
    actualParts:[{lineId:'p1',slot:'CPU',name:'合成处理器',qty:1,goodsId:'10001'}]
   });
   window.__e2eFailOnceConfigId='exp-ui-cfg-2';
   window.__e2eRenderCounts={};
   window.__e2eRenderedService={};
   openShopBatchExportModal({
    shopId:'intel',
    shopName:'英特尔官方旗舰店',
    shopShortName:'英特尔',
    shopSettings:{coupon:400},
    configs:[makeCfg(1),makeCfg(2)],
    renderImage:(cfg,w)=>renderPoster(cfg,w)
   });
  });

  await page.locator('#shop-batch-export-dialog').waitFor({state:'visible'});
  await page.locator('#sbe-start-export').click();
  await page.locator('#sbe-retry-failed').waitFor({state:'visible',timeout:60000});
  assert.equal(beginCalls,beginBeforeExpired+1,'失效测试首轮应打开一次原目录');
  assert.equal(await page.locator('#sbe-export-dir').innerText(),expiredOrigDir);

  // 模拟原生 export_session.rs 令牌失效（驱逐服务端会话表）
  const evictedCount=await page.evaluate(()=>window.__e2eExpireAllSessions());
  assert.equal(evictedCount,1,'首轮未完成时应持有 1 个活跃原生会话句柄');

  // 第一次点「仅重试失败项」：自动清理失效句柄 -> 呼出目录选择器（beginCalls +1）-> 选中异目录 -> 明确报错阻断、异目录 0 文件、原目录不变
  await page.locator('#sbe-retry-failed').click();
  await page.locator('#sbe-last-error').waitFor({state:'visible',timeout:60000});
  const mismatchAlertText=await page.locator('#sbe-last-error').innerText();
  assert.match(mismatchAlertText,/重试必须选择原导出目录/);
  assert.equal(beginCalls,beginBeforeExpired+2,'失效令牌重试必须呼出目录选择器（计数 +1）');
  assert.equal(await page.locator('#sbe-export-dir').innerText(),expiredOrigDir,'异目录阻断后原目录绝不可被覆盖');
  assert.equal((await fs.readdir(expiredWrongDir)).length,0,'异目录严禁写入任何文件');
  assert.equal(await page.locator('#sbe-retry-failed').isVisible(),true,'阻断后失败项必须仍可重试');

  // 第二次点「仅重试失败项」：呼出目录选择器（beginCalls +1）-> 选回原目录 -> 完成全部任务且 exp-ui-cfg-1 零重渲
  await page.locator('#sbe-retry-failed').click();
  await page.waitForFunction(()=>document.querySelector('#shop-batch-export-dialog')?.innerText.includes('全部完成'),{timeout:60000});
  assert.equal(beginCalls,beginBeforeExpired+3,'再次重试选回原目录应呼出目录选择器（计数 +1）');
  const expUiRenderCounts=await page.evaluate(()=>window.__e2eRenderCounts);
  assert.equal(expUiRenderCounts['exp-ui-cfg-1'],1,'已成功的 exp-ui-cfg-1 绝不可重渲');
  assert.equal((await fs.readdir(expiredWrongDir)).length,0,'异目录全程 0 文件');

  // 校验原目录重试清单与全部图片真实存在，且步骤 3 生成的 IndexedDB 草稿落到原目录
  const expManifestAbs=path.join(expiredOrigDir,'第1批','导出清单_重试1.json');
  assert.equal(await fileExists(expManifestAbs),true,'原目录必须写出重试清单');
  const expManifest=JSON.parse(await fs.readFile(expManifestAbs,'utf8'));
  assert.equal(expManifest.entries.length,4);
  for(const entry of expManifest.entries){
   const abs=path.join(expiredOrigDir,...entry.file.split('/'));
   assert.equal(await fileExists(abs),true,`失效恢复后清单文件必须真实存在：${entry.file}`);
   assert.equal(sha256Buf(await fs.readFile(abs)),entry.sha256);
  }
  await page.locator('#sbe-go-handoff').click();
  await page.locator('#sbe-select-visible-ready').click();
  await page.locator('#sbe-create-drafts').click();
  await page.waitForFunction(()=>document.querySelector('#shop-batch-export-dialog')?.innerText.includes('2 链接'));
  const expDraftCheck=await page.evaluate(async()=>{
   const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const jobs=await createReplaceStore('intel').listJobs('intel');
   return {folderPath:jobs[0]?.folderPath,files:(jobs[0]?.batchExportMeta?.manifestEntries||[]).map(e=>e.file)};
  });
  assert.equal(expDraftCheck.folderPath,expiredOrigDir,'失效恢复后换图草稿目录必须严格指向原目录');
  assert.equal(expDraftCheck.files.length,4);
  for(const rel of expDraftCheck.files){
   assert.equal(await fileExists(path.join(expDraftCheck.folderPath,...rel.split('/'))),true);
  }
  await page.locator('#sbe-header-close').click();
  await page.locator('#dialog .dialog-title .close').click();

  assert.deepEqual(errors,[],'端到端运行期间应无任何 JS pageerror 或 console.error');
  console.log(JSON.stringify({
   status:'passed',
   entryMetrics,
   numberCheck,
   beginCalls,
   batch1ManifestEntries:m1.entries.length,
   collisionResolvedFile:cfg1DetailEntry.file,
   legacyServicePreserved:cfg1Service,
   persistedDraft,
   expiredTokenRecovery:{
    evictedCount,
    mismatchAlertText,
    wrongDirFiles:0,
    recoveredManifestEntries:expManifest.entries.length,
    cfg1RenderCount:expUiRenderCounts['exp-ui-cfg-1'],
    draftFolderPath:expDraftCheck.folderPath
   },
   screenshotDir
  },null,2));
 }finally{
  await browser.close();
  await new Promise(r=>server.close(r));
  await fs.rm(tempExportRoot,{recursive:true,force:true}).catch(()=>{});
 }
}

await main();
