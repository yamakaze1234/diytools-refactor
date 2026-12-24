// 同源子框架与顶层共享悬停目标。跨域框架不接入，也不向页面暴露宿主接口。
(() => {
  try { if(!top.document)return; }catch{return;} // srcdoc 继承父页权限，但 location.origin 可能为空。
  // 只保留临时选区引用。提示由原生顶栏展示，不向平台插入节点。
  const hint=text=>{top.__ddSelectionHint={text,until:Date.now()+2500};};
  addEventListener('pointermove',e=>top.__ddHovered=new WeakRef(e.target),true);
  addEventListener('keydown',e=>{
    if(e.key==='Escape'&&top.__ddPicked){top.__ddPicked=null;hint('已撤销框选');return;}
    if(!e.altKey||e.code!=='KeyI')return;
    e.preventDefault();e.stopImmediatePropagation();
    let el=top.__ddHovered?.deref();
    if(top.__ddPicked?.deref()?.contains(el))el=top.__ddPicked.deref().parentElement;
    while(el&&el.querySelectorAll('img').length<2)el=el.parentElement;
    top.__ddPicked=el&&!el.matches('body,html')?new WeakRef(el):null;
    hint(top.__ddPicked?'已选取图组，共 '+el.querySelectorAll('img').length+' 张，Esc 撤销':'未找到图组，请悬停详情图后按 Alt + I');
  },true);
})();
