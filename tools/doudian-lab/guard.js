// 登录和查看仍由本人操作。拦截常见写入按钮和文件选择，不能替代平台只读权限。
(() => {
  const stop=e=>{e.preventDefault();e.stopImmediatePropagation()};
  for(const type of ['drop','dragover']) addEventListener(type,stop,true);
  // 仅登录页允许表单提交；粘贴文件与拖放一样拦截。
  addEventListener('submit',e=>{
    if(!/(^|\/)(login|passport|signin)(\/|$)/i.test(location.pathname)&&
      !/^(login|passport)\./i.test(location.hostname))stop(e);
  },true);
  addEventListener('paste',e=>{if(e.clipboardData?.files.length||Array.from(e.clipboardData?.items||[]).some(x=>x.kind==='file'))stop(e)},true);
  addEventListener('click',e=>{
    const target=e.target.closest?.('button,a,input,[role=button],label');
    if(!target)return;
    if(target.matches('input[type=file]') ||
      /上传|保存|发布|上架|下架|删除|提交审核|提交修改/.test((target.innerText||target.value||'').trim()))
      stop(e);
  },true);
})();
