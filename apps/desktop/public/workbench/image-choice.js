// 只消费本次确认，不写偏好、草稿或回执。
export function imageChoice(id,{local=true,replace=true}={}){
 let allowed=false;
 /* DETAIL_LAB_ONLY */allowed=replace&&globalThis.window?.detailReplaceAutoLinkBatchTasks?.();/* END_DETAIL_LAB_ONLY */
 return `<label class="field" ${local||allowed?'':'hidden'}>本次保存<select id="${id}" data-image-choice autocomplete="off">
  <option value="save" selected>仅保存</option>
  ${local?'<option value="local">保存并导出本地图片</option>':''}
  ${/* DETAIL_LAB_ONLY */allowed?'<option value="replace">保存并直接生成待执行换图任务</option>':/* END_DETAIL_LAB_ONLY */''}
 </select></label>`;
}
export function takeChoice(select){
 const value=select?.value;
 if(select)select.value='save';
 return ['local','replace'].includes(value)?value:'save';
}
export function imageReport(result){
 const rows=result?.linkedBatch?.report;
 return rows?.length?' · 换图 '+rows.map(r=>[r.spu,r.pid,r.status,r.reason].filter(Boolean).join(' · ')).join('；'):result?.localReport||'';
}
