/** 快照与回执中的业务文本均按纯文本显示。 */
export const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const actions={unbound:'未绑定',updateBind:'更新原套餐并绑定',create:'新建套餐',update:'更新原套餐',already:'已一致',conflict:'异常阻断',reuse:'复用套餐'};
const states={manual_closed:'人工结束（未核验）',pending:'待读取',previewed:'待确认执行',running:'处理中',verified:'已核验',needs_review:'待人工核验',not_run:'未执行',conflict:'已阻断',skipped:'已跳过',failed:'失败'};
const steps={readback:'写后回读',get_code:'获取套餐编码',create_package:'创建套餐',save_bom:'保存套餐明细',set_bom_type:'设置套餐类型',link_sku:'关联网店 SKU',repair_link:'刷新网店关联',repair_orders:'修复未关联订单'};

// 仅返回固定文案，不把异常对象、账号信息或请求正文拼入指引。
export function matchingAdvice(message,code){
 const text=code+' '+(message||'');
 if(/SESSION_EXPIRED|AUTH_FAILED|登录失效|登录失败|会话已失效|重新登录/.test(text))return '展开账号连接区，用原账号点「连接 ERP」。';
 if(/订单修复回执未确认/.test(text))return '请在 ERP 订单页逐单核对，勿再次提交订单修复。';
 if(/FORBIDDEN|PERMISSION_DENIED|权限不足|无权|没有权限|拒绝访问/.test(text))return '请管理员核实原账号的店铺及操作权限。';
 if(/NETWORK_ERROR|网络连接失败|TIMEOUT|超时|连接中断|网络异常|网络不可用/.test(text))return '检查网络与 ERP 连通性，等待连接恢复。';
 if(/路径不安全|锁文件不可访问/.test(text))return '请管理员检查 ERP 运行目录与锁文件权限，勿删除回执。';
 if(/ERP_OPERATION_BUSY|等待当前操作结束|其他 ERP 操作|有其他.*任务正在/.test(text))return '等待当前 ERP 操作结束，再核对任务状态。';
 if(/PACKAGE_UNAVAILABLE|适配器不可用/.test(text))return '请检查本机 ERP 组件是否完整、可用。';
 if(/限流|请求过于频繁/.test(text))return '暂停操作，等待 ERP 限流解除。';
 if(/PREVIEW_EXPIRED|预览已过期|配置版本|保存版本|来源版本/.test(text))return '核对最新保存的配置与绑定，重新预览差异，勿沿用旧快照。';
 if(/组件.*(?:版本|过旧|不支持)|更新 ERP 组件|UNSUPPORTED_ACTION/.test(text))return '核对工作台与 ERP 组件版本，更新配套组件后再检查。';
 if(/REVIEW_REQUIRED|待核验写入|回执.*变化/.test(text))return '请原账号找回原任务，核对最新回执，勿重复提交。';
 if(/BINDING_CONFLICT|其他已知绑定|绑定冲突|绑定存在冲突|共用|共享|多个待绑定/.test(text))return '核对同店所有关联 SKU 和共用套餐，确认影响范围前勿改绑。';
 if(/同名/.test(text))return '核对同名商品的编号、套餐类型与明细，勿重复新建。';
 if(/SKU_UNAVAILABLE|未上架/.test(text))return '核对店铺、SKU 与在售状态。';
 if(/回执读写失败/.test(text))return '保留回执，请检查本机磁盘空间和目录权限。';
 return '';
}

// 核验后只解释最新结果，不能把首次超时当作当前仍然失败的原因。
export function rowAdvice(row){
 if(['verified','manual_closed','running','pending'].includes(row.state)||row.reviewResult==='核验中')return '';
 if(row.action==='unbound'&&row.state==='skipped')return '本次不新建。如需匹配，请单独核对绑定并预览。';
 if(row.state==='needs_review'){
  // code 是套餐编码，绑定拦截使用独立的 blockCode。
  const result=row.reviewResult||'';
  if(row.blockCode==='BINDING_CONFLICT'&&!result)return matchingAdvice('',row.blockCode);
  if(row.firstStep==='repair_orders'||row.pendingStep?.operation==='repair_orders')return '在 ERP 订单页核对受理结果，套餐一致不能确认订单已修复。';
  if(row.reviewDiff?.length||/远端 BOM|改绑|尚未绑定|名称或编码已变化/.test(result))return '对照原 SKU、套餐编号及逐项数量，核实远端变化，勿补写。';
  return matchingAdvice(result||row.firstFailure||row.reason,result?row.reviewCode:row.errorCode)||
   (result?'核验未能确认结果，请人工核对绑定、明细与订单，勿重写。':'先由原账号只读核验，勿重写。');
 }
 if(row.reason||['failed','conflict'].includes(row.state)||row.action==='conflict')
  return matchingAdvice(row.reason,row.blockCode||row.errorCode)||'核对店铺、SKU、绑定及配置明细，原因不明时保留回执联系管理员。';
 return '';
}

export function renderValidationRow(row){
 const problems=row.problems.map(({slot,partName,message})=>`<li class="erp-reason">
  ${slot?`<strong>${esc(slot)}${partName?' · '+esc(partName):''}</strong>`:''}<span>${esc(message)}</span></li>`).join('');
 return `<tr class="erp-validation-row"><td><strong>${esc(row.name||row.configId)}</strong>
 <div class="erp-identities">${row.product?`<span>链接 ${esc(row.product)}</span>`:''}${row.shortName?`<span>简称 ${esc(row.shortName)}</span>`:''}
 <span>SPU ${esc(row.spu||'未填写')}</span><span>SKU ${esc(row.sku||'未填写')}</span></div>
 <button type="button" data-erp-locate="${esc(row.configId)}">定位配置</button></td>
 <td class="erp-action-cell"><b class="erp-badge conflict">校验未通过</b><small>阻断</small></td><td><ul class="erp-validation-reasons">${problems}</ul></td></tr>`;
}

export function renderMatchRow(row,partName,complete,seen,selectable=false,remaining=''){
 const diff=row.diff??[],expected=Object.entries(row.expected??{}),kind=Object.hasOwn(actions,row.action)?row.action:'loading';
 const qty=expected.reduce((sum,[,count])=>sum+count,0);
 const truncated=!complete&&(row.expectedTotal>expected.length||row.diffTotal>diff.length);
 const difference=diff.map(({goodsId,before,after})=>{
  const type=before===0?'add':after===0?'del':'change';
  const label=before===0?'新增':after===0?'移除':'数量';
  return `<div class="erp-diff ${type}"><span>${esc(partName(goodsId)||'配件')} <small>#${esc(goodsId)}</small></span><strong>${esc(before)} → ${esc(after)}（${label}）</strong></div>`;
 }).join('');
 const parts=expected.map(([id,count])=>`<div class="erp-bom-line"><span>${esc(partName(id)||'配件')}</span><code>#${esc(id)}</code><strong>×${esc(count)}</strong></div>`).join('');
 // 远端核验结果单独展示，避免把首次冻结差异误认为当前库存。
 // 同页同类问题只展开一次，其他行可原地查看。
 const advice=rowAdvice(row),repeat=advice&&seen?.has(advice);
 if(advice)seen?.add(advice);
 const guide=repeat?'<details class="erp-advice" data-bom-id="tip-'+esc(row.configId)+'"><summary>查看同类处理建议</summary>'+esc(advice)+'</details>':
  advice?'<div class="erp-advice"><strong>处理建议</strong> '+esc(advice)+'</div>':'';
 const review=(row.reviewDiff??[]).map(d=>'#'+d.goodsId+' 远端 '+d.before+' / 目标 '+d.after).join('，');
 const operation=row.pendingStep?' · '+(steps[row.pendingStep.operation]??'待核对原提交'):'';
 return `<tr><td>${selectable?'<label class="erp-review-row"><input type="checkbox" data-review-id="'+esc(row.configId)+'" aria-label="勾选 SKU '+esc(row.sku)+'">人工核对</label>':''}<strong>${esc(row.name)}</strong><div class="erp-identities"><span>店铺 ${esc(row.shopId)}</span><span>SPU ${esc(row.spu)}</span><span>SKU ${esc(row.sku)}</span></div>
 ${kind==='conflict'?`<button type="button" data-erp-locate="${esc(row.configId)}">定位配置</button>`:''}</td>
 <td class="erp-action-cell"><b class="erp-badge ${kind}">${actions[kind]??(esc(remaining)||'读取中…')}</b><small>${remaining?'未执行':esc(states[row.state]??'待核对')}</small>${row.orderRepair==='confirmed'?'<small>订单修复已受理</small>':''}</td>
 <td>${row.goodsId?`<strong>套餐 #${esc(row.goodsId)}</strong>`:''}
 ${row.reason?'<div class="erp-reason">'+esc(row.reason)+'</div>':''}${row.firstFailure||operation?'<div class="erp-reason">首次异常 · '+esc(steps[row.firstStep]||operation.slice(3))+' · '+esc(row.firstFailure||'旧回执未记录原因')+'</div>':''}
 ${row.reviewResult?'<div class="erp-reason">只读核验 · '+esc(row.reviewResult)+(review?' · '+esc(review):'')+'</div>':''}
 ${guide}
 ${row.state==='needs_review'&&diff.length?'<small>以下为首次差异。</small>':''}
 ${row.nameChanged?'<div>平台名称已变化：'+esc(row.platformName)+'</div>':''}${difference}
 ${expected.length?`<details class="erp-bom" data-bom-id="${esc(row.configId)}"><summary>目标 BOM · <b>${esc(row.expectedTotal??expected.length)} 种配件</b>${truncated?'':' · 共 '+esc(qty)+' 件'}</summary><div>${parts}</div></details>`:''}
 ${truncated?`<button type="button" data-erp-detail="${esc(row.configId)}">查看完整 BOM 差异</button>`:''}</td></tr>`;
}

export function actionCounts(job){
 if(job?.actionCounts)return job.actionCounts;
 const counts={};
 for(const row of job?.items??[])if(row.action)counts[row.action]=(counts[row.action]??0)+1;
 return counts;
}
export const updatePrompt=(count,unlinked=0)=>`仅更新 ${count} 套原套餐的配件和数量，不修复订单。${unlinked?`跳过 ${unlinked} 套待新建或复用的配置。`:''}确认执行？`;
