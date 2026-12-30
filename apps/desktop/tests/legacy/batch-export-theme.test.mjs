import {createMemoryGuard} from '../../public/workbench/memory-consistency-dialog.js';
import {usesTemplateService} from '../../public/workbench/service-promises.js';
import {skuImageConfig} from '../../public/workbench/sku-image-mode.js';
import {withUpgradeHardware} from '../../public/workbench/hardware-upgrade.js';
import {applyShopPosterTemplateToConfig} from '../../public/workbench/shop-poster-template.js';
import {buildExportManifest} from '../../public/workbench/image-export-manifest.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {numberedImageEntries,imageArchiveName} from '../../public/workbench/image-export-order.js';
import {exportEntries} from '../../public/workbench/global-batch.js';

const source=readFileSync(new URL('../../public/workbench/app.js',import.meta.url),'utf8');
const body=source.slice(source.indexOf('async function batchExportFull('),source.indexOf('// 使用完整配置和本机成本数据执行利润检查。'));
const configs=()=>['light','dark'].map((theme,i)=>({id:String(i),name:`配置${i+1}`,productId:'link',product:'测试链接',shopId:'intel',spu:'123',theme,layout:'long',skuMode:i?'padded':'dedicated',palette:{bg:i?'#111111':'#ffffff'}}));
const run=context=>vm.runInNewContext('var nasMain=false;\n'+body+'\nbatchExportFull()',{
 // 提供应用模块正常加载时的真实校验与模板承诺判断依赖，保留原始快照和导图断言。
 memoryGuard:createMemoryGuard({editable:()=>false}),usesTemplateService,
 // 最小样本没有升级件和店铺默认样式，仍执行工作台实际使用的两次投影。
 outputHardware:config=>withUpgradeHardware(structuredClone(config),[]),
 withShopPosterTemplate:config=>applyShopPosterTemplateToConfig(config,{}),
 withAddonPackText:config=>config,addonPackDrafts:new Map(),sidebarChosen:context.chosen,...context
});

// 模拟保存等待期间继续编辑或切店，导出必须使用点击时的内容和店铺。
test('保存样式期间的后续输入不进入本次导出',async()=>{
 const rows=configs();let task,addon='点击时的加购';
 const context={skuImageConfig,chosen:()=>rows,clone:structuredClone,imageExportOptions:()=>({kind:'square',skuMode:'dedicated',width:1400}),defaultPosterWidth:()=>1400,numberedImageEntries,imageArchiveName,dirty:false,savePromise:null,conflict:false,state:{revision:1},activeShopId:'intel',currentShop:()=>({name:context.activeShopId}),exportJobs:0,startImageExportTask:options=>{task=options;return {done:Promise.resolve()};},downloadBlob:()=>{},toast:()=>{},scheduleImageSave:()=>{},saveSkuMode:async()=>{rows[0].name='点击之后修改';context.activeShopId='other';}};
 context.addonPackDrafts=new Map([['link',{}]]);
 context.withAddonPackText=(config,live=true)=>({...config,posterAddonPacks:[{text:live?addon:'已保存的加购'}]});
 const save=context.saveSkuMode;
 context.saveSkuMode=async()=>{await save();addon='后来编辑的加购';};
 await run(context);
 assert.equal(task.entries[0].config.name,'配置1');assert.equal(task.entries[0].config.skuMode,'dedicated');assert.equal(task.report.shopId,'intel');assert.equal(task.report.shop,'intel');
 assert.equal(task.entries[0].config.posterAddonPacks[0].text,'点击时的加购');
 assert.equal(task.report.source,'点击时的当前草稿');
});

for(const activeTheme of ['light','dark'])test(`批量入口当前选中${activeTheme}，每套保留主题并使用本次选择的SKU样式`,async()=>{
 const rows=configs(),before=structuredClone(rows);let task;
 const context={skuImageConfig,saveSkuMode:async()=>{},chosen:()=>rows,current:()=>({...rows.find(c=>c.theme===activeTheme),layout:'square'}),clone:structuredClone,
  imageExportOptions:()=>({kind:'square',skuMode:'padded',width:1400}),$:()=>({value:'1400'}),defaultPosterWidth:()=>1400,numberedImageEntries,imageArchiveName,dirty:false,savePromise:null,conflict:false,state:{revision:1,configs:typeof rows!=='undefined'?rows:[row]},activeShopId:'intel',currentShop:()=>({name:'测试'}),exportJobs:0,
  startImageExportTask:options=>{task=options;return {done:Promise.resolve()};},downloadBlob:()=>{},toast:message=>{assert.doesNotMatch(message,/Error/);},scheduleImageSave:()=>{}};
 await run(context);
 assert.ok(task);task={...task,entries:structuredClone(task.entries),report:structuredClone(task.report)};
 assert.deepEqual(task.entries.map(e=>e.name),['1_配置1.png','2_配置2.png']);
 assert.deepEqual(task.entries.map(e=>e.config.theme),['light','dark']);
 assert.deepEqual(task.entries.map(e=>e.config.skuMode),['padded','padded']);
 assert.ok(task.entries.every(e=>e.config.layout==='square'));
 assert.equal(task.entries[1].config.palette.bg,'#111111');
 // 当前清单在任务交付时生成，沿用导出器真实入口检查两张图各自的主题。
 const manifest=buildExportManifest({report:task.report,deliveredItems:task.entries});
 assert.deepEqual(manifest.entries.map(e=>e.theme),['light','dark']);
 rows[1].palette.bg='#changed';assert.equal(task.entries[1].config.palette.bg,'#111111');
 rows[1].palette.bg=before[1].palette.bg;assert.deepEqual(rows,before);
});

test('普通批量命名按链接分别编号，保留配置号，重名链接不覆盖',()=>{
 const rows=[{id:'a2',name:'配置2',productId:'a',product:'同名'},
  {id:'a1',name:'配置1',productId:'a',product:'同名'},
  {id:'a3',name:'配置1',productId:'a',product:'同名'},
  {id:'b',name:'配置三',productId:'b',product:'同名'}];
 const before=structuredClone(rows),entries=numberedImageEntries(rows,'long');
 assert.deepEqual(entries.map(e=>e.name),['同名_配置图/1_配置1.png','同名_配置图/2_配置1.png','同名_配置图/3_配置2.png','同名_2_配置图/1_配置三.png']);
 assert.deepEqual(rows,before);
 assert.equal(numberedImageEntries([{name:'自定义',productId:'a'}],'square')[0].name,'1_配置1.png');
});

test('跨链接双图导出的路径符合原生单层子目录契约',async()=>{
 const rows=configs().map((c,i)=>({...c,productId:'link'+i,product:'链接'+i}));let task;
 const context={skuImageConfig,saveSkuMode:async()=>{},chosen:()=>rows,clone:structuredClone,imageExportOptions:()=>({kind:'both',skuMode:'padded',width:0}),defaultPosterWidth:()=>1000,numberedImageEntries,imageArchiveName,dirty:false,savePromise:null,conflict:false,state:{revision:1,configs:typeof rows!=='undefined'?rows:[row]},activeShopId:'intel',currentShop:()=>({name:'测试'}),exportJobs:0,startImageExportTask:options=>{task=options;return {done:Promise.resolve()};},downloadBlob:()=>{},toast:()=>{},scheduleImageSave:()=>{}};
 await run(context);
 assert.equal(task.entries.length,4);
 assert.equal(new Set(task.entries.map(e=>e.name)).size,4);
 assert.ok(task.entries.every(e=>e.name.split('/').length===2));
 assert.deepEqual(Array.from(task.entries,e=>e.name),['链接0_配置图/1_配置1.png','链接1_配置图/1_配置2.png','链接0_sku图/1_配置1.png','链接1_sku图/1_配置2.png']);
});

test('仅勾选一套的批量入口也用统一文件名且保留该套主题',async()=>{
 const row=configs()[1];let saved;
 const context={skuImageConfig,saveSkuMode:async()=>{},chosen:()=>[row],current:()=>configs()[0],clone:structuredClone,imageExportOptions:()=>({kind:'long',skuMode:'dedicated',width:1000}),$:()=>({value:'1000'}),defaultPosterWidth:()=>1000,numberedImageEntries,imageArchiveName,dirty:false,savePromise:null,conflict:false,state:{revision:1,configs:typeof rows!=='undefined'?rows:[row]},activeShopId:'intel',currentShop:()=>({name:'测试'}),exportJobs:0,
 imageRenderGate:{run:fn=>fn({})},drawPoster:async c=>{assert.equal(c.theme,'dark');return {canvas:{}};},toBlob:async()=>new Blob(['png']),exportSingleImage:async(blob,name)=>{saved=name;return 'saved';},downloadBlob:()=>{},toast:()=>{},scheduleImageSave:()=>{}};
 await run(context);
 assert.equal(saved,'1_配置2.png');
});

test('批量修改后全部与仅变动导出均保留深色配置',()=>{
 for(const configIds of [null,['1']]){
  const entries=exportEntries(configs(),['link'],'both',{configIds});
  const dark=entries.filter(e=>e.config.id==='1');assert.equal(dark.length,2);
  for(const e of dark){assert.equal(e.config.theme,'dark');assert.equal(e.config.skuMode,'padded');assert.equal(e.config.palette.bg,'#111111');}
 }
});

for(const skuMode of ['dedicated','padded'])test('双图导出隔离快照、路径和默认尺寸：'+skuMode,async()=>{
 const rows=configs(),before=structuredClone(rows);let task;const rendered=[];
 const context={skuImageConfig,saveSkuMode:async()=>{},chosen:()=>rows,current:()=>rows[0],clone:structuredClone,imageExportOptions:()=>({kind:'both',skuMode,width:0}),defaultPosterWidth:c=>c.layout==='long'?1000:1400,numberedImageEntries,imageArchiveName,dirty:false,savePromise:null,conflict:false,state:{revision:1,configs:typeof rows!=='undefined'?rows:[row]},activeShopId:'intel',currentShop:()=>({name:'测试'}),exportJobs:0,startImageExportTask:options=>{task=options;return {done:Promise.resolve()};},imageRenderGate:{run:fn=>fn({})},drawPoster:async(c,width)=>{rendered.push([c.layout,c.skuMode,width]);return {canvas:{}};},downloadBlob:()=>{},toast:()=>{},scheduleImageSave:()=>{}};
 await run(context);
 assert.equal(task.entries.length,4);assert.equal(new Set(task.entries.map(e=>e.name)).size,4);
 assert.ok(task.entries.filter(e=>e.config.layout==='long').every(e=>e.name.startsWith('配置图/')));
 assert.ok(task.entries.filter(e=>e.config.layout==='square').every(e=>e.name.startsWith('SKU图/')&&e.config.skuMode===skuMode));
 for(const e of task.entries)await task.renderImage(e.config);
 assert.deepEqual(rendered.map(e=>e[2]),[1000,1000,1400,1400]);assert.deepEqual(rows,before);
});
