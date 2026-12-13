// 原建表与原地更新共用同一组三店、冲突行、成本与加购样例。
import {liteWorkbookBaseline} from '../../public/workbench/lite-maintenance-workbook.js';
export const robotSettings={
 intel:{shopId:'76',extras:['29369','131060','7031','56020','50681']},
 gigabyte:{shopId:'32',extras:['29369','131060','7031','56020','186552','46383']},
 jonsbo:{shopId:'33',extras:['29369','131060','7031']},
};
export function fixture(shopId){
 const settings={coupon:400,pricingRule:{fee6:3.805,fee12:6.125,fee24:26},
  profitAlert:{bases:['tax','erp'],taxProfit:{mode:'rate',loss:0,target:5},erpProfit:{mode:'amount',loss:0,target:100}}};
 const costs=[{goodsId:'47538',name:'实际 Intel CPU',tax:500.05,erp:480.13,stockAvailable:19,stockIncomingAvailable:2},
  {goodsId:'201',name:'实际内存',tax:35.15,erp:null,stockAvailable:16,stockIncomingAvailable:5},
  {goodsId:'202',name:'扩展内存',tax:20.14,erp:0,stockAvailable:25,stockIncomingAvailable:6},
  {goodsId:'203',name:'成本库专有',tax:17.21,erp:null,stockAvailable:null,stockIncomingAvailable:7}];
 const sources=costs.map(c=>({...c,sourceId:'src-'+c.goodsId}));
 const cpu={...sources[0],slot:'CPU',qty:1};
 const special={slot:'显卡',name:'不含显卡',goodsId:'',specialComponent:true,qty:1,tax:999,erp:999};
 const bundledCooler={...special,slot:'散热',name:'预装水冷说明'};
 const legacyGpu={slot:'显卡',name:'全新Intel ARC Xe核显 支持8K 60HZ视频输出',goodsId:'0',qty:1,tax:0,erp:0};
 const display={slot:'显卡',goodsId:'999999',name:'展示图专用配件',qty:1,tax:99999,erp:99999};
 const raw=[
  [[cpu,special,bundledCooler],799.99,4,0,1],
  [[{...cpu,taxOverride:{goodsId:cpu.goodsId,base:600,value:490.03},qty:2},legacyGpu],899.99,4.1234,0,1],
  [[{...sources[1],slot:'内存',qty:'2'},{...sources[1],slot:'内存',qty:3},{...sources[2],slot:'内存',qty:1}],1155.55,0,6,2],
  [[{...sources[1],slot:'硬盘',taxOverride:{goodsId:'201',value:5.79,base:35.15},qty:2}],450.99,4.01,12,3],
  [[{...cpu,tax:'123.455',goodsId:'',erp:null}],450.95,30,24,4],
  [[],800,4,0,5],
  [[special],0,4,0,6],
  [[cpu],null,4,0,7],
  [[{...cpu,qty:'1.5'}],900,4,0,8],
  [[{...cpu,goodsId:'233',tax:null,erp:null}],900,4,0,8],
  [[cpu],999,4,0,9], [[cpu],999,4,6,9],
  [[{...cpu,tax:71.21,erp:0}],855,0,24,10],
 ];
 if(shopId==='jonsbo')raw[2][0].push({...cpu,slot:'配件6',qty:2},{...sources[2],slot:'配件7',qty:1});
 const configs=raw.map(([parts,price,rate,term,g],i)=>({id:'config-'+i,shopId,productId:'link-'+g,product:'链接 '+g,
  name:'配置'+(i+1),workspaceOrder:i,spu:(g===2?'0000123456789012':'3797123456789012')+String(g).padStart(3,'0'),
  skuId:(i===2?'0000765432109876':'3300765432109876')+String(i).padStart(3,'0'),
  shortName:i===4?'=原样文本_x0041_':'实际配置 '+i,
  nasVersion:'7',parts:[display],actualParts:parts,price,overviewFeeRate:rate,installment:term}));
 configs[4].productId='legacy:'+'链接'.repeat(130);
 configs[6].productId='LINK-2';
 const upgrade={sourceId:'new-cpu',slot:'CPU',shopId,goodsId:'1012345678901234567',name:'可售升级处理器'};
 sources.push(upgrade);
 configs[0].parts=[cpu,display];
 configs[0].addons=[{sourceId:cpu.sourceId,text:'【+299.5元升级处理器】',goodsId:upgrade.goodsId,qty:1,priceCents:29950}];
 settings.addonPacks=[{id:'cpu-pack',productId:'link-1',name:'处理器包',mode:'parts',priceCents:32000,
  copyMode:'preset',preset:'parts',customCopy:'',presetEdits:{},rules:[{kind:'replace',originalGoodsId:cpu.goodsId,slot:'CPU',
   sourceId:upgrade.sourceId,targetGoodsId:upgrade.goodsId,qtyMode:'match'}]}];
 configs.push({...configs[0],id:'archived',deletedAt:'2026-01-01'});
 const orphan={...configs[0],id:'removed',productId:'removed-link'};
 const pending=new Map([['removed',{name:'已归档改价',baseline:liteWorkbookBaseline(orphan,'nas'),cells:{price:888.88,spu:'0100000000012345678'}}]]);
 return {shopId,mode:'nas',deployment:'synthetic-desktop',configs,settings,costs,sources,pending};
}
