/** 仅从当前任务回执统计。分页、筛选或旧组件缺少明细时不把局部数字当作全批。 */
export function receiptSummary(job){
 const {phase,total,items,finished}=job;
 if(!Number.isSafeInteger(total)||total<1)return null;
 const preview=['previewing','preview'].includes(phase);
 let completed=finished,detail='';
 if(!preview&&Array.isArray(items)&&items.length===total){
  const counts={已更新:0,已一致:0,跳过:0,冲突:0,失败:0,待核:0,其他已核验:0,待处理:0};
  for(const row of items){
   const key=row?.state==='verified'?(row.action==='already'?'已一致':row.action==='update'?'已更新':'其他已核验'):
    ({skipped:'跳过',conflict:'冲突',failed:'失败',needs_review:'待核'})[row?.state]||'待处理';
   counts[key]++;
  }
  completed=total-counts.待处理;
  detail=Object.entries(counts).filter(([k,v])=>v||k!=='其他已核验').map(([k,v])=>k+' '+v).join(' · ');
 }
 if(!Number.isSafeInteger(completed)||completed<0||completed>total)return null;
 const label=phase==='stopping'?'正在停止':preview?'ERP 预览':phase==='recovering'?'ERP 核验':job.direct&&job.updateOnly?'更新原套餐':'ERP 匹配';
 return {phase,completed,total,label,detail,unit:preview?'已读取':detail?'已处理':'组件进度'};
}

function duration(ms){
 const s=Math.floor(ms/1000);
 return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
}

// 顶栏沿用保存状态的位置。独立按钮在编辑锁建立后插入，只允许查看，不提供操作入口。
let activeView;
export function showTask(label){
 activeView?.close();
 const status=document.querySelector('#save-status');
 if(!status)return;
 const button=document.createElement('button'),panel=document.createElement('div');
 button.type='button';button.id='task-status-button';
 panel.id='task-status-panel';panel.popover='auto';button.popoverTargetElement=panel;
 status.after(button,panel);
 const start=performance.now();
 let last=start,summary=null,signature='',closed=false;
 function render(){
  const now=performance.now(),elapsed=duration(now-start),waiting=now-last>=60000;
  const count=summary?.total?summary.completed+'/'+summary.total:'';
  const title=summary?.label||label;
  const line=[title,count,elapsed,waiting?'等待回执':''].filter(Boolean).join(' ');
  button.textContent=line+' ⌄';
  button.dataset.waiting=String(waiting);
  const detail=summary?.detail?.replace(' · 失败','\n失败');
  const text=[title+' · 耗时 '+elapsed,summary?.total?summary.unit+' '+count+' 套':'等待任务回执',detail,
   waiting?'已有 '+duration(now-last)+' 无新进度，仍在等待回执':''].filter(Boolean).join('\n');
  panel.textContent=text;button.title=text;
 }
 render();
 const timer=setInterval(render,1000);
 return activeView={
  update(next){
   const key=JSON.stringify(next);
   if(!next||closed||key===signature)return;
   signature=key;last=performance.now();summary=next;render();
  },
  close(){if(activeView===this)activeView=null;closed=true;clearInterval(timer);button.remove();panel.remove();}
 };
}

export function agentProgress(job,api){
 // 只认 Agent 的 ERP 计划或预览动作，人工入口与普通 NAS 请求沿用各自提示。
 const action=job.params?.request?.action?.type,erp=job.params?.plan?.erp;
 const preview=job.method==='changes.preview'&&['updateBoundErp','rematchActual'].includes(action);
 if(!preview&&!(job.method==='changes.apply'&&erp))return;
 const label=preview?(action==='updateBoundErp'?'预览原套餐':'ERP 预览'):(erp.direct?'更新原套餐':'ERP 重匹配');
 const view=api.showTask?.(label);
 let previous='',closed=false;
 return {
  stage(label){if(!closed)view?.update({label});},
  // 只在 waitJob 已核对编号后接收回执。进度通道异常不干扰业务，不重试写入。
  receipt(task){
   if(closed)return;
   const summary=receiptSummary(task);
   if(!summary||JSON.stringify(summary)===previous)return;
   previous=JSON.stringify(summary);view?.update(summary);
   const {phase,completed,total,label,detail}=summary;
   if(job.id)void Promise.resolve().then(()=>api.native('progress',{id:job.id,phase,completed,total,name:[label,detail].filter(Boolean).join(' · ')})).catch(()=>{});
  },
  close(){closed=true;view?.close();}
 };
}
