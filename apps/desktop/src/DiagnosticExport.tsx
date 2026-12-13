import {Button} from '@/components/ui/button';
import {Textarea} from '@/components/ui/textarea';
/** 首次使用卡住时也能导出；仅导出白名单诊断，操作不等待业务调用完成。 */
import { createPortal } from 'react-dom';
import { useState, useRef, useLayoutEffect } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { diagnosticText, exportDiagnostics } from './diagnostics';
export default function DiagnosticExport() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [text, setText] = useState('');
  async function save() {
    if (busy) return;
    setBusy(true); setMessage('');
    try {
      if (!isTauri()) throw Error('需要在桌面程序中导出');
      const result = await exportDiagnostics(invoke);
      setMessage(result === 'saved' ? '诊断日志已保存。仅含本次运行的阶段、错误类别和耗时，不含账号与配置内容。' : '已取消导出。');
    } catch { setMessage('诊断文件尚未确认保存。若未弹出目录窗口，请复制下方诊断文本。'); }
    finally { setBusy(false); }
  }
  const dialog = useRef<HTMLDialogElement>(null);
  const [refreshId, setRefreshId] = useState(0);
  function refresh() {
    setText(diagnosticText());
    setMessage('');
    setRefreshId(id => id + 1);
  }
  // 等受控文本提交后再全选，避免初次聚焦时选中旧的空字符串。
  useLayoutEffect(() => {
    if (!refreshId || !dialog.current) return;
    if (!dialog.current.open) dialog.current.showModal();
    const field = dialog.current.querySelector('textarea');
    field?.focus();
    field?.select();
  }, [refreshId]);
  async function copy(){
    try { await navigator.clipboard.writeText(text);setMessage('已复制诊断日志。'); }
    catch { dialog.current?.querySelector('textarea')?.select();setMessage('请按 Ctrl+C 复制选中的文本。'); }
  }
  // 弹窗挂到宿主文档，关闭更多菜单时预览和文件选择仍然可用。
  return <><Button variant="outline" type="button" onClick={event=>{
    event.currentTarget.closest('details')?.removeAttribute('open');
    refresh();
  }}>诊断日志</Button>{createPortal(
    <dialog ref={dialog} className="cache-cleanup-dialog" aria-label="诊断日志">
      <h2>诊断日志</h2>
      <p>仅包含本次运行阶段、错误类别和耗时，不含账号与配置内容。</p>
      <Textarea aria-label="诊断文本" readOnly rows={12} value={text} onFocus={event=>event.currentTarget.select()}/>
      {message&&<p role="status">{message}</p>}
      <footer>
        <Button variant="outline" onClick={()=>dialog.current?.close()}>关闭</Button>
        <Button variant="outline" onClick={refresh}>刷新</Button>
        <Button variant="outline" onClick={()=>void copy()}>复制</Button>
        <Button disabled={busy} onClick={()=>void save()}>{busy?'正在导出…':'导出诊断日志'}</Button>
      </footer>
    </dialog>, document.body)}</>;
}
