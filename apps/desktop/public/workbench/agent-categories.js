/** 仅修改商品链接分类。共享人工菜单的默认值，其他选项只取本店已保存的普通链接。 */
import {nasShopIds} from './nas-api-client.js';
import {isLegacyTemplateConfig,LEGACY_TEMPLATE_CATEGORY} from './template-library.js';
import {buildNasOperationPlan} from './nas-operation-plan.js';

export const linkCategoryDefaults=['日常主推链接','24期主机专区','竖装主机专区','无卡主机专区'];
const fail=code=>{throw Object.assign(Error(code),{code});};
const category=row=>row.productCategory??'';
const legal=name=>typeof name==='string'&&name.length>0&&name.length<=40&&name.trim()===name&&
 !/[\u0000-\u001f\u007f]/.test(name)&&name!==LEGACY_TEMPLATE_CATEGORY;

function index(head,shop){
 const groups=new Map(),options=new Set(linkCategoryDefaults),ids=new Set();
 for(const row of head.summaries){
  if(row.shopId!==shop||!row.id||ids.has(row.id))fail('INVALID_API_RESPONSE');
  ids.add(row.id);
  if(row.deletedAt||!row.productId)continue;
  if(!groups.has(row.productId))groups.set(row.productId,[]);
  groups.get(row.productId).push(row);
  if(!isLegacyTemplateConfig(row)&&legal(category(row)))options.add(category(row));
 }
 return {groups,options};
}

function identify(rows){
 if(!rows)fail('NOT_FOUND');
 if(rows.some(isLegacyTemplateConfig))fail('TEMPLATE_LINK');
 const first=rows[0];
 // 不能用首套配置推定整条链接的分类或身份。
 if(rows.some(c=>typeof category(c)!=='string'||category(c)!==category(first)||
    (c.spu??'')!==(first.spu??'')||(c.product??'')!==(first.product??'')))fail('AMBIGUOUS_LINK');
 return category(first);
}

export async function listCategories({shopId,productIds=[]},api){
 if(!nasShopIds.includes(shopId))fail('INVALID_PARAMS');
 const {client}=await api.access(shopId);
 const {groups,options}=index(await client.workspaceIndex(),shopId);
 const items=productIds.map(productId=>{
  const rows=groups.get(productId);
  try{return {productId,currentCategory:identify(rows),configCount:rows.length,status:'found'};}
  catch(error){return {productId,status:'rejected',code:error.code};}
 });
 return {shopId,categories:[...options],items};
}

export async function previewCategories(request,api){
 const {shopId,targets}=request;
 if(!nasShopIds.includes(shopId)||new Set(targets.map(t=>t.productId)).size!==targets.length)fail('INVALID_PARAMS');
 const {client,assertWritable,assertDrafts}=await api.access(shopId);
 assertWritable();
 const {groups,options}=index(await client.workspaceIndex(),shopId);
 const items=[],steps=[];
 for(const {productId,category,expectedCategory} of targets){
  const item={productId,category};
  items.push(item);
  try{
   const rows=groups.get(productId);
   item.currentCategory=identify(rows);
   if(!options.has(category))fail('INVALID_CATEGORY');
   if(item.currentCategory!==expectedCategory)fail('CATEGORY_CHANGED');
   item.configCount=rows.length;
   if(category===expectedCategory){item.status='unchanged';continue;}
   if(rows.length>100)fail('GROUP_PLAN_TOO_LARGE');
   const members=rows.map(({id,nasVersion:version})=>({id,version}));
   if(members.some(m=>typeof m.version!=='string'||!/^[1-9]\d{0,18}$/.test(m.version)))fail('INVALID_VERSION');
   await assertDrafts(members.map(m=>m.id));
   item.status='planned';
   steps.push({shopId,kind:'configurations',productId,members});
  }catch(error){item.status='rejected';item.code=error.code??'PREVIEW_FAILED';}
 }
 return {plan:{shop:shopId,request,steps,items},summary:{shopId,items}};
}

async function writeLink(job,api,access,step,stepIndex,target,readDocuments,{head,groups,options}){
 const {client,assertWritable,assertDrafts}=access,{shopId,productId,members}=step;
 const {operationId}=job.params.stepStates[stepIndex],ids=members.map(m=>m.id);
 assertWritable();
 await assertDrafts(ids);
 const rows=groups.get(productId);
 if(identify(rows)!==target.expectedCategory||!options.has(target.category))fail('CATEGORY_CHANGED');
 const versions=new Map(rows.map(row=>[row.id,row.nasVersion]));
 if(rows.length!==members.length||members.some(m=>versions.get(m.id)!==m.version))fail('REVISION_CONFLICT');
 // 只从同版本服务端详情构造替换正文，禁止把摘要、展示投影、外部字段或本机草稿带入请求。
 const details=await readDocuments(client,shopId,ids,head);
 const changes=details.map(({document,dependencies,version},i)=>{
  if(document.productId!==productId||document.deletedAt||isLegacyTemplateConfig(document)||
     category(document)!==target.expectedCategory||version!==members[i].version||!dependencies)fail('REVISION_CONFLICT');
  return {id:document.id,action:'replace',expected_version:version,dependencies,
   document:{...document,productCategory:target.category}};
 });
 // 与人工修改共用 group 条件，服务端在事务内再次锁定成员；整链超限禁止拆批。
 const group={product_id:productId,configuration_ids:ids};
 const {batches}=buildNasOperationPlan('configurations',changes,{group,uuid:()=>operationId});
 await assertDrafts(ids);
 await api.native('preflight',{id:job.id,stepIndex,shopId});
 return client.workspaceWrite('configurations',batches[0].body);
}

async function readBack(client,step,target,receipt,readDocuments,{head,groups}){
 const {shopId,productId,members}=step;
 const rows=groups.get(productId);
 if(identify(rows)!==target.category||rows.length!==members.length||members.some(m=>!rows.some(row=>row.id===m.id)))fail('READBACK_MISMATCH');
 const docs=await readDocuments(client,shopId,members.map(m=>m.id),head);
 if(docs.some(({document,version},i)=>document.productId!==productId||document.deletedAt||
    category(document)!==target.category||version!==receipt.changes[i].version))fail('READBACK_MISMATCH');
 return {status:'saved',currentCategory:target.category,verifiedCount:docs.length};
}

export async function applyCategories(job,api,readDocuments,verifiedReceipt){
 const {plan,stepStates}=job.params,{shop:shopId,request,steps}=plan;
 const access=await api.access(shopId),{client}=access;
 const items=structuredClone(plan.items),confirmed=new Map();
 // 只在批次首尾读取完整索引，每笔提交另由服务端校验整链成员和配置版本。
 const snapshot=async()=>{
  const head=await client.workspaceIndex();
  return {head,...index(head,shopId)};
 };
 const before=await snapshot();
 let next=0,stopped=false,uiRefreshed=false;
 for(const [i,item] of items.entries()){
  const target=request.targets[i];
  if(item.status!=='planned')continue;
  const stepIndex=next++,step=steps[stepIndex],state=stepStates[stepIndex];
  item.operationId=state.operationId;
  item.previousCategory=item.currentCategory;
  delete item.currentCategory;
  if(stopped){item.status='skipped';item.code='PREVIOUS_STEP_INCOMPLETE';continue;}
  try{
   // 已送出的步骤只查原回执。结果未知时禁止重发，已确认步骤仅重新回读。
   const raw=state.state==='confirmed'?state.receipt:state.state==='submitted'?
    await client.workspaceReceipt(state.operationId):await writeLink(job,api,access,step,stepIndex,target,readDocuments,before);
   const expected=step.members.map(m=>({id:m.id,expected_version:m.version}));
   const receipt=verifiedReceipt(raw,shopId,state.operationId,expected);
   if(state.state!=='confirmed')await api.native('step.confirm',{id:job.id,stepIndex,receipt});
   item.receiptConfirmed=true;
   confirmed.set(i,{step,receipt});
  }catch(error){
   item.status='failed';
   item.code=error.code??'CATEGORY_SAVE_FAILED';
   // 宿主按顺序记录步骤，提交未确认时后续步骤不可越过。
   stopped=true;
  }
 }
 if(confirmed.size){
  try{uiRefreshed=await api.refresh(shopId,null,{receipts:[...confirmed.values()].map(v=>v.receipt)});}
  catch{/* 刷新失败不覆盖正式回执。 */}
 }
 // 逐套重新取详情，不能仅凭回执或界面刷新把链接标成成功。
 let after;
 try{after=confirmed.size?await snapshot():before;}catch{/* 下方逐条给出未确认原因。 */}
 for(const [i,item] of items.entries()){
  if(!confirmed.has(i)&&item.status!=='unchanged')continue;
  try{
   if(!after)fail('READBACK_FAILED');
   if(item.status==='unchanged'){
    if(identify(after.groups.get(item.productId))!==item.category)fail('CATEGORY_CHANGED');
   }else{
    const {step,receipt}=confirmed.get(i);
    Object.assign(item,await readBack(client,step,request.targets[i],receipt,readDocuments,after));
   }
  }catch(error){item.status='failed';item.code=error.code??'READBACK_FAILED';delete item.currentCategory;}
 }
 return {shopId,items,uiRefreshed};
}
