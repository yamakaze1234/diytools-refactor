/** NAS 配置三方差异：按配件行号对齐，只展示真实变更，不执行合并或保存。 */
import {equal} from './cloud-protocol.js';
const labels={parts:'展示配件',actualParts:'实际配件',name:'名称',slot:'配件分类',qty:'数量',goodsId:'ERP 商品 ID',sourceId:'输出源 ID',
 erp:'ERP 成本',tax:'含税核算价',taxOverride:'手动核算价',value:'金额',price:'到手价',skuId:'SKU',spu:'SPU',product:'链接名称',
 addons:'加购与选配',benefits:'福利',text:'文案',note:'补充说明',items:'组合商品',choices:'可选商品',variants:'加购方案',
 priceCents:'加购价',originalQty:'原配件数量',followPolicy:'跟随方式',followAll:'跟随全部方案',upgrade:'升级文案',
 sourceFollow:'来源跟随',shortName:'配置简称',shortNameAuto:'自动简称',version:'配置版号',workspaceOrder:'排列顺序'};
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const format=(value,key)=>{
 if(value===undefined)return '未设置';if(value===null)return '空值';if(value==='')return '空白';
 if(typeof value==='boolean')return value?'是':'否';
 if(key==='priceCents'&&typeof value==='number')return `¥ ${(value/100).toFixed(2)}`;
 if(key==='followPolicy')return value==='follow'?'跟随输出源':value==='snapshot'?'独立快照':String(value);
 return typeof value==='object'?JSON.stringify(value):String(value);
};
export function nasConfigConflictRows({base,draft,remote}){
 const rows=[];
 const add=(field,b,l,r,key)=>{
  if(equal(b,l)&&equal(b,r))return;
  const localChanged=!equal(b,l),remoteChanged=!equal(b,r);
  rows.push({field,base:format(b,key),local:format(l,key),remote:format(r,key),
   kind:localChanged&&remoteChanged?(equal(l,r)?'same':'conflict'):localChanged?'local':'remote'});
 };
 function visit(b,l,r,path='',key=''){
  if(equal(b,l)&&equal(b,r))return;
  const values=[b,l,r],present=values.filter(value=>value!==undefined);
  if(present.every(Array.isArray)){
   const lists=values.map(value=>value??[]);
   // 配件按稳定行号比较，换件、增删、重排不会错配到邻行；旧草稿缺行号时退回位置比较。
   if(['parts','actualParts'].includes(key)&&lists.every(list=>list.every(row=>object(row)&&row.lineId)&&new Set(list.map(row=>row.lineId)).size===list.length)){
    const maps=lists.map(list=>new Map(list.map(row=>[row.lineId,row])));
    const order=lists.map(list=>list.map(row=>row.lineId));
    if(!equal(order[0],order[1])||!equal(order[0],order[2]))add(path+' · 行顺序',...lists.map(list=>list.map(row=>row.slot+' '+(row.name||row.lineId)).join(' → ')),'');
    for(const id of new Set(maps.flatMap(map=>[...map.keys()]))){
     const parts=maps.map(map=>map.get(id)),part=parts.find(Boolean),index=lists[parts.findIndex(Boolean)].findIndex(row=>row.lineId===id);
     const title=`${path} · ${part.slot||'配件'}（第 ${index+1} 项）`;
     if(parts.some(value=>value===undefined))add(title+' · 配件状态',...parts.map(value=>value?'存在':'无此配件'),'');
     visit(...parts.map(value=>value&&Object.fromEntries(Object.entries(value).filter(([field])=>field!=='lineId'))),title);
    }
   }else for(let i=0;i<Math.max(...lists.map(list=>list.length));i++)visit(...lists.map(list=>list[i]),`${path} · 第 ${i+1} 项`);
   return;
  }
  if(present.every(object)){
   const keys=new Set(present.flatMap(value=>Object.keys(value)));
   if(!keys.size){add(path,b,l,r,key);return;}
   for(const field of keys)visit(...values.map(value=>value?.[field]),path?path+' · '+(labels[field]||field):(labels[field]||field),field);
   return;
  }
  add(path||'整套配置',b,l,r,key);
 }
 visit(base,draft,remote.document);return rows;
}
export function nasConfigConflictHtml(value,esc){
 const rows=nasConfigConflictRows(value),labels={local:'本机修改',remote:'服务器修改',same:'双方相同修改',conflict:'双方修改冲突'};
 const count=rows.filter(row=>row.kind==='conflict').length;
 return `<section class="nas-config-conflict"><p class="hint" role="status">共 ${rows.length} 处变化，${count} 处双方修改冲突。按开始编辑时的配置比较；关联来源或成本的版本更新由保存时自动接续。</p>
 <div class="cloud-conflict-table"><table aria-label="配置冲突明细"><thead><tr><th>配件 / 字段</th><th>变更情况</th><th>开始编辑时</th><th>本机草稿</th><th>服务器最新</th></tr></thead><tbody>
 ${rows.map(row=>`<tr data-nas-diff="${row.kind}"><th scope="row">${esc(row.field)}</th><td>${labels[row.kind]}</td><td>${esc(row.base)}</td><td>${esc(row.local)}</td><td>${esc(row.remote)}</td></tr>`).join('')||'<tr><td colspan="5">配置内容没有差异，仅版本或关联依赖已更新。</td></tr>'}
 </tbody></table></div></section>`;
}

// 只展示当前账号的草稿正文。归档和缺失不提供按编号写回，保留稳定 ID 供人工核对。
function reviewReason(row){
 if(!row.error)return '检查通过，尚未提交';
 if(row.reason==='archived')return '已归档 · 在回收站查到相同 ID';
 if(row.reason==='missing')return '找不到 · 在用列表和回收站均未查到此 ID，原因未确定';
 if(row.reason==='version')return '版本冲突 · 服务器版本已变化';
 const code=row.error.code;
 return ({
  DRAFT_CHANGED:'本机草稿已变动，请重新核对',
  INVALID_DRAFT:'草稿缺少有效基线，请人工核对',
  DRAFT_OTHER_WINDOW:'草稿属于另一窗口，请在原窗口处理',
  INVALID_DEPENDENCY:'关联的配件或加购资料不可用',
  NOT_FOUND:'关联资料未找到，无法判定配置是否归档',
  PRICE_PREVIEW_STALE:'定价依据已变化，请重新核价'
 })[code]||'未能完成检查 · '+(/^[A-Z0-9_]{1,60}$/.test(code)?code:'未知错误');
}
export function nasDraftBackup(rows){
 // 不包含身份、令牌、原请求或其他店铺数据。此文件仅供人工比较，不能当成可重放的批次。
 const drafts=rows.filter(row=>row.error&&row.record).map(row=>{
  const {id,version,document,base}=row.record;
  return {id,version,shopId:document.shopId,productId:document.productId,spu:document.spu,skuId:document.skuId,
   pending:Boolean(row.record.pending),reason:reviewReason(row),base,document};
 });
 return {format:'diy-nas-draft-review-v1',exportedAt:new Date().toISOString(),drafts};
}
export function nasReviewHtml(rows,esc,allowExport){
 const failures=rows.filter(row=>row.error),available=rows.length-failures.length;
 const backups=failures.filter(row=>row.record).length;
 const kept=failures.some(row=>row.error.code==='DRAFT_CHANGED'||!row.record)?
  '本次未清除任何草稿，请核对已变动的记录。':rows.length+' 套草稿均已保留。';
 return `<section class="draft-review">
  <p>本次没有发送保存请求，${kept}异常 ${failures.length} 套，可选 ${available} 套。</p>
  <p class="hint">请按配置 ID 和 SKU 核对。未勾选的配置不会提交。${backups&&allowExport?'可导出检查时的异常草稿与编辑基线，按差异人工恢复。':''}</p>
  <div class="actions">${backups&&allowExport?`<button id="nas-backup-drafts">导出异常草稿（${backups} 套）</button>`:''}
   ${available?`<label><input type="checkbox" id="nas-select-passed"> 全选检查通过项</label>
   <button class="primary" id="nas-save-selected" disabled>重新核对并保存所选（0 套）</button>`:''}</div>
  ${rows.map((row,i)=>({row,i})).sort((a,b)=>Number(!!b.row.error)-Number(!!a.row.error)).map(({row,i})=>{
   const doc=row.record?.document,server=row.remote?.version,version=row.error?.details?.current_version??server;
   return `<article class="list-card">
    <div><strong>${esc(doc?.product||row.product||'链接待核对')} · ${esc(doc?.name||row.name||row.id)}</strong>
    <small>SPU ${esc(doc?.spu||'未填写')} · SKU ${esc(doc?.skuId||'未填写')}</small>
    <small>配置 ID ${esc(row.id)} · 草稿基线 v${esc(row.version||'未知')} · 服务器 ${version?'v'+esc(version):'未核实'}</small>
    <span class="${row.error?'error':'hint'}">${esc(reviewReason(row))}</span></div>
    ${row.reason==='version'?`<button data-nas-save-locate="${esc(row.id)}" data-compare>处理冲突</button>`:''}
    ${!row.error?`<label><input type="checkbox" data-review-item="${i}"> 选中保存</label>`:''}
    ${doc&&row.record.base?`<details data-review-diff="${i}"><summary>查看差异</summary></details>`:''}
   </article>`;
  }).join('')}</section>`;
}
export function nasReviewDiff(row,esc){
 const {base,document:draft}=row.record;
 if(row.remote&&row.remote.version===(row.error?.details?.current_version??row.remote.version))
  return nasConfigConflictHtml({base,draft,remote:row.remote},esc);
 // 无法验证服务器最新正文时仅显示本地两列，不把基线伪装成服务端值。
 const diffs=nasConfigConflictRows({base,draft,remote:{document:base}});
 return `<p class="hint">仅比较编辑基线与本机草稿，未核实服务器最新内容。</p>
  <div class="cloud-conflict-table"><table><thead><tr><th>字段</th><th>开始编辑时</th><th>本机草稿</th></tr></thead>
  <tbody>${diffs.map(r=>`<tr><th>${esc(r.field)}</th><td>${esc(r.base)}</td><td>${esc(r.local)}</td></tr>`).join('')}</tbody></table></div>`;
}
