// 三类后台任务共用同一结构。换图位于 Shadow DOM，沿用它原有的样式前缀。
export function createTaskCard(host, {prefix='task-card', toggle=false, dismissLabel=''}={}) {
 const node=(tag,part)=>{
  const element=document.createElement(tag);
  element.className=prefix+'-'+part;
  if(tag==='button')element.type='button';
  return element;
 };
 const badge=node('span','pill'),body=node('span','body'),title=node('strong','title');
 const sub=node('small','sub'),track=node('span','track'),fill=node('span','fill');
 const actions=node('span','actions'),open=node(toggle?'span':'button','open');
 const close=node('button','dismiss');
 close.textContent='×';
 close.setAttribute('aria-label',dismissLabel);
 track.append(fill);
 body.append(title,sub,track);
 actions.append(open);
 host.replaceChildren(badge,body,actions);
 const text=(el,value)=>{if(el.textContent!==value)el.textContent=value;};
 // 保留焦点、按钮按压和动画时间轴。仅在对应字段改变时触碰 DOM。
 let last={};
 function update({kind,pill,title:label,sub:detail='',tooltip=detail,pct,actionLabel='查看任务',dismissible=false}) {
  if(last.kind!==kind){
   if(last.kind)host.classList.remove('is-'+last.kind);
   host.classList.add('is-'+kind);
   host.dataset.state=kind;
   track.hidden=kind!=='running';
  }
  text(badge,pill);
  text(open,actionLabel);
  if(last.label!==label){text(title,label);title.title=label;}
  if(last.detail!==detail){text(sub,detail);sub.hidden=!detail;}
  if(last.tooltip!==tooltip)sub.title=tooltip;
  if(last.pct!==pct||last.kind!==kind){
   const known=Number.isFinite(pct);
   fill.classList.toggle('is-indeterminate',!known);
   if(fill.style)fill.style.width=known?Math.max(0,Math.min(100,pct))+'%':'';
  }
  if(dismissible&&!last.dismissible)actions.append(close);
  if(!dismissible&&last.dismissible)close.remove();
  last={kind,label,detail,tooltip,pct,dismissible};
 }
 return {update,open,close};
}
