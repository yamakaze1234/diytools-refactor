// 阶段二按店权限只读审计接口（/api/v1/operations/audit/*）：
// 全量 snake_case 输出，ID/货号/版本/分金额/序号字符串化，所有源时间 ISO 8601 带时区或 null；
// 绝不查询 configuration_documents 重型视图，绝不输出 design，绝不触发三店全量重载。
import {createHash} from 'node:crypto';
import {Fault} from './config.mjs';
import {effectiveCosts} from './live-store.mjs';
import {changeLogInstalled,listActorDirectory,queryConfigurationChanges,readConfigurationChangeWatermark} from './config-change-log.mjs';
import {
 chargeCents,
 DEFAULT_PRICING_RULE,
 DEFAULT_PROFIT_ALERT,
 moneyCents,
 normalizePricingRule,
 normalizeProfitAlerts,
 readInstallment,
} from '../../../apps/desktop/public/workbench/pricing.js';
import {overviewFeeRate,PROFIT_FORMULA_VERSION} from '../../../apps/desktop/public/workbench/overview-table-model.js';
import {applyNasPartCost} from '../../../apps/desktop/public/workbench/nas-effective-cost.js';
import {isSpecialComponent,normalizeSpecialComponent} from '../../../apps/desktop/public/workbench/special-components.js';
import {componentStock} from '../../../apps/desktop/public/workbench/inventory-check-data.js';

export const AUDIT_VALID_SHOPS=new Set(['intel','gigabyte','jonsbo']);
const AUDIT_DEFAULT_LIMIT=100;
const AUDIT_MAX_LIMIT=200;
const AUDIT_MAX_BY_IDS=100;
const AUDIT_MAX_GOODS_IDS=200;
const AUDIT_MAX_ACTOR_UIDS=200;
const TAX_FIXED_CENTS=10000;
const ERP_DEDUCTION_RATE=2;
const MAX_BIGINT_SAFE=BigInt(Number.MAX_SAFE_INTEGER);
const SOURCE_CODE_PATTERN=/^[a-z0-9][a-z0-9_-]{0,63}$/;

const boundedSafeInt=v=>v>=-MAX_BIGINT_SAFE&&v<=MAX_BIGINT_SAFE?Number(v):null;
const sha256Hex=text=>createHash('sha256').update(text).digest('hex');
const md5Hex=text=>createHash('md5').update(text).digest('hex');

/** 规范化可序列化时间戳为带时区 ISO 8601 字符串，源缺失或非法时严格返回 null。 */
export function isoOrNull(value){
 if(value===null||value===undefined||value==='')return null;
 if(value instanceof Date)return Number.isFinite(value.getTime())?value.toISOString():null;
 if(typeof value!=='string')return null;
 const trimmed=value.trim();
 if(!trimmed)return null;
 const ms=Date.parse(trimmed);
 return Number.isFinite(ms)?new Date(ms).toISOString():null;
}

/** 严格解析客户端传入的带时区 ISO 8601 时间参数（无时区偏移一律拒绝）。 */
function parseIsoTimestampParam(raw,field){
 if(raw===null||raw===undefined)return null;
 if(typeof raw!=='string'||raw.length>64||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw))
  throw new Fault('VALIDATION_FAILED',400,{field});
 const ms=Date.parse(raw);
 if(!Number.isFinite(ms))throw new Fault('VALIDATION_FAILED',400,{field});
 return new Date(ms).toISOString();
}

function parseBoolParam(params,key,fallback){
 const raw=params.get(key);
 if(raw===null)return fallback;
 if(raw==='true')return true;
 if(raw==='false')return false;
 throw new Fault('VALIDATION_FAILED',400,{field:key});
}

function parseLimitParam(params,fallback=AUDIT_DEFAULT_LIMIT,max=AUDIT_MAX_LIMIT){
 const raw=params.get('limit');
 if(raw===null)return fallback;
 if(!/^\d{1,4}$/.test(raw))throw new Fault('VALIDATION_FAILED',400,{field:'limit'});
 const n=Number(raw);
 if(!Number.isInteger(n)||n<1||n>max)throw new Fault('VALIDATION_FAILED',400,{field:'limit'});
 return n;
}

function parseThresholdParam(params,fallback=5){
 const raw=params.get('threshold');
 if(raw===null)return fallback;
 if(!/^\d{1,9}$/.test(raw))throw new Fault('VALIDATION_FAILED',400,{field:'threshold'});
 const n=Number(raw);
 if(!Number.isInteger(n)||n<0||n>100000000)throw new Fault('VALIDATION_FAILED',400,{field:'threshold'});
 return n;
}

function parseCsvIds(raw,field,maxCount,{required=false,pattern=null}={}){
 if(raw===null||raw===undefined){
  if(required)throw new Fault('VALIDATION_FAILED',400,{field});
  return null;
 }
 if(typeof raw!=='string'||!raw.trim())throw new Fault('VALIDATION_FAILED',400,{field});
 const parts=raw.split(',').map(s=>s.trim());
 if(!parts.length||parts.length>maxCount)throw new Fault('VALIDATION_FAILED',400,{field});
 const seen=new Set();
 const out=[];
 for(const item of parts){
  if(!item||item.length>256||item==='.'||item==='..'||/[\x00-\x1f\x7f]/.test(item))
   throw new Fault('VALIDATION_FAILED',400,{field});
  if(pattern&&!pattern.test(item))throw new Fault('VALIDATION_FAILED',400,{field});
  if(!seen.has(item)){seen.add(item);out.push(item);}
 }
 if(!out.length||out.length>maxCount)throw new Fault('VALIDATION_FAILED',400,{field});
 return out;
}

function assertAllowedParams(params,allowed){
 const allowedSet=new Set(allowed);
 for(const key of params.keys()){
  if(!allowedSet.has(key)||params.getAll(key).length!==1)
   throw new Fault('VALIDATION_FAILED',400,{field:key});
 }
}

function filterHashOf(obj){
 return sha256Hex(JSON.stringify(obj)).slice(0,16);
}

/** 编码不透明 Base64URL 游标（绑定端点、店铺与过滤指纹）。 */
export function encodeAuditCursor(endpoint,shopId,filterHash,payload){
 const json=JSON.stringify({v:1,ep:endpoint,s:shopId,fh:filterHash,...payload});
 return Buffer.from(json,'utf8').toString('base64url');
}

/** 解码并严格校验不透明游标：篡改、跨店、跨端点或变更过滤条件均拒绝为 400 INVALID_CURSOR。 */
export function decodeAuditCursor(raw,{endpoint,shopId,filterHash}){
 if(typeof raw!=='string'||raw.length<4||raw.length>1024||!/^[A-Za-z0-9_-]+$/.test(raw))
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});
 let parsed;
 try{
  const text=Buffer.from(raw,'base64url').toString('utf8');
  parsed=JSON.parse(text);
 }catch{
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});
 }
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||
    parsed.v!==1||parsed.ep!==endpoint||parsed.s!==shopId||parsed.fh!==filterHash){
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});
 }
 return parsed;
}

const maxIso=(...values)=>{
 let best=null,bestMs=-Infinity;
 for(const val of values){
  const iso=isoOrNull(val);
  if(!iso)continue;
  const ms=Date.parse(iso);
  if(ms>bestMs){bestMs=ms;best=iso;}
 }
 return best;
};
const minIso=(...values)=>{
 let best=null,bestMs=Infinity;
 for(const val of values){
  const iso=isoOrNull(val);
  if(!iso)continue;
  const ms=Date.parse(iso);
  if(ms<bestMs){bestMs=ms;best=iso;}
 }
 return best;
};

const round4=value=>Number.isFinite(value)?Math.round(value*10000)/10000:null;
const centsStr=cents=>cents===null||cents===undefined?null:String(cents);

/**
 * 在单一数据库连接上开启 REPEATABLE READ READ ONLY 快照事务执行整次只读接口查询：
 * 确保水位检查、过期判定、配置明细、生效成本、店铺设置与 source_watermarks 共享完全一致的 MVCC 快照，
 * 杜绝并发清理跳过未读事件或并发改价/改库存导致「旧明细配新指纹」。
 */
export async function withRepeatableReadOnly(pool,task){
 if(typeof pool?.connect!=='function')return task(pool);
 const client=await pool.connect();
 let begun=false;
 try{
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  begun=true;
  const result=await task(client);
  await client.query('COMMIT');
  begun=false;
  return result;
 }catch(error){
  if(begun){
   try{await client.query('ROLLBACK');}catch{}
  }
  throw error;
 }finally{
  client.release();
 }
}

/** 读取本店生效设置与设置水位（合并 shops.settings 与 intel_settings_overrides）。 */
async function readEffectiveSettings(db,shop){
 const {rows:[row]}=await db.query(
  `SELECT coalesce(o.settings,s.settings,'{}'::jsonb) AS settings,
          coalesce(o.version,0)::text AS settings_version
   FROM intel_live.shops s
   LEFT JOIN intel_live.intel_settings_overrides o USING(shop_id)
   WHERE s.shop_id=$1`,
  [shop]
 );
 const settings=row?.settings&&typeof row.settings==='object'?row.settings:{};
 const settingsVersion=row?.settings_version??'0';
 const pricingRule=normalizePricingRule(settings.pricingRule)||DEFAULT_PRICING_RULE;
 const profitAlert=normalizeProfitAlerts(settings.profitAlert)||{
  bases:['erp','tax'],
  erpProfit:DEFAULT_PROFIT_ALERT,
  taxProfit:DEFAULT_PROFIT_ALERT,
 };
 const couponCents=moneyCents(settings.coupon??0)??0;
 const settingsDigest=md5Hex(JSON.stringify({coupon_cents:String(couponCents),pricing_rule:pricingRule,profit_alert:profitAlert}));
 return {settings,settingsVersion,settingsDigest,pricingRule,profitAlert,couponCents};
}

/**
 * 计算单店轻量水位摘要：
 * - configurations：提交可见序最新水位与连续前缀清理水位
 * - costs_and_inventory：全表（含 overrides）行数、最大版本、各源时间与全量有效指纹 effective_digest
 *   （覆盖 goodsid/version/tax/erp/缺失标记/手工覆盖/globalTax 完整金额与时间/库存及源时间，
 *   确保物理删行、覆盖删行、非最大版本变更、globalTax 金额改动及 033 原地改 JSONB 均 100% 检出）
 * - settings：设置版本与 coupon/pricingRule/profitAlert 指纹
 */
export async function readShopSourceWatermarks(db,shop,{overrides=true,settingsInfo=null,configWatermark=null}={}){
 const computedAt=new Date().toISOString();
 const sInfo=settingsInfo??await readEffectiveSettings(db,shop);
 let cfgWm=configWatermark;
 if(!cfgWm){
  if(await changeLogInstalled(db)){
   cfgWm=await readConfigurationChangeWatermark(db,shop);
  }else{
   cfgWm={
    shop_id:shop,
    latest_event_seq:'0',
    latest_event_id:null,
    earliest_retained_seq:null,
    earliest_retained_at:null,
    purged_through_seq:'0',
    purged_through_at:null,
    retention_days:30,
    retention_cutoff_at:null,
   };
  }
 }

 const effCte=overrides
  ?`WITH eff AS (
     SELECT coalesce(a.goodsid,b.goodsid) AS goodsid,
            coalesce(b.version,a.version) AS version,
            coalesce(b.document,a.document) AS doc
     FROM (
      SELECT goodsid,version,attrs||jsonb_build_object('goodsId',goodsid,'erp',erp,'tax',tax) AS document
      FROM intel_live.costs
      WHERE owner_shop=$1 OR owner_shop='shared' OR shared
     ) a
     FULL JOIN intel_live.intel_cost_overrides b USING(goodsid)
    )`
  :`WITH eff AS (
     SELECT goodsid,version,attrs||jsonb_build_object('goodsId',goodsid,'erp',erp,'tax',tax) AS doc
     FROM intel_live.costs
     WHERE owner_shop=$1 OR owner_shop='shared' OR shared
    )`;

 const {rows:[costWm]}=await db.query(
  `${effCte}
   SELECT
    count(*)::int AS row_count,
    coalesce(max(version),0)::text AS max_version,
    max(CASE WHEN doc->>'stockUpdatedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (doc->>'stockUpdatedAt')::timestamptz END) AS latest_stock_updated_at,
    max(CASE WHEN doc->>'taxUpdatedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (doc->>'taxUpdatedAt')::timestamptz END) AS latest_tax_updated_at,
    max(CASE WHEN doc->>'erpManualSyncedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (doc->>'erpManualSyncedAt')::timestamptz END) AS latest_erp_manual_synced_at,
    md5(coalesce(string_agg(
     concat_ws('|',
      goodsid,
      version::text,
      coalesce(doc->>'tax',''),
      coalesce(doc->>'erp',''),
      coalesce(doc->>'erpMissing',''),
      coalesce(doc->>'erpUnknown',''),
      coalesce(doc->>'nasManualTax',''),
      coalesce(doc->>'nasTaxOverride',''),
      coalesce(doc->>'nasProvisionalTax',''),
      coalesce(doc->>'nasErpOverride',''),
      coalesce((doc->'globalTax')::text,''),
      coalesce(doc->>'stockAvailable',''),
      coalesce(doc->>'stockIncomingAvailable',''),
      coalesce(doc->>'stockUpdatedAt',''),
      coalesce(doc->>'taxUpdatedAt',''),
      coalesce(doc->>'erpManualSyncedAt','')
     ),
     E'\\n' ORDER BY goodsid
    ),'')) AS effective_digest
   FROM eff`,
  [shop]
 );

 return {
  shop_id:shop,
  configurations:{
   latest_event_seq:String(cfgWm?.latest_event_seq??'0'),
   latest_event_id:cfgWm?.latest_event_id??null,
   earliest_retained_seq:cfgWm?.earliest_retained_seq??null,
   purged_through_seq:String(cfgWm?.purged_through_seq??'0'),
   retention_days:Number(cfgWm?.retention_days??30),
  },
  costs_and_inventory:{
   row_count:Number(costWm?.row_count??0),
   max_version:String(costWm?.max_version??'0'),
   latest_stock_updated_at:isoOrNull(costWm?.latest_stock_updated_at),
   latest_tax_updated_at:isoOrNull(costWm?.latest_tax_updated_at),
   latest_erp_manual_synced_at:isoOrNull(costWm?.latest_erp_manual_synced_at),
   effective_digest:costWm?.effective_digest??md5Hex(''),
  },
  settings:{
   settings_version:sInfo.settingsVersion,
   settings_digest:sInfo.settingsDigest,
  },
  computed_at:computedAt,
 };
}

/** 批量单次 SQL 读取配置实际/展示配件（含核算与库存所需 attrs，绝不查 configuration_documents）。 */
async function readAuditPartsMap(db,configIds){
 const ids=[...new Set((configIds??[]).filter(Boolean))];
 const map=new Map();
 for(const id of ids)map.set(id,{display:[],actual:[]});
 if(!ids.length)return map;
 const {rows}=await db.query(
  `SELECT configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs
   FROM intel_live.parts
   WHERE configuration_id=ANY($1::text[])
   ORDER BY configuration_id,part_kind,position`,
  [ids]
 );
 for(const row of rows){
  const bucket=map.get(row.configuration_id);
  if(!bucket)continue;
  const attrs=row.attrs&&typeof row.attrs==='object'?row.attrs:{};
  const part={
   ...attrs,
   lineId:row.line_id,
   position:row.position,
   slot:row.slot,
   goodsId:row.goodsid,
   name:row.name,
   qty:row.qty,
   ...(row.source_id?{sourceId:row.source_id}:{}),
  };
  if(row.part_kind==='actual')bucket.actual.push(part);
  else bucket.display.push(part);
 }
 return map;
}

/** 批量读取本页配置最近一次变更落盘时间（仅经已授权的 SECURITY DEFINER 函数读取，不直接查受限基表）。 */
async function readLastSavedAtMap(db,shop,configIds){
 const ids=[...new Set((configIds??[]).filter(Boolean))];
 const map=new Map();
 if(!ids.length||!await changeLogInstalled(db))return map;
 if(ids.length===1){
  const {rows:[row]}=await db.query(
   `SELECT configuration_id, saved_at
    FROM intel_live.query_configuration_changes(NULL,$1,NULL,NULL,NULL,$2,NULL,NULL,false,'desc',1)`,
   [shop,ids[0]]
  );
  if(row)map.set(row.configuration_id,isoOrNull(row.saved_at));
  return map;
 }
 const {rows}=await db.query(
  `SELECT DISTINCT ON (configuration_id) configuration_id, saved_at
   FROM intel_live.query_configuration_changes(NULL,$1,NULL,NULL,NULL,NULL,NULL,NULL,false,'desc',500)
   WHERE configuration_id=ANY($2::text[])
   ORDER BY configuration_id, event_seq::bigint DESC`,
  [shop,ids]
 );
 for(const r of rows)map.set(r.configuration_id,isoOrNull(r.saved_at));
 return map;
}

/** 批量读取链接级分期集合（活跃配置全量按链接聚合，用于判定链接内分期冲突）。 */
async function readLinkInstallmentMap(db,shop,productIds=null){
 const hasFilter=Array.isArray(productIds);
 if(hasFilter&&!productIds.length)return new Map();
 const sql=hasFilter
  ?`SELECT product_id, fields->'installment' AS installment_raw, (fields ? 'installment') AS has_installment
    FROM intel_live.configurations
    WHERE shop_id=$1 AND archived_at IS NULL AND product_id=ANY($2::text[])`
  :`SELECT product_id, fields->'installment' AS installment_raw, (fields ? 'installment') AS has_installment
    FROM intel_live.configurations
    WHERE shop_id=$1 AND archived_at IS NULL`;
 const {rows}=await db.query(sql,hasFilter?[shop,productIds]:[shop]);
 const terms=new Map();
 for(const row of rows){
  if(!terms.has(row.product_id))terms.set(row.product_id,new Set());
  const term=row.has_installment?readInstallment({installment:row.installment_raw}):0;
  terms.get(row.product_id).add(term);
 }
 return terms;
}

function resolveInstallment(configRow,linkTermsMap,shopRule){
 const rawTerm=configRow.has_installment?readInstallment({installment:configRow.installment_raw}):0;
 const linkSet=linkTermsMap.get(configRow.product_id);
 // 活跃配置若同链接内存在多个不同分期，则该链接分期视为冲突（null）。
 const linkConflict=configRow.archived_at===null&&linkSet&&linkSet.size>1;
 const term=linkConflict?null:rawTerm;
 const feeRate=term===null?null:term===24?10:term?shopRule['fee'+term]:0;
 return {term,feeRate,linkConflict};
}

function formatSnapshotPart(part,side){
 const norm=normalizeSpecialComponent(part);
 const special=isSpecialComponent(norm);
 const taxCents=special?0:moneyCents(norm.taxOverride?.goodsId===norm.goodsId?norm.taxOverride.value:norm.tax);
 const erpCents=special?0:(norm.erpMissing===true||norm.erpUnknown===true?null:moneyCents(norm.erp));
 const out={
  line_id:String(norm.lineId??''),
  position:Number.isSafeInteger(norm.position)?norm.position:null,
  slot:String(norm.slot??''),
  goodsid:String(norm.goodsId??''),
  name:String(norm.name??''),
  qty:Number(norm.qty??0),
  source_id:norm.sourceId?String(norm.sourceId):null,
  special_component:special,
 };
 if(side==='display'){
  out.display_name=typeof norm.displayName==='string'&&norm.displayName!==''?norm.displayName:null;
  out.poster_visible=norm.posterVisible!==false;
 }else{
  out.part_tax_cents=centsStr(taxCents);
  out.part_erp_cents=centsStr(erpCents);
  out.has_part_tax_override=!special&&norm.taxOverride?.goodsId===norm.goodsId&&moneyCents(norm.taxOverride?.value)!==null;
 }
 return out;
}

function formatConfigurationItem(row,partsBucket,lastSavedAtMap,linkTermsMap,sInfo){
 const arrivalCents=row.workbench_price_cents===null||row.workbench_price_cents===undefined?null:BigInt(row.workbench_price_cents);
 const couponCents=BigInt(sInfo.couponCents);
 const listCents=arrivalCents===null?null:arrivalCents+couponCents;
 const feeRate=overviewFeeRate({overviewFeeRate:row.overview_fee_rate_raw});
 const {term,feeRate:installmentFeeRate,linkConflict}=resolveInstallment(row,linkTermsMap,sInfo.pricingRule);
 const configSavedAt=lastSavedAtMap.get(row.configuration_id)??isoOrNull(row.fields_updated_at);
 return {
  configuration_id:String(row.configuration_id),
  shop_id:String(row.shop_id),
  product_id:String(row.product_id??''),
  product_name:String(row.product_name??''),
  product_url:row.product_url?String(row.product_url):null,
  product_category:row.product_category?String(row.product_category):null,
  configuration_name:String(row.name??''),
  short_name:row.short_name?String(row.short_name):null,
  spu:String(row.spu??''),
  sku:String(row.sku??''),
  workspace_order:row.workspace_order===null||row.workspace_order===undefined?null:Number(row.workspace_order),
  config_version:String(row.config_version),
  archived:row.archived_at!==null,
  archived_at:isoOrNull(row.archived_at),
  product_draft:row.product_draft_raw===true,
  empty_link_draft:row.empty_link_draft_raw===true,
  arrival_price_cents:arrivalCents===null?null:arrivalCents.toString(),
  shop_coupon_cents:couponCents.toString(),
  list_price_cents:listCents===null?null:listCents.toString(),
  overview_fee_rate:feeRate,
  installment_term:term,
  installment_fee_rate:installmentFeeRate,
  installment_conflict:linkConflict,
  config_saved_at:configSavedAt,
  actual_parts:(partsBucket?.actual??[]).map(p=>formatSnapshotPart(p,'actual')),
  display_parts:(partsBucket?.display??[]).map(p=>formatSnapshotPart(p,'display')),
 };
}

/** 构造用于增量接续的默认 configuration-changes 过滤指纹，与不带筛选调用保持一致。 */
function changesFilterHash({onlyActualBomChanges=false,configurationId=null,actorUid=null,source=null,since=null,until=null}={}){
 return filterHashOf({
  only_actual_bom_changes:onlyActualBomChanges,
  configuration_id:configurationId,
  actor_uid:actorUid,
  source,
  since,
  until,
 });
}

const LIGHTWEIGHT_CONFIG_SELECT=`
 SELECT
  c.configuration_id, c.shop_id, c.product_id, c.name, c.sku, c.spu,
  c.workspace_order, c.workbench_price_cents, c.version::text AS config_version,
  c.archived_at,
  c.fields->>'product' AS product_name,
  c.fields->>'productUrl' AS product_url,
  c.fields->>'shortName' AS short_name,
  c.fields->>'productCategory' AS product_category,
  c.fields->'productDraft' AS product_draft_raw,
  c.fields->'emptyLinkDraft' AS empty_link_draft_raw,
  c.fields->'overviewFeeRate' AS overview_fee_rate_raw,
  c.fields->'installment' AS installment_raw,
  (c.fields ? 'installment') AS has_installment,
  c.fields->>'updatedAt' AS fields_updated_at
 FROM intel_live.configurations c
`;

// ── 接口 1：GET /api/v1/operations/audit/actors ──
async function handleActors({store,member,shop,params}){
 assertAllowedParams(params,['shop_id','actor_uids']);
 const actorUids=parseCsvIds(params.get('actor_uids'),'actor_uids',AUDIT_MAX_ACTOR_UIDS,{required:false});
 const rows=await withRepeatableReadOnly(store.pool,db=>listActorDirectory(db,member.workspaceId,actorUids));
 return {
  status:200,
  body:{
   ok:true,
   data:{
    shop_id:shop,
    workspace_id:member.workspaceId,
    items:rows.map(r=>({
     actor_uid:String(r.actor_uid),
     display_name:String(r.display_name),
     provider:String(r.provider),
     external_subject:String(r.external_subject??''),
     username:String(r.username??''),
     first_seen_at:isoOrNull(r.first_seen_at),
     updated_at:isoOrNull(r.updated_at),
    })),
    total:rows.length,
   },
  },
 };
}

// ── 接口 2：GET /api/v1/operations/audit/configurations/snapshot ──
async function handleConfigurationsSnapshot({store,shop,params}){
 assertAllowedParams(params,['shop_id','limit','cursor','include_archived','include_drafts']);
 const limit=parseLimitParam(params);
 const includeArchived=parseBoolParam(params,'include_archived',false);
 const includeDrafts=parseBoolParam(params,'include_drafts',true);
 const fh=filterHashOf({include_archived:includeArchived,include_drafts:includeDrafts});
 const rawCursor=params.get('cursor');
 const decoded=rawCursor?decodeAuditCursor(rawCursor,{endpoint:'configurations_snapshot',shopId:shop,filterHash:fh}):null;
 if(decoded&&(typeof decoded.last_id!=='string'||!decoded.last_id||typeof decoded.anchor_seq!=='string'||!/^\d+$/.test(decoded.anchor_seq)))
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});

 const overrides=store.workspaceWritable!==false;

 return withRepeatableReadOnly(store.pool,async db=>{
  // 首页在同快照事务内先锁低水位 anchor_seq，确保本页明细、水位摘要与后续 sync_cursor 严格一致。
  let anchorSeq=decoded?.anchor_seq??null;
  let anchorEventId=decoded?.anchor_event_id??null;
  let preWm=null;
  if(anchorSeq===null){
   preWm=await changeLogInstalled(db)?await readConfigurationChangeWatermark(db,shop):{
    shop_id:shop,latest_event_seq:'0',latest_event_id:null,earliest_retained_seq:null,
    earliest_retained_at:null,purged_through_seq:'0',purged_through_at:null,retention_days:30,retention_cutoff_at:null,
   };
   anchorSeq=String(preWm.latest_event_seq??'0');
   anchorEventId=preWm.latest_event_id??null;
  }

  const {rows}=await db.query(
   `${LIGHTWEIGHT_CONFIG_SELECT}
    WHERE c.shop_id=$1
      AND ($2::boolean OR c.archived_at IS NULL)
      AND ($3::boolean OR (
       c.fields->'productDraft' IS DISTINCT FROM 'true'::jsonb
       AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb
      ))
      AND ($4::text IS NULL OR c.configuration_id > $4::text)
    ORDER BY c.configuration_id ASC
    LIMIT $5`,
   [shop,includeArchived,includeDrafts,decoded?.last_id??null,limit+1]
  );
  const hasMore=rows.length>limit;
  const pageRows=hasMore?rows.slice(0,limit):rows;
  const pageIds=pageRows.map(r=>r.configuration_id);
  const productIds=[...new Set(pageRows.map(r=>r.product_id).filter(Boolean))];

  const sInfo=await readEffectiveSettings(db,shop);
  const partsMap=await readAuditPartsMap(db,pageIds);
  const lastSavedAtMap=await readLastSavedAtMap(db,shop,pageIds);
  const linkTermsMap=await readLinkInstallmentMap(db,shop,productIds);
  const sourceWatermarks=await readShopSourceWatermarks(db,shop,{overrides,settingsInfo:sInfo,configWatermark:preWm});
  const items=pageRows.map(r=>formatConfigurationItem(r,partsMap.get(r.configuration_id),lastSavedAtMap,linkTermsMap,sInfo));

  const nextCursor=hasMore
   ?encodeAuditCursor('configurations_snapshot',shop,fh,{
     last_id:pageRows[pageRows.length-1].configuration_id,
     anchor_seq:anchorSeq,
     anchor_event_id:anchorEventId,
    })
   :null;
  const syncCursor=encodeAuditCursor('configuration_changes',shop,changesFilterHash(),{after_seq:anchorSeq});

  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     snapshot_event_seq:anchorSeq,
     snapshot_event_id:anchorEventId,
     sync_cursor:syncCursor,
     shop_coupon_cents:String(sInfo.couponCents),
     items,
     next_cursor:nextCursor,
     has_more:hasMore,
     source_watermarks:sourceWatermarks,
    },
   },
  };
 });
}

// ── 接口 3A：GET /api/v1/operations/audit/configurations/by-ids ──
async function handleConfigurationsByIds({store,shop,params}){
 assertAllowedParams(params,['shop_id','ids']);
 const ids=parseCsvIds(params.get('ids'),'ids',AUDIT_MAX_BY_IDS,{required:true});
 const overrides=store.workspaceWritable!==false;

 return withRepeatableReadOnly(store.pool,async db=>{
  const preWm=await changeLogInstalled(db)?await readConfigurationChangeWatermark(db,shop):null;
  const {rows}=await db.query(
   `${LIGHTWEIGHT_CONFIG_SELECT}
    WHERE c.shop_id=$1 AND c.configuration_id=ANY($2::text[])
    ORDER BY c.configuration_id ASC`,
   [shop,ids]
  );
  const foundIds=new Set(rows.map(r=>r.configuration_id));
  const missingIds=ids.filter(id=>!foundIds.has(id));
  const productIds=[...new Set(rows.map(r=>r.product_id).filter(Boolean))];
  const foundIdList=rows.map(r=>r.configuration_id);
  const sInfo=await readEffectiveSettings(db,shop);
  const partsMap=await readAuditPartsMap(db,foundIdList);
  const lastSavedAtMap=await readLastSavedAtMap(db,shop,foundIdList);
  const linkTermsMap=await readLinkInstallmentMap(db,shop,productIds);
  const sourceWatermarks=await readShopSourceWatermarks(db,shop,{overrides,settingsInfo:sInfo,configWatermark:preWm});
  const items=rows.map(r=>formatConfigurationItem(r,partsMap.get(r.configuration_id),lastSavedAtMap,linkTermsMap,sInfo));

  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     snapshot_event_seq:sourceWatermarks.configurations.latest_event_seq,
     snapshot_event_id:sourceWatermarks.configurations.latest_event_id,
     shop_coupon_cents:String(sInfo.couponCents),
     items,
     missing_ids:missingIds,
     source_watermarks:sourceWatermarks,
    },
   },
  };
 });
}

// ── 接口 3B：GET /api/v1/operations/audit/configurations/:id ──
async function handleConfigurationSingle({store,shop,id,params}){
 assertAllowedParams(params,['shop_id']);
 const overrides=store.workspaceWritable!==false;

 return withRepeatableReadOnly(store.pool,async db=>{
  const preWm=await changeLogInstalled(db)?await readConfigurationChangeWatermark(db,shop):null;
  const {rows:[row]}=await db.query(
   `${LIGHTWEIGHT_CONFIG_SELECT}
    WHERE c.shop_id=$1 AND c.configuration_id=$2`,
   [shop,id]
  );
  if(!row)throw new Fault('NOT_FOUND',404,{configuration_id:id});
  const sInfo=await readEffectiveSettings(db,shop);
  const partsMap=await readAuditPartsMap(db,[id]);
  const lastSavedAtMap=await readLastSavedAtMap(db,shop,[id]);
  const linkTermsMap=await readLinkInstallmentMap(db,shop,row.product_id?[row.product_id]:[]);
  const sourceWatermarks=await readShopSourceWatermarks(db,shop,{overrides,settingsInfo:sInfo,configWatermark:preWm});
  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     snapshot_event_seq:sourceWatermarks.configurations.latest_event_seq,
     snapshot_event_id:sourceWatermarks.configurations.latest_event_id,
     shop_coupon_cents:String(sInfo.couponCents),
     item:formatConfigurationItem(row,partsMap.get(id),lastSavedAtMap,linkTermsMap,sInfo),
     source_watermarks:sourceWatermarks,
    },
   },
  };
 });
}

// ── 接口 4：GET /api/v1/operations/audit/configuration-changes ──
async function handleConfigurationChanges({store,member,shop,params}){
 assertAllowedParams(params,['shop_id','cursor','since','until','only_actual_bom_changes','configuration_id','actor_uid','source','limit']);
 const limit=parseLimitParam(params);
 const onlyActualBomChanges=parseBoolParam(params,'only_actual_bom_changes',false);
 const since=parseIsoTimestampParam(params.get('since'),'since');
 const until=parseIsoTimestampParam(params.get('until'),'until');
 if(since&&until&&Date.parse(since)>=Date.parse(until))
  throw new Fault('VALIDATION_FAILED',400,{field:'until'});

 const configurationId=params.get('configuration_id');
 if(configurationId!==null&&(configurationId.length===0||configurationId.length>256||/[\x00-\x1f\x7f]/.test(configurationId)))
  throw new Fault('VALIDATION_FAILED',400,{field:'configuration_id'});
 const actorUid=params.get('actor_uid');
 if(actorUid!==null&&(actorUid.length===0||actorUid.length>256||/[\x00-\x1f\x7f]/.test(actorUid)))
  throw new Fault('VALIDATION_FAILED',400,{field:'actor_uid'});
 const source=params.get('source');
 if(source!==null&&!SOURCE_CODE_PATTERN.test(source))
  throw new Fault('VALIDATION_FAILED',400,{field:'source'});

 const fh=changesFilterHash({onlyActualBomChanges,configurationId,actorUid,source,since,until});
 const rawCursor=params.get('cursor');
 const decoded=rawCursor?decodeAuditCursor(rawCursor,{endpoint:'configuration_changes',shopId:shop,filterHash:fh}):null;
 if(decoded&&(typeof decoded.after_seq!=='string'||!/^\d+$/.test(decoded.after_seq)))
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});

 return withRepeatableReadOnly(store.pool,async db=>{
  if(!await changeLogInstalled(db))
   throw new Fault('CHANGE_LOG_NOT_INSTALLED',503);

  // 同一个 REPEATABLE READ READ ONLY 快照内先读水位、做 410 判定，再查事件，彻底杜绝并发清理跳过未读事件。
  const wm=await readConfigurationChangeWatermark(db,shop);
  const watermark={
   shop_id:shop,
   latest_event_seq:String(wm?.latest_event_seq??'0'),
   latest_event_id:wm?.latest_event_id??null,
   earliest_retained_seq:wm?.earliest_retained_seq??null,
   earliest_retained_at:isoOrNull(wm?.earliest_retained_at),
   purged_through_seq:String(wm?.purged_through_seq??'0'),
   purged_through_at:isoOrNull(wm?.purged_through_at),
   retention_days:Number(wm?.retention_days??30),
   retention_cutoff_at:isoOrNull(wm?.retention_cutoff_at),
  };

  const purgedSeq=BigInt(watermark.purged_through_seq);
  if(decoded){
   const afterSeq=BigInt(decoded.after_seq);
   // 若游标位置小于已连续清理水位，则至少存在 afterSeq+1 已落盘但被清理的未读事件，必须返回 410 CURSOR_EXPIRED。
   if(purgedSeq>0n&&afterSeq<purgedSeq){
    return {
     status:410,
     body:{
      ok:false,
      error:'CURSOR_EXPIRED',
      watermark,
      details:{reason:'cursor_behind_purged_watermark',cursor_seq:decoded.after_seq,purged_through_seq:watermark.purged_through_seq,watermark},
     },
    };
   }
  }
  if(since){
   const sinceMs=Date.parse(since);
   const cutoffMs=watermark.retention_cutoff_at?Date.parse(watermark.retention_cutoff_at):-Infinity;
   const purgedAtMs=watermark.purged_through_at?Date.parse(watermark.purged_through_at):-Infinity;
   const lowerBoundMs=Math.max(cutoffMs,purgedAtMs);
   if(Number.isFinite(lowerBoundMs)&&sinceMs<lowerBoundMs){
    return {
     status:410,
     body:{
      ok:false,
      error:'CURSOR_EXPIRED',
      watermark,
      details:{reason:'since_before_retention_bound',since,retention_cutoff_at:watermark.retention_cutoff_at,purged_through_at:watermark.purged_through_at,watermark},
     },
    };
   }
  }

  const rows=await queryConfigurationChanges(db,shop,{
   workspaceId:member.workspaceId,
   since,
   until,
   afterEventSeq:decoded?.after_seq??null,
   configurationId,
   actorUid,
   source,
   onlyActualBomChanges,
   order:'asc',
   limit:limit+1,
  });
  const hasMore=rows.length>limit;
  const pageRows=hasMore?rows.slice(0,limit):rows;
  const items=pageRows.map(r=>({
   event_id:String(r.event_id),
   event_seq:String(r.event_seq),
   shop_id:String(r.shop_id),
   operation_id:String(r.operation_id),
   position:Number(r.position),
   configuration_id:String(r.configuration_id),
   product_id:String(r.product_id??''),
   configuration_name:String(r.configuration_name??''),
   product_name:String(r.product_name??''),
   spu:String(r.spu??''),
   sku:String(r.sku??''),
   actor_uid:String(r.actor_uid),
   actor_name_at_save:r.actor_name_at_save===null||r.actor_name_at_save===undefined?null:String(r.actor_name_at_save),
   current_actor_name:r.current_actor_name===null||r.current_actor_name===undefined?null:String(r.current_actor_name),
   actor_name_source:String(r.actor_name_source??'unmapped'),
   action:String(r.action),
   source:String(r.source),
   source_label:String(r.source_label??''),
   saved_at:isoOrNull(r.saved_at),
   created_at:isoOrNull(r.created_at),
   before_version:r.before_version===null||r.before_version===undefined?null:String(r.before_version),
   after_version:String(r.after_version),
   has_actual_bom_change:r.has_actual_bom_change===true,
   has_display_part_change:r.has_display_part_change===true,
   change_kinds:Array.isArray(r.change_kinds)?r.change_kinds:[],
   actual:{
    before:Array.isArray(r.actual_parts_before)?r.actual_parts_before:[],
    after:Array.isArray(r.actual_parts_after)?r.actual_parts_after:[],
    diff:Array.isArray(r.actual_parts_diff)?r.actual_parts_diff:[],
   },
   display:{
    before:Array.isArray(r.display_parts_before)?r.display_parts_before:[],
    after:Array.isArray(r.display_parts_after)?r.display_parts_after:[],
    diff:Array.isArray(r.display_parts_diff)?r.display_parts_diff:[],
   },
  }));

  const lastReturnedSeq=pageRows.length?BigInt(pageRows[pageRows.length-1].event_seq):null;
  const wmLatestSeq=BigInt(watermark.latest_event_seq);
  const prevSeq=decoded?BigInt(decoded.after_seq):0n;
  // 还有下一页时按末条事件推进；已追平末页时可安全推进至同快照水位 watermark.latest_event_seq，避免因筛选跳过非匹配事件导致旧游标提前过期。
  const syncSeq=hasMore
   ?lastReturnedSeq.toString()
   :(lastReturnedSeq!==null&&lastReturnedSeq>wmLatestSeq
    ?lastReturnedSeq
    :(wmLatestSeq>prevSeq?wmLatestSeq:prevSeq)).toString();
  const nextCursor=hasMore?encodeAuditCursor('configuration_changes',shop,fh,{after_seq:lastReturnedSeq.toString()}):null;
  const syncCursor=encodeAuditCursor('configuration_changes',shop,fh,{after_seq:syncSeq});

  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     items,
     next_cursor:nextCursor,
     sync_cursor:syncCursor,
     has_more:hasMore,
     watermark,
    },
   },
  };
 });
}

// ── 接口 5：GET /api/v1/operations/audit/effective-costs ──
function formatEffectiveCostRow(row){
 const doc=row.document&&typeof row.document==='object'?row.document:{};
 const taxCents=moneyCents(doc.tax);
 const erpMissing=doc.erpMissing===true;
 const rawErpCents=moneyCents(doc.erp);
 const erpUnknown=erpMissing||doc.erpUnknown===true||rawErpCents===null;
 const erpCents=erpUnknown?null:rawErpCents;
 const globalTaxValCents=doc.globalTax&&typeof doc.globalTax==='object'?moneyCents(doc.globalTax.value):null;
 const globalTaxAt=doc.globalTax&&typeof doc.globalTax==='object'?isoOrNull(doc.globalTax.at):null;
 const manualTax=doc.nasManualTax===true;
 const provisionalTax=doc.nasProvisionalTax===true;
 let taxSource='missing';
 if(manualTax&&taxCents!==null)taxSource='manual_override';
 else if(globalTaxValCents!==null&&taxCents!==null)taxSource='global_override';
 else if(provisionalTax&&taxCents!==null)taxSource='provisional';
 else if(taxCents!==null)taxSource='base_tax';

 const stockAvailable=!erpMissing&&typeof doc.stockAvailable==='number'&&Number.isFinite(doc.stockAvailable)?doc.stockAvailable:null;
 const stockIncoming=!erpMissing&&typeof doc.stockIncomingAvailable==='number'&&Number.isFinite(doc.stockIncomingAvailable)?doc.stockIncomingAvailable:null;

 return {
  goodsid:String(row.goodsid),
  version:String(row.version),
  name:String(doc.name??''),
  sku:String(doc.sku??''),
  erp_category:typeof doc.erpCategory==='string'&&doc.erpCategory?doc.erpCategory:null,
  tax_cents:centsStr(taxCents),
  tax_source:taxSource,
  manual_tax_override:manualTax,
  tax_override_flag:doc.nasTaxOverride===true,
  provisional_tax:provisionalTax,
  global_tax:globalTaxValCents!==null||globalTaxAt!==null?{value_cents:centsStr(globalTaxValCents),updated_at:globalTaxAt}:null,
  erp_cents:centsStr(erpCents),
  erp_override_flag:doc.nasErpOverride===true,
  erp_missing:erpMissing,
  erp_unknown:erpUnknown,
  stock_available:stockAvailable,
  stock_incoming_available:stockIncoming,
  source_timestamps:{
   stock_updated_at:isoOrNull(doc.stockUpdatedAt),
   tax_updated_at:isoOrNull(doc.taxUpdatedAt),
   erp_manual_synced_at:isoOrNull(doc.erpManualSyncedAt),
   global_tax_updated_at:globalTaxAt,
  },
 };
}

async function handleEffectiveCosts({store,shop,params}){
 assertAllowedParams(params,['shop_id','goodsid','limit','cursor']);
 const goodsIds=parseCsvIds(params.get('goodsid'),'goodsid',AUDIT_MAX_GOODS_IDS,{required:false});
 const limit=parseLimitParam(params);
 const fh=filterHashOf({goodsid:goodsIds});
 const rawCursor=params.get('cursor');
 const decoded=rawCursor?decodeAuditCursor(rawCursor,{endpoint:'effective_costs',shopId:shop,filterHash:fh}):null;
 if(decoded&&(typeof decoded.last_goodsid!=='string'||!decoded.last_goodsid))
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});

 const overrides=store.workspaceWritable!==false;

 return withRepeatableReadOnly(store.pool,async db=>{
  let rows;
  if(goodsIds){
   const allRows=await effectiveCosts(db,shop,goodsIds,overrides);
   const filtered=decoded?allRows.filter(r=>r.goodsid>decoded.last_goodsid):allRows;
   rows=filtered.slice(0,limit+1);
  }else{
   const base=`SELECT goodsid,version,attrs||jsonb_build_object('goodsId',goodsid,'erp',erp,'tax',tax) AS document
    FROM intel_live.costs WHERE (owner_shop=$1 OR owner_shop='shared' OR shared)`;
   const sql=overrides
    ?`SELECT coalesce(a.goodsid,b.goodsid) AS goodsid,coalesce(b.version,a.version)::text AS version,
      coalesce(b.document,a.document) AS document
      FROM (${base}) a FULL JOIN intel_live.intel_cost_overrides b USING(goodsid)
      WHERE ($2::text IS NULL OR coalesce(a.goodsid,b.goodsid) > $2::text)
      ORDER BY goodsid ASC LIMIT $3`
    :`SELECT goodsid,version::text AS version,document FROM (${base}) a
      WHERE ($2::text IS NULL OR goodsid > $2::text)
      ORDER BY goodsid ASC LIMIT $3`;
   ({rows}=await db.query(sql,[shop,decoded?.last_goodsid??null,limit+1]));
  }

  const hasMore=rows.length>limit;
  const pageRows=hasMore?rows.slice(0,limit):rows;
  const items=pageRows.map(formatEffectiveCostRow);
  const foundSet=new Set(items.map(i=>i.goodsid));
  const missingGoodsIds=goodsIds&&!decoded&&!hasMore?goodsIds.filter(g=>!foundSet.has(g)):[];
  const sourceWatermarks=await readShopSourceWatermarks(db,shop,{overrides});
  const nextCursor=hasMore
   ?encodeAuditCursor('effective_costs',shop,fh,{last_goodsid:pageRows[pageRows.length-1].goodsid})
   :null;

  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     items,
     ...(goodsIds?{missing_goodsids:missingGoodsIds}:{}),
     next_cursor:nextCursor,
     has_more:hasMore,
     source_watermarks:sourceWatermarks,
    },
   },
  };
 });
}

// ── 接口 6：GET /api/v1/operations/audit/profit-alerts ──
function evaluateAlertStatus(profitCents,marginPercent,rule){
 const value=rule.mode==='rate'?marginPercent:(profitCents===null?null:profitCents/100);
 if(value===null||!Number.isFinite(value))return 'invalid';
 if(value<rule.loss)return 'loss';
 if(value<rule.target)return 'below_target';
 return 'ok';
}

function evaluateConfigProfit(row,actualParts,costMap,linkTermsMap,sInfo,lastSavedAtMap,computedAt){
 const arrivalCents=row.workbench_price_cents===null||row.workbench_price_cents===undefined?null:Number(row.workbench_price_cents);
 const couponCents=sInfo.couponCents;
 const listCents=arrivalCents===null?null:arrivalCents+couponCents;
 const rate=overviewFeeRate({overviewFeeRate:row.overview_fee_rate_raw});
 const {term,feeRate:installmentFeeRate,linkConflict}=resolveInstallment(row,linkTermsMap,sInfo.pricingRule);
 const installmentFeeCents=chargeCents(arrivalCents,installmentFeeRate);

 const taxMissingReasons=[];
 const erpMissingReasons=[];
 const partTaxOverrides=[];
 const shopManualTaxGoodsIds=new Set();
 const shopGlobalTaxGoodsIds=new Set();
 const taxTimestamps=[];
 const erpTimestamps=[];
 const stockTimestamps=[];

 if(arrivalCents===null)taxMissingReasons.push({code:'MISSING_ARRIVAL_PRICE',message:'配置到手价缺失'});
 if(arrivalCents===null)erpMissingReasons.push({code:'MISSING_ARRIVAL_PRICE',message:'配置到手价缺失'});
 if(term===null){
  const msg=linkConflict?'同链接内存在分期期数冲突':'配置分期期数无效';
  taxMissingReasons.push({code:linkConflict?'INSTALLMENT_LINK_CONFLICT':'INVALID_INSTALLMENT',message:msg});
 }

 let taxCostSum=0n,strictErpSum=0n,fallbackErpSum=0n;
 let lineCount=0,taxInvalid=false,strictErpInvalid=false,fallbackErpInvalid=false;
 let fallbackPartCount=0;

 for(const rawPart of actualParts){
  const norm=normalizeSpecialComponent(rawPart);
  const goodsId=String(norm.goodsId??'');
  const name=String(norm.name??'');
  const slot=String(norm.slot??'');
  if(isSpecialComponent(norm)){lineCount++;continue;}
  if(!name&&!goodsId)continue;
  lineCount++;

  const costRow=goodsId?costMap.get(goodsId):null;
  const costDoc=costRow?.document??null;
  if(costDoc){
   if(costDoc.taxUpdatedAt)taxTimestamps.push(costDoc.taxUpdatedAt);
   if(costDoc.globalTax?.at)taxTimestamps.push(costDoc.globalTax.at);
   if(costDoc.erpManualSyncedAt)erpTimestamps.push(costDoc.erpManualSyncedAt);
   if(costDoc.stockUpdatedAt)stockTimestamps.push(costDoc.stockUpdatedAt);
  }

  // 与桌面端共用 applyNasPartCost 口径，严格区分真实 0 元与缺失 null。
  const effectivePart=applyNasPartCost({...norm},costDoc,false);
  const hasPartOverride=effectivePart.taxOverride?.goodsId===goodsId&&moneyCents(effectivePart.taxOverride?.value)!==null;
  const taxUnitCents=hasPartOverride?moneyCents(effectivePart.taxOverride.value):moneyCents(effectivePart.tax);
  if(hasPartOverride){
   partTaxOverrides.push({
    goodsid:goodsId,
    slot,
    name,
    override_tax_cents:String(taxUnitCents),
    shared_tax_cents:centsStr(moneyCents(costDoc?.tax)),
   });
  }else if(costDoc?.nasManualTax===true&&goodsId){
   shopManualTaxGoodsIds.add(goodsId);
  }else if(costDoc?.globalTax&&moneyCents(costDoc.globalTax.value)!==null&&goodsId){
   shopGlobalTaxGoodsIds.add(goodsId);
  }

  const rawQty=Number(effectivePart.qty);
  const validQty=Number.isSafeInteger(rawQty)&&rawQty>=1&&rawQty<=1000;
  if(!validQty){
   taxInvalid=true;strictErpInvalid=true;fallbackErpInvalid=true;
   taxMissingReasons.push({code:'INVALID_QTY',goodsid:goodsId,slot,name,message:`${slot||name}数量无效`});
   erpMissingReasons.push({code:'INVALID_QTY',goodsid:goodsId,slot,name,message:`${slot||name}数量无效`});
   continue;
  }

  if(taxUnitCents===null){
   taxInvalid=true;
   taxMissingReasons.push({code:'MISSING_TAX_COST',goodsid:goodsId,slot,name,message:`${slot||name}含税核算价缺失`});
  }else{
   taxCostSum+=BigInt(taxUnitCents)*BigInt(rawQty);
  }

  const realErpCents=effectivePart.erpMissing!==true&&effectivePart.erpUnknown!==true?moneyCents(effectivePart.erp):null;
  if(realErpCents!==null){
   strictErpSum+=BigInt(realErpCents)*BigInt(rawQty);
   fallbackErpSum+=BigInt(realErpCents)*BigInt(rawQty);
  }else{
   strictErpInvalid=true;
   erpMissingReasons.push({
    code:effectivePart.erpMissing===true?'ERP_MISSING':'ERP_UNKNOWN',
    goodsid:goodsId,
    slot,
    name,
    message:effectivePart.erpMissing===true?`${slot||name}最近一次 ERP 未匹配`:`${slot||name}ERP 成本缺失`,
   });
   // 桌面回退口径：ERP 缺价时使用含税核算价替代，并在字段中显式标注 fallback。
   if(taxUnitCents!==null){
    fallbackPartCount++;
    fallbackErpSum+=BigInt(taxUnitCents)*BigInt(rawQty);
   }else{
    fallbackErpInvalid=true;
   }
  }
 }

 if(lineCount===0){
  taxInvalid=true;strictErpInvalid=true;fallbackErpInvalid=true;
  taxMissingReasons.push({code:'EMPTY_ACTUAL_BOM',message:'没有实际成本配件'});
  erpMissingReasons.push({code:'EMPTY_ACTUAL_BOM',message:'没有实际成本配件'});
 }

 const taxCostCents=taxInvalid?null:boundedSafeInt(taxCostSum);
 const taxDeductionCents=taxCostCents===null?null:chargeCents(taxCostCents,rate);
 const taxProfitCents=arrivalCents!==null&&taxCostCents!==null&&taxDeductionCents!==null&&installmentFeeCents!==null
  ?boundedSafeInt(BigInt(arrivalCents)-BigInt(taxCostCents)-BigInt(taxDeductionCents)-BigInt(TAX_FIXED_CENTS)-BigInt(installmentFeeCents))
  :null;
 const taxMarginPercent=arrivalCents>0&&taxProfitCents!==null?round4((taxProfitCents/arrivalCents)*100):null;

 const erpDeductionCents=arrivalCents===null?null:chargeCents(arrivalCents,ERP_DEDUCTION_RATE);
 const strictErpCostCents=strictErpInvalid?null:boundedSafeInt(strictErpSum);
 const strictErpProfitCents=arrivalCents!==null&&strictErpCostCents!==null&&erpDeductionCents!==null
  ?boundedSafeInt(BigInt(arrivalCents)-BigInt(erpDeductionCents)-BigInt(strictErpCostCents))
  :null;
 const strictErpMarginPercent=arrivalCents>0&&strictErpProfitCents!==null?round4((strictErpProfitCents/arrivalCents)*100):null;

 const fallbackErpCostCents=fallbackErpInvalid?null:boundedSafeInt(fallbackErpSum);
 const fallbackErpProfitCents=arrivalCents!==null&&fallbackErpCostCents!==null&&erpDeductionCents!==null
  ?boundedSafeInt(BigInt(arrivalCents)-BigInt(erpDeductionCents)-BigInt(fallbackErpCostCents))
  :null;
 const fallbackErpMarginPercent=arrivalCents>0&&fallbackErpProfitCents!==null?round4((fallbackErpProfitCents/arrivalCents)*100):null;

 const taxEnabled=sInfo.profitAlert.bases.includes('tax');
 const erpEnabled=sInfo.profitAlert.bases.includes('erp');
 const taxRule=sInfo.profitAlert.taxProfit;
 const erpRule=sInfo.profitAlert.erpProfit;

 const taxAlertStatus=evaluateAlertStatus(taxProfitCents,taxMarginPercent,taxRule);
 const erpAlertStatus=evaluateAlertStatus(strictErpProfitCents,strictErpMarginPercent,erpRule);
 const fallbackErpAlertStatus=evaluateAlertStatus(fallbackErpProfitCents,fallbackErpMarginPercent,erpRule);

 const taxAlerted=taxEnabled&&(taxAlertStatus==='loss'||taxAlertStatus==='below_target');
 const erpAlerted=erpEnabled&&(erpAlertStatus==='loss'||erpAlertStatus==='below_target');
 const alerted=taxAlerted||erpAlerted;

 // 利润可比规则指纹必须包含实际生效的 installment_fee_rate，防止改店铺息点时误判可比。
 const profitRuleFingerprint=sha256Hex(JSON.stringify({
  formula_version:PROFIT_FORMULA_VERSION,
  overview_fee_rate:rate,
  tax_fixed_cents:TAX_FIXED_CENTS,
  erp_deduction_rate:ERP_DEDUCTION_RATE,
  installment_term:term,
  installment_fee_rate:installmentFeeRate,
  erp_missing_policy:'strict_null_with_desktop_fallback',
 })).slice(0,16);

 const alertRuleFingerprint=sha256Hex(JSON.stringify({
  bases:sInfo.profitAlert.bases,
  tax_profit:taxRule,
  erp_profit:erpRule,
 })).slice(0,16);

 return {
  configuration_id:String(row.configuration_id),
  shop_id:String(row.shop_id),
  product_id:String(row.product_id??''),
  product_name:String(row.product_name??''),
  configuration_name:String(row.name??''),
  spu:String(row.spu??''),
  sku:String(row.sku??''),
  config_version:String(row.config_version),
  product_draft:row.product_draft_raw===true,
  formula_version:PROFIT_FORMULA_VERSION,
  arrival_price_cents:centsStr(arrivalCents),
  shop_coupon_cents:String(couponCents),
  list_price_cents:centsStr(listCents),
  overview_fee_rate:rate,
  installment_term:term,
  installment_fee_rate:installmentFeeRate,
  alerted,
  profit_rule_fingerprint:profitRuleFingerprint,
  alert_rule_fingerprint:alertRuleFingerprint,
  tax_metric:{
   metric_key:'tax_profit',
   enabled:taxEnabled,
   profit_cents:centsStr(taxProfitCents),
   margin_percent:taxMarginPercent,
   cost_cents:centsStr(taxCostCents),
   deduction_cents:centsStr(taxDeductionCents),
   fixed_cents:String(TAX_FIXED_CENTS),
   installment_fee_cents:centsStr(installmentFeeCents),
   threshold_mode:taxRule.mode,
   threshold_unit:taxRule.mode==='rate'?'percent':'yuan',
   loss_threshold:taxRule.loss,
   target_threshold:taxRule.target,
   alert_status:taxAlertStatus,
   alerted:taxAlerted,
   missing_reasons:taxMissingReasons,
   previous_valid_profit_cents:null,
   previous_baseline_source:'operations_center_managed',
  },
  erp_metric:{
   metric_key:'erp_profit',
   enabled:erpEnabled,
   profit_cents:centsStr(strictErpProfitCents),
   margin_percent:strictErpMarginPercent,
   cost_cents:centsStr(strictErpCostCents),
   deduction_cents:centsStr(erpDeductionCents),
   deduction_rate:ERP_DEDUCTION_RATE,
   installment_fee_cents:'0',
   threshold_mode:erpRule.mode,
   threshold_unit:erpRule.mode==='rate'?'percent':'yuan',
   loss_threshold:erpRule.loss,
   target_threshold:erpRule.target,
   alert_status:erpAlertStatus,
   alerted:erpAlerted,
   missing_reasons:erpMissingReasons,
   fallback_used:fallbackPartCount>0,
   fallback_part_count:fallbackPartCount,
   desktop_fallback_profit_cents:centsStr(fallbackErpProfitCents),
   desktop_fallback_margin_percent:fallbackErpMarginPercent,
   desktop_fallback_alert_status:fallbackErpAlertStatus,
   previous_valid_profit_cents:null,
   previous_baseline_source:'operations_center_managed',
  },
  has_manual_override:partTaxOverrides.length>0||shopManualTaxGoodsIds.size>0||shopGlobalTaxGoodsIds.size>0,
  manual_overrides:{
   part_tax_overrides:partTaxOverrides,
   shop_manual_tax_goodsids:[...shopManualTaxGoodsIds].sort(),
   shop_global_tax_goodsids:[...shopGlobalTaxGoodsIds].sort(),
  },
  source_timestamps:{
   latest_tax_updated_at:maxIso(...taxTimestamps),
   latest_erp_updated_at:maxIso(...erpTimestamps),
   latest_stock_updated_at:maxIso(...stockTimestamps),
   config_saved_at:lastSavedAtMap.get(row.configuration_id)??isoOrNull(row.fields_updated_at),
   computed_at:computedAt,
  },
 };
}

async function handleProfitAlerts({store,shop,params}){
 assertAllowedParams(params,['shop_id','only_alerted','include_drafts','limit','cursor']);
 const onlyAlerted=parseBoolParam(params,'only_alerted',false);
 const includeDrafts=parseBoolParam(params,'include_drafts',false);
 const limit=parseLimitParam(params);
 const fh=filterHashOf({only_alerted:onlyAlerted,include_drafts:includeDrafts});
 const rawCursor=params.get('cursor');
 const decoded=rawCursor?decodeAuditCursor(rawCursor,{endpoint:'profit_alerts',shopId:shop,filterHash:fh}):null;
 if(decoded&&(typeof decoded.last_id!=='string'||!decoded.last_id))
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});

 const overrides=store.workspaceWritable!==false;
 const computedAt=new Date().toISOString();

 return withRepeatableReadOnly(store.pool,async db=>{
  // 同一只读快照事务内串行读取设置、生效成本、分期、配置配件与 source_watermarks，确保利润明细与水位指纹严格同源。
  const sInfo=await readEffectiveSettings(db,shop);
  const allCostRows=await effectiveCosts(db,shop,null,overrides);
  const linkTermsMap=await readLinkInstallmentMap(db,shop,null);
  const costMap=new Map(allCostRows.map(r=>[r.goodsid,r]));

  // only_alerted=true 时按主键分批向后扫描，确保每页都能填满 limit 且 Keyset 游标不漏不重。
  const chunkSize=onlyAlerted?250:(limit+1);
  let scanAfter=decoded?.last_id??null;
  const matched=[];
  let exhausted=false;
  while(matched.length<=limit&&!exhausted){
   const {rows}=await db.query(
    `${LIGHTWEIGHT_CONFIG_SELECT}
     WHERE c.shop_id=$1
       AND c.archived_at IS NULL
       AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板'
       AND ($2::boolean OR (
        c.fields->'productDraft' IS DISTINCT FROM 'true'::jsonb
        AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb
       ))
       AND ($3::text IS NULL OR c.configuration_id > $3::text)
     ORDER BY c.configuration_id ASC
     LIMIT $4`,
    [shop,includeDrafts,scanAfter,chunkSize]
   );
   if(!rows.length){exhausted=true;break;}
   if(rows.length<chunkSize)exhausted=true;
   scanAfter=rows[rows.length-1].configuration_id;

   const chunkIds=rows.map(r=>r.configuration_id);
   const partsMap=await readAuditPartsMap(db,chunkIds);
   const lastSavedAtMap=await readLastSavedAtMap(db,shop,chunkIds);
   for(const row of rows){
    const item=evaluateConfigProfit(row,partsMap.get(row.configuration_id)?.actual??[],costMap,linkTermsMap,sInfo,lastSavedAtMap,computedAt);
    if(!onlyAlerted||item.alerted){
     matched.push(item);
     if(matched.length>limit)break;
    }
   }
  }

  const hasMore=matched.length>limit;
  const items=hasMore?matched.slice(0,limit):matched;
  const nextCursor=hasMore
   ?encodeAuditCursor('profit_alerts',shop,fh,{last_id:items[items.length-1].configuration_id})
   :null;
  const sourceWatermarks=await readShopSourceWatermarks(db,shop,{overrides,settingsInfo:sInfo});

  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     formula_version:PROFIT_FORMULA_VERSION,
     shop_coupon_cents:String(sInfo.couponCents),
     alert_rules:{
      bases:sInfo.profitAlert.bases,
      tax_profit:sInfo.profitAlert.taxProfit,
      erp_profit:sInfo.profitAlert.erpProfit,
     },
     items,
     next_cursor:nextCursor,
     has_more:hasMore,
     source_watermarks:sourceWatermarks,
    },
   },
  };
 });
}

// ── 接口 7：GET /api/v1/operations/audit/inventory-capacity ──
function evaluateConfigInventory(row,actualParts,costsByGoodsId,threshold,lastSavedAtMap,computedAt){
 // 同货号多行先合并每套需求量并保留全部槽位；特殊占位项不占库存。
 const aggregated=new Map();
 const invalidParts=[];
 for(const rawPart of actualParts){
  const norm=normalizeSpecialComponent(rawPart);
  if(isSpecialComponent(norm))continue;
  const goodsId=String(norm.goodsId??'');
  const name=String(norm.name??'');
  const slot=String(norm.slot??'');
  if(!name&&!goodsId)continue;

  const qty=Number(norm.qty);
  const validQty=Number.isSafeInteger(qty)&&qty>0;
  const key=goodsId||`__unbound__:${norm.lineId||slot||name}`;
  if(!aggregated.has(key)){
   aggregated.set(key,{goodsid:goodsId,name:name||goodsId,slots:[],requiredQty:0,invalidQty:false});
  }
  const entry=aggregated.get(key);
  if(slot&&!entry.slots.includes(slot))entry.slots.push(slot);
  if(!validQty)entry.invalidQty=true;
  else entry.requiredQty+=qty;
 }

 const components=[];
 const stockTimes=[];
 const erpSyncTimes=[];
 const costTimes=[];

 for(const entry of aggregated.values()){
  const stock=componentStock(entry.goodsid,costsByGoodsId,threshold);
  const hits=costsByGoodsId.get(entry.goodsid)||[];
  const costDoc=hits.length===1?hits[0]:null;
  const stockUpdatedAt=isoOrNull(stock.updatedAt);
  if(stockUpdatedAt)stockTimes.push(stockUpdatedAt);
  if(costDoc?.erpManualSyncedAt)erpSyncTimes.push(costDoc.erpManualSyncedAt);
  if(costDoc?.taxUpdatedAt)costTimes.push(costDoc.taxUpdatedAt);
  if(costDoc?.globalTax?.at)costTimes.push(costDoc.globalTax.at);

  const reqQty=entry.invalidQty||entry.requiredQty<=0?null:entry.requiredQty;
  const available=stock.value;
  const incoming=stock.incoming;
  const buildable=available!==null&&reqQty!==null?Math.max(0,Math.floor(available/reqQty)):null;
  const incomingBuildable=incoming!==null&&reqQty!==null?Math.max(0,Math.floor(incoming/reqQty)):null;

  let stockState='ok';
  let unknownReason=null;
  if(reqQty===null){
   stockState='unknown';
   unknownReason='配件需求数量无效';
  }else if(available===null){
   stockState='unknown';
   unknownReason=stock.reason||'库存尚未确认';
  }else if(buildable===0){
   stockState='out_of_stock';
  }

  components.push({
   goodsid:entry.goodsid,
   name:entry.name,
   slots:entry.slots,
   available_qty:available,
   incoming_available_qty:incoming,
   required_qty:reqQty,
   buildable_sets:buildable,
   incoming_buildable_sets:incomingBuildable,
   stock_state:stockState,
   ...(unknownReason!==null?{unknown_reason:unknownReason}:{}),
   stock_updated_at:stockUpdatedAt,
  });
 }

 const capacityOf=field=>{
  if(!components.length)return null;
  let minVal=null,hasUnknown=false;
  for(const c of components){
   const v=c[field];
   if(v===null){hasUnknown=true;continue;}
   if(v===0)return 0;
   minVal=minVal===null?v:Math.min(minVal,v);
  }
  return hasUnknown?null:minVal;
 };

 const buildableSets=capacityOf('buildable_sets');
 const incomingBuildableSets=capacityOf('incoming_buildable_sets');
 const status=buildableSets===0?'out':buildableSets===null?'unknown':buildableSets<=threshold?'low':'ok';

 // 全部并列瓶颈（不截断）、全部缺货配件（不截 Top-N）、全部未知库存配件（不截断）。
 const outOfStockParts=components.filter(c=>c.stock_state==='out_of_stock');
 const unknownStockParts=components.filter(c=>c.stock_state==='unknown');
 const bottleneckParts=buildableSets===null
  ?[]
  :components.filter(c=>c.buildable_sets!==null&&c.buildable_sets===buildableSets);

 return {
  configuration_id:String(row.configuration_id),
  shop_id:String(row.shop_id),
  product_id:String(row.product_id??''),
  product_name:String(row.product_name??''),
  configuration_name:String(row.name??''),
  spu:String(row.spu??''),
  sku:String(row.sku??''),
  config_version:String(row.config_version),
  product_draft:row.product_draft_raw===true,
  threshold,
  status,
  buildable_sets:buildableSets,
  incoming_buildable_sets:incomingBuildableSets,
  component_count:components.length,
  bottleneck_parts:bottleneckParts,
  out_of_stock_parts:outOfStockParts,
  unknown_stock_parts:unknownStockParts,
  source_timestamps:{
   earliest_stock_updated_at:minIso(...stockTimes),
   latest_stock_updated_at:maxIso(...stockTimes),
   erp_manual_synced_at:maxIso(...erpSyncTimes),
   latest_cost_updated_at:maxIso(...costTimes),
   config_saved_at:lastSavedAtMap.get(row.configuration_id)??isoOrNull(row.fields_updated_at),
   computed_at:computedAt,
  },
 };
}

async function handleInventoryCapacity({store,shop,params}){
 assertAllowedParams(params,['shop_id','include_drafts','threshold','limit','cursor']);
 const includeDrafts=parseBoolParam(params,'include_drafts',false);
 const threshold=parseThresholdParam(params,5);
 const limit=parseLimitParam(params);
 const fh=filterHashOf({include_drafts:includeDrafts,threshold});
 const rawCursor=params.get('cursor');
 const decoded=rawCursor?decodeAuditCursor(rawCursor,{endpoint:'inventory_capacity',shopId:shop,filterHash:fh}):null;
 if(decoded&&(typeof decoded.last_id!=='string'||!decoded.last_id))
  throw new Fault('INVALID_CURSOR',400,{field:'cursor'});

 const overrides=store.workspaceWritable!==false;
 const computedAt=new Date().toISOString();

 return withRepeatableReadOnly(store.pool,async db=>{
  // 同一只读快照事务内串行读取配置、生效库存、配件与 source_watermarks，确保可装量明细与库存水位指纹严格同源。
  const {rows}=await db.query(
   `${LIGHTWEIGHT_CONFIG_SELECT}
    WHERE c.shop_id=$1
      AND c.archived_at IS NULL
      AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板'
      AND ($2::boolean OR (
       c.fields->'productDraft' IS DISTINCT FROM 'true'::jsonb
       AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb
      ))
      AND ($3::text IS NULL OR c.configuration_id > $3::text)
    ORDER BY c.configuration_id ASC
    LIMIT $4`,
   [shop,includeDrafts,decoded?.last_id??null,limit+1]
  );
  const allCostRows=await effectiveCosts(db,shop,null,overrides);

  const hasMore=rows.length>limit;
  const pageRows=hasMore?rows.slice(0,limit):rows;
  const pageIds=pageRows.map(r=>r.configuration_id);
  const costsByGoodsId=new Map();
  const allStockTimes=[],allErpSyncTimes=[],allCostTimes=[];
  for(const row of allCostRows){
   const doc={...(row.document||{}),goodsId:row.goodsid};
   if(!costsByGoodsId.has(row.goodsid))costsByGoodsId.set(row.goodsid,[]);
   costsByGoodsId.get(row.goodsid).push(doc);
   if(doc.stockUpdatedAt)allStockTimes.push(doc.stockUpdatedAt);
   if(doc.erpManualSyncedAt)allErpSyncTimes.push(doc.erpManualSyncedAt);
   if(doc.taxUpdatedAt)allCostTimes.push(doc.taxUpdatedAt);
   if(doc.globalTax?.at)allCostTimes.push(doc.globalTax.at);
  }

  const partsMap=await readAuditPartsMap(db,pageIds);
  const lastSavedAtMap=await readLastSavedAtMap(db,shop,pageIds);
  const sourceWatermarks=await readShopSourceWatermarks(db,shop,{overrides});
  const items=pageRows.map(r=>evaluateConfigInventory(r,partsMap.get(r.configuration_id)?.actual??[],costsByGoodsId,threshold,lastSavedAtMap,computedAt));
  const nextCursor=hasMore
   ?encodeAuditCursor('inventory_capacity',shop,fh,{last_id:pageRows[pageRows.length-1].configuration_id})
   :null;

  return {
   status:200,
   body:{
    ok:true,
    data:{
     shop_id:shop,
     threshold,
     items,
     next_cursor:nextCursor,
     has_more:hasMore,
     source_timestamps:{
      earliest_stock_updated_at:minIso(...allStockTimes),
      latest_stock_updated_at:maxIso(...allStockTimes),
      erp_manual_synced_at:maxIso(...allErpSyncTimes),
      latest_cost_updated_at:maxIso(...allCostTimes),
      computed_at:computedAt,
     },
     source_watermarks:sourceWatermarks,
    },
   },
  };
 });
}

/** 统一分发 /api/v1/operations/audit/* 只读路由（已通过身份认证、GET 校验与本店 operations 硬门禁）。 */
export async function dispatchAuditReadonlyRoute({pathname,params,store,member,shop,decodeId}){
 const sub=pathname.slice('/api/v1/operations/audit/'.length);
 if(sub==='actors')return handleActors({store,member,shop,params});
 if(sub==='configurations/snapshot')return handleConfigurationsSnapshot({store,shop,params});
 if(sub==='configurations/by-ids')return handleConfigurationsByIds({store,shop,params});
 if(sub==='configuration-changes')return handleConfigurationChanges({store,member,shop,params});
 if(sub==='effective-costs')return handleEffectiveCosts({store,shop,params});
 if(sub==='profit-alerts')return handleProfitAlerts({store,shop,params});
 if(sub==='inventory-capacity')return handleInventoryCapacity({store,shop,params});
 const single=/^configurations\/([^/]+)$/.exec(sub);
 if(single){
  const id=decodeId(single[1]);
  return handleConfigurationSingle({store,shop,id,params});
 }
 throw new Fault('NOT_FOUND',404);
}
