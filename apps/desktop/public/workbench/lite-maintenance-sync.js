import {runShipmentBatch} from './cq360-saved-preview.js';
import {isProductDraft} from './product-drafts.js';
import {parseArrival, priceProfitRow} from './price-profit-model.js';
import {readOverviewFeeRate} from './overview-table-model.js';
import {readInstallment} from './pricing.js';
import {shops as workbenchShops} from './shops.js';
import {buildLiteWorkbook, buildLiteWorkbookPlan, decodeLiteBaseline, liteConfigVersion, liteProductKey, liteSavedFields} from './lite-maintenance-workbook.js';
import {litePublishedSnapshot,pendingSalesProductIds} from './lite-maintenance-published.js';
import {isLegacyTemplateConfig} from './template-library.js';

const labels = Object.freeze({price:'到手价', overviewFeeRate:'运营费率', installment:'分期',spu:'SPU',skuId:'SKU'});
const fields = Object.keys(labels);
const defaultFields=['price','overviewFeeRate','installment'];
const identifier=field=>field==='spu'||field==='skuId';
const idCell=(row,field)=>row[field==='skuId'?'sku':field];
const idText=(row,field)=>row[field==='skuId'?'skuIsText':'spuIsText']===true;
const normalizedId=value=>value.trim().replace(/^'/,'').trim();
function unchangedId(row,field,before){
 const raw=idCell(row,field);
 if(typeof raw==='number')return Number.isSafeInteger(raw)&&String(raw)===before;
 if(idText(row,field))return (raw??'')===before||typeof raw==='string'&&normalizedId(raw)===before;
 // 公式空串或错误缓存不能等价于真正的空白。非空字符串缓存可逐字符和已知原号比对。
 return typeof raw==='string'&&!!raw&&raw===before;
}
function readId(row,field){
 const value=idCell(row,field);
 if(!idText(row,field)||value!=null&&typeof value!=='string')throw Error('Excel 数字格式可能丢失前导零或长数字精度，请按文本粘贴完整编号');
 const id=normalizedId(value??'');
 if(id&&!/^[0-9]{1,30}$/.test(id))throw Error(labels[field]+' 须为 1–30 位半角数字文本');
 return id;
}
const shops = Object.fromEntries(workbenchShops.map(({id,name}) => [id,name]));
const statusLabels = {ready:'可写回', conflict:'版本冲突跳过', invalid:'非法值跳过', unselected:'未勾选'};
const directions = {pull:'工作台 → 表格', push:'表格 → 工作台'};

// 大店工作簿通过 base64 传入 Tauri；每段长度取 3 的倍数，旧 WebView 也无需展开整文件字节数组。
function workbookBase64(bytes) {
 if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
 const chunks = [], size = 3 * 8192;
 for (let i = 0; i < bytes.length; i += size) chunks.push(btoa(String.fromCharCode(...bytes.subarray(i,i+size))));
 return chunks.join('');
}

// Excel Value2 的数值比例与工作台百分数单位不同，仅消除浮点乘以 100 时的一位机器误差。
function parseCell(field, raw, percent) {
 if (field === 'price') return parseArrival(raw);
 if (field === 'installment') {
  const term = readInstallment({installment:raw ?? null});
  if (term === null) throw Error('分期只允许 0、6、12、24');
  return term;
 }
 let value = raw;
 if (typeof value === 'string') value = value.trim().replace(/%$/, '').trim();
 else if (typeof value === 'number' && percent) {
  value *= 100;
  const rounded = Math.round(value * 10000) / 10000;
  if (Math.abs(value - rounded) <= Number.EPSILON * Math.abs(value)) value = rounded;
 }
 return readOverviewFeeRate(value);
}

function displayRaw(field, raw, percent) {
 if (field === 'overviewFeeRate' && percent && typeof raw === 'number') return String(Number((raw * 100).toPrecision(15))) + '%';
 return raw;
}

/** 仅解析当前基线声明的字段。旧版表的展示编号从未建立写回版本锁。 */
export function liteSheetEdits(sheet, shop, templateIds) {
 const edits = [], seen = new Set();
 for (const row of sheet.rows) {
  if(templateIds?.has(row.key))continue;
  const baseline = decodeLiteBaseline(row.baseline,sheet.schema);
  if (baseline.shopId !== shop || baseline.key !== row.key || baseline.link !== row.link ||
      String(baseline.version) !== String(row.version) || seen.has(row.key)) throw Error('表内基线、店铺或行身份不符，请核对绑定的维护表。');
  seen.add(row.key);
  for (const field of fields) {
   if(!Object.hasOwn(baseline.fields,field))continue;
   const before = baseline.fields[field], raw = identifier(field)?idCell(row,field):row[field];
   if(identifier(field)&&unchangedId(row,field,before))continue;
   if (!identifier(field)&&raw == null && before == null) continue;
   let after, invalid = '';
   try { after = identifier(field)?readId(row,field):parseCell(field, raw, row.feeIsPercent); }
   catch (error) { invalid = error.message; after = displayRaw(field, raw, row.feeIsPercent); }
   if (!invalid && after === before) continue;
   edits.push({id:row.key, row:row.row, name:row.name, field, before, after, invalid, source:row, baseline});
  }
 }
 return edits;
}

function checkDeployment(sheet, snapshot) {
 const deployment = snapshot.deployment;
 if (!deployment || sheet.deployment !== deployment || (snapshot.mode === 'local') !== (deployment === 'local')) {
  throw Error('维护表所属部署或运行模式与当前工作台不符，请保留原表并另选路径。');
 }
}

/** 本地锁比较整份已保存配置；NAS 锁采用服务器读回的配置版本。每份有变化的配置只核算一次锁。 */
async function reviewInput(sheet, snapshot, edits) {
 checkDeployment(sheet,snapshot);
 const configs = new Map(snapshot.configs.filter(c => !c.deletedAt && !c.archived&&!isLegacyTemplateConfig(c)).map(c => [c.id, c]));
 edits=edits.filter(edit=>!snapshot.templateIds?.has(edit.id));
 const versions = new Map();
 const changedLinks=new Set(edits.filter(edit=>edit.field==='spu').map(edit=>edit.baseline.link));
 const identities=new Map(),sheetLinks=new Map();
 for(const row of sheet.rows){
  if(snapshot.templateIds?.has(row.key))continue;
  identities.set(row.key,row);
  if(changedLinks.has(row.link)){
   if(!sheetLinks.has(row.link))sheetLinks.set(row.link,new Set());
   sheetLinks.get(row.link).add(row.key);
  }
 }
 for (const id of new Set([...edits.map(edit => edit.id),...sheet.rows.filter(row=>changedLinks.has(row.link)).map(row=>row.key)])) {
  if (configs.has(id)) versions.set(id, String(await liteConfigVersion(configs.get(id), snapshot.mode)));
 }
 return {sheet,snapshot,configs,versions,edits,identities,sheetLinks,pendingProducts:pendingSalesProductIds(snapshot.pendingImageFreezes)};
}

function conflictReason(edit, input) {
 const config = input.configs.get(edit.id);
 if (!config) return '工作台配置已归档或不存在';
 if ((config.shopId || 'intel') !== input.snapshot.shopId || liteProductKey(config) !== edit.baseline.link) return '配置所属链接或店铺已变化';
 if (String(edit.baseline.version) !== input.versions.get(edit.id)) return '工作台已保存新版本，请先核对';
 if (input.pendingProducts?.has(config.productId)) return '链接待同步至销售端，请核对工作台中的最新配置';
 if (liteSavedFields(config)[edit.field] !== edit.before) return '工作台已保存字段与该表基线不一致';
 return '';
}

// 编号占用以当前全店已保存文档为准。编号互换不借用同批预计释放的号码。
function identifierIssues(input,enabled,rejected){
 const atomicLinks=new Set(input.edits.filter(e=>e.field==='spu'&&enabled.has('spu')).map(e=>e.baseline.link));
 const edits=input.edits.filter(e=>identifier(e.field)&&(enabled.has(e.field)||atomicLinks.has(e.baseline.link))),issues=new Map();
 if(!edits.length)return issues;
 const groups=new Map(),spus=new Map(),skus=new Map(),proposals=new Map(),changed=new Map();
 const add=(map,key,value)=>{if(!map.has(key))map.set(key,new Set());map.get(key).add(value);};
 for(const c of input.configs.values()){
  const link=liteProductKey(c);add(groups,link,c);
  if(c.spu)add(spus,c.spu,link);
  if(c.skuId)add(skus,c.skuId,c.id);
 }
 for(const e of edits){
  if(e.field==='spu')add(changed,e.baseline.link,e);
  if(!e.invalid&&e.after)add(proposals,e.field+'/'+e.after,e.field==='spu'?e.baseline.link:e.id);
 }
 const changingSkus=new Set(edits.filter(e=>e.field==='skuId'&&!e.invalid).map(e=>e.id));
 for(const e of edits){
  if(e.invalid||!e.after)continue;
  const owners=e.field==='spu'?spus.get(e.after):skus.get(e.after),owner=e.field==='spu'?e.baseline.link:e.id;
  const competing=owners&&[...owners].find(id=>id!==owner);
  if(!competing&&proposals.get(e.field+'/'+e.after)?.size===1)continue;
  const message=e.field==='spu'?'同一店铺已有其他链接使用此 SPU':competing&&changingSkus.has(competing)?
   '暂不支持同批互换已有 SKU，请先清空其中一条或分两次同步':'同一店铺已有其他配置使用此 SKU';
  issues.set(e,message);
 }
 for(const [link,changes] of changed){
  const target=[...changes][0].after,members=groups.get(link)??[];
  const related=input.edits.filter(e=>e.baseline.link===link);
  let issue=related.map(e=>e.invalid||issues.get(e)||rejected.get(e.id)||conflictReason(e,input)).find(Boolean);
  if(!issue&&input.sheetLinks.get(link)?.size!==members.size)issue='表内缺少或多出链接成员，不能写回整链 SPU';
  for(const config of members){
   if(issue)break;
   const row=input.identities.get(config.id);
   if(!row||row.link!==link){issue='表内缺少该链接的完整配置，不能写回整链 SPU';break;}
   const baseline=decodeLiteBaseline(row.baseline,input.sheet.schema);
   if(!Object.hasOwn(baseline.fields,'spu')){issue='该链接存在旧版表行，请先重新同步到表';break;}
   try{if(!unchangedId(row,'spu',target)&&readId(row,'spu')!==target)issue='同一链接的全部 SPU 必须一致';}
   catch(error){issue=error.message;}
   issue ||= rejected.get(config.id)||conflictReason({id:config.id,field:'spu',before:baseline.fields.spu,baseline},input);
  }
  if(issue)for(const e of related)issues.set(e,issue);
 }
 return issues;
}

/** 同一行逐个累加已勾选的变动，取消勾选后净利重新按该组合计算。 */
export function liteDiff(input, selected = defaultFields, rejected = new Map()) {
 const counts = {ready:0, conflict:0, invalid:0, unselected:0};
 const drafts = new Map(), changes = [], terms = new Map();
 if (!input) return {changes, counts};
 // 用分期票数动态标记混合链接，售价及费率勾选时与价格页的混合分期空利润口径一致。
 function tally(config, delta) {
  const key = liteProductKey(config), term = readInstallment(config);
  if (!terms.has(key)) terms.set(key,new Map());
  const group = terms.get(key), count = (group.get(term) || 0) + delta;
  if (count) group.set(term,count); else group.delete(term);
 }
 for (const config of input.configs.values()) tally(config,1);
 function metrics(config) {
  const group = terms.get(liteProductKey(config));
  return priceProfitRow(config,{...input.snapshot.settings, linkInstallment:group.size === 1 ? readInstallment(config) : null}).metrics;
 }
 const enabled = new Set(selected);
 const idIssues=identifierIssues(input,enabled,rejected);
 for (const edit of input.edits) {
  let status = 'ready', reason = edit.invalid;
  if (!enabled.has(edit.field)) { status = 'unselected'; reason = edit.invalid||'本次未勾选'; }
  else if (reason) status = 'invalid';
  else if ((reason = rejected.get(edit.id) || idIssues.get(edit) || conflictReason(edit, input))) status = 'conflict';
  const change = {...edit, status, reason};
  if (status === 'ready'&&!identifier(edit.field)) {
   const config = drafts.get(edit.id) ?? input.configs.get(edit.id);
   const before = metrics(config);
   const next = {...config, [edit.field]:edit.after};
   if (edit.field === 'installment') { tally(config,-1); tally(next,1); }
   const after = metrics(next);
   Object.assign(change, {taxBefore:before.taxProfit, taxAfter:after.taxProfit, erpBefore:before.erpProfit, erpAfter:after.erpProfit});
   drafts.set(edit.id, next);
  }
  counts[status]++;
  changes.push(change);
 }
 // 混合分期是链接提示，整份列表仍按每个配置实际应付的分期展示。
 for (const change of changes) {
  if (change.status === 'ready' && !identifier(change.field)&&terms.get(change.baseline.link)?.size > 1) change.reason = '同一链接内有不同分期，请核对';
 }
 return {changes, counts};
}

function approvedChanges(preview, current, input) {
 const approved = new Map(preview.changes.filter(c => c.status === 'ready').map(c => [JSON.stringify([c.id,c.field]), c]));
 const rejected = new Map(), patches = new Map();
 for (const item of current.changes) {
  if (item.status !== 'ready') continue;
  const before = approved.get(JSON.stringify([item.id,item.field]));
  // 成本库、息点或价格在预览后变化时，避免依据另一组利润提交。
  if (!before || ['before','after','taxBefore','taxAfter','erpBefore','erpAfter'].some(k => item[k] !== before[k])) {
   rejected.set(item.id, '预览后数据或预估利润已变化，请重新读取');
   continue;
  }
  if (!patches.has(item.id)) patches.set(item.id, {id:item.id, version:item.baseline.version, fields:{}});
  patches.get(item.id).fields[item.field] = item.after;
 }
 for (const id of rejected.keys()) patches.delete(id);
 // 已经是目标号的兄弟行也携带原版本进入同一事务，保护“预览后新版本”和成员集合。
 const targets=new Map(current.changes.filter(c=>c.field==='spu'&&c.status==='ready').map(c=>[c.baseline.link,c.after]));
 for(const [link,spu] of targets){
  const members=[...input.configs.values()].filter(c=>liteProductKey(c)===link);
  if(members.some(c=>rejected.has(c.id))){
   for(const c of members){patches.delete(c.id);rejected.set(c.id,'预览后数据发生变化，整链变更已保留，请重新读取');}
   continue;
  }
  for(const c of members){
   if(!patches.has(c.id))patches.set(c.id,{id:c.id,version:input.versions.get(c.id),fields:{}});
   patches.get(c.id).fields.spu=spu;
  }
 }
 return {patches:[...patches.values()], rejected};
}

function retainedEdits(input, patched, result, latest) {
 const pending = new Map(), applied = new Map(result.applied.map(item => [item.id, item]));
 const configs = new Map(latest.configs.filter(c => !c.deletedAt && !c.archived).map(c => [c.id, c]));
 for (const [id, receipt] of applied) {
  const patch = patched.get(id), config = configs.get(id);
  const behind = config && latest.mode === 'nas' && BigInt(config.nasVersion) < BigInt(receipt.version);
  if (!patch || !config || !receipt.version || behind || Object.entries(patch.fields).some(([key,value]) => liteSavedFields(config)[key] !== value)) {
   throw Error('工作台回读与写回回执不一致，已保留原表。');
  }
 }
 for (const edit of input.edits) {
  const receipt = applied.get(edit.id);
  if (receipt && Object.hasOwn(patched.get(edit.id).fields, edit.field)) continue;
  const config = configs.get(edit.id);
  if (!pending.has(edit.id)) {
   const version = receipt?.version ?? edit.baseline.version;
   // 已归档的未结改价在表尾保留原配置键；链接移动时旧链接锁继续阻止误写。
   const saved = config ? liteSavedFields(config) : edit.baseline.fields;
   // 本次已确认的改号会改变无 productId 的旧式链接键，其他未选字段必须跟随新锁。
   const link=receipt&&config?liteProductKey(config):edit.baseline.link;
   pending.set(edit.id, {name:edit.name,baseline:{...edit.baseline,link,version:String(version),fields:{...saved}},cells:{}});
  }
  const preserved = pending.get(edit.id), raw = edit.source[edit.field];
  // 新工作簿费率列统一按百分数格式保存，原表普通数值 4 需写成 0.04。
  if(identifier(edit.field)){
   preserved.cells[edit.field]=idCell(edit.source,edit.field);
   if(!idText(edit.source,edit.field))(preserved.cellTypes??={})[edit.field]='nontext';
  }else preserved.cells[edit.field] = edit.field === 'overviewFeeRate' && !edit.source.feeIsPercent && typeof raw === 'number' ? raw / 100 : raw;
  preserved.baseline.fields[edit.field] = edit.before;
 }
 return pending;
}

/** 弹窗和测试使用相同的完整读写顺序，文件内容与绑定路径在覆盖前再次由原生宿主核验。 */
export function liteSyncSummary(report){
 if(!report)return '';
 const {updated,inserted,deleted,archived,bomAdded,bomRemoved,userColumns,preservedExtraSheets}=report;
 return '原地更新 '+updated+' 行，新增 '+inserted+' 行，删除 '+deleted+' 行，归档保护 '+archived+' 行。BOM 增加 '+bomAdded+' 列、收回 '+bomRemoved+' 列，保留扩展列 '+userColumns+' 列、额外工作表 '+preservedExtraSheets.length+' 张。';
}

export function createLiteSession(api, shop) {
 const state = {shop, status:null, input:null, selected:[...defaultFields], guard:null, rejected:new Map(), message:''};
 const invoke = (action, args={}) => api.invoke('lite_maintenance_' + action, {shop, ...args});
 const status = async () => state.status = await invoke('status');
 const requireSaved = async () => {
  if (await api.hasDrafts(shop)) throw Error('工作台有未保存的草稿，请先保存，再同步轻量维护表。');
 };
 const read = async (path,draftKeys) => {
  const sheet=await invoke('read',{expectedPath:path,draftKeys});
  state.rebuild=null;
  const structureError=sheet.structureError||(sheet.schema==='lite-maintenance-v1'&&sheet.extraSheets?.length?'旧版轻量表含额外工作表，升级重建会移除这些页面。':'');
  if(structureError){
   state.rebuild={path,fingerprint:sheet.fingerprint};
   throw Error(structureError+' 请修复原表并重试，或备份旧表并重建干净表。');
  }
  return sheet;
 };
 const preview = () => liteDiff(state.input, state.selected, state.rejected);
 async function load(sheet) {
  const snapshot = await api.loadSnapshot(shop);
  const edits = liteSheetEdits(sheet, shop, snapshot.templateIds);
  state.input = await reviewInput(sheet, snapshot, edits);
  state.rejected.clear();
 }
 async function publish(snapshot, sheet, direction, summary, path, pending, savedOnly=false,forceRebuild=false,salesCheck) {
  const inplace=!forceRebuild&&['workbench-lite-maintenance-v2','workbench-lite-maintenance-v3'].includes(sheet?.schema);
  const options={...litePublishedSnapshot(snapshot),pending,direction,summary,minSlots:sheet?.headers?.includes('配件7_id')?16:14};
  // 同步、重建与销售端补写共用最终销售快照，校验通过前不生成或替换文件。
  if(!salesCheck&&api.checkMemoryConsistency&&!await api.checkMemoryConsistency(options,{direction}))
   throw Error('已取消写入轻量维护表。如已同步自动简称，请先保存工作台配置再重新同步。');
  const data=inplace?{planGzipBase64:workbookBase64(await buildLiteWorkbookPlan(options))}:
   {bytesBase64:workbookBase64(await buildLiteWorkbook(options)),forceRebuild};
  if(!savedOnly)await requireSaved();
  else await api.verifyActor?.();
  state.status = await invoke('publish', {expectedPath:path, expectedFingerprint:sheet?.fingerprint??null,lockWaitMs:sheet?.lockWaitMs, ...data, direction, summary,salesCheck});
 }
 // 只在用户主动同步成功后处理。拉取覆盖本次表内链接，写回仅覆盖成功改动的整条链接。
 async function syncCompany(snapshot,saved=null){
  if(!api.publishSheetProduct||snapshot.mode!=='nas')return;
  const frozen=pendingSalesProductIds(snapshot.pendingImageFreezes),groups=new Map(),cache=new Map();
  for(const row of snapshot.configs){
   if(!row.productId||frozen.has(row.productId)||isProductDraft(row)||isLegacyTemplateConfig(row))continue;
   if(!groups.has(row.productId))groups.set(row.productId,[]);
   groups.get(row.productId).push(row);
  }
  const links=[...groups].filter(([,rows])=>rows.some(c=>c.spu?.trim()&&c.skuId?.trim())&&
   (!saved||rows.some(c=>saved.has(c.id))));
  // 公司阶段从本机表格完成后单独计时，包含 NAS 核验、公司提交与回读。
  const started=performance.now();
  let done=0,skipped=0,pilot=false,checking=true,range='';
  // 原生公司接口会直接拒绝字符串，NAS 则可能返回带错误码的异常。
  const reason=error=>{
   const message=typeof error==='string'?error:error?.code&&api.errorText?api.errorText(error):error?.message;
   return typeof message==='string'&&message.trim()?message.trim():'未返回错误详情';
  };
  try{
   // 先核对整组并计入成功及跳过件数，只有其余商品才进入写入队列。
   const pending=[];
   for(let i=0;i<links.length;i+=12){
    const part=links.slice(i,i+12);
    range='第 '+(i+1)+'–'+(i+part.length)+' 条链接';
    api.companyProgress?.(done+skipped,links.length,((performance.now()-started)/1000).toFixed(1));
    const hits=api.compareCompanyGroups&&part.length>1?await api.publishSheetProduct(snapshot,
     part.map(([product_id,rows])=>({product_id,members:rows.map(c=>({id:c.id,version:c.nasVersion}))})),cache):new Map();
    for(const link of part){
     const id=link[1].find(c=>c.spu?.trim())?.spu,hit=hits.get(link[0]);
     if(hit?.skipped===id)skipped++;
     else if(hit?.verified===id)done++;
     else pending.push(link);
    }
   }
   // 全部预检结束后才允许单件提交。预检中断时不能把候选数当成失败数。
   checking=false;
   await runShipmentBatch(pending,cache,async ([product_id,rows])=>{
   const spu=rows.find(c=>c.spu?.trim())?.spu;
   try{
    api.companyProgress?.(done+skipped,links.length,((performance.now()-started)/1000).toFixed(1));
    const members=rows.map(c=>({id:c.id,version:c.nasVersion}));
    const receipt=await api.publishSheetProduct(snapshot,{product_id,members},cache);
    if(spu&&receipt?.skipped===spu){skipped++;return;}
    if(receipt?.verified!==spu)throw Error('商品回读未确认');
    pilot=receipt.pilot===true;
    done++;
   }catch(error){
    throw Error('SPU '+spu+' '+reason(error));
   }
  });}catch(error){
   const stage=checking?'公司商品预检中断（'+range+'），本轮未提交公司商品':'公司商品同步中断';
   throw Error('本机维护表已更新。'+stage+'。共 '+links.length+' 条候选链接，无变化跳过 '+skipped+
    ' 条，核对一致 '+done+' 条，未确认 '+(links.length-skipped-done)+' 条。'+reason(error)+' 未自动重发。');
  }
  if(skipped)state.message+=' · 无变化跳过 '+skipped+' 件';
  if(done||skipped)state.message+=' · '+(pilot?'试点本机模拟回读':'公司商品回读')+'一致 '+done+' 条链接，公司同步耗时 '+((performance.now()-started)/1000).toFixed(1)+' 秒。';
 }
 function clear() {
  state.rebuild=null; state.input = null; state.guard = null; state.message = ''; state.rejected.clear();
 }
 return {
  state, status, preview,
  async pick() {
   const picked = await invoke('pick_file');
   if (state.status?.path !== picked.path) clear();
   state.status = picked;
  },
  openTarget:target => invoke('open', {target}),
  async diff() {
   const {path} = await status();
   clear();
   await load(await read(path));
  },
  async publishSales(receipt) {
   // 只读服务端已保存版本，允许为已发布链接补写，不要求处理其余链接草稿。
   const {path,exists}=await status();
   if(!path)throw Object.assign(Error('请先绑定本店轻量维护表路径。'),{code:'LITE_PATH_REQUIRED'});
   const snapshot=await api.loadSnapshot(shop);
   // 只按本店已保存的商品标记保留草稿，移除、跨店及链接键变化仍走原保护。
   const drafts=new Map(snapshot.configs.filter(c=>isProductDraft(c)&&!c.deletedAt&&c.shopId===shop).map(c=>[c.id,c]));
   const sheet=exists?await read(path,[...drafts.keys()]):null;
   const preserved=new Map();
   const keyIndex=sheet?.headers?.indexOf('_配置键');
   const main=new Map((sheet?.draftMain??[]).map(values=>[values[keyIndex],values]));
   const costs=Map.groupBy(sheet?.draftCosts??[],cells=>cells[8]);
   const addons=Map.groupBy(sheet?.draftAddons??[],cells=>cells[0]);
   for(const row of sheet?.rows??[]){
    const draft=drafts.get(row.key);
    if(!draft||liteProductKey(draft)!==row.link)continue;
    const values=main.get(row.key);
    if(!values||sheet.schema!=='workbench-lite-maintenance-v3')
     throw Error('无法完整保留原表草稿，请先核对维护表格式。');
    preserved.set(row.key,{headers:sheet.headers,values,costs:costs.get(row.key)??[],addons:addons.get(row.key)??[]});
   }
   if(receipt.deployment!==snapshot.deployment)throw Error('当前部署已变化，请回到原工作区补写轻量维护表。');
   if(sheet){
    checkDeployment(sheet,snapshot);
    const edits=liteSheetEdits(sheet,shop,snapshot.templateIds).filter(edit=>!preserved.has(edit.id));
    if(edits.length)throw Object.assign(Error(`表内有 ${edits.length} 项改价或编号尚未写回。请先在轻量维护表同步中处理，再补写。`),
     {code:'LITE_UNSAVED_EDITS'});
   }
   if(receipt.products){
    const published=litePublishedSnapshot(snapshot);
    const savedLinks=Map.groupBy(snapshot.configs,liteProductKey);
    const versions=(actual,expected)=>actual.length===expected.length&&
     expected.every(row=>actual.some(item=>item.id===row.id&&item.version===row.version));
    const approved=new Map(receipt.products.map(row=>[row.product_id,row]));
    const draftLinks=[...new Set([...drafts.values()].map(liteProductKey).filter(id=>approved.has(id)))];
    if(draftLinks.length)
     throw Object.assign(Error('候选中有链接已移入草稿。'),{code:'LITE_SALES_DRAFT',products:draftLinks});
    // 候选来自服务端锁内读取，此时销售仍保留旧稿。只允许同版本的已保存正文进入表格。
    const advanced=new Set();
    for(const proof of receipt.products){
     const members=(savedLinks.get(proof.product_id)??[]).map(config=>({id:config.id,version:config.nasVersion}));
     if(!versions(members,proof.members))
      advanced.add(proof.product_id);
    }
    const unselected=new Map();
    for(const row of sheet?.rows??[]){
     if(snapshot.templateIds?.has(row.key))continue;
     const member=approved.get(row.link)?.members.find(item=>item.id===row.key);
     if(member&&/^\d+$/.test(String(row.version))&&BigInt(row.version)>BigInt(member.version))
      advanced.add(row.link);
     if(!approved.has(row.link))unselected.set(row.key,row);
    }
    if(advanced.size)
     throw Object.assign(Error('销售端或维护表已推进，需重新读取最新版本再同步。'),
      {code:'LITE_SALES_ADVANCED',products:[...advanced]});
    // 写表使用原有行级更新器。未选的新链接不加入；未选旧行版本不齐时保留原表。
    const scoped=snapshot.configs.filter(config=>approved.has(liteProductKey(config)));
    const publishedById=new Map(published.configs.map(config=>[config.id,config]));
    const savedById=new Map(snapshot.configs.map(config=>[config.id,config]));
    const documents=new Map(published.documents);
    const publishedAddons=new Map(published.publishedAddons);
    for(const config of scoped)documents.set(config.id,snapshot.documents?.get(config.id)??config);
    for(const proof of receipt.products)for(const addon of proof.addons??[])publishedAddons.set(addon.id,addon);
    for(const [id,row] of unselected){
     if(preserved.has(id)){
      const draft=drafts.get(id);
      scoped.push({...draft,parts:[],actualParts:[],addons:[]});
      continue;
     }
     const matches=config=>config&&liteProductKey(config)===row.link&&String(config.nasVersion)===String(row.version);
     const frozen=publishedById.get(id),saved=savedById.get(id);
     const config=matches(frozen)?frozen:matches(saved)?saved:null;
     if(!config)
      throw Object.assign(Error('维护表存在本批未勾选且版本不一致的行，已保留原表。请先核对并单独处理这些行，再重试本批。'),
       {code:'LITE_SALES_SCOPE_CHANGED'});
     if(config===saved)documents.set(id,snapshot.documents?.get(id)??config);
     scoped.push(config);
    }
    const salesCheck={operationId:receipt.operationId,deployment:snapshot.deployment,
     versions:Object.fromEntries(receipt.products.map(proof=>[proof.product_id,
      Object.fromEntries(proof.members.map(member=>[member.id,member.version]))]))};
    await publish({...published,configs:scoped,documents,publishedAddons,preserved,pendingImageFreezes:[]},sheet,directions.pull,
     `销售端同步 · ${receipt.products.length} 条链接`,path,undefined,true,false,salesCheck);
    // 仅消费原生层锁定并原子安装的成品，正常流程不再按路径打开表格。
    const verified=state.status.verifiedSheet;
    if(!verified?.fingerprint||verified.path!==path||verified.structureError)
     throw Error('缺少已安装维护表的完整核验结果。');
    checkDeployment(verified,snapshot);
    if(verified.fingerprint!==state.status.fingerprint)
     throw Object.assign(Error('绑定维护表在写入后又有变化，请核对当前表格再重试。'),{code:'LITE_SALES_VERIFY'});
    const byLink=Map.groupBy(verified.rows,row=>row.link);
    const products=receipt.products.filter(proof=>versions(
     (byLink.get(proof.product_id)??[]).map(row=>({id:row.key,version:String(row.version)})),proof.members));
    return {...state.status,products:products.map(row=>row.product_id),shipmentToken:snapshot.shipmentToken};
   }
   const draftLinks=new Set([...drafts.values()].map(liteProductKey));
   const count=receipt.productIds.filter(id=>!draftLinks.has(id)).length;
   if(!count)return state.status;
   const summary=`销售端同步 · 已确认 ${count} 条链接`;
   const view=litePublishedSnapshot(snapshot);
   // 旧回执补表也不带入新草稿，原表已有的草稿沿用原值。
   const configs=view.configs.filter(c=>!drafts.has(c.id)&&!isProductDraft(c));
   for(const id of preserved.keys())configs.push({...drafts.get(id),parts:[],actualParts:[],addons:[]});
   await publish({...view,configs,preserved,pendingImageFreezes:[]},sheet,directions.pull,summary,path,undefined,true);
   return state.status;
  },
  async rebuild(){
   const proof=state.rebuild;
   if(!proof)throw Error('请重新读取原表。');
   await requireSaved();
   const {path,exists}=await status();
   if(!exists||path!==proof.path)throw Error('绑定路径已变化，请重新读取原表。');
   const sheet=await invoke('read',{expectedPath:path});
   if(sheet.fingerprint!==proof.fingerprint)throw Error('表格已变化，请重新读取原表。');
   const snapshot=await api.loadSnapshot(shop);
   checkDeployment(sheet,snapshot);
   await publish(snapshot,sheet,directions.pull,'备份旧表并重建干净表',path,undefined,false,true);
   clear();state.message='已备份原表并重建干净表。';
  },
  async pull(force=false) {
   if(api.mainWindowRequired)throw Error('请切回工作台主窗口同步轻量维护表。');
   await requireSaved();
   const {path, exists} = await status();
   if (!path) throw Error('请先选择或新建本店维护表路径。');
   const sheet = exists ? await read(path) : null;
   const snapshot = await api.loadSnapshot(shop);
   if (sheet) checkDeployment(sheet,snapshot);
   const edits = sheet ? liteSheetEdits(sheet, shop, snapshot.templateIds) : [];
   const confirmed = force && state.guard?.fingerprint === sheet?.fingerprint && state.guard?.path === path;
   if (force && !confirmed) { clear(); throw Error('防覆盖提醒后路径或表格已变化，请重新核对。'); }
   if (edits.length && !confirmed) {
    state.guard = {path, fingerprint:sheet.fingerprint, count:edits.length};
    state.input = null;
    return;
   }
   const summary = '同步 ' + snapshot.configs.length + ' 套配置、实际配件与成本库';
   const start=performance.now();
   await publish(snapshot, sheet, directions.pull, summary, path);
   clear();
   state.message = summary+' · 写表及核验耗时 '+((performance.now()-start)/1000).toFixed(1)+' 秒';
   await syncCompany(snapshot);
  },
  async push() {
   if(api.mainWindowRequired)throw Error('请切回工作台主窗口同步轻量维护表。');
   await requireSaved();
   const prior = state.input, approved = preview();
   if (!prior || !approved.counts.ready) throw Error('请先读取并核对可写回的调价。');
   const {sheet, edits} = prior, path = sheet.path;
   const snapshot = await api.loadSnapshot(shop);
   // 复用预览时已经校验过的表和编辑项，仍用工作台最新快照逐项核对版本与利润。
   state.input = await reviewInput(sheet,snapshot,edits);
   state.rejected.clear();
   const fresh = state.input, plan = approvedChanges(approved, preview(),fresh);
   state.rejected = plan.rejected;
   state.guard = null;
   await requireSaved();
   // 即将提交时再核验绑定和文件指纹；宿主还会在替换工作簿时再次核验。
   try {
    const left=await invoke('verify', {expectedPath:path,expectedFingerprint:sheet.fingerprint,lockWaitMs:sheet.lockWaitMs});
    if(Number.isInteger(left))sheet.lockWaitMs=left;
   }
   catch (error) { clear(); throw error; }
   if (!plan.patches.length) { state.message = '工作台已有变化，请核对预览。'; return; }
   let result;
   try { result = await api.applyChanges(shop, plan.patches, fresh.snapshot); }
   catch (error) {
    // 保存通道遇到未知回执时，丢弃旧预览；下一次提交必须重新读取原表和已保存配置。
    state.input = null;
    throw error;
   }
   for (const row of result.conflicts) state.rejected.set(row.id, row.reason || '配置版本已变化');
   if (!result.applied.length) { state.message = '没有成功写回的配置，请核对冲突。'; return; }
   const patchMap = new Map(plan.patches.map(p => [p.id, p]));
   const saved=new Set(result.applied.map(r=>r.id));
   let latest;
   const count=fresh.edits.filter(e=>saved.has(e.id)&&Object.hasOwn(patchMap.get(e.id).fields,e.field)).length;
   try {
    latest = await api.loadSnapshot(shop);
    checkDeployment(sheet,latest);
    const pending = retainedEdits(fresh, patchMap, result, latest);
    const frozenProducts=pendingSalesProductIds(latest.pendingImageFreezes);
    const frozenRows=new Set(latest.pendingImageFreezes?.flatMap(row=>row.frozenConfigs?.map(c=>c.id)??[]));
    // 挂起链接继续输出原已发布价格；误填内容留在旧表备份，写回冲突仍保留在预览。
    const frozenEdits=edits.filter(edit=>frozenRows.has(edit.id)||frozenProducts.has(edit.baseline.link));
    for(const edit of frozenEdits)pending.delete(edit.id);
    const summary = '写回 ' + result.applied.length + ' 套配置、' + count + ' 项调价';
    await publish(latest, sheet, directions.push, summary, path, pending);
    // 未选择、冲突、非法项需要从刚发布的表格回读；全部结清时直接结束预览。
    state.input = null;
    if (pending.size||frozenEdits.length) {
     const refreshed = state.status.verifiedSheet;
     if(!refreshed?.fingerprint||refreshed.path!==path||refreshed.fingerprint!==state.status.fingerprint)
      throw Error('缺少已安装维护表的完整核验结果。');
     state.input = await reviewInput(refreshed, latest, [...liteSheetEdits(refreshed, shop, latest.templateIds),...frozenEdits]);
    }
    state.message = summary + '，已刷新本机表格。'+(frozenEdits.length?'待同步链接的表内改动已跳过，原输入保留在备份中。':'');
   } catch (error) {
    state.input = null;
    throw Error('工作台已写回 ' + count + ' 项，刷新本机维护表时遇到问题。' + (api.errorText?.(error) || error?.message || String(error)));
   }
   await syncCompany(latest,saved);
  }
 };
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const button = (action, label, primary=false) => '<button type="button" class="lms-btn' + (primary?' lms-primary':'') + '" data-act="' + action + '">' + label + '</button>';
const checks = fields.map(f => '<label><input type="checkbox" value="' + f + '"'+(defaultFields.includes(f)?' checked':'')+'> ' + labels[f] + '</label>').join('');
const modalContent = `
 <header class="lms-head"><div class="lms-head-left"><h2 id="lms-title">轻量维护表同步</h2>
  <span class="lms-shop-tag"></span><select class="lms-shop-picker" aria-label="目标店铺" hidden></select>
  <span class="lms-compat-tag"></span></div><button class="lms-close" data-act="close" aria-label="关闭弹窗">×</button></header>
 <div class="lms-body">
  <div class="lms-banner" role="status" hidden><span class="lms-message"></span><div class="lms-banner-actions"></div></div>
  <div class="lms-file-card"><div class="lms-file-info"><div class="lms-file-row"><span class="lms-file-label">本机表格</span><span class="lms-file-path"></span></div>
   <div class="lms-file-meta"><span data-last-sync></span><span data-backup-count></span></div></div>
   <div class="lms-file-btns">${button('pick','选择 / 新建路径')}${button('file','打开表格')}</div></div>
  <div class="lms-flow-grid"><section class="lms-card"><div class="lms-card-title"><span class="lms-dir down">工作台 → 表格</span>同步配置到表</div>
   <p class="lms-card-desc">将本店已保存的全部未归档配置、<b>实际配件（BOM）</b>、成本库与店铺参数写入本机 .xlsb，由 Excel 重算。</p>
   <div class="lms-card-foot"><span class="lms-card-note">同步前请先关闭已打开的维护表。写前自动备份，原地更新保留自定义格式、额外工作表和主表右侧扩展列。</span>${button('pull','同步配置到表')}</div></section>
   <section class="lms-card"><div class="lms-card-title"><span class="lms-dir up">表格 → 工作台</span>读取调价并同步</div>
    <p class="lms-card-desc">按文本粘贴编号。勾选 SPU 或 SKU 后，空白会清除原编号。</p><div class="lms-field-checks">${checks}</div>
    <div class="lms-card-foot"><span class="lms-card-note">确认后写入已保存配置</span>${button('diff','读取表内改价',true)}</div></section></div>
  <section class="lms-preview-box"><div class="lms-preview-bar"><div class="lms-tabs" role="tablist" aria-label="同步面板">
    <button role="tab" id="lms-tab-preview" class="lms-tab" data-act="preview" aria-controls="lms-panel">同步预览与核对</button>
    <button role="tab" id="lms-tab-history" class="lms-tab" data-act="history" aria-controls="lms-panel"></button></div><div class="lms-pills"></div></div>
   <div class="lms-table-wrap" id="lms-panel" role="tabpanel"></div></section>
 </div><footer class="lms-foot"><span class="lms-foot-hint" role="status"></span><div class="lms-foot-actions">${button('close','关闭')}${button('push','确认写回工作台 (0)',true)}</div></footer>`;

function fieldValue(value, field) {
 if (value == null || value === '') return '留空';
 if (typeof value !== 'number') return escape(value);
 if (field === 'overviewFeeRate') return value + '%';
 if (field === 'installment') return value + ' 期';
 return amount(value);
}
// 与 Excel 整数显示一致：负数半值也向远离零的方向舍入，字符串化会消除负零。
const amount = v => v == null ? '—' : String(Math.sign(v) * Math.round(Math.abs(v)));
function profitCell(before, after) {
 if (before === undefined || before == null && after == null) return '—';
 const tone = before == null || after == null || before === after ? '' : after > before ? 'delta-up' : 'delta-down';
 return amount(before) + ' → <b class="' + tone + '">' + amount(after) + '</b>';
}
function dataTable(columns, rows) {
 return '<table class="lms-diff-table"><thead><tr>' + columns.map(c => '<th scope="col">' + c + '</th>').join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}
function diffTable(changes) {
 return dataTable(['行号','配置简称','字段','原值 → 新值','核算利润变化','ERP 利润变化','状态','说明'], changes.map(c =>
  `<tr class="is-${c.status === 'unselected' ? 'dim' : c.status}"><td>${escape(c.row)}</td><td>${escape(c.name)}</td><td>${labels[c.field]}</td>
   <td class="lms-num">${fieldValue(c.before, c.field)} → <b>${identifier(c.field)&&c.before&&!c.after&&!c.invalid?'清除原编号':fieldValue(c.after, c.field)}</b></td>
   <td class="lms-num">${profitCell(c.taxBefore, c.taxAfter)}</td><td class="lms-num">${profitCell(c.erpBefore, c.erpAfter)}</td>
   <td><span class="lms-status-badge ${c.status}">${statusLabels[c.status]}</span></td><td>${escape(c.reason) || '已核对'}</td></tr>`));
}
function timeText(value) {
 if (!value) return '尚无记录';
 const date = new Date(value);
 return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', {hour12:false});
}
function backupTable(records, backups) {
 // 记录中的名称与宿主登记的实盘备份精确匹配，移动或删除的文件不能作为打开目标。
 const linked = new Set(records.map(r=>r.backup));
 const items = [...records,...backups.filter(b=>!linked.has(b.name)).map(b=>({...b,backup:b.name}))];
 if (!items.length) return '<div class="lms-empty">尚无同步记录。覆盖已有维护表时，备份保存在工作台 data/lite-maintenance-backups/，每份绑定表保留最近三份。</div>';
 return dataTable(['序号','备份时间','同步方向','记录摘要','备份文件','大小','操作'], items.map((r,i) => {
  const index = backups.findIndex(b=>b.name === r.backup), file = backups[index];
  const size = !file ? '—' : file.size >= 1048576 ? (file.size/1048576).toFixed(2)+' MB' : (file.size/1024).toFixed(1)+' KB';
  return `<tr><td>${i+1}</td><td>${escape(timeText(r.time))}</td><td><span class="lms-dir ${r.direction === directions.push ? 'up':'down'}">${escape(r.direction)}</span></td>
   <td>${escape(r.summary)}</td><td title="${escape(file?.path)}">${escape(r.backup ?? '新建表格，无旧表备份')}</td><td>${size}</td>
   <td>${file ? '<button class="lms-mini-btn" data-backup="'+index+'">打开备份</button>' : r.backup ? '文件已移动或删除' : '—'}</td></tr>`;
 }));
}

/** 两个入口的原生模态框沿用价格页主题。操作期间冻结店铺、文件路径与所选字段，避免异步结果串店。 */
export function createLiteMaintenanceSync(api) {
 const indicators = new Map();
 let dialog, session, tab, busy = '', error = '';
 const find = selector => dialog.querySelector(selector);
 function emit(shop, value) { indicators.set(shop,value); api.onIndicator?.(shop,value); }
 function render() {
  const {shop,status,input,selected,guard,message} = session.state;
  const backups = status?.backups ?? [];
  const {counts,changes} = session.preview();
  find('.lms-shop-tag').textContent = shops[shop];
  find('.lms-shop-picker').value = shop;
  find('.lms-compat-tag').textContent = shop === 'jonsbo' ? '抖音 综合表' : '综合表';
  find('.lms-file-path').textContent = status?.path ?? '尚未绑定，请选择或新建本店 .xlsb 路径';
  find('.lms-file-path').classList.toggle('empty', !status?.path);
  find('[data-last-sync]').textContent = '上次同步：' + timeText(status?.lastSync);
  find('[data-backup-count]').textContent = '自动备份：保留最近 3 次（当前 ' + backups.length + ' 份）';
  const notice = find('.lms-banner');
  notice.hidden = !guard && !error && !message && !status?.backupWarning;
  notice.classList.toggle('is-error', !!error);
  notice.classList.toggle('is-success', !!message && !error && !guard);
  find('.lms-message').textContent = error || (guard ? '表内有 ' + guard.count + ' 项本地调价尚未写回。继续覆盖将以工作台配置替换这些修改。' :
   [message,message&&liteSyncSummary(status?.syncReport),status?.backupWarning].filter(Boolean).join(' '));
  find('.lms-banner-actions').innerHTML = error&&session.state.rebuild ? button('rebuild','备份旧表并重建干净表') : guard ? button('diff','先看调价差异') + button('force','备份并强制覆盖') : '';
  find('#lms-tab-history').textContent = '自动备份记录 (' + backups.length + '/3)';
  for (const el of dialog.querySelectorAll('[role="tab"]')) {
   const active = el.dataset.act === tab;
   el.classList.toggle('active', active); el.setAttribute('aria-selected', String(active)); el.tabIndex = active ? 0 : -1;
  }
  const body = find('.lms-table-wrap'), pills = find('.lms-pills');
  body.setAttribute('aria-labelledby','lms-tab-' + tab);
  if (tab === 'history') {
   pills.innerHTML = '<button class="lms-mini-btn" data-act="backupDir">打开备份目录</button>';
   body.innerHTML = backupTable(status?.records ?? [],backups);
  } else {
   pills.innerHTML = Object.entries(counts).map(([k,n]) => '<span class="lms-pill '+k+'">'+statusLabels[k]+' '+n+'</span>').join('');
   const empty = input ? '已核对表内可同步字段，均无改动。' : '点击「读取表内改价」预览差异与利润变化。';
   body.innerHTML = changes.length ? diffTable(changes) : '<div class="lms-empty">' + empty + '</div>';
  }
  find('[data-act="push"]').textContent = '确认写回工作台 (' + counts.ready + ')';
  find('.lms-foot-hint').textContent = busy || '同步使用当前工作台账号，文件路径仅保存在本机。';
  for (const el of dialog.querySelectorAll('button,select,input')) el.disabled = !!busy;
  if (!busy) {
   for (const action of ['file','diff']) {
    for (const el of dialog.querySelectorAll('[data-act="' + action + '"]')) el.disabled = !status?.exists;
   }
   find('[data-act="pull"]').disabled = !status?.path;
   find('[data-act="push"]').disabled = tab !== 'preview' || !counts.ready;
   const dir = find('[data-act="backupDir"]');
   if (dir) dir.disabled = !status?.backupDir;
  }
  for (const el of dialog.querySelectorAll('input[type=checkbox]')) el.checked = selected.includes(el.value);
  if (status) {
   const problematic = guard || counts.conflict || counts.invalid || session.state.rejected.size;
   emit(shop, problematic ? 'conflict' : status.exists ? 'bound' : 'unbound');
  }
 }
 async function run(label, work) {
  if (busy) return;
  busy = label; error = ''; render();
  try { await work(); }
  catch (failure) { error = api.errorText?.(failure) || failure?.message || String(failure); }
  finally { busy = ''; render(); }
 }
 function changeShop(shop) {
  session = createLiteSession({...api,companyProgress:(done,total,elapsed)=>{
   busy='本机表格已更新，正在同步公司数据库，最多 3 路，已处理 '+done+'/'+total+' 个，已用 '+elapsed+' 秒…';
   find('.lms-foot-hint').textContent=busy;
  }}, shop); tab = 'preview'; error = '';
  return run('正在读取本机绑定…', () => session.status());
 }
 function selectTab(value) {
  tab = value;
  if (value === 'history') return run('正在核对本机备份记录…', () => session.status());
  render();
 }
 function bindDialog() {
  dialog = document.createElement('dialog');
  dialog.className = 'lms-dialog'; dialog.id = 'lite-maintenance-dialog';
  dialog.setAttribute('aria-labelledby','lms-title'); dialog.innerHTML = modalContent;
  // 两个入口共用弹窗；价格页隐藏时仍可从顶栏打开。
  document.body.append(dialog);
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  dialog.addEventListener('keydown', async e => {
   if (e.target.getAttribute('role') !== 'tab' || !['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
   e.preventDefault();
   await selectTab(e.key === 'Home' ? 'preview' : e.key === 'End' || tab === 'preview' ? 'history' : 'preview');
   find('#lms-tab-' + tab).focus();
  });
  dialog.addEventListener('change', e => {
   if (busy) return;
   if (e.target.matches('.lms-shop-picker')) { void changeShop(e.target.value); return; }
   if (!e.target.matches('.lms-field-checks input')) return;
   session.state.selected = [...dialog.querySelectorAll('.lms-field-checks input:checked')].map(el => el.value);
   render();
  });
  dialog.addEventListener('click', e => {
   if (busy) return;
   const target = e.target.closest('button');
   if (!target) return;
   const action = target.dataset.act;
   if (action === 'close') { dialog.close(); return; }
   if (action === 'history' || action === 'preview') { void selectTab(action); return; }
   if (target.hasAttribute('data-backup')) {
    const backup = session.state.status.backups[Number(target.dataset.backup)];
    if (backup) void run('正在打开备份…', async () => {
     try { await session.openTarget(backup.path); } finally { await session.status(); }
    });
    return;
   }
   if (action === 'file' || action === 'backupDir') { void run('正在打开…', () => session.openTarget(action)); return; }
   if (action === 'pick') { void run('请选择本店维护表…', () => session.pick()); return; }
   tab = 'preview'; session.state.message = '';
   if(action==='rebuild'&&confirm('将先备份旧表，再仅使用工作台已保存配置重建。新表不含自定义页、扩展列和未写回修改。确认继续？'))void run('正在备份并重建…',()=>session.rebuild());
   if (action === 'diff') void run('正在只读核对表格与已保存配置…', () => session.diff());
   if (action === 'pull' || action === 'force') void run('正在核对并同步配置到表…', () => session.pull(action === 'force'));
   if (action === 'push') void run('正在核对版本、写回并刷新本机表格…', () => session.push());
  });
 }
 return {
  busy:()=>Boolean(busy),
  async refreshIndicator(shop) {
   if (!shops[shop]) return;
   try {
    const status = await api.invoke('lite_maintenance_status',{shop});
    if (!dialog?.open || session.state.shop !== shop) {
     emit(shop, status.exists ? indicators.get(shop) === 'conflict' ? 'conflict' : 'bound' : 'unbound');
    }
   } catch { emit(shop,'unbound'); }
  },
  async open(shop, allowSwitch=false) {
   if (!shops[shop] || busy) return;
   if (!dialog?.isConnected) bindDialog();
   if (dialog.open) return;
   const choices = Array.isArray(allowSwitch) ? allowSwitch.filter(s => Object.hasOwn(shops,s)) : allowSwitch ? Object.keys(shops) : [shop];
   const picker = find('.lms-shop-picker');
   picker.innerHTML = choices.map(s => '<option value="'+s+'">'+shops[s]+'</option>').join('');
   picker.hidden = choices.length < 2; find('.lms-shop-tag').hidden = !picker.hidden;
   dialog.showModal();
   await changeShop(shop);
  }
 };
}
