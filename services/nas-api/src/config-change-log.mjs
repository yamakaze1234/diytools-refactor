// 工作台配置保存变更日志与每店账号姓名映射辅助：snake_case 对齐、ID/货号字符串化、拆分 has_actual_bom_change 与 change_kinds[]。
import {Fault} from './config.mjs';

const own=(o,k)=>o!==null&&typeof o==='object'&&Object.hasOwn(o,k);
const goodText=(v,max=128)=>typeof v==='string'&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
const sourceCodePattern=/^[a-z0-9][a-z0-9_-]{0,63}$/;
const ACTOR_CONTROL_CHAR_RE=/[\x00-\x1f\x7f]|\p{Cc}/u;
const DEFAULT_ACTOR_SYNC_CACHE_MAX=3072;

/** 规范化账号姓名目录字段：拒绝非字符串、空白、超长或含控制字符的值。 */
export function normalizeActorDirectoryText(value,maxLength=128){
 if(typeof value!=='string'||ACTOR_CONTROL_CHAR_RE.test(value))return null;
 const trimmed=value.trim();
 if(!trimmed||trimmed.length>maxLength)return null;
 return trimmed;
}

export const CHANGE_SOURCE_LABELS=Object.freeze({
 config_edit:'单套配置编辑',
 config_create:'新建配置',
 config_design:'保存图格式',
 config_archive:'归档配置',
 config_restore:'恢复配置',
 config_purge:'彻底删除配置',
 batch_create:'批量新建配置',
 batch_archive:'批量归档配置',
 batch_restore:'批量恢复配置',
 batch_purge:'批量彻底删除配置',
 workspace_batch:'批量修改配置',
 draft_batch_save:'批量保存配置草稿',
 inventory_replace:'库存检查批量换件',
 global_batch:'全局批量改配件',
 link_parts:'链接内配件批量修改',
 text_override:'手工覆写显示名称',
 batch_price:'手动批量调价',
 batch_field_edit:'批量修改配置字段',
 source_follow:'输出源同步更新',
 overview_addon_sync:'全局加购同步',
 service_batch:'批量更新默认承诺',
 part_undo:'批量改件撤销/重做',
 legacy_import:'旧备份导入配置',
 ai_batch:'AI 批量修改',
 agent_batch:'Agent 批量修改',
 link_freeze:'链接移入草稿',
 link_thaw:'链接移回链接区',
 link_delete:'删除整条链接',
 template_apply:'套用配置模板',
 auto_renumber:'自动重新编号',
 unknown:'未知来源',
});

/** 校验可选来源字段，旧客户端省略时不报错。 */
export function validateChangeSourceFields(body){
 if(own(body,'change_source')){
  if(typeof body.change_source!=='string'||!sourceCodePattern.test(body.change_source))
   throw new Fault('VALIDATION_FAILED',400,{field:'change_source'});
 }
 if(own(body,'change_source_label')){
  if(!goodText(body.change_source_label,128))
   throw new Fault('VALIDATION_FAILED',400,{field:'change_source_label'});
 }
}

/** 解析操作来源与可读中文标签：优先显式字段，其次 hold_sales_products.source，最后按动作兜底。 */
export function resolveChangeSource(body,{action=null,actions=null,fallbackSource=null,fallbackLabel=''}={}){
 const explicitSource=typeof body?.change_source==='string'&&sourceCodePattern.test(body.change_source)?body.change_source:null;
 const explicitLabel=typeof body?.change_source_label==='string'&&goodText(body.change_source_label,128)?body.change_source_label.trim():'';
 const holdSource=typeof body?.hold_sales_products?.source==='string'&&sourceCodePattern.test(body.hold_sales_products.source)?body.hold_sales_products.source:null;
 const holdLabel=typeof body?.hold_sales_products?.batch_label==='string'&&goodText(body.hold_sales_products.batch_label,128)?body.hold_sales_products.batch_label.trim():'';

 let inferred=fallbackSource;
 if(!inferred&&action){
  inferred={
   create:'config_create',
   replace:'config_edit',
   design:'config_design',
   archive:'config_archive',
   restore:'config_restore',
   purge:'config_purge',
   service:'service_batch',
   link_freeze:'link_freeze',
   link_thaw:'link_thaw',
   link_delete:'link_delete',
   template_apply:'template_apply',
   renumber:'auto_renumber',
  }[action]??'unknown';
 }else if(!inferred&&Array.isArray(actions)&&actions.length){
  const set=new Set(actions);
  if(set.size===1){
   const only=[...set][0];
   inferred={
    create:'batch_create',
    archive:'batch_archive',
    restore:'batch_restore',
    purge:'batch_purge',
    service:'service_batch',
    design:'config_design',
    link_freeze:'link_freeze',
    link_thaw:'link_thaw',
    link_delete:'link_delete',
   }[only]??'workspace_batch';
  }else inferred='workspace_batch';
 }

 const changeSource=explicitSource||holdSource||inferred||'unknown';
 const changeSourceLabel=explicitLabel||(explicitSource?'':holdLabel)||fallbackLabel||CHANGE_SOURCE_LABELS[changeSource]||changeSource;
 return {changeSource,changeSourceLabel};
}

/** 仅保留配件审计所需的轻量字段（snake_case，ID/货号字符串化，含 displayName/posterVisible/specialComponent），严禁混入 design/成本。 */
export function compactPart(part,fallbackPosition=null){
 if(!part||typeof part!=='object')return null;
 const line_id=String(part.line_id??part.lineId??'');
 const slot=String(part.slot??'');
 const goodsid=String(part.goodsid??part.goodsId??'');
 const name=String(part.name??'');
 const qty=Number.isSafeInteger(part.qty)?part.qty:Number(part.qty??0);
 const rawPos=part.position??fallbackPosition;
 const position=Number.isSafeInteger(rawPos)&&rawPos>0?rawPos:null;
 const source_id=String(part.source_id??part.sourceId??'');
 const rawDisplayName=part.display_name??part.displayName;
 const display_name=typeof rawDisplayName==='string'&&rawDisplayName!==''?rawDisplayName:null;
 const rawPosterVisible=part.poster_visible??part.posterVisible;
 const poster_visible=rawPosterVisible===false||rawPosterVisible==='false'?false:true;
 const rawSpecial=part.special_component??part.specialComponent;
 const special_component=rawSpecial===true||rawSpecial==='true';
 return {
  line_id,
  ...(position!==null?{position}:{}),
  slot,
  goodsid,
  name,
  qty,
  ...(source_id?{source_id}:{}),
  ...(display_name!==null?{display_name}:{}),
  ...(!poster_visible?{poster_visible:false}:{}),
  ...(special_component?{special_component:true}:{}),
 };
}

export function compactPartsList(list){
 if(!Array.isArray(list)||!list.length)return [];
 return list.map((part,index)=>compactPart(part,index+1)).filter(Boolean);
}

const partLabel=(part,side)=>side==='display'?(part.display_name||part.name):part.name;
const isSpecial=part=>part.special_component===true;
const posterVisible=part=>part.poster_visible!==false;

/** 按实际/展示侧分别计算配件前后差异、精确 change_kinds[] 及是否构成实际 BOM 实质变化。 */
export function analyzePartChanges(beforeList,afterList,side='actual'){
 const before=compactPartsList(beforeList);
 const after=compactPartsList(afterList);
 const diff=[];
 const kinds=new Set();
 const beforeByLine=new Map();
 const afterByLine=new Map();
 const unmatchedBefore=[];
 const unmatchedAfter=[];

 for(const item of before){
  if(item.line_id&&!beforeByLine.has(item.line_id))beforeByLine.set(item.line_id,item);
  else unmatchedBefore.push(item);
 }
 for(const item of after){
  if(item.line_id&&!afterByLine.has(item.line_id))afterByLine.set(item.line_id,item);
  else unmatchedAfter.push(item);
 }

 const matchedOrderPairs=[];

 const comparePair=(prev,next)=>{
  matchedOrderPairs.push([prev.position,next.position]);
  const prevSpec=isSpecial(prev),nextSpec=isSpecial(next);
  const prevLabel=partLabel(prev,side),nextLabel=partLabel(next,side);
  const goodsChanged=prev.goodsid!==next.goodsid;
  const specialChanged=prevSpec!==nextSpec||(prevSpec&&nextSpec&&prev.name!==next.name);
  const noGoodsReplace=!prev.goodsid&&!next.goodsid&&prev.name!==next.name;

  if(goodsChanged||specialChanged||noGoodsReplace){
   kinds.add(`${side}_replace`);
   diff.push({
    type:'replaced',
    line_id:next.line_id||prev.line_id,
    slot:next.slot||prev.slot,
    ...(prev.slot!==next.slot?{before_slot:prev.slot,after_slot:next.slot}:{}),
    before_goodsid:prev.goodsid,
    after_goodsid:next.goodsid,
    before_qty:prev.qty,
    after_qty:next.qty,
    before_name:prevLabel,
    after_name:nextLabel,
    ...(prevSpec!==nextSpec?{before_special:prevSpec,after_special:nextSpec}:{}),
   });
   return;
  }

  let emitted=false;
  if(prev.qty!==next.qty){
   kinds.add(`${side}_qty`);
   diff.push({
    type:'qty_changed',
    line_id:next.line_id||prev.line_id,
    slot:next.slot||prev.slot,
    ...(prev.slot!==next.slot?{before_slot:prev.slot,after_slot:next.slot}:{}),
    goodsid:next.goodsid,
    before_goodsid:prev.goodsid,
    after_goodsid:next.goodsid,
    before_qty:prev.qty,
    after_qty:next.qty,
    before_name:prevLabel,
    after_name:nextLabel,
   });
   emitted=true;
  }
  if(prevLabel!==nextLabel||prev.slot!==next.slot){
   kinds.add(side==='actual'?'actual_label':'display_name');
   if(!emitted){
    diff.push({
     type:'updated',
     line_id:next.line_id||prev.line_id,
     slot:next.slot||prev.slot,
     ...(prev.slot!==next.slot?{before_slot:prev.slot,after_slot:next.slot}:{}),
     goodsid:next.goodsid,
     before_goodsid:prev.goodsid,
     after_goodsid:next.goodsid,
     before_qty:prev.qty,
     after_qty:next.qty,
     before_name:prevLabel,
     after_name:nextLabel,
    });
    emitted=true;
   }
  }
  if(side==='display'&&posterVisible(prev)!==posterVisible(next)){
   kinds.add('display_poster_visible');
   if(!emitted){
    diff.push({
     type:'poster_visible_changed',
     line_id:next.line_id||prev.line_id,
     slot:next.slot||prev.slot,
     goodsid:next.goodsid,
     before_goodsid:prev.goodsid,
     after_goodsid:next.goodsid,
     before_qty:prev.qty,
     after_qty:next.qty,
     before_name:prevLabel,
     after_name:nextLabel,
     before_poster_visible:posterVisible(prev),
     after_poster_visible:posterVisible(next),
    });
   }
  }
 };

 for(const [lineId,prev] of beforeByLine){
  if(afterByLine.has(lineId))comparePair(prev,afterByLine.get(lineId));
  else unmatchedBefore.push(prev);
 }
 for(const [lineId,next] of afterByLine){
  if(!beforeByLine.has(lineId))unmatchedAfter.push(next);
 }

 // 同槽位重生成 line_id 的替换/改数：先消掉完全一致的项，再按同货号或单槽位一一配对。
 const slots=new Set([...unmatchedBefore.map(x=>x.slot),...unmatchedAfter.map(x=>x.slot)]);
 for(const slot of slots){
  const prevPool=unmatchedBefore.filter(x=>x.slot===slot);
  const nextPool=unmatchedAfter.filter(x=>x.slot===slot);
  for(let i=prevPool.length-1;i>=0;i--){
   const idx=nextPool.findIndex(n=>
    n.goodsid===prevPool[i].goodsid&&partLabel(n,side)===partLabel(prevPool[i],side)&&
    n.qty===prevPool[i].qty&&isSpecial(n)===isSpecial(prevPool[i])&&
    (side!=='display'||posterVisible(n)===posterVisible(prevPool[i]))
   );
   if(idx>=0){
    matchedOrderPairs.push([prevPool[i].position,nextPool[idx].position]);
    prevPool.splice(i,1);nextPool.splice(idx,1);
   }
  }
  for(let i=prevPool.length-1;i>=0;i--){
   if(!prevPool[i].goodsid)continue;
   const idx=nextPool.findIndex(n=>n.goodsid===prevPool[i].goodsid&&isSpecial(n)===isSpecial(prevPool[i]));
   if(idx>=0){comparePair(prevPool[i],nextPool[idx]);prevPool.splice(i,1);nextPool.splice(idx,1);}
  }
  if(prevPool.length===1&&nextPool.length===1){
   comparePair(prevPool[0],nextPool[0]);
   continue;
  }
  for(const prev of prevPool){
   kinds.add(`${side}_remove`);
   diff.push({
    type:'removed',
    line_id:prev.line_id,
    slot:prev.slot,
    goodsid:prev.goodsid,
    before_goodsid:prev.goodsid,
    after_goodsid:null,
    before_qty:prev.qty,
    after_qty:0,
    before_name:partLabel(prev,side),
    after_name:'',
   });
  }
  for(const next of nextPool){
   kinds.add(`${side}_add`);
   diff.push({
    type:'added',
    line_id:next.line_id,
    slot:next.slot,
    goodsid:next.goodsid,
    before_goodsid:null,
    after_goodsid:next.goodsid,
    before_qty:0,
    after_qty:next.qty,
    before_name:'',
    after_name:partLabel(next,side),
   });
  }
 }

 // 检测纯排序变化（成员完全对应但相对顺序改变）。
 if(matchedOrderPairs.length>1&&matchedOrderPairs.every(([a,b])=>a!==null&&b!==null)){
  const sorted=[...matchedOrderPairs].sort((a,b)=>a[0]-b[0]);
  for(let i=1;i<sorted.length;i++){
   if(sorted[i][1]<sorted[i-1][1]){
    kinds.add(`${side}_reorder`);
    break;
   }
  }
 }

 const hasActualBomChange=side==='actual'&&(
  kinds.has('actual_replace')||kinds.has('actual_qty')||kinds.has('actual_add')||kinds.has('actual_remove')
 );
 const hasDisplayChange=side==='display'&&kinds.size>0;
 return {before,after,diff,kinds:[...kinds],hasActualBomChange,hasDisplayChange};
}

/** 兼容旧调用的纯差异计算辅助。 */
export function computePartDiff(beforeList,afterList,side='actual'){
 return analyzePartChanges(beforeList,afterList,side).diff;
}

// 纯生命周期动作不修改配件本身，严禁触发 actual_add/actual_remove 或 has_actual_bom_change。
const PURE_LIFECYCLE_ACTIONS=new Set(['archive','restore','purge','link_freeze','link_thaw','link_delete']);

/** 构造单条配置变更日志记录：严格区分 has_actual_bom_change、has_display_part_change 与 change_kinds[]。 */
export function buildConfigurationChangeEntry({
 configurationId,
 productId='',
 configurationName='',
 productName='',
 spu='',
 sku='',
 action,
 changeSource='unknown',
 changeSourceLabel='',
 beforeVersion=null,
 afterVersion,
 beforePriceCents=undefined,
 afterPriceCents=undefined,
 beforeActualParts=[],
 afterActualParts=[],
 beforeDisplayParts=[],
 afterDisplayParts=[],
}){
 const pureLifecycle=PURE_LIFECYCLE_ACTIONS.has(action);
 const actual=pureLifecycle
  ?{before:[],after:[],diff:[],kinds:[],hasActualBomChange:false,hasDisplayChange:false}
  :analyzePartChanges(beforeActualParts,afterActualParts,'actual');
 const display=pureLifecycle
  ?{before:[],after:[],diff:[],kinds:[],hasActualBomChange:false,hasDisplayChange:false}
  :analyzePartChanges(beforeDisplayParts,afterDisplayParts,'display');
 const kinds=new Set([...actual.kinds,...display.kinds]);

 if(pureLifecycle||action==='create'||action==='template_apply'){
  kinds.add('lifecycle');
 }
 const hasAnyPartTouch=actual.kinds.length>0||display.kinds.length>0;
 if(!hasAnyPartTouch&&!kinds.has('lifecycle')){
  const priceChanged=beforePriceCents!==undefined&&afterPriceCents!==undefined&&beforePriceCents!==afterPriceCents;
  if(action==='replace'&&(priceChanged||changeSource==='batch_price'))kinds.add('price_only');
  else kinds.add('metadata_only');
 }

 return {
  configuration_id:String(configurationId),
  product_id:String(productId??''),
  configuration_name:String(configurationName??''),
  product_name:String(productName??''),
  spu:String(spu??''),
  sku:String(sku??''),
  action,
  source:changeSource,
  source_label:changeSourceLabel||CHANGE_SOURCE_LABELS[changeSource]||changeSource,
  before_version:beforeVersion===null||beforeVersion===undefined?null:String(beforeVersion),
  after_version:String(afterVersion),
  has_actual_bom_change:actual.hasActualBomChange,
  has_display_part_change:display.hasDisplayChange,
  change_kinds:[...kinds],
  actual_parts_before:hasAnyPartTouch?actual.before:[],
  actual_parts_after:hasAnyPartTouch?actual.after:[],
  actual_parts_diff:actual.diff,
  display_parts_before:hasAnyPartTouch?display.before:[],
  display_parts_after:hasAnyPartTouch?display.after:[],
  display_parts_diff:display.diff,
 };
}

/** 批量预取配置的展示与实际配件（含 displayName/posterVisible/specialComponent），避免 N+1 与重型视图。 */
export async function readConfigurationPartsMap(db,configurationIds){
 const ids=[...new Set((configurationIds??[]).filter(Boolean))];
 const map=new Map();
 for(const id of ids)map.set(id,{display:[],actual:[]});
 if(!ids.length)return map;
 const {rows}=await db.query(
  `SELECT configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,
          attrs->>'displayName' AS display_name,
          attrs->>'posterVisible' AS poster_visible,
          attrs->'specialComponent' AS special_component
   FROM intel_live.parts
   WHERE configuration_id=ANY($1::text[])
   ORDER BY configuration_id,part_kind,position`,
  [ids]
 );
 for(const row of rows){
  const bucket=map.get(row.configuration_id);
  if(!bucket)continue;
  const target=row.part_kind==='actual'?bucket.actual:bucket.display;
  target.push(compactPart(row));
 }
 return map;
}

/** 检查 044 变更日志函数是否已安装（不抛出异常，避免污染当前 PostgreSQL 事务）。 */
export async function changeLogInstalled(db){
 const {rows:[row]}=await db.query(
  "SELECT to_regprocedure('intel_live.record_configuration_changes(text,text,text,uuid,uuid,jsonb)') IS NOT NULL AS installed"
 );
 return row?.installed===true;
}

/** 幂等同步已验证的账号与姓名映射到本店目录；缺少 044 迁移（42883/42P01）或含非法字符时静默跳过，绝不发起任何外网请求。 */
export async function syncActorDirectory(db,member){
 const workspaceId=normalizeActorDirectoryText(member?.workspaceId,128);
 const uid=normalizeActorDirectoryText(member?.uid,256);
 const name=normalizeActorDirectoryText(member?.name,128);
 if(!workspaceId||!uid||!name)return false;
 const provider=uid.startsWith('cq360:')?'cq360':uid.startsWith('system:')?'system':'local';
 const rawUsername=typeof member?.username==='string'&&!ACTOR_CONTROL_CHAR_RE.test(member.username)?member.username.trim():'';
 const username=rawUsername.length<=192?rawUsername:'';
 try{
  const {rows:[row]}=await db.query(
   'SELECT intel_live.upsert_actor_directory($1,$2,$3,$4,$5) AS ok',
   [workspaceId,uid,name,provider,username]
  );
  return row?.ok===true;
 }catch(error){
  if(error.code==='42883'||error.code==='42P01')return false;
  throw error;
 }
}

/**
 * 只读检查指定主体在本店是否已有历史操作记录：
 * 1) 若已安装 044，优先经 SECURITY DEFINER 函数 query_configuration_changes(..., limit=1) 检查 configuration_change_logs；
 * 2) 仅对当前数据库运行角色拥有 SELECT 权限的审计/回执表执行单条 EXISTS 只读探测，
 *    同时兼容生产最小权限（避免无权表触发 42501）与测试库直读审计表（audit_events/catalog_audit/workspace_audit）；
 * 3) 若 044 缺失（42883/42P01）且未在可读审计表命中，返回 checked=false 以便安全降级且不写入跳过缓存。
 */
export async function hasActorActivity(db,shopId,workspaceId,actorUid){
 const ws=normalizeActorDirectoryText(workspaceId,128);
 const uid=normalizeActorDirectoryText(actorUid,256);
 const shop=normalizeActorDirectoryText(shopId,64);
 if(!ws||!uid||!shop)return {checked:false,hasActivity:false};

 let missing044=false;
 try{
  const {rows}=await db.query(
   `SELECT 1 FROM intel_live.query_configuration_changes(
    $1::text,$2::text,NULL,NULL,NULL,NULL,$3::text,NULL,false,'desc',1
   ) LIMIT 1`,
   [ws,shop,uid]
  );
  if(rows.length>0)return {checked:true,hasActivity:true};
 }catch(error){
  if(error.code==='42883'||error.code==='42P01')missing044=true;
  else throw error;
 }

 // 仅探测运行角色具备 SELECT 权限的表，避免生产最小权限角色对无权表产生 42501 权限错误。
 const {rows:[priv]}=await db.query(
  `SELECT
   (to_regclass('intel_live.audit_events') IS NOT NULL AND has_table_privilege(current_user,'intel_live.audit_events','SELECT')) AS audit_events,
   (to_regclass('intel_live.catalog_audit') IS NOT NULL AND has_table_privilege(current_user,'intel_live.catalog_audit','SELECT')) AS catalog_audit,
   (to_regclass('intel_live.workspace_audit') IS NOT NULL AND has_table_privilege(current_user,'intel_live.workspace_audit','SELECT')) AS workspace_audit,
   (to_regclass('intel_live.save_receipts') IS NOT NULL AND has_table_privilege(current_user,'intel_live.save_receipts','SELECT')) AS save_receipts,
   (to_regclass('intel_live.catalog_receipts') IS NOT NULL AND has_table_privilege(current_user,'intel_live.catalog_receipts','SELECT')) AS catalog_receipts,
   (to_regclass('intel_live.workspace_receipts') IS NOT NULL AND has_table_privilege(current_user,'intel_live.workspace_receipts','SELECT')) AS workspace_receipts`
 );

 const clauses=[];
 if(priv?.audit_events){
  clauses.push('EXISTS(SELECT 1 FROM intel_live.audit_events WHERE workspace_id=$1 AND actor_uid=$2 AND shop_id=$3)');
 }else if(priv?.save_receipts){
  clauses.push('EXISTS(SELECT 1 FROM intel_live.save_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND shop_id=$3)');
 }
 if(priv?.catalog_audit){
  clauses.push('EXISTS(SELECT 1 FROM intel_live.catalog_audit WHERE workspace_id=$1 AND actor_uid=$2)');
 }else if(priv?.catalog_receipts){
  clauses.push('EXISTS(SELECT 1 FROM intel_live.catalog_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND shop_id=$3)');
 }
 if(priv?.workspace_audit){
  clauses.push('EXISTS(SELECT 1 FROM intel_live.workspace_audit WHERE workspace_id=$1 AND actor_uid=$2)');
 }else if(priv?.workspace_receipts){
  clauses.push('EXISTS(SELECT 1 FROM intel_live.workspace_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND shop_id=$3)');
 }

 if(clauses.length){
  const needsShop=clauses.some(sql=>sql.includes('$3'));
  const {rows:[row]}=await db.query(
   `SELECT (${clauses.join(' OR ')}) AS found`,
   needsShop?[ws,uid,shop]:[ws,uid]
  );
  if(row?.found===true)return {checked:true,hasActivity:true};
 }

 return {checked:!missing044,hasActivity:false};
}

/**
 * 仅在公司身份通过 /api/v1/me 全部认证与准入门禁后，按店边界同步可信姓名至 actor_directory：
 * 1) 本次已获授权限的店铺（grantedShopIds）直接同步姓名目录；
 * 2) 未获授权的他店必须先经 hasActorActivity 只读核验存在本店历史操作记录才同步，无权限且无历史记录严禁写入；
 * 3) 按 (workspaceId, uid, shopId) 维护实例级有界 LRU 缓存（默认上限 3072），记录 synced/no_activity 两种状态，
 *    重复登录对已同步店和无记录他店均保持 0 查询、0 写入；后续新获授店权立即绕过 no_activity 补齐同步；
 * 4) 任何检查/同步失败（含缺失 044 报 42883/42P01）安全降级不阻断登录，且不写入缓存以便下次重试。
 */
export function createLoginActorDirectorySync({shopStores=null,defaultStore=null,maxEntries=DEFAULT_ACTOR_SYNC_CACHE_MAX}={}){
 const limit=Number.isSafeInteger(maxEntries)&&maxEntries>0?maxEntries:DEFAULT_ACTOR_SYNC_CACHE_MAX;
 const cache=new Map();
 const inFlight=new Map();
 const generations=new Map();
 const remember=(key,entry)=>{
  if(cache.has(key))cache.delete(key);
  cache.set(key,entry);
  while(cache.size>limit){
   const oldest=cache.keys().next().value;
   if(oldest===undefined)break;
   cache.delete(oldest);
  }
 };
 return async(member,grantedShopIds=null)=>{
  if(!member||typeof member!=='object')return {synced:false,cached:false,writes:0,checks:0,skipped:'invalid_member'};
  const rights=member.companyRights;
  if(!rights||typeof rights!=='object'||Array.isArray(rights)||!Object.keys(rights).length)
   return {synced:false,cached:false,writes:0,checks:0,skipped:'not_company_member'};
  const workspaceId=normalizeActorDirectoryText(member.workspaceId,128);
  const uid=normalizeActorDirectoryText(member.uid,256);
  if(!workspaceId||!uid||!uid.startsWith('cq360:'))
   return {synced:false,cached:false,writes:0,checks:0,skipped:'not_cq360_uid'};
  const name=normalizeActorDirectoryText(member.name,128);
  if(!name)return {synced:false,cached:false,writes:0,checks:0,skipped:'invalid_name'};
  const targets=(shopStores?[...shopStores.entries()]:defaultStore?[[defaultStore.shopId??'intel',defaultStore]]:[])
   .filter(([,target])=>typeof target?.syncActorDirectory==='function');
  if(!targets.length)return {synced:false,cached:false,writes:0,checks:0,skipped:'no_targets'};
  const grantedShops=new Set(
   Array.isArray(grantedShopIds)||grantedShopIds instanceof Set
    ?[...grantedShopIds].map(shopId=>String(shopId))
    :[]
  );
  const payload={workspaceId,uid,name};

  const syncOne=async(shopId,target)=>{
   const shopKey=String(shopId);
   const granted=grantedShops.has(shopKey);
   const cacheKey=JSON.stringify([workspaceId,uid,shopKey]);
   const cached=cache.get(cacheKey);

   // 命中已同步同名缓存，或未获权他店已确认无历史记录（未获权前不会在本店产生新写入），直接跳过全部数据库调用。
   if(cached?.status==='synced'&&cached.name===name){
    remember(cacheKey,cached);
    return {ok:true,cached:true,writes:0,checks:0};
   }
   if(!granted&&cached?.status==='no_activity'){
    remember(cacheKey,cached);
    return {ok:true,cached:true,writes:0,checks:0};
   }

   const flightKey=JSON.stringify([cacheKey,granted,name]);
   if(inFlight.has(flightKey))return inFlight.get(flightKey);
   const generation=(generations.get(cacheKey)??0)+1;
   generations.set(cacheKey,generation);

   const run=(async()=>{
    let checks=0,writes=0;
    const isLatest=()=>generations.get(cacheKey)===generation;
    // 他店未获权且此前未在本店同步过：先核验本店是否存在历史操作记录，无记录严禁写入本店目录。
    if(!granted&&cached?.status!=='synced'){
     if(typeof target.hasActorActivity!=='function'){
      return {ok:true,cached:false,writes:0,checks:0};
     }
     checks=1;
     let activity;
     try{
      activity=await target.hasActorActivity(workspaceId,uid);
     }catch{
      if(isLatest())cache.delete(cacheKey);
      return {ok:false,cached:false,writes:0,checks};
     }
     const hasActivity=activity===true||activity?.hasActivity===true;
     const checked=activity===true||activity===false||activity?.checked===true;
     if(!hasActivity){
      // 仅当只读核验可靠完成时写入 no_activity 缓存；缺 044 或异常降级不缓存以便下次重试。
      if(checked&&isLatest())remember(cacheKey,{status:'no_activity'});
      else if(isLatest())cache.delete(cacheKey);
      return {ok:checked,cached:false,writes:0,checks};
     }
    }

    writes=1;
    let ok=false;
    try{
     ok=await target.syncActorDirectory(payload)===true;
    }catch{
     ok=false;
    }
    if(ok&&isLatest())remember(cacheKey,{status:'synced',name});
    else cache.delete(cacheKey);
    return {ok,cached:false,writes,checks};
   })();

   inFlight.set(flightKey,run);
   try{
    return await run;
   }finally{
    inFlight.delete(flightKey);
    if(generations.get(cacheKey)===generation)generations.delete(cacheKey);
   }
  };

  const results=await Promise.all(targets.map(([shopId,target])=>syncOne(shopId,target)));
  return {
   synced:results.every(r=>r.ok),
   cached:results.every(r=>r.cached),
   writes:results.reduce((sum,r)=>sum+r.writes,0),
   checks:results.reduce((sum,r)=>sum+r.checks,0),
  };
 };
}

/** 只读查询本店账号姓名映射（未安装 044 时返回空数组）。 */
export async function listActorDirectory(db,workspaceId,actorUids=null){
 try{
  const {rows}=await db.query(
   'SELECT actor_uid,provider,external_subject,display_name,username,first_seen_at,updated_at FROM intel_live.list_actor_directory($1,$2::text[])',
   [workspaceId,Array.isArray(actorUids)?actorUids:null]
  );
  return rows;
 }catch(error){
  if(error.code==='42883'||error.code==='42P01')return [];
  throw error;
 }
}

/** 同事务单条 SQL 写入整批配置变更日志（含提交序分配、本店操作人姓名同步与关联）。 */
export async function recordConfigurationChanges(db,{member,operationId,requestId,entries}){
 if(!Array.isArray(entries)||!entries.length)return 0;
 if(!await changeLogInstalled(db))return 0;
 const payload=entries.map((entry,index)=>({
  position:index+1,
  ...entry,
  before_version:entry.before_version===null||entry.before_version===undefined?null:String(entry.before_version),
  after_version:String(entry.after_version),
 }));
 const {rows:[row]}=await db.query(
  'SELECT intel_live.record_configuration_changes($1,$2,$3,$4::uuid,$5::uuid,$6::jsonb) AS inserted',
  [member.workspaceId,member.uid,member.name??'',operationId,requestId,JSON.stringify(payload)]
 );
 return row?.inserted??0;
}

/** 查询当前店铺配置变更流与 30 天连续前缀留存水位线（预留给阶段二快照起点与 CURSOR_EXPIRED 判定）。 */
export async function readConfigurationChangeWatermark(db,shop,{now=null}={}){
 const sql=now===null
  ?'SELECT intel_live.configuration_change_watermark($1) AS watermark'
  :'SELECT intel_live.configuration_change_watermark($1,$2::timestamptz) AS watermark';
 const params=now===null?[shop]:[shop,now];
 const {rows:[row]}=await db.query(sql,params);
 return row?.watermark??null;
}

/** 预留给阶段二的配置变更只读查询辅助（按 event_seq 提交序增量游标与多条件过滤）。 */
export async function queryConfigurationChanges(db,shop,{
 workspaceId=null,
 since=null,
 until=null,
 afterEventSeq=null,
 configurationId=null,
 actorUid=null,
 source=null,
 onlyActualBomChanges=false,
 order='desc',
 limit=100,
}={}){
 const {rows}=await db.query(
  `SELECT * FROM intel_live.query_configuration_changes(
   $1::text,$2::text,$3::timestamptz,$4::timestamptz,$5::bigint,$6::text,$7::text,$8::text,$9::boolean,$10::text,$11::integer
  )`,
  [workspaceId,shop,since,until,afterEventSeq,configurationId,actorUid,source,onlyActualBomChanges,order,limit]
 );
 return rows;
}
