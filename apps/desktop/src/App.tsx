import ConnectionSettings, {type ConnectionConfig} from './ConnectionSettings';
import { createPortal } from 'react-dom';
import WorkbenchThemeToggle from './WorkbenchThemeToggle';
import {Button} from '@/components/ui/button';
import './reui.css';
import DiagnosticExport from './DiagnosticExport';
import CacheCleanupDialog from './CacheCleanupDialog';
import AgentPermissionsMenu from './AgentPermissionsDialog';
/** 桌面 React 宿主：组织启动登录、工作台导航和更新流程，统一阻止未完成保存时的切换。 */
import { useCallback, useEffectEvent, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import LegacyWorkbench from "./LegacyWorkbench";
import UpdateDialog from "./UpdateDialog";
import type { UpdateCheck } from './updater-controller';
import StartupLogin from './StartupLogin';
import { DingTalkGate, DingTalkPermissions, useDingTalkTest } from './DingTalkTest';
import CompanyEmployeeGate from './CompanyEmployeeGate';
import Ff07CompanyTrial from './Ff07CompanyTrial';
import StartupUpdateNotice from './StartupUpdateNotice';
import { createStartupLoginController, initialStartupLoginState, trustedWorkbenchSignOut } from './startup-login-controller';
import type { CloudApiResponse } from './startup-login-controller';
import "./App.css";

const savedSkuAuditRun=import.meta.env.VITE_SAVED_SKU_AUDIT==='1';
const roleScope=(shops:Record<string,unknown>)=>JSON.stringify(Object.entries(shops).sort(([a],[b])=>a.localeCompare(b)));

/** 根据登录阶段挂载页面，将脏状态与更新冻结状态集中管理。 */
export default function App() {
  const desktop = isTauri();
  const [login, setLogin] = useState(() => initialStartupLoginState(desktop));
  const loginController = useRef<ReturnType<typeof createStartupLoginController> | null>(null);
  const [headerTarget, setHeaderTarget] = useState<HTMLElement|null>(null);
  const [, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const [updateOpen, setUpdateOpen] = useState(false);
  const [cacheOpen,setCacheOpen]=useState(false);
  const [startupRelease, setStartupRelease] = useState<UpdateCheck|null>(null);
  const [startupOffer, setStartupOffer] = useState<UpdateCheck|null>(null);
  const startupCheck = useRef<Promise<UpdateCheck>|null>(null);
  const handledVersions = useRef(new Set<string>());
  const updateReserved = useRef(false);
  const generation = useRef(0);
  const runtimeCheck = useRef<Promise<{status:string;hasLocal:boolean}>|null>(null);
  const [runtimeOffer,setRuntimeOffer]=useState(false);
  const [runtimeBusy,setRuntimeBusy]=useState(false);
  const [runtimeMessage,setRuntimeMessage]=useState('');


  const [updateFrozen, setUpdateFrozen] = useState(false);
  const [nasMain,setNasMain]=useState(false);
  const [acceptance,setAcceptance]=useState(false);
  const [dingtalkTest,setDingtalkTest]=useState(false);
  const [companyLive,setCompanyLive]=useState(false);
  const [companyNas,setCompanyNas]=useState(false);
  const [companyActor,setCompanyActor]=useState<string|null>(null);
  const [ff07Trial,setFf07Trial]=useState(false);
  const companyShopRoles=useRef('');
  const authorizeCompany=useCallback((uid:string,shops:Record<string,unknown>)=>{
    companyShopRoles.current=roleScope(shops);
    setCompanyActor(uid);
  },[]);
  const [companyLocalEdits,setCompanyLocalEdits]=useState(false);
  const dingtalk=useDingTalkTest(dingtalkTest,companyLive);
  const verifiedCompany=useCallback(()=>void dingtalk.run('verify'),[dingtalk.run]);
  useEffect(()=>{
    if(dingtalkTest)window.dispatchEvent(new CustomEvent('workbench-set-preference-owner',{detail:dingtalk.access?.uid??'demo-guest'}));
  },[dingtalkTest,dingtalk.access?.uid]);
  const [connectionOpen,setConnectionOpen]=useState(false);
  const [connectionRequired,setConnectionRequired]=useState(false);
  const header = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!companyNas||!companyActor)return;
    let disposed=false,busy=false;
    const check=async()=>{
      if(disposed||busy)return;
      busy=true;
      try{
        const result=await invoke<{uid?:string;shops?:Record<string,unknown>}>('company_employee_auth',{action:'verify'});
        if(result.uid===companyActor&&result.shops&&roleScope(result.shops)===companyShopRoles.current)return;
      }catch{/* 核验失败时收起工作界面并从原生登录页重试。 */}
      finally{busy=false;}
      if(disposed)return;
      const frame=content.current?.querySelector<HTMLIFrameElement>('iframe');
      if(frame){frame.inert=true;frame.style.visibility='hidden';}
      void emitTo('price-profit','price-profit:permission-lost').catch(()=>{});
      try{await Promise.race([frame?.contentWindow?.workbenchFlushPermissionDrafts?.(),
        new Promise(resolve=>window.setTimeout(resolve,800))]);}catch{/* 保留已保存的本地草稿。 */}
      if(!disposed)setCompanyActor(null);
    };
    const timer=window.setInterval(()=>void check(),30000);
    return ()=>{disposed=true;window.clearInterval(timer);};
  },[companyNas,companyActor]);
  useEffect(() => {
    let disposed=false,controller:ReturnType<typeof createStartupLoginController>|null=null;
    void (async()=>{
      try{
        const native=desktop?await invoke<CloudApiResponse>('nas_native_request',{method:'GET',route:'/settings',body:null,expectedActor:null}):null;
        if(disposed)return;
        if(native&&native.status!==200)throw Error('无法核对工作台启动模式。');
        const info=native?JSON.parse(native.body):{};
        if(info.ff07_trial===true){setFf07Trial(true);return;}
        const useNas=info.main_editor===true;
        setNasMain(useNas);
        setAcceptance(info.acceptance===true);
        if(info.dingtalk_test===true){setCompanyLive(info.company_inventory===true);setCompanyLocalEdits(info.company_local_edits===true);setDingtalkTest(true);return;}
        if(useNas&&!info.configured){setConnectionRequired(true);setConnectionOpen(true);return;}
        if(info.company_nas===true){setCompanyNas(true);return;}
        controller=createStartupLoginController({desktop,nasMain:useNas,
          invoke:(command,args)=>invoke<CloudApiResponse>(useNas?'nas_identity_request':command,args),onState:setLogin});
        loginController.current=controller;
        void controller.initialize();
      }catch(error){
        if(!disposed)setLogin({...initialStartupLoginState(false),error:error instanceof Error?error.message:'无法核对工作台启动模式。'});
      }
    })();
    const signedOut = (event: MessageEvent) => {
      const frame = document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame')?.contentWindow;
      if (!trustedWorkbenchSignOut(event, frame, location.origin) || window.workbenchClosePending || window.workbenchUpdatePending) return;
      // The sender has already completed stop/save/logout. Only its own same-origin
      // frame can release this editing surface; incidental session refresh cannot.
      controller?.signedOut(event.data?.nasLogoutUnconfirmed===true); setDirty(false); setNotice(''); setStartupRelease(null); setStartupOffer(null); setUpdateOpen(false); setUpdateFrozen(false);
      dingtalk.signOut();setCompanyActor(null);
    };
    window.addEventListener('message', signedOut);
    return () => { disposed=true; controller?.dispose(); window.removeEventListener('message', signedOut); if (loginController.current === controller) loginController.current = null; };
  }, [desktop,dingtalk.signOut]);
  // 手动和定时检查共用原生请求。每次检查都会清空原生待安装包，
  // 因此下载开始后即使关闭确认窗口，也要暂停后台检查。
  function checkUpdate() {
    return startupCheck.current ??= invoke<UpdateCheck>('updater_check')
      .finally(() => { startupCheck.current = null; });
  }
  async function manualCheck() {
    ++generation.current;
    const release = await checkUpdate();
    if (release.available && release.version) handledVersions.current.add(release.version);
    return release;
  }
  const pollUpdate = useEffectEvent(async () => {
    if (updateOpen || runtimeBusy || updateFrozen || updateReserved.current ||
        startupCheck.current || window.workbenchClosePending || window.workbenchUpdatePending) return;
    const ticket = ++generation.current;
    const request = checkUpdate();
    // 私有组件仅在首次检查后查询一次，避免与主更新争用原生锁。
    if (!runtimeCheck.current) {
      runtimeCheck.current = request.catch(() => null).then(() => invoke('erp_runtime_check'));
      void runtimeCheck.current.then(result => {
        if (result?.hasLocal && result.status === 'outdated') setRuntimeOffer(true);
      }, () => {});
    }
    const release = await request.catch(() => null);
    // 手动接管或退出登录后，迟到的回执不能重新弹出提醒。
    if (ticket !== generation.current) return;
    setStartupRelease(release?.available && release.version && !handledVersions.current.has(release.version)
      ? release : null);
  });
  useEffect(() => {
    // 独立 SKU 核对进程只走正常登录与已保存业务读取，不启动更新检查。
    // 公司扫码成功后由员工身份驱动更新检查，试点不连接正式更新通道。
    const ready = companyNas ? Boolean(companyActor) : login.phase === 'ready';
    if (!desktop || acceptance || savedSkuAuditRun || !ready) return;
    const first = window.setTimeout(() => void pollUpdate(), 0);
    const timer = window.setInterval(() => void pollUpdate(), 30 * 60_000);
    return () => {
      ++generation.current;
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [desktop, acceptance, savedSkuAuditRun, login.phase, companyNas, companyActor]);
  function freezeForUpdate(frozen: boolean) {
    const frame = document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame');
    if (frozen) {
      (frame?.contentDocument?.activeElement as HTMLElement | null)?.blur?.();
      (document.activeElement as HTMLElement | null)?.blur?.();
    }
    if (frame) frame.inert = frozen || Boolean(window.workbenchClosePending);
    if (header.current) header.current.inert = frozen;
    if (content.current) content.current.inert = frozen;
    setUpdateFrozen(frozen);
  }
  // 保存连接复用退出前检查，冻结两个编辑面；新地址只在重启后生效。
  async function saveConnection(config:ConnectionConfig){
    if(window.workbenchClosePending||window.workbenchUpdatePending)throw Error('请等待当前操作结束。');
    window.workbenchUpdatePending=true;
    try{
      freezeForUpdate(true);
      const frame=document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame')?.contentWindow as (Window & {workbenchBeforeQuit?:()=>Promise<void>;workbenchHasPendingChanges?:()=>boolean})|null;
      if(frame){
        if(!frame.workbenchBeforeQuit||!frame.workbenchHasPendingChanges)throw Error('工作台尚未就绪，请稍后重试。');
        await frame.workbenchBeforeQuit();
        if(frame.workbenchHasPendingChanges())throw Error('请先处理未完成的操作，再修改连接。');
      }
      await invoke('nas_connection_save',{config});
      await invoke('nas_connection_restart');
    }catch(error){window.workbenchUpdatePending=false;freezeForUpdate(false);throw error;}
  }
  // 关闭启动提醒只影响本次会话，仍可从更多菜单手动检查。
  function dismissStartupNotice() {
    if (startupRelease?.version) handledVersions.current.add(startupRelease.version);
    setStartupRelease(null);
  }
  async function installRuntime(){
    setRuntimeBusy(true);setRuntimeMessage('正在下载并校验 ERP 组件…');
    try{
      const result=await invoke<{status:string;message:string}>('erp_runtime_install');
      if(result.status!=='ready')throw Error(result.message||'组件尚未就绪');
      const frame=document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame');
      frame?.contentWindow?.dispatchEvent(new Event('erp-runtime-installed'));
      setRuntimeOffer(false);setNotice('ERP 匹配组件已更新。');
    }catch(error){setRuntimeMessage(String(error));}
    finally{setRuntimeBusy(false);}
  }
  const connectionDialog=connectionOpen?<ConnectionSettings firstUse={connectionRequired} onClose={()=>setConnectionOpen(false)} onSave={saveConnection}/>:null;
  if(connectionRequired)return connectionDialog;
  if(ff07Trial)return companyActor?<Ff07CompanyTrial onSignedOut={()=>setCompanyActor(null)}/>:<CompanyEmployeeGate identityOnly onAuthorized={authorizeCompany}/>;
  if(companyNas&&!companyActor)return <CompanyEmployeeGate onAuthorized={authorizeCompany}/>;
  if (dingtalkTest&&dingtalk.phase!=='ready')return companyLive?<CompanyEmployeeGate onAuthorized={verifiedCompany}/>:<DingTalkGate model={dingtalk}/>;
  if (!dingtalkTest&&!companyNas&&login.phase !== 'ready') return <>{connectionDialog}<StartupLogin desktop={desktop} state={login} nasMain={nasMain}
    onLogin={(username, password, remember) => loginController.current?.login(username, password, remember) ?? Promise.resolve()}
    onRetry={() => loginController.current?.retry() ?? Promise.resolve()}
    onChooseData={source => loginController.current?.chooseData(source) ?? Promise.resolve()}
    onLogout={() => loginController.current?.logout() ?? Promise.resolve()} onConnectionSettings={nasMain&&!acceptance?()=>setConnectionOpen(true):undefined} /></>;
  const hostHeader = <header ref={header} inert={updateFrozen} className="app-header">
    {dingtalkTest&&<><small className="dingtalk-mode-label">{companyLocalEdits?'本机隔离副本 · 公司库存只读':companyLive?'公司库存只读 · 配置样本':'本机模拟'}</small><DingTalkPermissions key={dingtalk.access?.uid} model={dingtalk}/></>}
    <WorkbenchThemeToggle/>
    <details className="app-more"><summary>更多</summary><div className="app-more-menu">
      {nasMain&&!acceptance&&<Button type="button" variant="outline" onClick={event=>{setConnectionOpen(true);event.currentTarget.closest('details')?.removeAttribute('open');}}>连接设置</Button>}
      {nasMain&&<Button type="button" variant="outline" onClick={event => {
        const frame=document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame');
        frame?.contentWindow?.postMessage({type:'workbench-nas-autosave-settings'},location.origin);
        event.currentTarget.closest('details')?.removeAttribute('open');
      }}>自动保存设置</Button>}
      {nasMain&&desktop&&<AgentPermissionsMenu/>}
      {/* 新版通道由原生签名契约隔离；诊断仅导出本次运行日志。 */}
      {!acceptance&&<Button type="button" variant="outline"
        onClick={event => { dismissStartupNotice();setUpdateOpen(true);event.currentTarget.closest('details')?.removeAttribute('open'); }}>检查更新</Button>}
      <DiagnosticExport />
      <Button type="button" variant="outline" onClick={event=>{setCacheOpen(true);event.currentTarget.closest('details')?.removeAttribute('open');}}>清理缓存</Button>
    </div></details>
  </header>;
  return <main className="app-shell app-shell-workbench">
    {headerTarget ? createPortal(hostHeader, headerTarget) : hostHeader}
    {Boolean(login.migrationMissingImages) && <p className="notice" role="status">旧资料中有 {login.migrationMissingImages} 张原图未找到，配置已保留。云端同步将尝试补齐，仍缺失时请重新选择原图。</p>}
    {runtimeOffer&&!startupRelease&&!updateOpen&&!cacheOpen&&!connectionOpen&&<aside className="notice" aria-live="polite">
      <span>{runtimeMessage||'本机 ERP 匹配组件有新版。'}</span>
      <Button type="button" disabled={runtimeBusy} onClick={()=>void installRuntime()}>一键更新组件</Button>
      <Button type="button" variant="outline" disabled={runtimeBusy} onClick={()=>setRuntimeOffer(false)}>稍后</Button>
    </aside>}
    {notice && <p className="notice" role="alert">{notice}<Button type="button" variant="outline" className="text-button" onClick={() => setNotice("")}>知道了</Button></p>}
    <div ref={content} inert={updateFrozen} className="app-content"><LegacyWorkbench key={companyActor??(dingtalkTest?JSON.stringify(dingtalk.access):'standard')} testActor={dingtalk.access?.uid} nasMain={nasMain} onDirty={setDirty} onHeaderTarget={setHeaderTarget} /></div>
    {connectionDialog}
    {cacheOpen&&<CacheCleanupDialog onClose={()=>setCacheOpen(false)} onFreeze={freezeForUpdate}/>}
    {startupRelease && !updateOpen && !connectionOpen && !cacheOpen && !updateFrozen && (
      <StartupUpdateNotice release={startupRelease} onDismiss={dismissStartupNotice} onUpdate={() => {
        // 复查时等待最新结果，避免显示旧版本却下载新版本。
        setStartupOffer(startupCheck.current ? null : startupRelease);
        dismissStartupNotice();
        setUpdateOpen(true);
      }} />
    )}
    <UpdateDialog open={updateOpen} startupOffer={startupOffer} onClose={() => {setStartupOffer(null);setUpdateOpen(false);}} dirty={false} onFreeze={freezeForUpdate}
      check={manualCheck} onReserved={reserved => { updateReserved.current = reserved; }} />
  </main>;
}
