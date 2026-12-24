/** 统一图片导出清单生成器（schemaVersion 2）：供单链/勾选导图、批量修改导图与输出源导图共用。 */
import {sha256} from './cloud-sha256.js';

export const EXPORT_MANIFEST_SCHEMA_VERSION=2;

const SHOP_NAMES=Object.freeze({
 intel:'英特尔官方旗舰店',
 gigabyte:'技嘉旗舰店',
 jonsbo:'乔思伯官方旗舰店'
});

const cleanText=v=>typeof v==='string'?v.trim():'';

/** 统一规范化导出相对路径（仅允许相对路径、统一 / 分隔，拒绝绝对路径与 .. 越界）。 */
export function normalizeManifestRelativePath(raw){
 const s=String(raw||'').trim().replace(/\\/g,'/');
 if(!s||s.startsWith('/')||s.includes(':')||/[\x00-\x1f]/.test(s))return null;
 const segs=s.split('/');
 if(segs.some(seg=>!seg||seg==='.'||seg==='..'))return null;
 return segs.join('/');
}

/** 规范化图种与 SKU 排版模式：唯一区分配置图（config/long）与补白/专用 SKU 图（sku/square）。 */
export function normalizeExportKindAndLayout(config,fallbackSkuMode=null){
 const isSquare=config?.layout==='square'||config?.kind==='sku';
 if(isSquare){
  const rawSkuMode=cleanText(config?.skuMode||config?.skuExportMode||fallbackSkuMode);
  const skuMode=rawSkuMode==='dedicated'?'dedicated':'padded';
  return {kind:'sku',layout:'square',skuMode};
 }
 return {kind:'config',layout:'long',skuMode:null};
}

/**
 * 基于工作台内存索引与完整配置共有的稳定字段计算配置内容摘要，用于换图前校验导出后配置是否被修改。
 */
export function computeExportConfigDigest(config){
 if(!config||typeof config!=='object')return '';
 const parts=Array.isArray(config.parts)
  ? config.parts.map(pt=>[
     cleanText(pt?.slot),
     cleanText(pt?.name),
     Number.isFinite(Number(pt?.qty))?Number(pt.qty):1,
     cleanText(pt?.goodsId)
    ])
  : [];
 const payload={
  id:cleanText(config.id),
  shopId:cleanText(config.shopId),
  productId:cleanText(config.productId||config.workbenchProductId),
  spu:cleanText(config.spu),
  skuId:cleanText(config.skuId),
  name:cleanText(config.name),
  version:cleanText(config.version),
  shortName:cleanText(config.shortName),
  price:config.price==null||config.price===''?null:(Number.isFinite(Number(config.price))?Number(config.price):null),
  nasVersion:config.nasVersion!=null&&config.nasVersion!==''?String(config.nasVersion):null,
  parts
 };
 return sha256(JSON.stringify(payload));
}

/** 计算导出 PNG 字节的 SHA-256 摘要（优先 WebCrypto，兼容纯 JS 同步回退）。 */
export async function sha256HexBytes(bytes){
 const arr=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes||0);
 if(globalThis.crypto?.subtle){
  const buf=await globalThis.crypto.subtle.digest('SHA-256',arr);
  return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('');
 }
 // 极少数无 WebCrypto 环境下的字节安全摘要回退
 let bin='';
 for(let i=0;i<arr.length;i+=0x8000)bin+=String.fromCharCode(...arr.subarray(i,i+0x8000));
 return sha256(bin);
}

/** 在释放渲染画布和配置快照前，提取单张已生成图片的轻量清单条目元数据。 */
export function buildExportManifestMeta(item,{report={},sha256:digest='',width=0,height=0,bytes=0}={}){
 const file=normalizeManifestRelativePath(item?.name);
 if(!file)return null;
 const cfg=item?.config||{};
 const {kind,layout,skuMode}=normalizeExportKindAndLayout(cfg,report?.skuMode);
 const shopId=cleanText(cfg.shopId)||cleanText(report?.shopId);
 const shop=(shopId&&SHOP_NAMES[shopId])||cleanText(cfg.shop)||(shopId&&shopId===cleanText(report?.shopId)?cleanText(report?.shop):'');
 const productId=cleanText(cfg.productId||cfg.workbenchProductId);
 const spu=cleanText(cfg.spu);
 const productKey=productId||spu;
 const id=cleanText(cfg.id);
 return {
  file,
  shopId,
  shop,
  productId,
  spu,
  productKey,
  product:cleanText(cfg.product),
  id,
  config:cleanText(cfg.name),
  version:cleanText(cfg.version),
  kind,
  layout,
  skuMode,
  theme:cleanText(cfg.theme)||undefined,
  width:Number(width)||Number(report?.width)||undefined,
  height:Number(height)||undefined,
  bytes:Number(bytes)||undefined,
  configDigest:id?computeExportConfigDigest(cfg):'',
  sha256:cleanText(digest).toLowerCase()
 };
}

/**
 * 统一构造 schemaVersion 2 导出清单：仅收录实际交付成功的文件，绝不把失败、取消或目录旧残留写入清单。
 */
export function buildExportManifest({report={},deliveredItems=[],failedItems=[]}={}){
 const entries=[];
 const seenLower=new Set();
 for(const item of Array.isArray(deliveredItems)?deliveredItems:[]){
  const meta=item?.manifestMeta||buildExportManifestMeta(item,{report});
  if(!meta||!meta.file)continue;
  const lower=meta.file.toLowerCase();
  if(seenLower.has(lower))continue;
  seenLower.add(lower);
  entries.push(meta);
 }
 const shopIds=[...new Set(entries.map(e=>cleanText(e.shopId)).filter(Boolean))];
 const singleShopId=shopIds.length===1?shopIds[0]:(shopIds.length===0?cleanText(report?.shopId):'');
 const singleShopName=singleShopId
  ? (SHOP_NAMES[singleShopId]||(singleShopId===cleanText(report?.shopId)?cleanText(report?.shop):'')||entries.find(e=>e.shopId===singleShopId)?.shop||'')
  : '';
 const baseReport={...(report&&typeof report==='object'?report:{})};
 delete baseReport.entries;
 delete baseReport.shopId;
 delete baseReport.shop;
 return {
  ...baseReport,
  schemaVersion:EXPORT_MANIFEST_SCHEMA_VERSION,
  ...(singleShopId?{shopId:singleShopId,shop:singleShopName}:{shopId:null,shop:'',multiShop:shopIds.length>1}),
  createdAt:new Date().toISOString(),
  success:entries.map(e=>e.file),
  failures:(Array.isArray(failedItems)?failedItems:[]).map(item=>({name:item?.name||'',error:item?.error||''})),
  entries
 };
}
