// 原 ERP 页面共用表单及差异表；本适配器只管理受限只读预览和已确认的 NAS 写计划。
import {planNasErpRows,planSharedCostSync,sharedCostGoods} from './nas-cost-overlay.js';
import {REPAIRED_HOST_COST} from './maintenance-workbook.js';

// 输出源查询独立于同步计划，找新品时无需先在工作区建立成本记录。
export async function lookupNasSourceProduct(read,goodsId){
 const {saved}=await read('erp-status');
 // 没有本店连接时，在原生选择器中临时选用已保存的连接。
 const result=await read(saved?'erp':'erp-saved',[goodsId]);
 if(result.cancelled)return {cancelled:true};
 return {row:result.rows.find(row=>row.goodsId===goodsId)};
}

export function createNasErpUiAdapter({read,snapshot,readSyncSnapshot,sharedTaxes=Boolean(readSyncSnapshot),shopId,context,apply,shopName='英特尔',now=()=>Date.now(),id=()=>crypto.randomUUID(),companyLocalEdits=false,partTypes=null}){
 const plans=new Map();
 let layout={sheet:REPAIRED_HOST_COST.sheet,goodsColumn:13,taxColumn:26};
 const settings=fields=>({mode:'nas',path:'',...layout,...fields});
 async function preview(kind,mode,input){
  if(readSyncSnapshot&&(kind==='erp'||sharedTaxes)){
   const stamp=context(),before=await readSyncSnapshot(),goods=sharedCostGoods(before);
   if(!goods.length)throw Error('三店没有可同步的商品 ID。');
   const source=await read(mode,goods,input,undefined,kind==='erp');
   if(source.cancelled)return {cancelled:true};
   // 三店共用计划要求同一货号有统一类别。公司大分类不能替代工作台原类别。
   if(kind==='erp'&&source.companyErp){
    source.rows=source.rows.flatMap(row=>{
     const existing=Object.values(before.stores).map(store=>store[row.goodsId]).filter(Boolean);
     const categories=new Set(existing.map(item=>item.erpCategory).filter(v=>v!==undefined));
     // 服务端要求同一货号的类别、名称及编码合法；异常仅跳过该货号。
     if(categories.size>1||[row.name,row.sku].some(v=>v.length>512||/[\x00-\x1f\x7f]/.test(v))||
        row.erp>100000000000||[row.stockAvailable,row.stockIncomingAvailable].some(v=>Math.abs(v)>Number.MAX_SAFE_INTEGER))return [];
     const [erpCategory=null]=categories;
     return [{...row,erpCategory}];
    });
    if(!source.rows.length)throw Error('三店货号分类或库存字段异常，已保留原数据。');
   }
   const plan=planSharedCostSync(before,source.rows,kind,shopId),key=id();
   // 每个货号只归类一次，三店差异分别展示。筛选不改动提交计划。
   // SQL 同样沿用正式差异表及筛选；只给展示行补分类，不重写 SQL 原始计划。
   const classified=kind==='erp'&&(source.companyErp===true||typeof partTypes==='function');
   if(classified){
    const classify=partTypes?.(),types=new Map();
    for(const row of source.rows){
     types.set(row.goodsId,classify?.(row.goodsId,row)||row.erpCategory||'其他配件');
    }
    for(const item of plan.examples)item.partType=types.get(item.goodsId);
   }
   plans.set(kind,{id:key,at:now(),stamp,changes:plan.changes,protectedCount:plan.protectedRows.length,autoFollow:plan.autoFollowRows.length});
   return {id:key,...(classified?{priceVisible:true}:{}),source:source.settings||input?.settings,total:source.rows.length,matched:source.rows.length,
    unmatched:plan.missing,unknown:kind==='erp'?source.rows.filter(row=>row.stockAvailable===null).length:0,
    changes:plan.examples,examples:plan.examples.slice(0,80),changed:plan.changes.length,
    invalidCount:source.invalidCount||0,protectedCount:plan.protectedRows.length,protectedRows:plan.protectedRows,autoFollowRows:plan.autoFollowRows};
  }
  const before=snapshot();
  if(!before.size)throw Error('本店没有可核对的商品 ID。');
  const stamp=context(),partType=kind==='erp'?partTypes?.():null;
  const source=await read(mode,[...before.keys()],input,undefined,kind==='erp');
  if(source.cancelled)return {cancelled:true};
  const at=now(),plan=planNasErpRows(source.rows,before,kind,new Date(at).toISOString(),{companyLocalEdits}),key=id();
  const table=plan.changes.map(row=>{
   const old=before.get(row.id).document;
   return kind==='erp'?{area:shopName,goodsId:row.id,name:row.fields.name||old.name,before:old.stockAvailable??null,
    ...(partType?{partType:partType(row.id,old)}:{}),
    ...(row.fields.erpCategory!==undefined&&row.fields.erpCategory!==old.erpCategory?
     {categoryBefore:old.erpCategory,categoryAfter:row.fields.erpCategory}:{}),
    after:row.fields.stockAvailable,incomingBefore:old.stockIncomingAvailable??null,incomingAfter:row.fields.stockIncomingAvailable??null,erpBefore:old.erp??null,erpAfter:row.fields.erp}:
    {goodsId:row.id,before:old.tax??null,after:row.fields.tax};
  });
  plans.set(kind,{id:key,at,stamp,changes:plan.changes,protectedCount:plan.protectedCount,autoFollow:plan.autoFollowRows.length});
  return {id:key,priceVisible:companyLocalEdits,group:input?.group,stockUpdatedAt:source.rows[0]?.stockUpdatedAt,source:source.settings||input?.settings,total:source.rows.length,matched:source.rows.length,unmatched:plan.missing,
   unknown:kind==='erp'?source.rows.filter(row=>row.stockAvailable===null).length:0,changes:table,
   examples:table.slice(0,80),changed:table.length,invalidCount:source.invalidCount||0,protectedCount:plan.protectedCount,
   protectedRows:plan.protectedRows,autoFollowRows:plan.autoFollowRows};
 }
 async function confirm(kind,input){
  const draft=plans.get(kind);
  if(!draft||draft.id!==input?.id||!draft.changes.length||draft.stamp!==context()||now()-draft.at>=600000)
   throw Error('预览已过期或工作区已变化，请重新读取预览。');
  const outcome=await apply(draft.changes,kind);
  if(!outcome)return {cancelled:true};
  const skipped=draft.protectedCount??outcome.batches?.flatMap(batch=>batch.result?.changes??[]).filter(row=>row.skipped==='manual_tax').length??0;
  plans.delete(kind);return {committed:true,skipped,autoFollow:draft.autoFollow};
 }
 return {
  sharedCosts:sharedTaxes,
  async sqlRequest(route,data){
   if(route==='credentials')return read('erp-status');
   if(route==='credentials/clear'){plans.delete('erp');return read('erp-clear');}
   // 复用已保存的 SQL 连接时不能发送空表单，原生入口只允许 erp-form 携带连接。
   if(route==='preview')return data.useSaved?preview('erp','erp',data.group?{group:data.group}:undefined):
    preview('erp','erp-form',{settings:data.settings,password:data.password,remember:data.remember});
   if(route==='apply')return confirm('erp',data);
   throw Error('不支持该 ERP 操作。');
  },
  async costRequest(route,data){
   if(route==='/api/cost-sync/settings'){
    if(data){layout={sheet:data.sheet,goodsColumn:data.goodsColumn,taxColumn:data.taxColumn};return settings({path:data.path});}
    const result=await read('tax-status');return settings(result.settings);
   }
   if(route==='/api/sql-sync/cost-file'){
    const result=await read('tax-choose');return result.cancelled?result:{path:result.settings.path};
   }
   if(route==='/api/sql-sync/cost-preview')return preview('tax-file','tax-read',layout);
   if(route==='/api/cost-sync/apply')return confirm('tax-file',data);
   throw Error('不支持该含税成本操作。');
  },
 };
}
