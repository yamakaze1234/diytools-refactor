
import {createHash,timingSafeEqual} from 'node:crypto';
import {effectiveCosts} from './live-store.mjs';
import {readSalesShops,salesPackageCache,skuCode} from './lan-sales-snapshot.mjs';
import {moneyCents,sameTaxCents} from '../../../apps/desktop/public/workbench/pricing.js';

const digest=value=>createHash('sha256').update(value).digest();
const stamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}/.test(value)&&Number.isFinite(Date.parse(value))?Date.parse(value):-Infinity;
const dated=value=>Number.isFinite(value)?new Date(value).toISOString():null;
const present=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&moneyCents(value)!==null;
const newer=(a,b)=>a.at===b.at?a.order-b.order:b.at-a.at;

const nameText=value=>typeof value==='string'?value.trim():'';

export function hostTaxItems(byShop,namesByGoods=new Map()){
 const map=new Map();
 // 只比较人工价；并列保留英特尔、技嘉、乔思伯的顺序。
 for(const [order,rows] of byShop.entries()){
  for(const {goodsid,document:d} of rows){
   if(!skuCode(goodsid)||d.nasManualTax!==true||d.nasProvisionalTax===true||!present(d.tax))continue;
   const marker=d.globalTax;
   const globalAt=marker&&sameTaxCents(marker.value,d.tax)?stamp(marker.at):-Infinity;
   const item={value:d.tax,at:Math.max(stamp(d.taxUpdatedAt),globalAt),order,
    name:nameText(d.erpName)||nameText(d.name)};
   const candidates=map.get(goodsid)??[];
   candidates.push(item);
   map.set(goodsid,candidates);
  }
 }
 return [...map.keys()].sort().map(goods_id=>{
  const candidates=map.get(goods_id),winner=candidates.sort(newer)[0],cost_cents=moneyCents(winner.value);
  const name=winner.name||nameText(namesByGoods.get(goods_id))||goods_id;
  return {goods_id,name:Array.from(name).slice(0,80).join(''),cost_cents,price_yuan:cost_cents/100,basis:'manual_tax',
   updated_at:dated(winner.at),has_shop_diff:candidates.some(row=>!sameTaxCents(row.value,winner.value))};
 });
}

// 同一读事务内比较成本行版本，再按需取完整文档，避免检查与读数跨版本。
async function costFingerprint(db,shop){
 const {rows:[row]}=await db.query(`SELECT
  (SELECT md5(string_agg(jsonb_build_array(goodsid,version)::text,',' ORDER BY goodsid))
   FROM intel_live.costs WHERE owner_shop=$1 OR owner_shop='shared' OR shared) AS base,
  (SELECT md5(string_agg(jsonb_build_array(goodsid,version)::text,',' ORDER BY goodsid))
   FROM intel_live.intel_cost_overrides) AS overrides`,[shop]);
 return JSON.stringify([row.base,row.overrides]);
}

export function createManualTaxReader(databases){
 const byShop=new Map();
 let content,inFlight;
 async function read(){
  const stores=await readSalesShops(databases,async(db,shop)=>{
   const fingerprint=await costFingerprint(db,shop);
   const cached=byShop.get(shop);
   return [shop,cached?.fingerprint===fingerprint?cached:{fingerprint,rows:await effectiveCosts(db,shop,null,true)}];
  });
  if(content&&stores.every(([shop,store])=>byShop.get(shop)===store))return content;
  const rows=stores.map(([,store])=>store.rows);
  let items=hostTaxItems(rows);
  const missing=items.filter(item=>item.name===item.goods_id).map(item=>item.goods_id);
  if(missing.length){
   // 只读人工价中仍缺名称的货号，跨店按固定顺序回退到未删除的来源。
   const groups=await readSalesShops(databases,async(db,shop)=>(await db.query(`SELECT DISTINCT ON (goodsid) goodsid,name
    FROM intel_live.sources WHERE goodsid=ANY($1::text[]) AND (owner_shop=$2 OR owner_shop='shared' OR shared)
    AND attrs->>'deletedAt' IS NULL AND btrim(name)<>'' ORDER BY goodsid,version DESC,source_id`,[missing,shop])).rows);
   const names=new Map();
   for(const group of groups)for(const row of group)if(!names.has(row.goodsid))names.set(row.goodsid,row.name);
   items=hostTaxItems(rows,names);
  }
  // 只有三店查询都成功才推进指纹。
  for(const [shop,store] of stores)byShop.set(shop,store);
  content={count:items.length,items};
  return content;
 }
 return async()=>{
  const current=inFlight??=read();
  try{return await current;}finally{if(inFlight===current)inFlight=null;}
 };
}

export function createInternalHostTax(databases,token,{readManual=createManualTaxReader(databases),...options}={}){
 const expected=digest(token);
 const cache=salesPackageCache(readManual,{refreshMs:15000,...options});
 return {
  // 对固定长度摘要做恒时比对，不将 Token 放进日志、响应或通用认证层。
  authorized(header){
   const match=/^Bearer ([A-Za-z0-9._~+/=-]+)$/i.exec(header??'');
   return timingSafeEqual(digest(match?.[1]??''),expected)&&!!match;
  },
  latest:cache.latest,
 };
}
