import {isDeepStrictEqual} from 'node:util';
import {companyStoreNames} from './cq360-test-contract.mjs';
import {validCode} from './cq360-sku-detail.mjs';

const endpoint='https://company-sync.invalid/rest/v1/'+encodeURIComponent('商品管理');

// 使用独立的内存接收端验证 REST 请求形状，不启用网络传输或持久化。
export async function receiveSimulatedCompanyProduct(request){
 if(request.url!==endpoint||request.method!=='POST')return Response.json({code:'METHOD_NOT_ALLOWED'},{status:405});
 let content;
 try{content=await request.json();}
 catch{return Response.json({code:'INVALID_REQUEST'},{status:400});}
 const valid=content&&Object.values(companyStoreNames).includes(content.店铺名称)&&
  !Object.hasOwn(content,'店铺ID')&&validCode(content.SPU编码)&&content.SPU名称&&
  content.SKU信息&&!Array.isArray(content.SKU信息)&&Object.keys(content.SKU信息).length>0;
 if(!valid)return Response.json({code:'INVALID_PRODUCT'},{status:400});
 return Response.json([content],{status:201});
}

export async function sendSimulatedCompanyProducts(preview,receive){
 const storeName=companyStoreNames[preview.shop],results=[];
 for(const product of preview.products){
  const result={productId:product.productId,spu:product.spu};
  // 实际出货预览缺少公司保留升级项的契约，不生成模拟写请求。
  if(preview.writeBlocked){
   results.push({...result,state:product.status==='skipped'?'skipped':'blocked',code:'COMPANY_SHIPMENT_WRITE_BLOCKED'});
   continue;
  }
  if(!product.bundle){
   results.push({...result,state:product.status==='conflict'?'blocked':'skipped'});
   continue;
  }
  const {SPU编码,SPU名称,类型,SKU信息}=product.bundle;
  const skus=Object.fromEntries(Object.entries(SKU信息).map(([id,sku])=>{
   const {当前ERP利润,当前核算利润,内部备注,...fields}=sku;
   return [id,fields];
  }));
  // 公司店铺使用正式名称，工作台旧 ERP 店铺编码不出现在模拟请求中。
  const payload={店铺名称:storeName,SPU编码,SPU名称,类型,SKU信息:skus};
  const request=new Request(endpoint,{method:'POST',headers:{
   'Content-Type':'application/json',Prefer:'return=representation',
  },body:JSON.stringify(payload)});
  const details={...result,skuCount:Object.keys(skus).length};
  try{
   const response=await receive(request);
   if(!response.ok){results.push({...details,state:'failed',status:response.status});continue;}
   const body=await response.json();
   const echoed=Array.isArray(body)&&body.length===1&&isDeepStrictEqual(body[0],payload);
   results.push({...details,state:echoed?'accepted':'failed',status:response.status,...(!echoed?{code:'INVALID_RESPONSE'}:{})});
  }catch{
   results.push({...details,state:'failed',code:'SIMULATION_ERROR'});
  }
 }
 return {shop:preview.shop,revision:preview.revision,mode:'local-simulation',results};
}
