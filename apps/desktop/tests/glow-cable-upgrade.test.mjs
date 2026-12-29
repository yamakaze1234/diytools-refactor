import test from 'node:test';
import assert from 'node:assert/strict';
import {copyText,posterParts} from '../public/workbench/core.js';
import {displayUpgrade} from '../public/workbench/memory-upgrade.js';
import {displayedAddon,glowCaseWarnings,withUpgradeHardware} from '../public/workbench/hardware-upgrade.js';
import {addonAutoState,setAutoHiddenAddon} from '../public/workbench/continuous-workbench.js';
import {choiceText} from '../public/workbench/addon-data.js';
import {projectShop} from '../../../services/nas-api/src/lan-sales-snapshot.mjs';
import {createLiteMaintenanceAddonProjection} from '../public/workbench/lite-maintenance-addons.js';

const fixture=(from='44360',to='113933',shopId='intel')=>{
 const choices=[
  {id:'bound',goodsId:to,qty:1,enabled:true,label:'升级 全套定制三代霓虹发光线（主板+显卡'+(from==='79908'?'':'）'),priceCents:27900},
  {id:'fan',goodsId:'666',qty:1,enabled:true,label:'灯条及风扇',priceCents:5900}
 ];
 const text=choices.map(choiceText).join('');
 const parts=[{slot:'配件1',name:'电源延长线',goodsId:from,sourceId:'wire',lineId:'wire',qty:1,upgrade:text},
  {slot:'机箱',name:'小机箱',goodsId:'123',lineId:'case',qty:1,hardwareOverrides:{caseBoards:['MATX','ITX']}},
  {slot:'主板',name:'ITX 主板',goodsId:'1234',qty:1,lineId:'board'}];
 return {id:'c',shopId,productId:'link',product:'合成测试',spu:'3825756206690075040',skuId:'1188123456789100001',
  name:'配置1',price:1000,workspaceOrder:1,parts,actualParts:structuredClone(parts),addons:[{sourceId:'wire',text,choices,followPolicy:'snapshot'}]};
};
// 按规范槽位排序后主板、机箱会排在配件1前，按行标识定位测试用的延长线行。
const visible=c=>displayUpgrade(posterParts(c).find(p=>p.lineId==='wire'),c);
const project=c=>{
 const [sale]=projectShop(c.shopId,[{configuration_id:c.id,document:c,workspace_order:1,spu:c.spu,version:'7',workbench_price_cents:'100000'}],[],[]);
 const lite=createLiteMaintenanceAddonProjection(c.shopId,[],[])(c);
 assert.deepEqual(lite.addons,sale.addons);
 assert.equal(sale.display_parts.find(p=>p.slot==='配件1')?.upgrade_text,visible(c));
 return sale;
};
test('黑白延长线仅过滤绑定升级，三店销售与轻量投影一致，原文、实际配件和勾选不变',()=>{
 for(const shopId of ['intel','gigabyte','jonsbo'])for(const [from,to] of [['44360','113933'],['41283','113933'],['79908','113932'],['77086','113932']]){
  const c=fixture(from,to,shopId),before=structuredClone(c),raw=copyText([c],'parts');
  assert.equal(addonAutoState(c,c.parts[0]).mode,'partial');
  assert.equal(visible(c),'【+59元灯条及风扇】');
  assert.deepEqual(project(c).addons.map(a=>a.items[0].goods_id),['666']);
  assert.deepEqual(c,before);
  setAutoHiddenAddon(c,'配件1',true,[]);
  const restored=JSON.parse(JSON.stringify(c));
  assert.equal(visible(restored),before.parts[0].upgrade);
  assert.equal(project(restored).addons.length,2);
  restored.actualParts[1].hardwareOverrides.caseBoards=['ITX'];
  assert.equal(visible(restored),'【+59元灯条及风扇】');
  restored.actualParts[1].hardwareOverrides.caseBoards=['ATX'];
  assert.equal(visible(restored),before.parts[0].upgrade);
  restored.parts[0].overviewAddonHidden=true;
  assert.equal(visible(restored),'');
  assert.equal(copyText([restored],'parts'),raw);
 }
});
test('换箱、人工覆盖、绑定变化与组合按实际机箱重判，未知待核，独立加购与正配不变',()=>{
 const c=fixture(),box=c.actualParts[1],part=c.parts[0];
 box.hardwareFacts={caseBoards:['ATX']};
 assert.doesNotMatch(visible(c),/发光线/);
 delete box.hardwareOverrides;
 assert.match(visible(c),/发光线/);
 delete box.hardwareFacts;
 box.name='MINI 机箱 ATX电源';
 assert.equal(glowCaseWarnings(c).length,1);
 assert.match(visible(c),/发光线/);
 box.erpSpec='支持 E-ATX 主板';
 assert.equal(glowCaseWarnings(c).length,0);
 assert.match(visible(c),/发光线/);
 box.erpSpec='支持 M-ATX 主板';
 assert.doesNotMatch(visible(c),/发光线/);
 setAutoHiddenAddon(c,'配件1',true,[]);
 const addon=c.addons[0];
 addon.choices[0].label='套装异文';
 assert.doesNotMatch(displayedAddon(addon,c).text,/套装异文/);
 assert.doesNotMatch(visible(c),/发光线/);
 const other={...addon,sourceId:'independent'};
 assert.match(displayedAddon(other,c).text,/套装异文/);
 const combo={sourceId:'wire',items:[{goodsId:'113933'},{goodsId:'667'}],text:'组合含线材和风扇'};
 assert.equal(displayedAddon(combo,c).text,'');
 const batch=withUpgradeHardware(c,[{shopId:c.shopId,goodsId:'123',name:box.name,hardwareOverrides:{caseBoards:['ATX']}}]);
 assert.match(displayedAddon(batch.addons[0],batch).text,/套装异文/);
 part.goodsId='113933';
 assert.match(displayedAddon(addon,c).text,/套装异文/);
});
test('技嘉历史无键文案分段隐藏，不生成报价或改写 BOM',()=>{
 for(const [spu,count] of [['3825756206690075040',14],['3851324118943269313',10]])for(let i=0;i<count;i++){
  const c=fixture('79908','113932','gigabyte');c.spu=spu;c.id+='-'+i;c.addons=[];
  const before=structuredClone(c);
  assert.equal(visible(c),'【+59元灯条及风扇】');
  assert.deepEqual(project(c).addons,[]);
  assert.deepEqual(c,before);
 }
});

import {chromium} from 'playwright';
import {readFile} from 'node:fs/promises';

test('预览、配置长图与独立 SKU 图复用同一可见文案',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage();
  await page.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.host!=='test.invalid')return route.abort();
   if(url.pathname==='/')return route.fulfill({body:'<body></body>',contentType:'text/html'});
   return route.fulfill({body:await readFile(new URL('../public/workbench'+url.pathname,import.meta.url)),contentType:'application/javascript'});
  });
  await page.goto('https://test.invalid/');
  const report=await page.evaluate(async c=>{
   const {renderPoster}=await import('/poster.js');
   const {modulesDefault}=await import('/core.js');
   const results=[];
   for(const [layout,interactive] of [['long',true],['long',false],['square',false]]){
    const {canvas,textRegions}=await renderPoster({...c,caseVisible:false,modules:modulesDefault(),layout,showUpgrades:true,skuExportMode:'dedicated',skuMode:'dedicated'},1000,{interactive});
    results.push({text:textRegions.filter(r=>r.key.endsWith('.upgrade')).map(r=>r.value),size:(await new Promise(done=>canvas.toBlob(done))).size});
   }
   return results;
  },fixture());
  for(const output of report){
   assert.deepEqual(output.text,['【+59元灯条及风扇】']);
   assert.ok(output.size>0);
  }
 }finally{await browser.close();}
});

test('并列同槽位按来源过滤无键文字、结构化子项和实际销售选项',async()=>{
 const c=fixture();
 const other={slot:'配件1',name:'普通配件',sourceId:'other',lineId:'other',goodsId:'777',qty:1,upgrade:'【独立风扇】'};
 c.parts.push(other);c.actualParts.push(structuredClone(other));
 assert.deepEqual(project(c).addons.map(a=>a.items[0].goods_id),['666']);
 const {overviewAddonContext}=await import('../public/workbench/overview-special-addon.js');
 const overview=overviewAddonContext(c);
 assert.deepEqual(overview.byPart.get('wire').offers.map(row=>row.items[0].goodsId),['666']);
 const plain={sourceId:'wire',text:c.parts[0].upgrade};
 c.addons=[plain];
 assert.equal(displayedAddon(plain,c,'配件1').text,'【+59元灯条及风扇】');
 c.addons=[];
 assert.equal(visible(c),'【+59元灯条及风扇】');
 assert.equal(displayUpgrade(posterParts(c).at(-1),c),'【独立风扇】');
});
