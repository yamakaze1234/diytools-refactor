// 使用真实画布、内置字体、PNG编码与应用的比对函数，隔离所有远端入口。
import {chromium} from 'playwright';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 const page=await browser.newPage();
 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='http://localhost')return route.abort();
  if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<main></main>'});
  if(!/^\/[\w./-]+$/.test(pathname))return route.abort();
  return route.fulfill({path:process.cwd()+'/public/workbench'+pathname});
 });
 await page.goto('http://localhost/');
 const src=(await readFile('public/workbench/app.js','utf8')).replaceAll('\r\n','\n');
 const part=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
 const result=await page.evaluate(async ([code,codeTimeout])=>{
  const {blankConfig,posterModules,posterParts,clone}=await import('/core.js');
  const {renderPoster:drawPoster,defaultPosterWidth}=await import('/poster.js');
  const {skuImageConfig}=await import('/sku-image-mode.js');
  const {createPosterRenderGate}=await import('/poster-render-gate.js');
  const {boundedStockStep}=await import('/inventory-recovery.js');
  const imageRenderGate=createPosterRenderGate({quietMs:160});
  const rows=Array.from({length:20},(_,i)=>{
   const c=blankConfig(null,{id:'p',name:'隔离搭配',shopId:'intel',configs:[]});
   Object.assign(c,{id:'c'+i,productId:'p',name:'配置'+i,shopId:'intel',skuId:String(i+1),caseImage:'',addedImages:[]});
   c.parts=['CPU','主板','内存','硬盘','显卡','电源','机箱','散热'].map(slot=>({slot,name:slot+' 测试配件',qty:1}));
   c.actualParts=clone(c.parts);return c;
  });
  const env={imageRenderGate,drawPoster,defaultPosterWidth,clone,posterModules,posterParts,skuImageConfig,
   activeShopId:'intel',ordinaryAvailable:()=>rows,isProductDraft:()=>false,loadNasScope:async()=>{},currentAddonDrafts:()=>null,
   nasWorkspace:{configurationVersion:()=>'3'},nasStageFailures:new Map(),partExportConfig:x=>x,outputHardware:x=>x,hasBatchDetail:()=>true};
  const render=Function(...Object.keys(env),code)(...Object.values(env));
  const draw=(count,signal)=>render({shopId:'intel',workbenchProductId:'p',signal,
   targets:rows.slice(0,count).map(c=>({configId:c.id,wantDetail:true,wantSku:true})),
   changes:rows.map(c=>{const before=clone(c);before.parts[0].name='改前配件';return {before,after:c,version:'3'};})});
  let encodes=0,hold=false,release,started;
  const native=HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob=function(cb,...args){
   encodes++;
   if(hold){hold=false;return native.call(this,b=>{release=()=>cb(b);started();},...args);}
   return native.call(this,cb,...args);
  };
  const start=performance.now(),assets=await draw(20),ms=Math.round(performance.now()-start);
  const report={ms,encodes,assets:assets.size,changed:[...assets.values()].filter(a=>a.sha256!==a.previousHash).length};
  for(const mode of ['stop','timeout']){
   const ctrl=new AbortController(),began=new Promise(r=>started=r);
   let work;hold=true;
   const pending=boundedStockStep(signal=>{work=draw(2,signal);return work;},ctrl.signal,mode==='timeout'?Number(codeTimeout):45000).catch(e=>e.message);
   await began;if(mode==='stop')ctrl.abort();
   const message=await pending;
   const next=await draw(1),before=encodes;
   release();await work.catch(()=>{});
   report[mode]={message,next:next.size,late:encodes-before};
  }
  imageRenderGate.dispose();return report;
 },[part('const toBlob=','\n')+'\nreturn ({'+part('renderReplaceAssets:async','   exportManualReplaceImages:async')+'}).renderReplaceAssets',process.env.STOCK_TEST_TIMEOUT_MS||500]);
 console.log(result);
 assert.equal(result.encodes,80);assert.equal(result.assets,40);
 for(const key of ['stop','timeout']){assert.equal(result[key].next,2);assert.equal(result[key].late,0);}
}finally{await browser.close();}
