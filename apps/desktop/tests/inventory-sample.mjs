// 隔离构造61个商品、436套配置，图片地址仅供定位模型校验。
import {plan as planDetailSlots,products,validate} from '../public/workbench/detail-map-model.js';
const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};

function makeProduct(pid,name,spu,v1=2,start=3,total=8){
 const rows=Array.from({length:v1},(_,i)=>({
  id:`${pid}-c${i+1}`,shopId:'intel',productId:pid,product:name+spu,spu,
  skuId:`${spu.slice(-7)}${String(i+1).padStart(2,'0')}`,
  name:`配置${i+1}`,version:'进阶版',shortName:`配置${i+1}：12490F | 无卡`,
  price:2999+i*200,nasVersion:"3",workspaceOrder:i+1,
  parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'}]
 }));
 const [p]=products(rows,SHOP_INTEL);
 const rawDetail=Array.from({length:total},(_,i)=>({
  position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_orig_${i+1}.png`,pending:false
 }));
 const rec=validate(p,{
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,workbenchProductId:pid,
  doudianProductId:spu,productId:spu,spu,actualSpu:spu,
  detected:{productId:spu,shop:SHOP_INTEL.name,spu},source:'表单',
  skus:rows.map(c=>({skuId:c.skuId,names:[c.name],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${c.skuId}.png`]})),
  specs:[],shared:[],warnings:[],loaded:total,pending:false,start,counts:[v1,0],skippedConfigIds:[],
  detail:planDetailSlots(rawDetail,start,[v1,0]).map((s,i)=>({...rawDetail[i],...s})),
  version:'v1',updatedAt:'2026-12-24T00:00:00.000Z',confirmedAt:'2026-12-24T00:00:00.000Z',reviewedDifferences:true
 });
 return {p:{...p,record:rec},rows,rec};
}


export const sample=()=>Array.from({length:61},(_,i)=>makeProduct('link'+i,'型号'+i,String(3825756206690075040n+BigInt(i)),i<9?8:7,3,13));
