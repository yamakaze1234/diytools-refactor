import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {companyStoreIds,companyStoreNames} from './cq360-test-contract.mjs';
import {generateCompanyShipmentSku,generateCompanySku,shipmentDocumentIssue,sourceLookup,validCode} from './cq360-sku-detail.mjs';
import {nasVersionNumber} from '../../../apps/desktop/public/workbench/nas-detail-cache.js';
import {isLegacyTemplateConfig} from '../../../apps/desktop/public/workbench/template-library.js';

// 这里只投影工作台负责的业务字段。成本、利润、导入原文和公司自有字段的值都不进入预览。
export const shipmentWriteBlock='公司保存按整 SPU 替换，现有契约未保证省略升级项或公司自有字段时保留原值，实际写入已阻断。';
const spuFields=['SPU名称'];
const shipmentFields=['goods_id','n','商品名称','展示名称','是否赠品'];
// 工作台 price 是到手价。SKU价格、基准价、补贴和库存沿用公司侧维护口径。
const skuFields=['SKU名称','到手价','分期','SKU明细'];
const missingCode=value=>value==null||typeof value==='string'&&value.trim()==='';
const skipped=(row,reason)=>({sku:missingCode(row.skuId)?null:row.skuId,
  configId:row.id,configName:row.name,state:'skipped',reason,fields:[]});
const excluded=row=>isLegacyTemplateConfig(row)?'主机模板配置':
  row.productDraft||row.emptyLinkDraft?'草稿或占位配置':null;
const inputFields=['parts','actualParts'];
const fieldLabel={parts:'展示配件',actualParts:'实际 BOM'};
// 只核验出货所需字段。展示配件不能代替缺失的实际出货正文。
export function hasCompanySavedInput(snapshot){
  return snapshot.complete===true&&Array.isArray(snapshot.sources)&&Array.isArray(snapshot.configs)&&
    snapshot.configs.every(row=>excluded(row)||!validCode(row.spu)||!validCode(row.skuId)||
      !row.savedInputError&&nasVersionNumber(row.nasVersion)&&!shipmentDocumentIssue(row));
}
export function importedCompanyInput(samples,shop,provenance){
 const originals=new Map();
 const input=samples?.shops?.[shop]?.configurations;
 for(const row of input??[])
  originals.set(row.id,originals.has(row.id)?null:row);
 const confirmed=Array.isArray(input)&&createHash('sha256').update(JSON.stringify(input)).digest('hex')===provenance;
 return row=>{
  if(samples?.scope!=='saved-three-shop-export')return '当前导入缺少整店保存清单，无法证明整条 SPU 的 SKU 覆盖。';
  if(!confirmed)return '原导入清单与本店已登记的样本指纹不符。';
  if(row.savedFull===true)return null;
  const source=originals.get(row.id);
  if(!source||source.shopId!==shop||source.productId!==row.productId||source.spu!==row.spu||source.skuId!==row.skuId)
   return '没有同店、同链接、同 SPU/SKU 的导入来源或当前版本完整保存凭证。';
  if(row.nasVersion!=='1')return '当前版本不是导入初版，也没有该版本的完整保存凭证。';
  const missing=inputFields.filter(field=>!Array.isArray(source[field]));
  if(missing.length)return '原导入缺少'+missing.map(field=>fieldLabel[field]).join('、')+'，投影补出的空列表不能证明原文为空。';
  // 导入内核只接受明确字段；原始出货货号/数量不可借助旧导入器的默认值补齐。
  if(source.actualParts.some(part=>!part||typeof part!=='object'||part.goodsId&&(!Number.isSafeInteger(part.qty)||part.qty<=0)))
   return '原导入缺少可核实的出货数量。';
  return null;
 };
}
function links(rows){
  const byProduct=new Map();
  for(const row of rows){
    if(!byProduct.has(row.productId))byProduct.set(row.productId,[]);
    byProduct.get(row.productId).push(row);
  }
  return byProduct;
}
function fields(before,after,names){
  return names.map(name=>{
    const had=!!before&&Object.hasOwn(before,name),has=!!after&&Object.hasOwn(after,name);
    const original=had?before[name]:null,value=has?after[name]:null;
    return {name,had,has,before:original,after:value,state:!before?'new':!after?'company-only':
      had===has&&isDeepStrictEqual(original,value)?'unchanged':!had?'new':'changed'};
  });
}

// 公司样本由发行包的初始快照生成，工作台保存或重开服务都不会更新这份基线。
export function companyFixture(samples){
  const result=[];
  for(const [shop,fixture] of Object.entries(samples?.shops??{})){
    if(!companyStoreIds[shop])continue;
    const lookup=sourceLookup(fixture.sources??[],shop);
    for(const rows of links(fixture.configurations??[]).values()){
      const first=rows[0];
      if(!validCode(first.spu)||rows.some(row=>row.spu!==first.spu||row.shopId!==shop))continue;
      const bound=rows.filter(row=>validCode(row.skuId)&&!excluded(row));
      if(!bound.length||new Set(bound.map(row=>row.skuId)).size!==bound.length)continue;
      const sku=Object.fromEntries(bound.map(row=>[row.skuId,
        generateCompanySku(row,lookup).value??{SKU名称:row.shortName||row.name,到手价:row.price??null}]));
      const [code]=Object.keys(sku);
      const prior=sku[code];
      prior.到手价=typeof prior.到手价==='number'?prior.到手价+100:99;
      prior.内部备注='模拟公司字段保留';
      prior.SKU价格=prior.到手价+50;
      prior.当前ERP利润=123456.78;
      // 三规格样本保留一个完全不变的规格，最后一个演示 NAS 新增规格。
      const codes=Object.keys(sku);
      if(codes.length>=3)delete sku[codes.at(-1)];
      const reserved='990000000000000000000000000001';
      if(!Object.hasOwn(sku,reserved))sku[reserved]={SKU名称:'公司独立规格（演示保留）',SKU价格:999,到手价:949,分期:'无分期',SKU明细:[]};
      result.push({店铺ID:companyStoreIds[shop],SPU编码:first.spu,SPU名称:first.product||first.name,类型:'整机',SKU信息:sku,公司维护状态:'保留'});
    }
  }
  return result;
}
function companyShipment(sku){
  if(!Array.isArray(sku?.SKU明细))return sku;
  const detail=sku.SKU明细.map(part=>Object.fromEntries(shipmentFields.filter(key=>Object.hasOwn(part??{},key))
    .map(key=>[key,part[key]])));
  return {...sku,SKU明细:detail};
}

function existingUpgrades(product){
  return Object.values(product?.SKU信息??{}).reduce((count,sku)=>count+
    (Array.isArray(sku?.SKU明细)?sku.SKU明细.reduce((n,row)=>n+(Array.isArray(row?.升级项)?row.升级项.length:0),0):0),0);
}

export function companyDifference({shop,productIds,rows,sources=[],inventoryNames=new Map(),company,revision,inputIssue=null}){
  const mapped=companyStoreIds[shop],grouped=links(rows),products=[],lookup=sourceLookup(sources,shop,inventoryNames);
  const storeName=companyStoreNames[shop];
  for(const productId of productIds){
    const candidates=grouped.get(productId)??[];
    const crossShop=candidates.some(row=>row.shopId!==shop);
    // 缺绑定只跳过，已保存的非空坏码及店铺/SPU 冲突仍需核对。
    if(candidates.length&&!crossShop&&candidates.every(row=>missingCode(row.spu))){
      products.push({productId,spu:null,warnings:[],fields:[],
        skus:candidates.map(row=>skipped(row,'链接未绑定 SPU')),bundle:null,protectedFields:0,status:'skipped'});
      continue;
    }
    const spUs=[...new Set(candidates.map(row=>row.spu))];
    const valid=spUs.length===1&&validCode(spUs[0]);
    const spu=valid?spUs[0]:null,warnings=[];
    if(!candidates.length)warnings.push('找不到已保存的活动链接，可能已归档或更换店铺。');
    else if(!valid)warnings.push('链接 SPU 编码无效，或同链接的 SPU 绑定不一致。');
    if(crossShop)warnings.push('链接包含不属于本店的配置。');
    const existing=spu?company.filter(row=>row.SPU编码===spu):[];
    const matched=existing.filter(row=>row.店铺ID===mapped);
    if(existing.some(row=>row.店铺ID!==mapped))warnings.push('公司端同 SPU 出现在其他店铺，店铺归属冲突。');
    if(matched.length>1)warnings.push('公司端存在重复 SPU，无法确定原值。');
    const old=matched.length===1?matched[0]:null;
    const duplicateSpu=spu&&rows.some(row=>row.productId!==productId&&row.spu===spu);
    if(duplicateSpu)warnings.push('NAS 同店有多条链接使用相同 SPU。');
    if(!valid||crossShop||duplicateSpu||matched.length>1||existing.length!==matched.length){
      const skus=candidates.map(row=>({sku:row.skuId??null,configId:row.id,configName:row.name,state:'conflict',fields:[]}));
      products.push({productId,spu,warnings,fields:[],skus,bundle:null,protectedFields:0,status:'conflict'});
      continue;
    }
    const identities=new Map();
    const unmatched=[];
    const excludedSku=new Set();
    for(const row of candidates){
      if(missingCode(row.skuId)){
        unmatched.push(skipped(row,'配置未绑定 SKU'));continue;
      }
      if(!validCode(row.skuId)){
        unmatched.push({sku:row.skuId,configId:row.id,configName:row.name,state:'conflict',fields:[],
          issues:[{location:'SKU编码',message:'已保存的 SKU 编码无效',blocking:true}]});continue;
      }
      const reason=excluded(row);
      if(reason){unmatched.push(skipped(row,reason));excludedSku.add(row.skuId);}
      // 排除项仍参加绑定冲突检查，避免与合格 SKU 共享同一真实编号。
      identities.set(row.skuId,[...(identities.get(row.skuId)??[]),row]);
    }
    const eligible=[...identities.values()].flat().filter(row=>!excluded(row));
    if(eligible.length>500)warnings.push('本链接超过 500 个已绑定 SKU，无法生成完整规范候选。');
    if(eligible.length&&!storeName)warnings.push('未识别公司正式店铺名称。');
    const comparison=[...unmatched];
    const payload={};
    for(const key of new Set([...identities.keys(),...Object.keys(old?.SKU信息??{})])){
      const matches=identities.get(key)??[];
      if(matches.length>1){
        comparison.push({sku:key,state:'conflict',fields:[],configName:matches.map(row=>row.name).join('、'),
          configId:matches.map(row=>row.id).join('、'),issues:[{location:'SKU编码',message:'本店同 SPU 的 SKU 重复',blocking:true}]});continue;
      }
      if(excludedSku.has(key))continue;
      const row=matches[0];
      const reason=row&&(row.savedInputError||shipmentDocumentIssue(row)||
        (!nasVersionNumber(row.nasVersion)?'缺少可核对的配置保存版本。':inputIssue?.(row)));
      if(reason){
        comparison.push({sku:key,configId:row.id,configName:row.name,nasVersion:row.nasVersion,state:'conflict',fields:[],reason});
        continue;
      }
      const generated=row?generateCompanyShipmentSku(row,lookup):null;
      const before=old?.SKU信息?.[key],after=generated?.value??null;
      if(after)payload[key]=after;
      // 公司独有 SKU 的原始字段只计保护项，避免把未知公司明细或利润带出。
      const compared=after?fields(companyShipment(before),after,skuFields):[];
      comparison.push({sku:key,state:!after?'company-only':!before?'new':compared.some(field=>field.state!=='unchanged')?'changed':'unchanged',
        ...(row?{configId:row.id,configName:row.name,nasVersion:row.nasVersion,issues:generated.issues,
          rows:generated.rows,gifts:generated.gifts,...(!after?{state:'conflict'}:{})}:{}),
        protectedFields:before?Object.keys(before).filter(name=>!skuFields.includes(name)).length:0,fields:compared});
    }
    const bound=eligible;
    const names=[...new Set(bound.map(row=>row.product).filter(name=>typeof name==='string'&&name.trim()))];
    if(bound.length&&(names.length!==1||bound.some(row=>row.product!==names[0])))warnings.push('参与校验的配置缺少 SPU 名称或名称不一致。');
    const next=names.length===1?{SPU名称:names[0]}:null;
    const blocked=warnings.length>0||comparison.some(row=>row.state==='conflict');
    const bundle=!blocked&&next&&Object.keys(payload).length?{店铺名称:storeName,SPU编码:spu,...next,SKU信息:payload}:null;
    products.push({productId,spu,warnings,fields:next?fields(old,next,spuFields):[],skus:comparison,bundle,
      existingUpgradeItems:existingUpgrades(old),
      protectedFields:old?Object.keys(old).filter(name=>![...spuFields,'SPU编码','店铺ID','SKU信息'].includes(name)).length:0,
      status:blocked?'conflict':!bundle?'skipped':!old?'new':
        comparison.some(row=>row.state==='new'||row.state==='changed'||row.state==='company-only')||
        fields(old,next,spuFields).some(row=>row.state!=='unchanged')?'changed':'unchanged'});
  }
  return {shop,companyStoreId:mapped,revision,status:'preview-only',basis:'nas-saved',
    shipmentOnly:true,writeBlocked:true,writeBlockReason:shipmentWriteBlock,products};
}
