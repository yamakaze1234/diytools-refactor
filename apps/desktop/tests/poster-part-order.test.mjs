/** 清单图与左侧配置总表槽位顺序一致性回归测试（纯前端合成用例）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {BASE_PART_SLOTS,accessorySlotNumber,comparePartSlots,insertPartBySlot,sortPartsBySlot} from '../public/workbench/part-slot-order.js';
import {blankConfig,copyText,erpRow,fillCorePartPlaceholders,importTemplateConfigs,modulesDefault,posterParts,slots,totals} from '../public/workbench/core.js';
import {appendAccessoryRow,copyRows,planPasteRows,planRemoveRow,projectedRows} from '../public/workbench/continuous-parts.js';
import {changeActual,changeActualText,changeQuantity} from '../public/workbench/continuous-workbench.js';
import {additionPlan,linkPartsBatchPlan} from '../public/workbench/link-parts.js';
import {replaceBothParts} from '../public/workbench/replace-both-parts.js';
import {setTemplatePart} from '../public/workbench/host-template-model.js';
import {syncActualParts} from '../public/workbench/actual-parts.js';
import {previewActual} from '../public/workbench/agent-actual.js';
import {modelCanvasWidth} from '../public/workbench/poster-width.js';
import {renderPoster} from '../public/workbench/poster.js';
import {sourceImageEntries} from '../public/workbench/source-sync-data.js';
import {startImageExportTask} from '../public/workbench/image-export-tasks.js';
import {exportAgentSnapshot} from '../public/workbench/agent-export.js';
import {displayUpgrade} from '../public/workbench/memory-upgrade.js';

function makeSource(id,name,goodsId,extra={}){
 return {sourceId:`jonsbo:${id}`,goodsId:String(goodsId),shopId:'jonsbo',name,erp:100,tax:110,upgrade:'',stockAvailable:10,...extra};
}

function makePart(slot,name,goodsId,extra={}){
 return {slot,name,goodsId:String(goodsId),sourceId:goodsId?`jonsbo:${goodsId}`:'',qty:1,upgrade:'',erp:100,tax:110,erpMissing:false,erpUnknown:false,...extra};
}

/** 构造模拟乔思伯 f2451d62（散热在末位）的脱敏合成配置。 */
function disorderedCoolerConfig(){
 const parts=[
  makePart('CPU','测试 CPU 12490F',29156,{erp:750,tax:850}),
  makePart('主板','测试 H610M 主板',97060,{erp:520,tax:500,upgrade:'【+199元升级B760M】'}),
  makePart('内存','测试 16G 内存',459122,{displayName:'测试 16G/32G 可选内存',qty:2,erp:550,tax:600}),
  makePart('硬盘','测试 1T 固态',92602,{erp:850,tax:920}),
  makePart('显卡','不含显卡，可咨询客服加装独显使用','',{sourceId:'special:jonsbo:1',erp:0,tax:0,specialComponent:true}),
  makePart('电源','测试 550W 电源',383038,{erp:141,tax:141}),
  makePart('机箱','测试海景房机箱',397047,{erp:640,tax:640}),
  makePart('风扇','测试延长线',44360,{erp:44,tax:44}),
  makePart('配件1','测试连体风扇',375659,{qty:11,erp:28,tax:28}),
  makePart('散热','测试 TH-360 水冷',358678,{erp:250,tax:250,upgrade:'【+199元升级TM-360E】'})
 ];
 const actualParts=[
  ...parts.slice(0,8).map(({displayName,...row})=>({...row})),
  makePart('配件1','测试正叶风扇 240',375661,{qty:1,erp:48,tax:60}),
  makePart('配件2','测试反叶风扇 360',375667,{qty:2,erp:80,tax:80}),
  makePart('配件3','测试正叶风扇 360',375663,{qty:1,erp:80,tax:80}),
  {...parts[9]}
 ];
 return {
  id:'cfg-order-498',shopId:'jonsbo',productId:'link-order-498',product:'合成测试链接',spu:'3842610708537802838',
  name:'配置2',version:'进阶版',shortName:'配置2：12490F+无卡+32G+1T丨进阶版',skuId:'3383190404204069',
  price:5199,overviewFeeRate:2,installment:0,layout:'long',theme:'light',showUpgrades:true,
  caseVisible:false,posterImages:[],modules:modulesDefault('jonsbo','light'),
  parts,actualParts,addons:[],benefits:[]
 };
}

/** 构造 Node 无头 Canvas DOM，供 renderPoster 与导出链路核验坐标顺序。 */
function mockCanvasDom(t){
 const previous=new Map();
 const createCtx=()=>new Proxy({font:'16px sans-serif',measureText:text=>({width:String(text).length*8})},{
  get:(target,key)=>key in target?target[key]:(()=>{}),
  set:(target,key,value)=>{target[key]=value;return true;}
 });
 const document={
  fonts:{ready:Promise.resolve(),add(){}},
  querySelector:selector=>selector==='#image-task-center-toggle'?{}:null,
  createElement(){
   const ctx=createCtx();
   return {
    width:0,height:0,
    getContext:()=>ctx,
    toBlob:cb=>cb(new Blob(['PNG-MOCK'],{type:'image/png'}))
   };
  }
 };
 class MockImage{
  constructor(){this.width=this.naturalWidth=120;this.height=this.naturalHeight=40;this.complete=false;}
  set src(_url){queueMicrotask(()=>{this.complete=true;this.onload?.();});}
 }
 for(const [key,value] of Object.entries({document,Image:MockImage,FontFace:class{async load(){return this;}}})){
  previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
  Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
 }
 t.after(()=>{
  for(const [key,descriptor] of previous){
   if(descriptor)Object.defineProperty(globalThis,key,descriptor);
   else delete globalThis[key];
  }
 });
}

test('1) 散热在末位（复现乔思伯 f2451d62 场景）重排回 CPU 后第 2 位，且不修改原数组',()=>{
 const config=disorderedCoolerConfig(),before=structuredClone(config);
 const expected=['CPU','散热','主板','内存','硬盘','显卡','电源','机箱','风扇','配件1'];
 const projectedSlots=projectedRows(config).filter(row=>row.part&&String(row.part.displayName||row.part.name||'').trim()).map(row=>row.slot);
 assert.deepEqual(projectedSlots,expected);
 assert.deepEqual(posterParts(config).map(p=>p.slot),expected);
 assert.equal(posterParts(config)[1].slot,'散热');
 assert.equal(posterParts(config)[1].name,'测试 TH-360 水冷');
 // 读取 posterParts 绝不回写原配置数据。
 assert.deepEqual(config,before);
});

test('2) 风扇在配件1之后重排回机箱后',()=>{
 const config=disorderedCoolerConfig();
 config.parts=[
  makePart('CPU','测试 CPU',1),
  makePart('散热','测试水冷',2),
  makePart('主板','测试主板',3),
  makePart('内存','测试内存',4),
  makePart('硬盘','测试固态',5),
  makePart('显卡','测试显卡',6),
  makePart('电源','测试电源',7),
  makePart('机箱','测试机箱',8),
  makePart('配件1','测试灯条',9),
  makePart('风扇','测试风扇',10)
 ];
 const expected=['CPU','散热','主板','内存','硬盘','显卡','电源','机箱','风扇','配件1'];
 assert.deepEqual(posterParts(config).map(p=>p.slot),expected);
 assert.deepEqual(projectedRows(config).filter(r=>r.part).map(r=>r.slot),expected);
});

test('3) 配件数字序（配件2 < 配件10）与未知/自定义槽位及同槽位重复项保持原相对序',()=>{
 assert.equal(accessorySlotNumber('配件1'),1);
 assert.equal(accessorySlotNumber('配件10'),10);
 assert.equal(accessorySlotNumber('配件0'),0);
 assert.equal(accessorySlotNumber('配件01'),0);
 assert.equal(accessorySlotNumber('自定义'),0);
 assert.ok(comparePartSlots('配件2','配件10')<0);
 assert.ok(comparePartSlots('风扇','配件1')<0);
 assert.ok(comparePartSlots('配件10','自定义A')<0);
 assert.equal(comparePartSlots('自定义A','自定义B'),0);
 assert.deepEqual(BASE_PART_SLOTS,['CPU','散热','主板','内存','硬盘','显卡','电源','机箱','风扇']);

 const raw=[
  {slot:'自定义B',name:'自定义项 B'},
  {slot:'配件10',name:'配件十'},
  {slot:'配件2',name:'配件二-甲'},
  {slot:'未知槽位',name:'未知项'},
  {slot:'配件1',name:'配件一'},
  {slot:'配件0',name:'配件零'},
  {slot:'风扇',name:'风扇项'},
  {slot:'配件2',name:'配件二-乙'},
  {slot:'自定义A',name:'自定义项 A'},
  {slot:'散热',name:'散热项'},
  {slot:'CPU',name:'CPU项'}
 ];
 const sorted=sortPartsBySlot(raw);
 assert.deepEqual(sorted.map(p=>`${p.slot}:${p.name}`),[
  'CPU:CPU项',
  '散热:散热项',
  '风扇:风扇项',
  '配件1:配件一',
  '配件2:配件二-甲',
  '配件2:配件二-乙',
  '配件10:配件十',
  '自定义B:自定义项 B',
  '未知槽位:未知项',
  '配件0:配件零',
  '自定义A:自定义项 A'
 ]);
 // 原数组保持未被就地改动。
 assert.equal(raw[0].slot,'自定义B');
 assert.deepEqual(posterParts({parts:raw}).map(p=>`${p.slot}:${p.name}`),sorted.map(p=>`${p.slot}:${p.name}`));
});

test('4) 隐藏行、空槽位、模板占位、数量、展示名、样式键与自动隐藏加购规则全部无损保留',async t=>{
 mockCanvasDom(t);
 // 4a. 空白配置仍仅预填 CPU..机箱 8 项，不预填风扇。
 const blank=blankConfig(null,{id:'p',name:'链接',shopId:'jonsbo',installment:0});
 assert.deepEqual(blank.parts.map(p=>p.slot),slots.slice(0,8));
 assert.equal(blank.parts.some(p=>p.slot==='风扇'),false);
 assert.deepEqual(posterParts(blank),[]);

 // 4b. 模板导入占位仍保持 8 核心槽位，不预填风扇，已有风扇/散热/配件按规范序。
 const sourceTemplate=disorderedCoolerConfig();
 sourceTemplate.parts=sourceTemplate.parts.filter(p=>['CPU','配件1','风扇'].includes(p.slot));
 sourceTemplate.actualParts=structuredClone(sourceTemplate.parts);
 const [imported]=importTemplateConfigs([sourceTemplate],{id:'p2',name:'新链接',shopId:'jonsbo',installment:0});
 assert.deepEqual(imported.parts.slice(0,8).map(p=>p.slot),slots.slice(0,8));
 assert.deepEqual(posterParts(imported).map(p=>p.slot),['CPU','散热','主板','内存','硬盘','显卡','电源','机箱','风扇','配件1']);
 const filledOnly=fillCorePartPlaceholders({parts:[makePart('配件1','附件',1)],actualParts:[makePart('配件1','附件',1)]});
 assert.deepEqual(filledOnly.parts.map(p=>p.slot),[...slots.slice(0,8),'配件1']);

 // 4c. 隐藏行、数量、displayName、样式键与自动隐藏加购无损。
 const config=disorderedCoolerConfig();
 config.parts.find(p=>p.slot==='风扇').posterVisible=false;
 config.parts.push({slot:'配件2',name:'   ',qty:1});
 config.parts.find(p=>p.slot==='内存').upgrade='【+200元升级16G*2】';
 config.textStyles={'part.散热.name':{color:'#ff5500',size:24,weight:700}};
 config.textTransforms={long:{'part.散热.name':{x:188,y:245}}};

 const list=posterParts(config);
 assert.equal(list.some(p=>p.slot==='风扇'),false);
 assert.equal(list.some(p=>p.slot==='配件2'),false);
 assert.equal(list[1].slot,'散热');
 assert.equal(list[2].slot,'主板');
 assert.equal(list[3].name,'测试 16G/32G 可选内存');
 assert.equal(list[3].qty,2);
 assert.equal(list.find(p=>p.slot==='配件1').qty,11);
 // 双内存升级仍按既有规则自动隐藏。
 assert.equal(displayUpgrade(list[3],config),'');

 const rendered=await renderPoster(config,1000);
 const coolerRegion=rendered.textRegions.find(r=>r.key==='part.散热.name');
 assert.ok(coolerRegion);
 assert.equal(coolerRegion.color,'#ff5500');
 assert.equal(coolerRegion.styleSize,24);
 assert.equal(coolerRegion.weight,700);
 assert.equal(coolerRegion.x,188);
 assert.equal(coolerRegion.top,245);
});

test('5) 写路径回归：总表删散热补填/粘贴、空白先填配件1再填风扇、批量先删后加、双侧替换、模板补槽、syncActualParts',()=>{
 const catalog=[
  makeSource('cpu','测试 CPU',101),
  makeSource('cooler','测试水冷',102),
  makeSource('board','测试主板',103),
  makeSource('fan','测试风扇',104),
  makeSource('acc1','测试配件1',105),
  makeSource('acc2','测试配件2',106)
 ];
 const byId=id=>catalog.find(r=>r.sourceId===`jonsbo:${id}`);

 // 5a. 总表删散热再补填（changeActual / changeActualText / changeQuantity 均走 ensure）
 const c1=disorderedCoolerConfig();
 c1.parts=sortPartsBySlot(c1.parts);
 c1.actualParts=sortPartsBySlot(c1.actualParts);
 const afterRemove=planRemoveRow(c1,'散热');
 assert.equal(afterRemove.parts.some(p=>p.slot==='散热'),false);
 assert.equal(afterRemove.actualParts.some(p=>p.slot==='散热'),false);
 changeActual(afterRemove,'散热',byId('cooler'));
 assert.deepEqual(afterRemove.parts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);
 assert.deepEqual(afterRemove.actualParts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 const afterRemoveText=planRemoveRow(c1,'散热');
 changeActualText(afterRemoveText,'散热','纯文字散热');
 changeQuantity(afterRemoveText,'散热',2);
 assert.deepEqual(afterRemoveText.parts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);
 assert.deepEqual(afterRemoveText.actualParts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 // 5b. 总表删散热后通过 planPasteRows 粘贴散热回原位
 const sourceForPaste=disorderedCoolerConfig();
 sourceForPaste.parts=sortPartsBySlot(sourceForPaste.parts).map(p=>p.slot==='散热'?{...byId('cooler'),slot:'散热',qty:1,upgrade:''}:p);
 sourceForPaste.actualParts=structuredClone(sourceForPaste.parts);
 const coolerRowIndex=projectedRows(sourceForPaste).find(r=>r.slot==='散热').index;
 const payload=copyRows(sourceForPaste,[coolerRowIndex]);
 const targetMissingCooler=planRemoveRow(sourceForPaste,'散热');
 const afterPaste=planPasteRows(targetMissingCooler,coolerRowIndex,payload,catalog);
 assert.deepEqual(afterPaste.parts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);
 assert.deepEqual(afterPaste.actualParts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 // 5c. 空白配置先填配件1再填风扇（总表编辑 + appendAccessoryRow 对末尾自定义槽位友好）
 const cBlank=blankConfig(null,{id:'p',name:'链接',shopId:'jonsbo',installment:0});
 changeActual(cBlank,'配件1',byId('acc1'));
 changeActual(cBlank,'风扇',byId('fan'));
 assert.deepEqual(cBlank.parts.map(p=>p.slot),[...slots.slice(0,8),'风扇','配件1']);
 assert.deepEqual(cBlank.actualParts.map(p=>p.slot),[...slots.slice(0,8),'风扇','配件1']);
 cBlank.parts.push({slot:'自定义尾项',name:'尾项',qty:1});
 cBlank.actualParts.push({slot:'自定义尾项',name:'尾项',qty:1});
 cBlank.overviewAccessoryLimit=5;
 assert.equal(appendAccessoryRow(cBlank),'配件6');
 assert.ok(cBlank.parts.findIndex(p=>p.slot==='配件6')<cBlank.parts.findIndex(p=>p.slot==='自定义尾项'));
 assert.ok(cBlank.actualParts.findIndex(p=>p.slot==='配件6')<cBlank.actualParts.findIndex(p=>p.slot==='自定义尾项'));

 // 5d. 单链接批量先删散热再新增散热（linkPartsBatchPlan & additionPlan）
 const cLink=disorderedCoolerConfig();
 cLink.parts=sortPartsBySlot(cLink.parts);
 cLink.actualParts=sortPartsBySlot(cLink.actualParts);
 const batch=linkPartsBatchPlan([cLink],{
  scope:{parts:true,actualParts:true},
  rules:[
   {mode:'replace',partKey:'id:358678',row:null,slot:'散热',qty:null},
   {mode:'add',partKey:'',row:byId('cooler'),slot:'散热',qty:1}
  ]
 });
 assert.equal(batch.changes.length,1);
 assert.deepEqual(batch.changes[0].after.parts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);
 assert.deepEqual(batch.changes[0].after.actualParts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);
 const addedOnly=additionPlan([planRemoveRow(cLink,'散热')],null,byId('cooler'),'散热',1);
 assert.deepEqual(addedOnly.changes[0].after.parts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 // 5e. 双侧替换补缺（展示缺散热 / 实际缺散热）
 const cMissingDisplay=disorderedCoolerConfig();
 cMissingDisplay.parts=sortPartsBySlot(cMissingDisplay.parts).filter(p=>p.slot!=='散热');
 cMissingDisplay.actualParts=sortPartsBySlot(cMissingDisplay.actualParts);
 replaceBothParts(cMissingDisplay,'散热',byId('cooler'),1);
 assert.deepEqual(cMissingDisplay.parts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 const cMissingActual=disorderedCoolerConfig();
 cMissingActual.parts=sortPartsBySlot(cMissingActual.parts);
 cMissingActual.actualParts=sortPartsBySlot(cMissingActual.actualParts).filter(p=>p.slot!=='散热');
 replaceBothParts(cMissingActual,'散热',byId('cooler'),1);
 assert.deepEqual(cMissingActual.actualParts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 // 5f. 主机模板补槽（先补配件1再补风扇，且删除散热后补散热）
 const cTpl=blankConfig(null,{id:'tpl',name:'模板',shopId:'jonsbo',installment:0});
 cTpl.parts=cTpl.parts.filter(p=>p.slot!=='散热');
 cTpl.actualParts=cTpl.actualParts.filter(p=>p.slot!=='散热');
 setTemplatePart(cTpl,'配件1',byId('acc1'),1);
 setTemplatePart(cTpl,'风扇',byId('fan'),3);
 setTemplatePart(cTpl,'散热',byId('cooler'),1);
 assert.deepEqual(cTpl.parts.map(p=>p.slot),[...slots.slice(0,8),'风扇','配件1']);
 assert.deepEqual(cTpl.actualParts.map(p=>p.slot),[...slots.slice(0,8),'风扇','配件1']);

 // 5g. syncActualParts 补缺
 const cSync=disorderedCoolerConfig();
 cSync.parts=sortPartsBySlot(cSync.parts);
 cSync.actualParts=sortPartsBySlot(cSync.actualParts).filter(p=>p.slot!=='散热');
 const beforeSyncParts=structuredClone(cSync.parts).filter(p=>p.slot!=='散热');
 syncActualParts(cSync,beforeSyncParts);
 assert.deepEqual(cSync.actualParts.slice(0,3).map(p=>p.slot),['CPU','散热','主板']);

 // 5h. insertPartBySlot 单独验证多缺位与未知槽位
 const list=[{slot:'CPU'},{slot:'主板'},{slot:'配件10'},{slot:'自定义X'}];
 assert.equal(insertPartBySlot(list,{slot:'散热'}),1);
 assert.equal(insertPartBySlot(list,{slot:'配件2'}),3);
 assert.equal(insertPartBySlot(list,{slot:'自定义Y'}),6);
 assert.deepEqual(list.map(p=>p.slot),['CPU','散热','主板','配件2','配件10','自定义X','自定义Y']);
});

test('5b) Agent 补件 previewActual 缺失配件1时按规范槽位插到配件2之前',async()=>{
 const source={sourceId:'shared-src:88',goodsId:'88',name:'模组延长线',shopId:'jonsbo'};
 const doc={
  id:'cfg-agent-1',shopId:'jonsbo',productId:'p',spu:'123456',skuId:'654321',name:'配置1',price:3999,
  parts:[makePart('CPU','测试 CPU',1),makePart('配件2','测试配件2',2)],
  actualParts:[makePart('CPU','测试 CPU',1),makePart('配件2','测试配件2',2)],
  addons:[]
 };
 const client={
  workspaceCatalog:async()=>({sourceCatalog:[source],costSource:[],shopSettings:{jonsbo:{}}}),
  resource:async(_,id)=>({id,document:source,version:'1'})
 };
 const {plan}=await previewActual({},client,{
  shopId:'jonsbo',
  targets:[{configId:'cfg-agent-1',nasVersion:'5',spu:'123456',skuId:'654321'}],
  action:{type:'appendActual',sourceId:source.sourceId,goodsId:'88',quantity:1}
 },[{document:doc,version:'5',dependencies:{sources:{},costs:{}}}],'1');
 assert.deepEqual(plan.changes[0].document.actualParts.map(p=>p.slot),['CPU','配件1','配件2']);
});

test('6) 渲染与导出链路：renderPoster（long/square）、poster-width、批量导出、Agent 导出与复制清单顺序均与 projectedRows 一致',async t=>{
 mockCanvasDom(t);
 const config=disorderedCoolerConfig();
 const expectedSlots=projectedRows(config).filter(r=>r.part&&String(r.part.displayName||r.part.name||'').trim()).map(r=>r.slot);

 // 6a. poster-width 测宽正常计算，且与规范顺序配置测得宽度完全一致。
 const ctx={font:'',measureText:text=>({width:String(text).length*8})};
 const orderedCopy=structuredClone(config);
 orderedCopy.parts=sortPartsBySlot(orderedCopy.parts);
 assert.equal(modelCanvasWidth(ctx,config),modelCanvasWidth(ctx,orderedCopy));

 // 6b. renderPoster：long 与 square（专用排版）的 textRegions 顺序及纵坐标 Y 严格递增。
 for(const [layout,skuMode] of [['long','padded'],['square','dedicated']]){
  const rendered=await renderPoster({...config,layout,skuMode,skuExportMode:skuMode},layout==='square'?1400:1000);
  const nameRegions=rendered.textRegions.filter(r=>r.key.startsWith('part.')&&r.key.endsWith('.name'));
  const labelRegions=rendered.textRegions.filter(r=>r.key.startsWith('part.')&&r.key.endsWith('.label'));
  assert.deepEqual(nameRegions.map(r=>r.key.slice(5,-5)),expectedSlots,`${layout} name region 顺序`);
  assert.deepEqual(labelRegions.map(r=>r.key.slice(5,-6)),expectedSlots,`${layout} label region 顺序`);
  for(let i=1;i<nameRegions.length;i++){
   assert.ok(nameRegions[i].top>nameRegions[i-1].top,`${layout} 纵坐标必须严格递增：${nameRegions[i-1].key} -> ${nameRegions[i].key}`);
  }
 }
 // square padded 补白模式复用 long 渲染并输出 1:1 画布。
 const padded=await renderPoster({...config,layout:'square',skuMode:'padded',skuExportMode:'padded'},1400);
 assert.equal(padded.padding,true);
 assert.equal(padded.canvas.width,1400);
 assert.equal(padded.canvas.height,1400);

 // 6c. 批量导图链路：sourceImageEntries + startImageExportTask
 const batchEntries=sourceImageEntries([config],[config.id],'dedicated',['long','square']);
 assert.equal(batchEntries.length,2);
 const batchRenderedSlots=[];
 const savedFiles=[];
 const task=startImageExportTask({
  entries:batchEntries,
  name:'order-498-batch',
  renderImage:async(entryConfig,width)=>{
   const res=await renderPoster(entryConfig,width);
   batchRenderedSlots.push({
    layout:entryConfig.layout,
    slots:res.textRegions.filter(r=>r.key.startsWith('part.')&&r.key.endsWith('.name')).map(r=>r.key.slice(5,-5))
   });
   return res;
  },
  openFolder:null,
  saveFolder:async files=>{
   savedFiles.push(...files.map(f=>f.name));
   return {ok:true,directory:'C:\\mock-export',files:files.map(f=>f.name)};
  }
 });
 await task.done;
 assert.equal(task.phase,'completed');
 assert.equal(batchRenderedSlots.length,2);
 for(const item of batchRenderedSlots)assert.deepEqual(item.slots,expectedSlots,`batch ${item.layout}`);
 assert.equal(savedFiles.filter(name=>name.endsWith('.png')).length,2);

 // 6d. Agent 导出链路：exportAgentSnapshot
 const agentRenderedSlots=[];
 const agentWrites=[];
 const agentResult=await exportAgentSnapshot({
  configs:[config],
  revision:15,
  params:{images:'both',report:false},
  render:async(entryConfig,width)=>{
   // padded 方图在 renderPoster 内二次渲染 long，因此此处记录经 posterParts 驱动的实际顺序。
   const res=await renderPoster(entryConfig,width);
   agentRenderedSlots.push({layout:entryConfig.layout,slots:posterParts(entryConfig).map(p=>p.slot)});
   return res;
  },
  writeFile:async file=>{agentWrites.push(file.name);return {ok:true,name:file.name};},
  finish:async()=>({ok:true,zipPath:'C:\\mock\\out.zip',manifestPath:'C:\\mock\\manifest.json'})
 });
 assert.equal(agentResult.export,'completed');
 assert.equal(agentWrites.length,2);
 for(const item of agentRenderedSlots)assert.deepEqual(item.slots,expectedSlots,`agent ${item.layout}`);

 // 6e. 复制当前配置清单文案逻辑（与 app.js #ov-preview-copy 一致）
 const copiedSlots=posterParts(config).map(part=>part.slot);
 assert.deepEqual(copiedSlots,expectedSlots);
 const appSource=await readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 assert.match(appSource,/#ov-preview-copy[\s\S]{0,400}posterParts\(c\)/);
});

test('7) 回归核对：totals 成本利润与 erpRow / copyText 导出完全无回归',()=>{
 const disordered=disorderedCoolerConfig();
 const canonical=structuredClone(disordered);
 canonical.parts=sortPartsBySlot(canonical.parts);
 canonical.actualParts=sortPartsBySlot(canonical.actualParts);

 assert.deepEqual(totals(disordered),totals(canonical));
 assert.deepEqual(erpRow(disordered),erpRow(canonical));
 assert.equal(copyText([disordered],'parts'),copyText([canonical],'parts'));
 assert.equal(copyText([disordered],'spu'),copyText([canonical],'spu'));
 assert.equal(copyText([disordered],'sku'),copyText([canonical],'sku'));
 assert.equal(copyText([disordered],'name'),copyText([canonical],'name'));
});
