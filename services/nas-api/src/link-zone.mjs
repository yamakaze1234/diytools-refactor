import {releaseArchivedMap} from './detail-maps.mjs';
import {isDeepStrictEqual} from 'node:util';
import {Fault} from './config.mjs';
import {shopLock} from './shop-scope.mjs';
import {buildConfigurationChangeEntry} from './config-change-log.mjs';
import {clearFreeze,freezeProduct,isLinkSalesReview,isPendingImageFreeze,readLinkSalesReviews,readSalesReview,reviewFrozenProduct,salesFreezeInstalled,salesPendingImageInstalled,salesTaskId,validateThaw} from './lan-sales-snapshot.mjs';

export async function lockProduct(db,shop,product){
 await shopLock(db,shop,814519,'product:'+product);
}

// 新建与恢复继承已有成员的分区。未建立链接的普通新建仍沿用原入口的标记。
export async function currentProductDraft(db,shop,product){
 const {rows:[row]}=await db.query(`SELECT bool_or(fields->'productDraft'='true'::jsonb) IS TRUE AS draft
  FROM intel_live.configurations WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL
  GROUP BY product_id`,[shop,product]);
 return row?.draft;
}

// 草稿删去的单套可能在七日后彻底清理，冻结期间原 ID 仍属于销售记录。
export async function guardFrozenConfigurationIds(db,shop,product,ids){
 if(!await salesFreezeInstalled(db))return;
 const {rows}=await db.query(`SELECT id AS configuration_id FROM intel_live.sales_link_freezes f,unnest($3::text[]) AS candidate(id)
  WHERE f.shop_id=$1 AND f.product_id<>$2 AND f.sort_keys ? id LIMIT 1`,[shop,product,ids]);
 if(rows.length)throw new Fault('CONFIGURATION_EXISTS',409,rows[0]);
}

export async function assertSkuAvailable(db,shop,product,id,spu,sku){
 if(!sku?.trim())return;
 const keys=[shop,spu.trim(),sku.trim()];
 const active=await db.query(`SELECT 1 FROM intel_live.configurations
  WHERE shop_id=$1 AND btrim(spu)=$2 AND btrim(sku)=$3 AND configuration_id<>$4 AND archived_at IS NULL LIMIT 1`,[...keys,id]);
 if(active.rows.length)throw new Fault('SKU_ALREADY_USED',409,{configuration_id:id});
 if(await salesFreezeInstalled(db)){
  const frozen=await db.query(`SELECT 1 FROM intel_live.sales_frozen_skus
   WHERE shop_id=$1 AND spu=$2 AND sku_id=$3 AND product_id<>$4 LIMIT 1`,[...keys,product]);
  if(frozen.rows.length)throw new Fault('SKU_ALREADY_USED',409,{configuration_id:id});
 }
}

// 复合操作允许在同一事务里删旧套、加新套；根据最终成员集合检查是否误删整链。
export async function guardFrozenArchives(db,shop,ids){
 if(!ids.length||!await salesFreezeInstalled(db))return;
 const {rows}=await db.query(`SELECT f.product_id FROM intel_live.sales_link_freezes f
  WHERE f.shop_id=$1 AND EXISTS(SELECT FROM intel_live.configurations c WHERE c.shop_id=$1
   AND c.product_id=f.product_id AND c.configuration_id=ANY($2::text[]))
  AND NOT EXISTS(SELECT FROM intel_live.configurations c WHERE c.shop_id=$1 AND c.product_id=f.product_id AND c.archived_at IS NULL)
  LIMIT 1`,[shop,ids]);
 if(rows.length)throw new Fault('LINK_DELETE_REQUIRED',409,rows[0]);
}

async function checkThawedSkus(db,shop,product){
 // 锁住本店写入后一次核对整链；同链的两个活跃配置也不能占用相同身份。
 const {rows}=await db.query(`SELECT c.configuration_id FROM intel_live.configurations c
  WHERE c.shop_id=$1 AND c.product_id=$2 AND c.archived_at IS NULL AND btrim(c.sku)<>''
  AND (EXISTS(SELECT FROM intel_live.configurations a WHERE a.shop_id=$1 AND a.archived_at IS NULL
   AND a.configuration_id<>c.configuration_id AND btrim(a.spu)=btrim(c.spu) AND btrim(a.sku)=btrim(c.sku))
  OR EXISTS(SELECT FROM intel_live.sales_frozen_skus f WHERE f.shop_id=$1 AND f.product_id<>$2
   AND f.spu=btrim(c.spu) AND f.sku_id=btrim(c.sku))) LIMIT 1`,[shop,product]);
 if(rows.length)throw new Fault('SKU_ALREADY_USED',409,rows[0]);
}

export async function applyLinkZone(db,shop,body,op,{legacy=false}={}){
 const {product_id:product,members,action}=body;
 if(!await salesFreezeInstalled(db))throw new Fault('NAS_SALES_FREEZE_NOT_INSTALLED',503);
 await lockProduct(db,shop,product);
 const {rows}=await db.query(`SELECT configuration_id,product_id,name,fields->>'product' AS product_name,spu,sku,version::text,fields->'productDraft'='true'::jsonb AS draft
  FROM intel_live.configurations WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL ORDER BY configuration_id FOR UPDATE`,[shop,product]);
 const current=new Map(rows.map(row=>[row.configuration_id,row]));
 if(current.size!==members.length||members.some(m=>!current.has(m.id)))throw new Fault('PRODUCT_MEMBERS_CHANGED',409);
 for(const member of members){
  const row=current.get(member.id);
  if(row.version!==member.expected_version)
   throw new Fault('VERSION_CONFLICT',409,{configuration_id:member.id,current_version:row.version});
 }
 if(action!=='delete'&&rows.every(row=>(row.draft===true)===(action==='freeze')))
  throw new Fault('LINK_ZONE_REQUIRED',409,{product_id:product});
 if(!legacy&&action==='thaw'){
  const review=isLinkSalesReview(body.sourceDigest)?{settingsVersion:null,sourceDigest:(await readLinkSalesReviews(db,shop,[product])).reviews.get(product)}:
   await readSalesReview(db,shop);
  if(review.settingsVersion!==body.settingsVersion||review.sourceDigest!==body.sourceDigest)
   throw new Fault('DEPENDENCY_CONFLICT',409,{field:'salesReview',product_id:product});
 }
 if(action==='freeze')await freezeProduct(db,shop,product,op);
 // 轻量更新只触碰区域、排序或归档标记；配置原文和大尺寸设计数据不会随请求重传。
 const {rows:changed}=await db.query(`UPDATE intel_live.configurations c SET version=c.version+1,
  fields=CASE WHEN $3='delete' THEN c.fields ELSE c.fields||jsonb_build_object('productDraft',$3='freeze') END,
  workspace_order=coalesce(m."workspaceOrder",c.workspace_order),
  archived_at=CASE WHEN $3='delete' THEN now() ELSE c.archived_at END
  FROM jsonb_to_recordset($4::jsonb) AS m(id text,"workspaceOrder" numeric)
  WHERE c.shop_id=$1 AND c.product_id=$2 AND c.configuration_id=m.id RETURNING c.configuration_id,c.version::text`,
  [shop,product,action,JSON.stringify(members)]);
 if(action==='thaw'){
  await checkThawedSkus(db,shop,product);
  // 事务内先切到预期状态复用正式 SQL 筛选，验证失败会同时回滚区域和版本。
  await validateThaw(db,shop,product);
 }
 if(action==='delete')await db.query('SELECT intel_live.withdraw_publication(id) FROM unnest($1::text[]) AS member(id)',[members.map(m=>m.id)]);
 // 图片待同步快照跨草稿区保留，只有显式发布或整链删除才会释放。
 if(action==='delete'||action==='thaw'&&!(await salesPendingImageInstalled(db)&&await isPendingImageFreeze(db,shop,product)))
  await clearFreeze(db,shop,product);
 if(action==='delete')await releaseArchivedMap(db,shop,product);
 const versions=new Map(changed.map(row=>[row.configuration_id,row.version]));
 const logAction=action==='delete'?'link_delete':action==='freeze'?'link_freeze':'link_thaw';
 return members.map(({id,expected_version})=>{
  const prev=current.get(id);
  const nextVersion=versions.get(id);
  // 链接冻结/解冻/删链均属于纯生命周期切区或归档，不修改配件本身，严禁误标 has_actual_bom_change。
  return {id,action:action==='delete'?'archive':'replace',previousVersion:expected_version,
   result:{configuration_id:id,shop_id:shop,operation_id:op,version:nextVersion,archived:action==='delete'},
   changeLog:buildConfigurationChangeEntry({
    configurationId:id,productId:prev?.product_id??product,configurationName:prev?.name??'',
    productName:prev?.product_name??'',spu:prev?.spu??'',sku:prev?.sku??'',
    action:logAction,changeSource:logAction,beforeVersion:expected_version,afterVersion:nextVersion,
   })};
 });
}

async function publishProduct(db,shop,item,review,validatePublished){
 const product=item.product_id;
 await lockProduct(db,shop,product);
 if(!await isPendingImageFreeze(db,shop,product))
  return {status:'failed',code:'NOT_FOUND',message:'该链接当前不在待同步清单中'};
 const {rows:[managed]}=await db.query(`SELECT frozen_meta ? 'image_sync' AS managed FROM intel_live.sales_link_freezes
  WHERE shop_id=$1 AND product_id=$2`,[shop,product]);
 if(managed?.managed)return {status:'failed',code:'SALES_BATCH_UPGRADE',message:'该链接需核验维护表，请使用新版工作台同步。'};
 const {rows}=await db.query(`SELECT configuration_id,version::text,name,workbench_price_cents,fields->>'shortName' AS short_name,
  fields->'productDraft'='true'::jsonb AS draft FROM intel_live.configurations
  WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL ORDER BY workspace_order,configuration_id FOR UPDATE`,[shop,product]);
 if(rows.some(row=>row.draft===true))
  return {status:'failed',code:'LINK_IN_DRAFT',message:'该链接仍在草稿区，请先移回链接区再同步至销售端'};
 const expected=new Map(item.members.map(row=>[row.id,row.expected_version])),currentIds=new Set();
 const addedIds=[],changedMembers=[];
 for(const row of rows){
  const id=row.configuration_id;
  currentIds.add(id);
  if(!expected.has(id))addedIds.push(id);
  else if(row.version!==expected.get(id))changedMembers.push({id,name:row.name,shortName:row.short_name??'',
   expectedVersion:expected.get(id),currentVersion:row.version,
   currentPrice:row.workbench_price_cents===null?null:Number(row.workbench_price_cents)/100});
 }
 const removedIds=item.members.filter(row=>!currentIds.has(row.id)).map(row=>row.id);
 if(addedIds.length||removedIds.length||changedMembers.length)
  return {status:'version_conflict',code:'VERSION_CONFLICT',message:'整链版本已变化，请重新核对后再同步',
   details:{changedMembers,addedIds,removedIds}};
 if(item.settingsVersion!==review.settingsVersion||item.sourceDigest!==review.sourceDigest)
  return {status:'version_conflict',code:'DEPENDENCY_CONFLICT',message:'链接复核使用的配件来源或加购包已变化，请刷新并重新核对后再同步',
   details:{field:'salesReview',...(isLinkSalesReview(item.sourceDigest)?{product_id:product}:{}),
    currentSettingsVersion:review.settingsVersion,currentSourceDigest:review.sourceDigest}};
 try{
  await checkThawedSkus(db,shop,product);
  validatePublished(product);
 }catch(error){
  if(!(error instanceof Fault))throw error;
  return {status:'failed',code:error.code,details:error.details??null};
 }
 await clearFreeze(db,shop,product);
 return {status:'published',members:rows.map(row=>({id:row.configuration_id,version:row.version}))};
}

export async function applySalesPublish(db,shop,products,op){
 if(!await salesPendingImageInstalled(db))throw new Fault('NAS_SALES_PENDING_IMAGE_NOT_INSTALLED',503);
 const linked=products.filter(item=>isLinkSalesReview(item.sourceDigest));
 const {reviews,validatePublished}=await readLinkSalesReviews(db,shop,products.map(item=>item.product_id),null,linked.map(item=>item.product_id));
 const legacy=linked.length===products.length?null:await readSalesReview(db,shop),results=[],changes=[];
 // 逐链使用保存点。业务校验失败保留该链冻结，其余已核对的链接继续发布。
 for(const [index,item] of products.entries()){
  const savepoint='sales_publish_'+index;
  await db.query('SAVEPOINT '+savepoint);
  const review=reviews.has(item.product_id)?{settingsVersion:null,sourceDigest:reviews.get(item.product_id)}:legacy;
  const result=await publishProduct(db,shop,item,review,validatePublished);
  if(result.status!=='published')await db.query('ROLLBACK TO SAVEPOINT '+savepoint);
  await db.query('RELEASE SAVEPOINT '+savepoint);
  results.push({product_id:item.product_id,...result});
  for(const {id,version} of result.members??[])changes.push({id,action:'sales_publish',previousVersion:version,
   result:{configuration_id:id,shop_id:shop,operation_id:op,version,archived:false}});
 }
 return {results,changes};
}

const batchFailure=(code,message,status='failed')=>({status,code,message});
async function updateSalesBatchProduct(db,shop,item,mode,review){
 const {product_id:product}=item;
 await lockProduct(db,shop,product);
 const {rows:[freeze]}=await db.query(`SELECT operation_id,frozen_meta
  FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND product_id=$2 AND freeze_kind='pending_image' FOR UPDATE`,[shop,product]);
 if(!freeze||freeze.operation_id!==item.freeze_id)
  return batchFailure('LINK_IDENTITY_CHANGED','链接已删除、重建或原待办已被替换，请刷新后核对链接。');
 if(salesTaskId(freeze.frozen_meta,freeze.operation_id)!==item.task_id)
  return batchFailure('SALES_TASK_CHANGED','该链接产生了新的待同步任务，已保留，请重新勾选后同步。');
 const {rows}=await db.query(`SELECT configuration_id AS id,version::text,spu,sku,
  fields->'productDraft'='true'::jsonb AS draft FROM intel_live.configurations
  WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL ORDER BY configuration_id FOR UPDATE`,[shop,product]);
 const expected=new Map(item.members.map(row=>[row.id,row]));
 if(rows.length!==expected.size||rows.some(row=>expected.get(row.id)?.spu!==row.spu||expected.get(row.id)?.sku!==row.sku))
  return batchFailure('LINK_IDENTITY_CHANGED','链接的配置成员、SPU 或 SKU 身份已变化，请刷新并核对链接后再同步。');
 if(rows.some(row=>row.draft===true))
  return batchFailure('LINK_IN_DRAFT','该链接仍在草稿区，请移回链接区后再同步。');
 await checkThawedSkus(db,shop,product);
 const {digest,members,addons}=reviewFrozenProduct(review,product,rows);
 if(mode==='finish')return digest===item.digest?{status:'ready',digest,members}:
  batchFailure('SALES_VERSION_ADVANCED','已保存版本或销售来源又有变化，正在追补。','advanced');
 return {status:'staged',digest,members,addons};
}

export async function applyLatestSalesBatch(db,shop,products,op,mode){
 if(!await salesPendingImageInstalled(db))throw new Fault('NAS_SALES_PENDING_IMAGE_NOT_INSTALLED',503);
 const review=await readLinkSalesReviews(db,shop,products.map(item=>item.product_id));
 const results=[],changes=[];
 // 收尾与普通保存共用店铺事务锁，本次候选在同一时点完成版本对照。
 for(const item of products){
  await db.query('SAVEPOINT latest_sales_link');
  let result;
  try{result=await updateSalesBatchProduct(db,shop,item,mode,review);}
  catch(error){
   if(!(error instanceof Fault)&&error.code!=='23505')throw error;
   await db.query('ROLLBACK TO SAVEPOINT latest_sales_link');
   result={status:'failed',code:error.code==='23505'?'SKU_ALREADY_USED':error.code,details:error.details??null};
  }
  await db.query('RELEASE SAVEPOINT latest_sales_link');
  results.push({product_id:item.product_id,...result});
 }
 // 一本绑定表按同一版本集替换。只要其中一条未通过，就不释放任何冻结。
 if(mode==='finish'&&results.every(row=>row.status==='ready'))for(const row of results){
  await clearFreeze(db,shop,row.product_id);
  row.status='complete';
  for(const {id,version} of row.members)changes.push({id,action:'sales_publish',previousVersion:version,
   result:{configuration_id:id,shop_id:shop,operation_id:op,version,archived:false}});
 }
 return {results,changes};
}

// 旧客户端只会发送整组 replace。用已经保存的原文比较，拒绝夹带其他业务键值的移动。
export async function legacyLinkZone(db,shop,group,items,op){
 if(items.length!==group.configuration_ids.length||!items.every(row=>row.action==='replace'))
  throw new Fault('LINK_ZONE_REQUIRED',409);
 const {rows}=await db.query(`SELECT configuration_id,document FROM intel_live.configuration_documents
  WHERE shop_id=$1 AND configuration_id=ANY($2::text[])`,[shop,items.map(row=>row.id)]);
 const saved=new Map(rows.map(row=>[row.configuration_id,row.document]));
 const draft=items[0].doc.document.productDraft===true;
 const members=items.map(({id,doc})=>{
  const old=saved.get(id);
  if(!old||old.productId!==group.product_id||(doc.document.productDraft===true)!==draft)
   throw new Fault('LINK_ZONE_REQUIRED',409,{configuration_id:id});
  const {productDraft,workspaceOrder,...actual}=doc.document;
  const {productDraft:oldDraft,workspaceOrder:oldOrder,...expected}=old;
  if(!isDeepStrictEqual(actual,expected))throw new Fault('UNSAVED_DRAFT',409,{configuration_id:id});
  // 客户端 Number 只能近似旧 numeric 排序；菜单没调整位置时保留数据库原精度。
  return {id,expected_version:doc.expected_version,...(workspaceOrder===oldOrder?{}:{workspaceOrder})};
 });
 return applyLinkZone(db,shop,{product_id:group.product_id,members,action:draft?'freeze':'thaw'},op,{legacy:true});
}
