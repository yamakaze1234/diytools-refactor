/** 快照与回执中的业务文本均按纯文本显示。 */
export const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const actions={review:'待核实关联范围',updateBind:'更新原套餐并绑定',shared:'共用套餐 · 单独确认',create:'新建套餐',update:'更新原套餐',already:'已一致',conflict:'异常阻断',reuse:'复用套餐'};
const states={pending:'待读取',previewed:'待确认执行',running:'处理中',verified:'已核验',needs_review:'待人工核验',not_run:'未执行',conflict:'已阻断',skipped:'已跳过',failed:'失败'};
const steps={get_code:'获取套餐编码',create_package:'创建套餐',save_bom:'保存套餐明细',set_bom_type:'设置套餐类型',link_sku:'关联网店 SKU',repair_link:'刷新网店关联',repair_orders:'修复未关联订单'};

export function renderValidationRow(row){
 const problems=row.problems.map(({slot,partName,message})=>`<li class="erp-reason">
  ${slot?`<strong>${esc(slot)}${partName?' · '+esc(partName):''}</strong>`:''}<span>${esc(message)}</span></li>`).join('');
 return `<tr class="erp-validation-row"><td><strong>${esc(row.name||row.configId)}</strong>
 <div class="erp-identities">${row.product?`<span>链接 ${esc(row.product)}</span>`:''}${row.shortName?`<span>简称 ${esc(row.shortName)}</span>`:''}
 <span>SPU ${esc(row.spu||'未填写')}</span><span>SKU ${esc(row.sku||'未填写')}</span></div>
 <button type="button" data-erp-locate="${esc(row.configId)}">定位配置</button></td>
 <td class="erp-action-cell"><b class="erp-badge conflict">校验未通过</b><small>阻断</small></td><td><ul class="erp-validation-reasons">${problems}</ul></td></tr>`;
}

export function renderMatchRow(row,partName,complete,canConfirm=false){
 const diff=row.diff??[],expected=Object.entries(row.expected??{}),kind=Object.hasOwn(actions,row.action)?row.action:'loading';
 const qty=expected.reduce((sum,[,count])=>sum+count,0);
 const truncated=!complete&&(row.expectedTotal>expected.length||row.diffTotal>diff.length);
 const difference=diff.map(({goodsId,before,after})=>{
  const type=before===0?'add':after===0?'del':'change';
  const label=before===0?'新增':after===0?'移除':'数量';
  return `<div class="erp-diff ${type}"><span>${esc(partName(goodsId)||'配件')} <small>#${esc(goodsId)}</small></span><strong>${esc(before)} → ${esc(after)}（${label}）</strong></div>`;
 }).join('');
 const parts=expected.map(([id,count])=>`<div class="erp-bom-line"><span>${esc(partName(id)||'配件')}</span><code>#${esc(id)}</code><strong>×${esc(count)}</strong></div>`).join('');
 // 套餐编号和下架、跨店的关联都直接列在明细中。
 const impact=(row.affected??[]).map(r=>`<div>店铺 ${esc(r.shopId)} · SPU ${esc(r.spu)} · SKU ${esc(r.sku)}（${esc(r.status)}）</div>`).join('');
 const operation=row.pendingStep?' · '+(steps[row.pendingStep.operation]??'待核对原提交'):'';
 return `<tr><td><strong>${esc(row.name)}</strong><div class="erp-identities"><span>店铺 ${esc(row.shopId)}</span><span>SPU ${esc(row.spu)}</span><span>SKU ${esc(row.sku)}</span></div>
 ${kind==='conflict'?`<button type="button" data-erp-locate="${esc(row.configId)}">定位配置</button>`:''}</td>
 <td class="erp-action-cell"><b class="erp-badge ${kind}">${actions[kind]??'读取中…'}</b><small>${esc(states[row.state]??'待核对')}</small>${row.orderRepair==='confirmed'?'<small>订单修复已受理</small>':''}</td>
 <td>${row.goodsId?`<strong>套餐 #${esc(row.goodsId)}</strong>`:''}
 ${kind==='shared'||kind==='review'?`<div class="erp-reason">${actions[row.sharedAction]} · ${row.needsScopeReview?'仅查完当前账号可见范围，请核实全部店铺。':''}其他可见关联 ${esc(row.affectedTotal??row.affected.length)} 条</div>${impact}
 ${canConfirm?`<button type="button" data-erp-shared="${esc(row.configId)}">${row.needsScopeReview?'核实范围并单独确认':'单独确认此套餐'}</button>`:''}`:Array.isArray(row.affected)?' · 已核全店全部状态，仅当前 SKU':''}
 ${row.reason?'<div class="erp-reason">'+esc(row.reason)+'</div>':''}${operation?'<div class="erp-reason">'+esc(operation.slice(3))+'</div>':''}
 ${row.nameChanged?'<div>平台名称已变化：'+esc(row.platformName)+'</div>':''}${difference}
 ${expected.length?`<details class="erp-bom" data-bom-id="${esc(row.configId)}"><summary>目标 BOM · <b>${esc(row.expectedTotal??expected.length)} 种配件</b>${truncated?'':' · 共 '+esc(qty)+' 件'}</summary><div>${parts}</div></details>`:''}
 ${truncated||(!complete&&row.affectedTotal)?`<button type="button" data-erp-detail="${esc(row.configId)}">查看完整 BOM 差异和关联</button>`:''}</td></tr>`;
}

export function actionCounts(job){
 if(job?.actionCounts)return job.actionCounts;
 const counts={};
 for(const row of job?.items??[])if(row.action)counts[row.action]=(counts[row.action]??0)+1;
 return counts;
}
export const updatePrompt=(count,unlinked=0)=>`仅更新 ${count} 套原套餐的配件和数量，不修复订单。${unlinked?`跳过 ${unlinked} 套待新建或复用的配置。`:''}确认执行？`;
