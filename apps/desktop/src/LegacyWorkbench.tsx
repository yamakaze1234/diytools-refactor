/** 完整工作台 iframe 宿主：先安装本机桥接，再接收页面状态，并接入原生关闭保护。 */
import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { installWorkbenchBridge, type PriceWindowUpdate } from './legacy/local-bridge';
import { createWorkbenchCloseController } from './legacy/close-controller';
import './LegacyWorkbench.css';
import { createWorkbenchReactRenderer } from './legacy/react-workbench';
const reactRenderers = new Set<ReturnType<typeof createWorkbenchReactRenderer>>();

declare global {
 interface Window {
  installWorkbenchBridge?: typeof installWorkbenchBridge;
  createWorkbenchReactRenderer?: typeof createWorkbenchReactRenderer;
  workbenchBeforeQuit?: () => Promise<void>;
  workbenchFlushPermissionDrafts?: () => Promise<void>;
  workbenchClosePending?: boolean;
  workbenchUpdatePending?: boolean;
 }
}
// Set up before the iframe is rendered, so its bootstrap cannot race the adapter.
window.installWorkbenchBridge = installWorkbenchBridge;
// 必须早于 iframe 模块执行，避免首次渲染退回旧节点后再接管。
window.createWorkbenchReactRenderer = () => {
 const renderer=createWorkbenchReactRenderer();reactRenderers.add(renderer);
 const dispose=renderer.dispose;renderer.dispose=()=>{dispose();reactRenderers.delete(renderer);};
 return renderer;
};

/** 管理 iframe 生命周期，卸载时释放消息及关闭监听。 */
type PriceEditor = Window & {
 workbenchReady?: boolean;
 workbenchLocatePrice?: (target: unknown) => void;
 workbenchSwitchPriceShop?: (shop: string) => Promise<void>;
 workbenchReceivePriceUpdate?: (update: PriceWindowUpdate) => void;
 workbenchPriceCloseCheck?: () => Promise<void>;
};
export default function LegacyWorkbench({onDirty,onHeaderTarget,nasMain=false,priceShop,testActor}: {onDirty: (dirty: boolean) => void;onHeaderTarget?: (target:HTMLElement|null)=>void;nasMain?:boolean;priceShop?:string;testActor?:string}) {
 const frame = useRef<HTMLIFrameElement>(null);
 const independent=priceShop!==undefined;
 useEffect(()=>()=>onHeaderTarget?.(null),[onHeaderTarget]);
 useEffect(()=>()=>{for(const renderer of reactRenderers)renderer.dispose();},[]);
 const [error, setError] = useState('');
 const [closeError, setCloseError] = useState('');
 const [closing, setClosing] = useState(false);
 const onDirtyRef = useRef(onDirty);
 onDirtyRef.current = onDirty;
 useEffect(() => {
  const receive = (event: MessageEvent) => {
   if (event.source !== frame.current?.contentWindow || event.origin !== location.origin) return;
   if (event.data?.type === 'workbench-dirty') onDirty(Boolean(event.data.dirty || window.workbenchClosePending));
   if (event.data?.type === 'workbench-error') setError(String(event.data.message));
   // 手动重载时先清除上一轮错误，只有最终失败才显示红条。
   if (event.data?.type === 'workbench-ready' || event.data?.type === 'workbench-loading') setError('');
  };
  window.addEventListener('message', receive);
  return () => { window.removeEventListener('message', receive); onDirty(false); };
 }, [onDirty]);
 useEffect(() => {
  if (!nasMain || !isTauri()) return;
  // 切店期间 iframe 会重建。只交付最后一次点击，编辑器收到后仍会核对成员和店铺。
  let pending: unknown, pendingShop: string | undefined, disposed = false;
  let closeNonce: string | undefined;
  const updates: PriceWindowUpdate[] = [];
  const label=independent?'price-profit':'main';
  const editorWindow=()=>frame.current?.contentWindow as PriceEditor | null;
  const deliver = () => {
   const editor=editorWindow();
   if (disposed || !editor?.workbenchReady) return;
   for(const update of updates.splice(0))editor.workbenchReceivePriceUpdate?.(update);
   if(pendingShop){const shop=pendingShop;pendingShop=undefined;void editor.workbenchSwitchPriceShop?.(shop);}
   if(pending){const target=pending;pending=undefined;editor.workbenchLocatePrice?.(target);}
  };
  const ready = (event: MessageEvent) => {
   if (event.source === frame.current?.contentWindow && event.origin === location.origin && event.data?.type === 'workbench-ready') deliver();
  };
  window.addEventListener('message', ready);
  const subscriptions=[listen<PriceWindowUpdate>('workbench:data-updated',event=>{
   updates.push(event.payload);deliver();
  },{target:label})];
  function thaw(nonce:string){
   if(closeNonce!==nonce)return;
   closeNonce=undefined;window.workbenchUpdatePending=false;
   if(frame.current)frame.current.inert=Boolean(window.workbenchClosePending);
  }
  if(independent){
   subscriptions.push(listen<string>('price-profit:shop',event=>{pendingShop=event.payload;deliver();},{target:label}));
   subscriptions.push(listen<string>('price-profit:before-close',async event=>{
    const nonce=event.payload,editor=editorWindow();
    let blocked:string|null=null;
    if(window.workbenchClosePending||window.workbenchUpdatePending||!editor?.workbenchReady||!editor.workbenchPriceCloseCheck){
     blocked='独立价格窗还在处理操作，请稍后重试。';
    }else{
     closeNonce=nonce;window.workbenchUpdatePending=true;
     if(frame.current)frame.current.inert=true;
     try{await editor.workbenchPriceCloseCheck();}
     catch(reason){blocked=reason instanceof Error?reason.message:String(reason);}
    }
    try{if(!await invoke<boolean>('price_window_close_reply',{nonce,blocked}))thaw(nonce);}
    catch{thaw(nonce);}
    if(blocked){thaw(nonce);setCloseError(blocked);}
   },{target:label}));
   subscriptions.push(listen<string>('price-profit:close-cancelled',event=>thaw(event.payload),{target:label}));
   subscriptions.push(listen('price-profit:permission-lost',async()=>{
    if(frame.current)frame.current.inert=true;
    try{await editorWindow()?.workbenchFlushPermissionDrafts?.();}
    finally{await getCurrentWindow().destroy().catch(()=>{});}
   },{target:label}));
   void subscriptions[1].then(()=>invoke<string|null>('price_window_shop')).then(shop=>{
    if(!disposed&&shop&&!pendingShop){pendingShop=shop;deliver();}
   }).catch(()=>{});
  }else subscriptions.push(listen('workbench:locate',event=>{pending=event.payload;deliver();},{target:label}));
  for(const subscription of subscriptions)void subscription.catch(error=>{if(!disposed)setError(String(error));});
  return () => {
   disposed = true; pending = undefined; window.removeEventListener('message', ready);
   for(const subscription of subscriptions)void subscription.then(unlisten=>unlisten(),()=>{});
   if(closeNonce)thaw(closeNonce);
  };
 }, [nasMain,independent]);
 useEffect(() => {
  if (!isTauri()) return;
  let disposed = false;
  let unlisten: (() => void) | undefined;
  const nativeWindow = getCurrentWindow();
  // Keep the initial native editing surface inactive until the close listener is installed.
  if (frame.current) frame.current.inert = true;
  const controller = createWorkbenchCloseController({
   getWorkbench: () => frame.current?.contentWindow ?? null,
   beforeClose: async workbench => {
    if(independent){
     const editor=workbench as PriceEditor | null;
     if(!editor?.workbenchReady||!editor.workbenchPriceCloseCheck)throw Error('独立价格窗尚未完成载入。');
     await editor.workbenchPriceCloseCheck();
    }else{
     await workbench?.workbenchBeforeQuit?.();
     if(nasMain)await invoke('close_price_profit_window');
    }
   },
   // 独立测试版保存成功后直接关闭窗口，避免隔离桌面重复投递关闭事件失败。
   closeWindow: () => testActor ? invoke<void>('close_dingtalk_test_workbench') : nativeWindow.close(),
   onPending: pending => {
    if (disposed) return;
    window.workbenchClosePending = pending;
    if (frame.current) frame.current.inert = pending || Boolean(window.workbenchUpdatePending);
    setClosing(pending);
    if (pending) { setCloseError(''); onDirtyRef.current(true); }
    else {
     const live = frame.current?.contentWindow as (Window & {workbenchHasPendingChanges?: () => boolean}) | null;
     onDirtyRef.current(Boolean(live?.workbenchHasPendingChanges?.()));
    }
   },
   onError: message => { if (!disposed) setCloseError(message); },
  });
  nativeWindow.onCloseRequested(event => {
   if (window.workbenchUpdatePending) { event.preventDefault(); return; }
   return controller.handle(event);
  }).then(remove => {
   if (disposed) remove();
   else { unlisten = remove; if (frame.current && !controller.pending && !window.workbenchUpdatePending) frame.current.inert = false; }
  }).catch(reason => {
   if (!disposed) setCloseError('关闭保护未能安装：' + String(reason));
  });
  return () => {
   disposed = true;
   controller.dispose();
   unlisten?.();
   window.workbenchClosePending = false;
   if (frame.current) frame.current.inert = false;
  };
 }, [independent,nasMain,testActor]);
 const [initialShop]=useState(()=>testActor?localStorage.getItem('diy-dingtalk-shop:'+testActor):null);
 const source=independent?'/workbench/index.html?workspace=nas&window=price-profit&nas_shop='+encodeURIComponent(priceShop):
  nasMain?'/workbench/index.html?workspace=nas'+(initialShop?'&nas_shop='+encodeURIComponent(initialShop):''):'/workbench/index.html';
 return <section className="legacy-workbench-host" aria-label="完整配置工作台">
  {error && <p className="legacy-workbench-error" role="alert">工作台载入失败：{error}</p>}
  {closeError && <p className="legacy-workbench-error" role="alert">退出未完成：{closeError} 当前窗口与输入已保留，请处理后重新关闭。</p>}
  {closing && <p className="legacy-workbench-error" role="status">正在保存当前修改，请稍候…</p>}
  <iframe ref={frame} className="legacy-workbench-frame" src={source} onLoad={()=>onHeaderTarget?.(frame.current?.contentDocument?.getElementById("desktop-host-actions")??null)} title="DIY 配置工作台" />
 </section>;
}
