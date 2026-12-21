import test from 'node:test';
import assert from 'node:assert/strict';
import {createLiteMaintenanceAddonProjection} from '../../../apps/desktop/public/workbench/lite-maintenance-addons.js';
import {generateCompanySku,sourceLookup} from '../tools/cq360-sku-detail.mjs';
import {companyDifference,companyFixture,hasCompanySavedInput} from '../tools/cq360-company-preview.mjs';
import {receiveSimulatedCompanyProduct,sendSimulatedCompanyProducts} from '../tools/cq360-company-sync.mjs';
import {companyPreviewMarkup} from '../../../apps/desktop/public/workbench/cq360-company-preview-ui.js';
import {setRuntimeShopShortNames,shopById} from '../../../apps/desktop/public/workbench/shops.js';

const shop='intel';
const sources=[['501','memory','ERP 内存原名'],['500','fan','ERP 风扇原名'],['799','new','ERP 升级内存原名']]
 .map(([goodsId,sourceId,erpName])=>({shopId:shop,goodsId,sourceId,erpName,name:sourceId}));
const actual=[
 {lineId:'line1',sourceId:'memory',goodsId:'501',name:'两根内存',qty:2,slot:'内存'},
 {lineId:'line2',sourceId:'fan',goodsId:'500',name:'风扇',qty:1,slot:'风扇',isGift:true},
];
const config={id:'config1',shopId:shop,productId:'link',product:'商品甲',skuId:'000123',spu:'000008',name:'配置甲',shortName:'个人维护简称',
 nasVersion:'1',price:0,installment:'6期',actualParts:actual,parts:[{...actual[0],name:'手工内存展示'},{...actual[1],name:'手工赠品展示'}],
 addons:[{sourceId:'memory',text:'升级报价',choices:[
  {id:'replace',enabled:true,label:'更换一根',goodsId:'799',qty:2,originalQty:1,priceCents:19950},
  {id:'add',enabled:true,label:'追加一根',mode:'add',goodsId:'799',qty:1,priceCents:0},
  {id:'disabled',enabled:false,label:'停用方案',goodsId:'799',qty:1,priceCents:9999},
 ]}]};
const lookup=sourceLookup(sources,shop);

test('SKU 取实际配件 ERP 原名和手工展示，价差为总价且升级配置只含当前配件余量与新增件',()=>{
 const result=generateCompanySku(config,lookup);
 assert.deepEqual(result.issues,[]);
 assert.equal(result.value.SKU名称,'个人维护简称');
 assert.equal(result.value.到手价,0);
 const [ram,fan]=result.value.SKU明细;
 assert.equal(ram.商品名称,'ERP 内存原名');
 assert.equal(ram.展示名称,'手工内存展示');
 assert.equal(fan.是否赠品,true);
 assert.deepEqual(ram.升级项.map(option=>[option.升级展示名称,option.升级价差,
  option.升级配置.map(part=>[part.goods_id,part.n,part.是否赠品])]),[
  ['更换一根',199.5,[['501',1,false],['799',2,false]]],
  ['追加一根',0,[['501',2,false],['799',1,false]]],
 ]);
 assert.ok(ram.升级项.every(option=>option.升级配置.every(part=>!Object.hasOwn(part,'升级项'))));
});

const pack={id:'single',productId:'link',name:'更换一根',mode:'parts',priceCents:19950,copyMode:'custom',
 preset:'parts',customCopy:'更换一根',presetEdits:{},rules:[
  {kind:'replace',originalGoodsId:'501',slot:'内存',sourceId:'new',targetGoodsId:'799',qtyMode:'match'},
 ]};
const packOnly={...config,addons:[]};
const addonProjection=createLiteMaintenanceAddonProjection(shop,sources,[pack]);

test('仅有单件加购包时维护表仍保留，商品预览无对应方案及诊断',()=>{
 const projected=addonProjection(packOnly);
 assert.equal(projected.addon_packs.length,1);
 assert.equal(projected.addon_packs[0].rules.length,1);
 const result=generateCompanySku(packOnly,lookup,addonProjection);
 assert.deepEqual(result,generateCompanySku(packOnly,lookup));
 assert.deepEqual(result.issues,[]);
 assert.deepEqual(result.unmapped,[]);
 assert.ok(result.value.SKU明细.every(part=>part.升级项.length===0));
});

test('普通多件加购生成仍保留，实际出货预览跳过普通加购和加购包',()=>{
 const row={...config,addons:[{sourceId:'memory',text:pack.customCopy,priceCents:pack.priceCents,
  mode:'replace',originalQty:1,items:[{goodsId:'799',qty:1},{goodsId:'500',qty:3}]}]};
 const projection=addonProjection(row);
 assert.equal(projection.addons[0].items.length,2);
 assert.equal(projection.addon_packs.length,1);
 const effective=generateCompanySku(row,lookup,addonProjection);
 const ordinary=effective.value.SKU明细[0].升级项;
 assert.equal(ordinary.length,1);
 assert.equal(ordinary[0].升级价差,199.5);
 assert.deepEqual(ordinary[0].升级配置.map(p=>[p.goods_id,p.n]),[['501',1],['799',1],['500',3]]);
 assert.deepEqual(effective.issues,[]);
 assert.deepEqual(effective.unmapped,[]);

 const fixture={configurations:[row],sources,settings:{addonPacks:[pack]}};
 const company=companyFixture({shops:{[shop]:fixture}});
 const before=company[0].SKU信息[row.skuId].SKU明细;
 const args={shop,productIds:[row.productId],rows:[row],sources,addonPacks:[pack],company,revision:'fixture'};
 const [product]=companyDifference(args).products;
 assert.deepEqual(product.bundle.SKU信息[row.skuId].SKU明细,
  before.map(({升级项,是否赠品,...part})=>是否赠品?{...part,是否赠品}:part));
 assert.deepEqual(before[0].升级项,ordinary);
 assert.deepEqual(product.skus.find(sku=>sku.sku===row.skuId).issues,[]);
});

test('同来源重复 BOM 无唯一原行时不上猜，实际货号保留前导零',()=>{
 const row={...config,actualParts:[...actual,{...actual[0],lineId:'other'}],
  parts:config.parts.map(part=>({...part,lineId:undefined}))};
 const result=generateCompanySku(row,lookup);
 assert.ok(result.issues.some(issue=>issue.code==='UPGRADE_ANCHOR'));
 assert.deepEqual(result.value.SKU明细.flatMap(part=>part.升级项),[]);
 const prefixed={...actual[0],goodsId:'000501',sourceId:''};
 assert.equal(generateCompanySku({...config,actualParts:[prefixed],addons:[]},lookup).value.SKU明细[0].goods_id,'000501');
});

test('公司普通加购保留前导零原货号和目标货号，维护表仍使用原校验',()=>{
 const row={...config,parts:[{...actual[0],goodsId:'000501'}],actualParts:[{...actual[0],goodsId:'000501'}],
  addons:[{sourceId:'memory',text:'普通加购',mode:'replace',originalQty:1,priceCents:19950,
   items:[{goodsId:'000799',qty:1}]}]};
 const catalog=[{...sources[0],goodsId:'000501'},{...sources[2],goodsId:'000799'}];
 const result=generateCompanySku(row,sourceLookup(catalog,shop));
 assert.deepEqual(result.issues,[]);
 assert.deepEqual(result.value.SKU明细[0].升级项[0].升级配置.map(part=>[part.goods_id,part.n]),
  [['000501',1],['000799',1]]);
 assert.deepEqual(createLiteMaintenanceAddonProjection(shop,catalog)(row).addons,[]);
});

test('手工展示覆写按配件行投影，实际数量、ERP 原名及空白回退保持原口径',()=>{
 const ram=actual[0], second={...ram,lineId:'second',qty:1};
 const row={...config,actualParts:[ram,second],addons:[],parts:[
  {...ram,displayName:'人工覆盖第一行',qty:99},{...second,name:'原展示第二行',displayName:'  '} ]};
 const {value}=generateCompanySku(row,lookup);
 assert.deepEqual(value.SKU明细.map(part=>[part.goods_id,part.n,part.商品名称,part.展示名称]),[
  ['501',2,'ERP 内存原名','人工覆盖第一行'],['501',1,'ERP 内存原名','原展示第二行']]);
 const ambiguous=generateCompanySku({...row,actualParts:[{...ram,lineId:'old'}]},lookup);
 assert.ok(ambiguous.issues.some(issue=>issue.code==='DISPLAY_AMBIGUOUS'));
});

test('200 行完整生成，201 拒绝整份且报告行数；重复货号各行保留',()=>{
 for(const count of [200,201]){
  const actualParts=Array.from({length:count},(_,index)=>({...actual[0],lineId:'r'+index}));
  const result=generateCompanySku({...config,actualParts,addons:[]},lookup);
  assert.equal(result.rows,count);
  if(count===200)assert.equal(result.value.SKU明细.length,200);
  else {assert.equal(result.value,null);assert.equal(result.issues[0].code,'DETAIL_LIMIT');}
 }
});

test('空展示名称回退同一出货行商品全名，已有名称和升级方案不变化',()=>{
 const row={...config,parts:[{...config.parts[0],name:'  '},config.parts[1]]};
 const result=generateCompanySku(row,lookup);
 const [memory,fan]=result.value.SKU明细;
 assert.equal(memory.展示名称,'ERP 内存原名');
 assert.equal(fan.展示名称,'手工赠品展示');
 assert.equal(memory.升级项.length,0);
 const noSource=generateCompanySku({...config,actualParts:[actual[0]],parts:[],addons:[]},sourceLookup([],shop));
 assert.equal(noSource.value.SKU明细[0].展示名称,actual[0].name);
});

test('空 BOM、无货号、坏数量、来源冲突及升级歧义有明确阻塞位置',()=>{
 for(const [extension,code] of [
  [{actualParts:undefined},'NO_ACTUAL_BOM'],[{actualParts:[]},'EMPTY_BOM'],
  [{actualParts:[{...actual[0],goodsId:''}]},'GOODS_ID'],
  [{actualParts:[{...actual[0],qty:0}]},'QUANTITY'],
  [{actualParts:[{...actual[0],goodsId:'500'}]},'SOURCE_CONFLICT'],
 ]){
  const result=generateCompanySku({...config,...extension},lookup);
  assert.equal(result.value,null);
  assert.ok(result.issues.some(issue=>issue.code===code&&issue.location&&issue.blocking));
 }
});

test('缺失公司原名、纯升级文案和福利文案使用未知状态，无推测赠品或替换',()=>{
 const result=generateCompanySku({...config,addons:[{sourceId:'memory',text:'可升级'}],
  benefits:[{text:'赠送键鼠'}],actualParts:[actual[0]],parts:[config.parts[0]]},sourceLookup([],shop));
 assert.deepEqual(result.issues.map(issue=>issue.code),['ERP_NAME_MISSING','GIFT_UNMAPPED','UPGRADE_COPY_ONLY']);
 assert.deepEqual(result.value.SKU明细,[{goods_id:'501',n:2,商品名称:null,展示名称:'手工内存展示',是否赠品:false,升级项:[]}]);
});

test('保留公司独有 SKU 和利润保护提示，冲突时不生成部分候选',()=>{
 const samples={shops:{[shop]:{configurations:[config],sources}}};
 const company=companyFixture(samples),args={shop,productIds:['link'],rows:[config],sources,company,revision:'fixture',erpShopId:'00076'};
 const diff=companyDifference(args),product=diff.products[0];
 assert.equal(product.bundle.店铺名称,'DY-英特尔官方旗舰店');
 assert.ok(!Object.hasOwn(product.bundle,'店铺ID'));
 assert.deepEqual(Object.keys(product.bundle.SKU信息),['000123']);
 assert.ok(product.skus.some(row=>row.state==='company-only'));
 assert.ok(!Object.hasOwn(product.bundle.SKU信息['000123'],'当前ERP利润'));
 assert.ok(!JSON.stringify(diff).includes('123456.78'));
 const escape=value=>String(value).replaceAll('<','&lt;');
 const ui=companyPreviewMarkup(diff,'测试简称',escape);
 assert.match(ui,/按整 SPU 替换.*实际写入已阻断/);
 assert.match(ui,/公司已有 2 个升级项/);
 for(const rows of [
  [config,{...config,id:'another'}],
  [config,{...config,id:'another',productId:'dupe-link'}],
  [config,{...config,id:'invalid',skuId:'12e8'}],
  [config,{...config,id:'invalid',skuId:789}],
  [config,{...config,id:'invalid',shopId:'jonsbo',skuId:''}],
  [config,{...config,id:'invalid',spu:'000009',skuId:''}],
  [config,{...config,id:'invalid',spu:'',skuId:''}],
  [config,{...config,id:'bad-bom',skuId:'000124',actualParts:[]}],
 ]){
  const [{bundle,status}]=companyDifference({...args,rows}).products;
  assert.equal(bundle,null);
  assert.equal(status,'conflict');
 }
});

test('先跳过无绑定配置，再校验本店 SKU 明细；只有跳过时不生成空替换',()=>{
 const company=companyFixture({shops:{[shop]:{configurations:[config],sources}}});
 const args={shop,productIds:['link'],sources,company,revision:'fixture'};
 const missing={...config,id:'no-sku',skuId:'',name:'未绑定配置',product:'旧链接名',actualParts:[],productDraft:true};
 const diff=companyDifference({...args,rows:[config,missing]});
 const mixed=diff.products[0];
 assert.deepEqual(Object.keys(mixed.bundle.SKU信息),['000123']);
 assert.equal(mixed.skus.find(row=>row.configId==='no-sku').state,'skipped');
 assert.ok(mixed.skus.some(row=>row.state==='company-only'));
 assert.match(companyPreviewMarkup(diff,'测试简称',String),/跳过 1 · 冲突 0/);
 const [noSku]=companyDifference({...args,rows:[missing]}).products;
 assert.equal(noSku.status,'skipped');
 assert.equal(noSku.bundle,null);
 assert.deepEqual(noSku.fields,[]);
 assert.ok(noSku.skus.some(row=>row.state==='company-only'&&row.protectedFields>0));
 const [noSpu]=companyDifference({...args,rows:[{...config,spu:null,actualParts:[]}]}).products;
 assert.equal(noSpu.status,'skipped');
 assert.equal(noSpu.bundle,null);
 assert.equal(noSpu.skus[0].sku,config.skuId);
 assert.equal(noSpu.skus[0].reason,'链接未绑定 SPU');
 const [malformedSpu]=companyDifference({...args,rows:[{...config,spu:'0012x'}]}).products;
 assert.equal(malformedSpu.status,'conflict');
 assert.equal(malformedSpu.bundle,null);
});

test('草稿及模板按保存标记跳过，正常配置仍可预览，重复绑定继续拦截',()=>{
 const args={shop,productIds:['link'],company:[],sources,revision:'fixture'};
 const draft={...config,id:'draft',skuId:'223',productDraft:true,actualParts:[]};
 const template={...config,id:'template',skuId:'224',isTemplate:true,actualParts:[]};
 const [mixed]=companyDifference({...args,rows:[config,draft,template]}).products;
 assert.deepEqual(Object.keys(mixed.bundle.SKU信息),['000123']);
 assert.deepEqual(mixed.skus.filter(row=>row.state==='skipped').map(row=>row.reason),['草稿或占位配置','主机模板配置']);
 assert.equal(companyDifference({...args,rows:[draft,template]}).products[0].bundle,null);
 assert.equal(companyDifference({...args,rows:[config,{...draft,skuId:config.skuId}]}).products[0].status,'conflict');
});

test('运行时简称更改和恢复不影响店铺标识或规范候选',()=>{
 const original=shopById(shop);
 setRuntimeShopShortNames({[shop]:'可改简称'});
 assert.deepEqual(shopById(shop),{...original,shortName:'可改简称'});
 const [{bundle}]=companyDifference({shop,productIds:['link'],rows:[config],sources,company:[],revision:'fixture'}).products;
 assert.equal(bundle.店铺名称,'DY-英特尔官方旗舰店');
 setRuntimeShopShortNames({});
 assert.equal(shopById(shop).shortName,original.shortName);
});

test('实际出货快照需要版本和完整出货正文，与加购是否存在无关',()=>{
 const snapshot={complete:true,configs:[config],sources};
 assert.equal(hasCompanySavedInput(snapshot),true);
 assert.equal(hasCompanySavedInput({...snapshot,complete:false}),false);
 assert.equal(hasCompanySavedInput({...snapshot,sources:undefined}),false);
 assert.equal(hasCompanySavedInput({...snapshot,configs:[{...config,addons:[]}]}),true);
 assert.equal(hasCompanySavedInput({...snapshot,configs:[{...config,addons:undefined}]}),true);
 assert.equal(hasCompanySavedInput({...snapshot,configs:[{...config,nasVersion:undefined}]}),false);
 assert.equal(hasCompanySavedInput({...snapshot,configs:[{...config,actualParts:undefined}]}),false);
 assert.equal(hasCompanySavedInput({...snapshot,configs:[config,{...config,addons:undefined,productDraft:true}]}),true);
});

// 旧纯内存 RPC 传输回归使用完整样本；本期实际出货预览不会进入该模拟写路径。
function legacySimulationFixture(rows){
 return {shop,revision:'fixture',products:rows.map(row=>{
  const value=generateCompanySku(row,lookup).value;
  const status=row.productDraft?'skipped':value?'ready':'conflict';
  return {productId:row.productId,spu:row.spu,status,bundle:status==='ready'?
   {SPU编码:row.spu,SPU名称:row.product,类型:'整机',SKU信息:{[row.skuId]:value}}:null};
 })};
}

test('实际出货公司预览省略所有加购，历史升级仍在原样本，整 SPU 实写拒绝',async()=>{
 const alternate={...config,id:'second',skuId:'000124',addons:{unexpected:'旧结构'},
  actualParts:[{...actual[0],isGift:false},actual[1]],
  parts:config.parts.map(part=>({...part,upgrade:'【+240元升级】【免费更换】'}))};
 const rows=[{...config,addons:undefined},alternate];
 const historical=companyFixture({shops:{[shop]:{configurations:[config],sources}}});
 const saved=structuredClone(historical);
 const before=structuredClone(rows);
 const preview=companyDifference({shop,productIds:['link'],rows,sources,company:historical,revision:'fixture'});
 const [product]=preview.products;
 assert.equal(preview.writeBlocked,true);
 assert.equal(product.existingUpgradeItems,2);
 assert.deepEqual(Object.keys(product.bundle),['店铺名称','SPU编码','SPU名称','SKU信息']);
 assert.deepEqual(Object.keys(product.bundle.SKU信息),['000123','000124']);
 for(const sku of Object.values(product.bundle.SKU信息)){
  assert.deepEqual(Object.keys(sku),['SKU名称','到手价','分期','SKU明细']);
  assert.ok(sku.SKU明细.every(part=>!Object.hasOwn(part,'升级项')));
  assert.equal(sku.SKU明细[1].是否赠品,true);
 }
 assert.equal(Object.hasOwn(product.bundle.SKU信息['000123'].SKU明细[0],'是否赠品'),false);
 assert.equal(product.bundle.SKU信息['000124'].SKU明细[0].是否赠品,false);
 assert.ok(!JSON.stringify(preview).includes('升级价差'));
 assert.deepEqual(rows,before);
 assert.deepEqual(historical,saved);
 let sent=0;
 const receipt=await sendSimulatedCompanyProducts(preview,async()=>{sent++;throw Error('意外请求');});
 assert.equal(sent,0);
 assert.deepEqual(receipt.results.map(row=>[row.state,row.code]),[['blocked','COMPANY_SHIPMENT_WRITE_BLOCKED']]);
});

test('赠品文案只提示，不增减实际配件，不改数量或推断赠品属性',()=>{
 const preview=row=>companyDifference({shop,productIds:['link'],rows:[row],sources,company:[],revision:'fixture'}).products[0];
 const result=preview({...config,benefits:[{text:'另外附赠测试键盘'},{text:'赠送两个风扇'}]});
 assert.ok(result.bundle);
 assert.deepEqual(result.bundle,preview(config).bundle);
 const notes=result.skus[0].issues.filter(i=>i.code==='GIFT_UNMAPPED');
 assert.equal(notes.length,2);
 assert.ok(notes.every(i=>!i.blocking));
});

test('多 SKU 只要任一实际出货、ERP 名称、赠品标记、价格、分期或保存版本不符就拒绝整份',()=>{
 const cases=[
  [{actualParts:undefined},sources,/实际 BOM/],
  [{actualParts:[{...actual[0],gift:false,isGift:true}]},sources,/赠品/],
  [{nasVersion:undefined},sources,/保存版本/],
  [{price:null},sources,/到手价/],
  [{installment:'四期'},sources,/分期/],
  [{},sources.map(source=>({...source,erpName:undefined})),/ERP 原名/],
 ];
 for(const [extension,catalog,reason] of cases){
  const other={...config,id:'second',skuId:'000124',addons:null,...extension};
  const [result]=companyDifference({shop,productIds:['link'],rows:[config,other],
   sources:catalog,company:[],revision:'fixture'}).products;
  assert.equal(result.status,'conflict');
  assert.equal(result.bundle,null);
  const row=result.skus.find(row=>row.configId==='second');
  assert.match(row.reason??row.issues.map(item=>item.message).join('、'),reason);
 }
});

test('本机模拟按 SPU 发送 REST 请求，逐项回执并排除跳过或阻断',async()=>{
 const retryNotNeeded={...config,id:'other',productId:'other',spu:'000009'};
 const draft={...config,id:'draft',productId:'draft',spu:'000010',productDraft:true};
 const conflict={...config,id:'bad',productId:'bad',spu:'000011',actualParts:[]};
 const preview=legacySimulationFixture([config,retryNotNeeded,draft,conflict]);
 const requests=[];
 const result=await sendSimulatedCompanyProducts(preview,async request=>{
  assert.equal(request.method,'POST');
  assert.equal(decodeURIComponent(new URL(request.url).pathname),'/rest/v1/商品管理');
  assert.equal(request.headers.get('Prefer'),'return=representation');
  const body=await request.clone().json();
  requests.push(body);
  assert.equal(body.店铺名称,'DY-英特尔官方旗舰店');
  assert.ok(!Object.hasOwn(body,'店铺ID'));
  const sku=body.SKU信息['000123'];
  assert.ok(!Object.hasOwn(sku,'当前ERP利润'));
  assert.deepEqual(sku.SKU明细[0].升级项.map(item=>item.升级价差),[199.5,0]);
  return body.SPU编码==='000009'?Response.json({code:'SAMPLE_REJECTED'},{status:422}):
   await receiveSimulatedCompanyProduct(request);
 });
 assert.deepEqual(requests.map(body=>body.SPU编码),['000008','000009']);
 assert.deepEqual(result.results.map(row=>[row.state,row.status]),[
  ['accepted',201],['failed',422],['skipped',undefined],['blocked',undefined],
 ]);
 assert.equal(result.mode,'local-simulation');
});

test('模拟接收端返回与发送内容不一致时，结果不能记为成功',async()=>{
 const preview=legacySimulationFixture([config]);
 const result=await sendSimulatedCompanyProducts(preview,async()=>Response.json([{SPU编码:'99999'}],{status:201}));
 assert.equal(result.results[0].state,'failed');
 assert.equal(result.results[0].code,'INVALID_RESPONSE');
});


test('按精确货号补公司库存原名，保留已有展示名并拒绝冲突和前导零错配',()=>{
 const data=sources.map(s=>({...s,erpName:s.goodsId==='500'?s.erpName:null}));
 const inventory=new Map([
  ['501',{status:'verified',name:'公司内存原名'}],
  ['799',{status:'verified',name:'公司升级原名'}],
  ['0501',{status:'verified',name:'前导零货号'}],
 ]);
 const result=generateCompanySku(config,sourceLookup(data,shop,inventory));
 const [memory,fan]=result.value.SKU明细;
 assert.equal(memory.商品名称,'公司内存原名');
 assert.equal(memory.展示名称,'手工内存展示');
 assert.equal(fan.商品名称,'ERP 风扇原名');
 assert.equal(memory.升级项[0].升级配置[1].商品名称,'公司升级原名');
 assert.equal(memory.升级项[0].升级配置[1].展示名称,'new');
 assert.equal(result.issues[0].level,'info');
 const unavailable=generateCompanySku(config,sourceLookup(data,shop,new Map([['501',{status:'conflict'}],['0799',inventory.get('799')]])));
 assert.equal(unavailable.value.SKU明细[0].商品名称,null);
 assert.equal(unavailable.value.SKU明细[0].升级项[0].升级配置[1].商品名称,null);
 assert.ok(unavailable.issues.some(i=>i.goodsId==='501'&&i.reason==='conflict'));
});

test('营销福利、明确实际赠品和未绑定赠送说明保持独立',()=>{
 const row={...config,price:0,benefits:[{text:'免费上门服务'},{text:'另外附赠键鼠'}],parts:[
  config.parts[0],{...config.parts[1],name:'赠送风扇'},
 ]};
 const result=generateCompanySku(row,lookup);
 assert.deepEqual(result.value.SKU明细.map(x=>x.是否赠品),[false,true]);
 assert.deepEqual(result.issues.map(i=>[i.code,i.sourceText,i.level]),[
  ['BENEFIT_COPY','免费上门服务','info'],['GIFT_UNMAPPED','另外附赠键鼠',undefined],
 ]);
});

test('同一槽位已有有效普通加购时，未关联的标价文案仍待核，规格和营销说明作为信息',()=>{
 const row={...config,parts:[
  {...config.parts[0],upgrade:'【+240元升更大规格】'}, {...config.parts[1],upgrade:'【风扇+2 个】'},
 ]};
 const result=generateCompanySku(row,lookup);
 assert.equal(result.upgrades,2);
 assert.ok(result.issues.some(i=>i.code==='UPGRADE_PRICED_NO_PLAN'&&i.sourceText.includes('+240元')));
 assert.ok(result.issues.some(i=>i.code==='UPGRADE_COPY_ONLY'&&i.level==='info'&&i.sourceText.includes('风扇')));
 const freeRow={...row,parts:[row.parts[0],{...row.parts[1],upgrade:'【可免费更换白色风扇】'}]};
 assert.ok(generateCompanySku(freeRow,lookup).issues.some(i=>i.code==='UPGRADE_FREE_NO_PLAN'&&i.level!=='info'));
});

test('同一 SPU 与店名的回执若改了配件字段，不能记为模拟成功',async()=>{
 const preview=legacySimulationFixture([config]);
 const result=await sendSimulatedCompanyProducts(preview,async req=>{
  const body=await req.json();
  body.SKU信息['000123'].SKU明细[0].n=88;
  return Response.json([body],{status:201});
 });
 assert.equal(result.results[0].code,'INVALID_RESPONSE');
});
