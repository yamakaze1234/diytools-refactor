const status={new:'新增',changed:'变化',unchanged:'未变','company-only':'仅公司存在',conflict:'待核对',skipped:'跳过',unknown:'不可比较'};

const valueMissing='<span class="cq360-empty">未提供</span>';
const partLine=(part,esc)=>'<li><strong>'+esc(part.goods_id)+'</strong> × '+esc(part.n)+
 (part.是否赠品?' · 赠品':'')+'<small>ERP 原名 '+(part.商品名称?esc(part.商品名称):valueMissing)+
 '<br>展示名称 '+(part.展示名称?esc(part.展示名称):valueMissing)+'</small>';
function details(parts,esc){
 return '<details class="cq360-bom"><summary>查看 '+parts.length+' 行出货明细</summary><ol>'+parts.map(part=>
  partLine(part,esc)+(part.升级项?.length?'<ul>'+part.升级项.map(plan=>
   '<li><details><summary>'+esc(plan.升级展示名称)+' · 总价差 ¥'+esc(plan.升级价差.toFixed(2))+
    '</summary><small>此基础配件升级后的出货清单</small><ol>'+plan.升级配置.map(part=>partLine(part,esc)+'</li>').join('')+
    '</ol></details></li>').join('')+'</ul>':'')+'</li>').join('')+'</ol></details>';
}

// 保留缺失、空值和数值零之间的差别。公司私有信息由服务端排除。
function value(present,data,esc){
 if(!present)return '<span class="cq360-empty">缺失</span>';
 if(data===null)return '<span class="cq360-empty">空值</span>';
 if(data==='')return '<span class="cq360-empty">空文本</span>';
 if(Array.isArray(data))return data.length?details(data,esc):'<span class="cq360-empty">空列表</span>';
 return esc(data);
}
function fieldTable(fields,esc){
 if(!fields.length)return '';
 return '<table><thead><tr><th>字段</th><th>公司原值</th><th>服务端新值</th><th>差异</th></tr></thead><tbody>'+
  fields.map(field=>'<tr><th scope="row">'+esc(field.name)+'</th><td>'+value(field.had,field.before,esc)+'</td><td>'+
   value(field.has,field.after,esc)+'</td><td>'+status[field.state]+
   (field.state==='changed'&&field.had&&field.before!==null&&(!field.has||field.after===null)?' · 清空风险':'')+'</td></tr>').join('')+'</tbody></table>';
}
function issueList(issues,esc){
 const format=issue=>'<li>'+esc(issue.location)+' · '+esc(issue.message)+
  (issue.sourceText?'<small>'+esc(issue.sourceText)+'</small>':'')+'</li>';
 const review=issues.filter(issue=>issue.level!=='info');
 const info=issues.filter(issue=>issue.level==='info');
 return (review.length?'<ul class="cq360-warning">'+review.map(issue=>format({...issue,
  location:(issue.blocking?'阻塞':'待核')+' · '+issue.location})).join('')+'</ul>':'')+
  (info.length?'<details><summary>核验记录 '+info.length+' 条</summary><ul>'+info.map(format).join('')+'</ul></details>':'');
}

// 正式桌面只展示 NAS 已保存字段，公司商品和利润均保持未知。
export function savedSkuPreviewMarkup(data,shopName,esc){
 const status={ready:'已核对',blocked:'整条 SPU 阻断',skipped:'没有已绑定配置'};
 return '<div class="cq360-preview"><p class="hint">'+esc(shopName)+' · SPU '+esc(data.spu??'未确认')+
  ' · '+status[data.status]+' · 索引版本 '+esc(data.revision.slice(0,12))+'</p>'+
  '<p>仅查看服务端已保存的实际出货。公司商品、SKU 差异与利润未知。</p>'+
  issueList(data.warnings,esc)+data.skus.map(row=>'<details><summary>SKU '+esc(row.sku)+' · 配置 '+esc(row.id)+
   ' · 保存版本 '+esc(row.version??'未知')+'</summary>'+issueList(row.issues,esc)+
   (row.value?'<p>'+esc(row.value.SKU名称)+' · 到手价 '+value(true,row.value.到手价,esc)+' · '+
    esc(row.value.分期)+'</p>'+details(row.value.SKU明细,esc):'')+'</details>').join('')+
  (data.skipped.length?'<details><summary>跳过 '+data.skipped.length+' 套配置</summary><ul>'+
   data.skipped.map(row=>'<li>'+esc(row.id)+' · '+esc(row.reason)+'</li>').join('')+'</ul></details>':'')+'</div>';
}

export function companyPreviewMarkup(data,shopName,esc){
 const live=data.mode==='verified-company-read';
 return '<div class="cq360-preview"><p class="hint">'+esc(shopName)+(live?' · 公司真实只读结果':' · 模拟公司店铺 '+esc(data.companyStoreId))+
  ' · 服务端已保存快照 '+esc(data.revision.slice(0,12))+'</p>'+
  (data.shipmentOnly?'<div class="cq360-preview-note"><strong>实际出货预览</strong><p>'+esc(data.writeBlockReason)+'</p></div>':live?'<div class="cq360-preview-note"><strong>公司与服务端只读差异</strong><p>'+esc(data.coverageNote)+
    '</p><p>本页展示已核对的快照。跳过项保留原状，不计为删除。</p></div>':
   '<div class="cq360-preview-note"><strong>本机只读验证</strong><p>仅校验本店已保存且绑定 SPU 和 SKU 的配置。跳过项保留原状，不计为删除。</p>'+
   '<p>整份替换会删除漏传的 SKU 及利润，省略字段可能被清空，也可能覆盖并行修改。仅公司存在的 SKU 和公司自有字段须保留。当前利润数值在预览中隐藏。</p></div>')+
  data.products.map(product=>{
   const count=key=>product.skus.filter(row=>row.state===key).length;
   return '<section><h3>SPU '+esc(product.spu??(product.status==='skipped'?'未绑定':'待核对'))+' · '+status[product.status]+'</h3>'+
    '<p class="hint">新增 '+count('new')+' · 变化 '+count('changed')+' · 未变 '+count('unchanged')+' · 仅公司存在 '+count('company-only')+' · 跳过 '+count('skipped')+' · 冲突 '+count('conflict')+
     (live?' · 不可比较 '+count('unknown'):'')+'</p>'+
    (live?'':'<p class="hint">'+(product.bundle?(data.shipmentOnly?'实际出货预览 · ':'已生成规范候选 · ')+Object.keys(product.bundle.SKU信息).length+' 个 SKU':
      product.status==='skipped'?'没有可预览的已绑定正式配置':'存在阻塞项，未生成整份候选')+'</p>')+
    (product.existingUpgradeItems?'<p class="hint">公司已有 '+product.existingUpgradeItems+' 个升级项，保留状态无法保证。</p>':'')+
    (product.warnings.length?'<ul class="cq360-warning">'+product.warnings.map(note=>'<li>'+esc(note)+'</li>').join('')+'</ul>':'')+
    fieldTable(product.fields,esc)+(product.protectedFields?'<p class="hint">公司自有 SPU 字段 '+product.protectedFields+' 项需保留</p>':'')+
    product.skus.map(row=>'<details><summary>SKU '+esc(row.sku??'未绑定')+' · '+status[row.state]+
     (row.configName?' · '+esc(row.configName):'')+(row.state==='company-only'?' · 应保留':'')+'</summary>'+
     (row.configId?'<p class="hint">配置 '+esc(row.configId)+(row.nasVersion?' · 保存版本 '+esc(row.nasVersion):'')+'</p>':'')+
     (row.reason?'<p class="hint">'+esc(row.reason)+'</p>':'')+
     (row.rows!==undefined?'<p class="hint">出货 '+row.rows+' 行'+
      (row.upgrades===undefined?'':' · 升级 '+row.upgrades+' 项'+(row.unmappedUpgrades?' · 无法映射 '+row.unmappedUpgrades+' 项':''))+
      ' · 已明确赠品 '+row.gifts+' 行</p>':'')+
     issueList(row.issues??[],esc)+
     fieldTable(row.fields,esc)+(row.protectedFields?'<p class="hint">公司自有规格字段 '+row.protectedFields+' 项需保留</p>':'')+'</details>').join('')+'</section>';
  }).join('')+'</div>';
}

// 只导出已有导出权限店铺，其他店铺仍在 JSON 中给出明确状态。
export function savedSkuAuditReport(data){
 return {format:data.format,scope:data.scope,shops:data.shops.map(({exportAllowed,...row})=>row.status!=='checked'||exportAllowed?row:
  {shop:row.shop,status:'export_forbidden',reason:'当前账号可查看，缺少本店导出权限。'})};
}

export function savedSkuAuditMarkup(data,shopName,esc){
 const shopHtml=row=>{
  const name=esc(shopName(row.shop));
  if(row.status==='forbidden')return '<section><h3>'+name+'</h3><p>'+esc(row.reason)+'</p></section>';
  const covered=row.coverage,passed=row.results;
  return '<section><h3>'+name+'</h3><p>覆盖 '+covered.links+' 条链接 · '+covered.configurations+' 套保存配置 · '+
   covered.uniqueSpus+' 个 SPU · '+covered.uniqueSpuSkuPairs+' 个去重 SPU/SKU</p>'+
   '<p>通过 '+passed.readySpus+' 个 SPU / '+passed.readySkuPairs+' 个 SKU · 整 SPU 阻断 '+passed.blockedSpus+' 个 / '+
   passed.blockedSkuPairs+' 个 SKU · 跳过 '+passed.skippedSpus+' 个 SPU / '+covered.skippedConfigurations+' 套配置</p>'+
   '<p>重复绑定 '+covered.duplicateSkuOccurrences+' 条 · 无法定位有效 SPU 的阻断链接 '+passed.unidentifiedBlockedLinks+
   ' 条 · 索引版本 '+esc(row.revision.slice(0,12))+'</p>'+
   (row.exportAllowed?'':'<p>当前仅有查看权限；JSON 只记录该店的导出受限状态。</p>')+
   (row.reasons.length?'<details><summary>去重后的阻断原因 '+row.reasons.length+' 项</summary><ul>'+
    row.reasons.map(reason=>'<li>'+esc(reason.message)+' · '+reason.affectedSpus+' 个 SPU · '+reason.unidentifiedLinks+
     ' 条无有效 SPU 的链接</li>').join('')+'</ul></details>':'')+'</section>';
 };
 return '<div class="cq360-preview"><p>本次只核对服务端已保存的实际出货。公司商品与利润未知。</p>'+
  data.shops.map(shopHtml).join('')+
  (data.shops.some(row=>row.exportAllowed)?'<button id="saved-sku-audit-download" type="button">保存逐店 JSON</button>':'')+'</div>';
}
