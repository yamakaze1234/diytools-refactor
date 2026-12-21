import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import WorkbenchThemeToggle from './WorkbenchThemeToggle';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Button } from '@/components/ui/button';
import './StartupLogin.css';

const shopNames: Record<string,string> = { intel:'英特尔官方旗舰店', gigabyte:'技嘉旗舰店', jonsbo:'乔思伯旗舰店' };
const rightNames: Record<string,string> = { read:'查看', inventory:'库存', edit:'编辑', cost:'成本与利润', export:'导出', sync:'同步', shared:'共用资料' };
type Access = { uid:string; name:string; displayName:string; orgId:string; employeeId:string; administrator:boolean; groups:string[]; assignedShops:string[]; shops:Record<string,string[]>;
  unmappedStores?:string[]; companyWritableShops?:string[]; allProjectGroups?:boolean; projectGroups:{id:number;name:string;enabled:boolean}[] };
type Employee = {id:string;name:string;groups?:string[];shops?:Record<string,string[]>;enabled?:boolean};
type Scan = { qr?:{size:number;path:string}; employees?:Employee[]; expiresAt?:number; name?:string };
type Result = Partial<Access> & Scan & { status?:string; error?:string; validUntil?:string; employees?: Employee[] };
const text: Record<string,string> = {
  checking:'正在核验登录状态', official:'公司员工登录', detecting:'正在演练识别电脑钉钉', 'desktop-confirm':'确认电脑钉钉授权', waiting:'钉钉扫码登录', scanned:'等待手机确认',
  idle:'正在准备员工入口', expired:'登录会话已过期', 'authorization-timeout':'二维码已过期',
  cancelled:'已取消本次登录', failed:'模拟授权失败', disabled:'员工已停用', used:'二维码已使用',
  blocked:'暂未分配工作台店铺权限', fault:'权限核验失败，业务已遮蔽',
  'company-cancelled':'已取消本次钉钉登录',
  'company-error':'公司授权未完成','company-timeout':'登录二维码已过期',
};

// 原生持有授权尝试和凭据。页面只收到状态及当前本人授权。
export function useDingTalkTest(enabled:boolean,company=false) {
  const [phase,setPhase]=useState('checking'),[access,setAccess]=useState<Access|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [scan,setScan]=useState<Scan>({});
  const [validUntil,setValidUntil]=useState('');
  const [sessionExpired,setSessionExpired]=useState(false);
  const [fallbackReason,setFallbackReason]=useState('');
  const [companyAttempt,setCompanyAttempt]=useState(0);
  const sequence=useRef(0), explicit=useRef(false),previousAccess=useRef('');
  const hideAndFlush=useCallback(async()=>{
    const frame=document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame');
    if(!frame)return;
    frame.inert=true;
    frame.style.visibility='hidden';
    try{
      await Promise.race([frame.contentWindow?.workbenchFlushPermissionDrafts?.(),new Promise(resolve=>window.setTimeout(resolve,800))]);
    }catch{/* 权限不足时遮蔽优先，已有本机草稿仍归原身份。 */}
  },[]);
  const call=useCallback(async(action:string,payload:Record<string,unknown>={})=>{
    const reply=await invoke<{status:number;body:string}>('nas_identity_request',{action:'dingtalk.'+action,payloadJson:JSON.stringify(payload)});
    const value=JSON.parse(reply.body) as Result;
    if(reply.status!==200)throw new Error(value.error||'无法核验权限');
    return value;
  },[]);
  const update=useCallback(async(value:Result,ticket:number)=>{
    if(value.uid&&value.name&&value.orgId&&value.employeeId&&value.shops&&Array.isArray(value.groups)){
      // 权限结果没有变化时保留原编辑器。每次请求的追踪 ID 不参与编辑器身份。
      // 顶栏姓名随本次核验结果更新，兼容未单独返回显示名的旧模拟服务。
      const latest:Access={uid:value.uid,name:value.name,displayName:value.displayName?.trim()||value.name,orgId:value.orgId,employeeId:value.employeeId,
        administrator:value.administrator===true,groups:value.groups,projectGroups:value.projectGroups??[],assignedShops:value.assignedShops??[],shops:value.shops,
        unmappedStores:value.unmappedStores,companyWritableShops:value.companyWritableShops,allProjectGroups:value.allProjectGroups};
      const next=JSON.stringify(latest);
      if(previousAccess.current&&previousAccess.current!==next)await hideAndFlush();
      if(ticket!==sequence.current)return;
      if(previousAccess.current!==next){previousAccess.current=next;setAccess(latest);}
      setScan({});
      setSessionExpired(false);
      setPhase(Object.keys(latest.shops).length?'ready':'blocked');
    } else {
      if(previousAccess.current)await hideAndFlush();
      if(ticket!==sequence.current)return;
      previousAccess.current='';setAccess(null);
      if(value.status==='expired')setSessionExpired(true);
      setScan(value.status==='waiting'||value.status==='scanned'||value.status==='desktop-confirm'
        ?{qr:value.qr,employees:value.employees,expiresAt:value.expiresAt,name:value.name}:{});
      setPhase(value.status||'fault');
    }
    setError(value.error||'');
  },[hideAndFlush]);
  const failure=useCallback(async(reason:unknown,ticket:number)=>{
    const message=reason instanceof Error?reason.message:String(reason);
    await hideAndFlush();
    if(ticket!==sequence.current)return;
    previousAccess.current='';setAccess(null);setError(message);
    setScan({});
    setPhase('fault');
  },[hideAndFlush]);
  const run=useCallback(async(action:string,payload:Record<string,unknown>={})=>{
    if(explicit.current)return;
    explicit.current=true;
    const ticket=++sequence.current;
    setBusy(true);
    try {
      if(action==='logout'){
        const frame=document.querySelector<HTMLIFrameElement>('.legacy-workbench-frame');
        await frame?.contentWindow?.workbenchBeforeQuit?.();
      }
      if(action==='official'){
        await call('cancel');
        if(ticket===sequence.current){setError('');setFallbackReason('');setPhase('official');}
        return;
      }
      if(action==='company-start'){
        await call('cancel');
        if(ticket===sequence.current){setError('');setCompanyAttempt(count=>count+1);setPhase('company-authorizing');}
        return;
      }
      if(action==='company-error'||action==='company-timeout'){
        await call('cancel');setError(action==='company-error'?String(payload.message||'请重新发起授权。'):'');setPhase(action);return;
      }
      if(action==='recover'&&!company)await call('scenario',{kind:'fault',enabled:false});
      if(action==='start')setFallbackReason(typeof payload.reason==='string'?payload.reason:'');
      let reply;
      if(action==='demo-probe'){
        // 此处只有明确选择的离线演练结果，从不读取电脑钉钉或浏览器的历史账号。
        setPhase('detecting');setError('');setFallbackReason('');
        const result=payload.result;
        await new Promise(resolve=>window.setTimeout(resolve,result==='timeout'?1700:350));
        if(ticket!==sequence.current)return;
        if(result!=='signed-in'){
          setFallbackReason(result==='timeout'?'模拟识别超时，已切换到扫码。':result==='unavailable'
            ?'模拟识别不可用，已切换到扫码。':'模拟电脑钉钉未登录，已切换到扫码。');
        }
        reply=await call('start',{channel:result==='signed-in'?'desktop-demo':'scan'});
      }else{
        reply=await call(action==='recover'?'verify':action,payload);
        if(action==='cancel'&&reply.status==='idle')reply={status:company?'company-cancelled':'cancelled'};
      }
      if(ticket===sequence.current)await update(reply,ticket);
    }
    catch(reason){
      if(ticket===sequence.current){
        if(action==='logout'&&previousAccess.current)setError(String(reason));
        else await failure(reason,ticket);
      }
    }
    finally{ explicit.current=false;setBusy(false); }
  },[call,update,failure,company]);
  useEffect(()=>{
    if(enabled){
      void run('verify');
      if(!company)void call('certificate').then(value=>setValidUntil(value.validUntil||''),()=>{});
    }
    return ()=>{sequence.current++;};
  },[enabled,run,call,company]);
  useEffect(()=>{
    // 公司页启动仅加载匿名挑战。本人的扫码确认仍由官方页面处理。
    if(enabled&&(phase==='idle'||phase==='expired')){setFallbackReason('');setPhase(company?'company-authorizing':'official');}
  },[enabled,phase,company]);
  useEffect(()=>{
    if(!enabled||!scan.expiresAt||!['waiting','scanned','desktop-confirm'].includes(phase)||busy)return;
    const timer=window.setTimeout(()=>{
      if(phase==='desktop-confirm'){void run('start',{reason:'模拟电脑授权已超时，已切换到扫码。'});return;}
      setScan({});
      setPhase('authorization-timeout');
    },Math.max(0,scan.expiresAt-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[enabled,phase,scan.expiresAt,busy,run]);
  useEffect(()=>{
    if(!enabled||!['ready','blocked'].includes(phase))return;
    let disposed=false,inFlight=false;
    async function check(){
      if(disposed||inFlight||explicit.current||window.workbenchClosePending)return;
      inFlight=true;
      const ticket=sequence.current;
      try{
        const value=await call('verify');
        if(!disposed&&ticket===sequence.current)await update(value,ticket);
      } catch(reason){if(!disposed&&ticket===sequence.current)await failure(reason,ticket);}
      finally{inFlight=false;}
    }
    const timer=window.setInterval(()=>void check(),2600);
    return ()=>{disposed=true;window.clearInterval(timer);};
  },[enabled,phase,call,update,failure]);
  const signOut=useCallback(()=>{
    ++sequence.current;
    previousAccess.current='';setAccess(null);setError('');setPhase('idle');
  },[]);
  return { phase,access,busy,error,run,call,signOut,validUntil,scan,sessionExpired,fallbackReason,company,companyAttempt };
}

type Model = ReturnType<typeof useDingTalkTest>;
let employeeViewLifecycle:Promise<unknown>=Promise.resolve();
function withEmployeeView<T>(change:()=>Promise<T>){
  // 子窗口异步关闭。新一轮必须等旧窗口关闭，避免旧轮的清理误关新窗口。
  const next=employeeViewLifecycle.then(change);
  employeeViewLifecycle=next.catch(()=>{});
  return next;
}
// 官方页面是独立的原生子 WebView，React 只提供位置和状态提示。
type CompanyStage = 'callback'|'qr-create-failed'|'qr-poll-failed'|'qr-confirm-failed';
function EmployeeEntry({fallback,company=false,completed,onReady,expired,onStage}:{fallback:(reason:string)=>void;company?:boolean;
  completed?:()=>void;onReady?:()=>void;expired?:()=>void;onStage?:(stage:CompanyStage)=>void}) {
  const region=useRef<HTMLDivElement>(null);
  const [status,setStatus]=useState('正在加载公司员工入口…');
  useEffect(()=>{
    let disposed=false,created=false,unlisten:(()=>void)|undefined,frame=0,expiryTimer=0;
    let nativeScale=window.devicePixelRatio;
    const timer=window.setTimeout(()=>fallback(company?'钉钉页面加载超时，请重新连接。':'员工入口加载超时，已切换到离线模拟扫码。'),15000);
    const currentWindow=getCurrentWindow();
    function bounds(){
      const rect=region.current?.getBoundingClientRect();
      const zoom=company?window.devicePixelRatio/nativeScale:1;
      return rect?[Math.max(0,rect.left*zoom),Math.max(0,rect.top*zoom),rect.width*zoom,rect.height*zoom]:null;
    }
    const darkTheme=()=>document.documentElement.dataset.workbenchTheme==='dark';
    const theme=()=>{
      if(created&&!disposed)void invoke('dingtalk_employee_preview',{action:'theme',dark:darkTheme()}).catch(()=>{});
    };
    const resize=()=>{
      if(created&&!disposed)void invoke('dingtalk_employee_preview',{action:'resize',bounds:bounds()}).catch(()=>{});
    };
    const observer=new ResizeObserver(resize);
    if(region.current)observer.observe(region.current);
    window.addEventListener('resize',resize);
    window.addEventListener('scroll',resize,true);
    window.addEventListener('workbench-ui-theme-applied',theme);
    const scaleChanged=company?currentWindow.onScaleChanged(({payload})=>{nativeScale=payload.scaleFactor;resize();}):null;
    void listen<string>('dingtalk-employee-preview',({payload})=>{
      if(disposed||!created)return;
      if(payload==='loaded'){
        window.clearTimeout(timer);
        setStatus('官方页面已加载 · 此处仅预览，测试会话请使用下方离线演练。');
        onReady?.();
      }
      if(payload==='company-complete')completed?.();
      if(payload==='company-qr-create-failed')onStage?.('qr-create-failed');
      if(payload==='company-qr-poll-failed')onStage?.('qr-poll-failed');
      if(payload==='company-qr-confirm-failed')onStage?.('qr-confirm-failed');
      if(payload==='company-callback-started'){
        window.clearTimeout(expiryTimer);
        onStage?.('callback');
      }
      if(payload.startsWith('company-error:'))fallback(payload.slice('company-error:'.length));
      if(payload==='failed')fallback(company?'无法加载钉钉授权页面，请重试。':'无法加载公司员工入口，已切换到离线模拟扫码。');
      if(payload==='blocked')fallback(company?'钉钉授权导航超出信任范围，请重试。':'官方入口的授权回传未接入，已切换到离线模拟扫码。');
    }).then(remove=>{
      if(disposed){remove();return;}
      unlisten=remove;
      frame=window.requestAnimationFrame(()=>{
        void withEmployeeView(async()=>{
          if(company)nativeScale=await currentWindow.scaleFactor();
          if(disposed)return;
          created=true;
          if(company)expiryTimer=window.setTimeout(()=>expired?.(),295000);
          await invoke('dingtalk_employee_preview',{action:'open',bounds:bounds(),dark:darkTheme()});
          theme();resize();
        }).catch(reason=>{
          if(!disposed)fallback(company?String(reason):'公司员工入口预览不可用，已切换到离线模拟扫码。');
        });
      });
    },()=>{if(!disposed)fallback(company?'无法准备公司授权窗口，请重试。':'无法准备公司员工入口，已切换到离线模拟扫码。');});
    return ()=>{
      disposed=true;window.clearTimeout(timer);window.clearTimeout(expiryTimer);window.cancelAnimationFrame(frame);
      observer.disconnect();window.removeEventListener('resize',resize);
      window.removeEventListener('scroll',resize,true);
      window.removeEventListener('workbench-ui-theme-applied',theme);unlisten?.();
      void scaleChanged?.then(remove=>remove(),()=>{});
      if(created)void withEmployeeView(()=>invoke('dingtalk_employee_preview',{action:'close'})).catch(()=>{});
    };
  },[fallback,company,completed,onReady,expired,onStage]);
  return <>{!company&&<p className="dingtalk-sim-note" role="status">{status}</p>}
    <div className={company?'company-login-webview':'dingtalk-preview-region'} ref={region} aria-label="钉钉官方员工入口"/></>;
}

function CompanyLoginEntry({model,restoreError}:{model:Model;restoreError:string}) {
  const {phase,busy,error,access,run,companyAttempt}=model;
  const [loadedAttempt,setLoadedAttempt]=useState(-1);
  const [loginStage,setLoginStage]=useState<{attempt:number;stage:CompanyStage}|null>(null);
  const [showChecking,setShowChecking]=useState(false);
  const markLoaded=useCallback(()=>setLoadedAttempt(companyAttempt),[companyAttempt]);
  const markStage=useCallback((stage:CompanyStage)=>setLoginStage({attempt:companyAttempt,stage}),[companyAttempt]);
  const onError=useCallback((message:string)=>void run('company-error',{message}),[run]);
  const onComplete=useCallback(()=>void run('verify'),[run]);
  const onExpired=useCallback(()=>void run('company-timeout'),[run]);
  const authorizing=phase==='company-authorizing',loaded=loadedAttempt===companyAttempt;
  const blocked=phase==='blocked'||phase==='fault',checking=['checking','idle','expired'].includes(phase);
  const timedOut=phase==='company-timeout',cancelled=phase==='company-cancelled';
  const heading=checking?'正在核验登录状态':cancelled?'已取消本次钉钉登录':timedOut?'二维码已过期':
    blocked?text[phase]:'钉钉登录未完成';
  const notice=error||restoreError;
  const stage=loginStage?.attempt===companyAttempt?loginStage.stage:null;
  const stageText=stage==='callback'?'正在核验授权':stage==='qr-create-failed'?'二维码加载失败，可刷新':
    stage==='qr-poll-failed'?'扫码状态更新失败，可刷新':stage==='qr-confirm-failed'?'钉钉授权确认失败，可刷新':
    loaded?'请使用公司钉钉完成登录':'正在连接钉钉';
  const unmatched=access?.unmappedStores?.join('、');
  useEffect(()=>{
    if(!checking)return;
    const timer=window.setTimeout(()=>setShowChecking(true),400);
    return ()=>{window.clearTimeout(timer);setShowChecking(false);};
  },[checking]);
  if(checking&&!showChecking)return <main className="company-login-shell" aria-busy="true"/>;
  return <main className="company-login-shell">
    <section className="company-login-card" aria-label="DIY 配置工作台登录">
      <header className="company-login-header">
        <strong><span className="company-login-mark" aria-hidden="true"><i/><i/><i/></span>DIY 配置工作台</strong>
        <WorkbenchThemeToggle compact/>
      </header>
      <div className="company-login-body">
        <div className="company-login-panel">
          {authorizing&&<EmployeeEntry key={companyAttempt} company fallback={onError} completed={onComplete}
            onReady={markLoaded} expired={onExpired} onStage={markStage}/>}
          {(!authorizing||!loaded)&&<div className="company-login-state" role={notice?'alert':'status'}>
            {(checking||authorizing)&&<span className="company-login-spinner" aria-hidden="true"/>}
            <h1>{authorizing?'正在加载钉钉登录…':heading}</h1>
            {notice&&<p>{notice}</p>}
            {phase==='blocked'&&<p>{unmatched?'未匹配的公司店铺：'+unmatched:'当前员工暂无可进入的店铺。'}</p>}
            {!authorizing&&!checking&&!blocked&&<Button className="company-login-primary" disabled={busy} onClick={()=>void run('company-start')}>
              {timedOut?'刷新二维码':cancelled?'重新加载钉钉登录':'重新连接'}</Button>}
          </div>}
        </div>
      </div>
      <footer className="company-login-footer">
        <span role="status">{authorizing?stageText:checking?'正在核验':blocked?'等待授权核验':'尚未登录'}</span>
        {authorizing&&<div><button type="button" disabled={busy||!loaded||stage==='callback'} onClick={()=>void run('company-start')}>刷新二维码</button>
          <button type="button" disabled={busy} onClick={()=>void run('cancel')}>取消</button></div>}
        {blocked&&<div><button type="button" disabled={busy} onClick={()=>void run('verify')}>重新核验</button>
          <button type="button" disabled={busy} onClick={()=>void run('logout')}>退出登录</button></div>}
      </footer>
    </section>
  </main>;
}
export function DingTalkGate({model}:{model:Model}) {
  const {phase,run,busy,error,access,scan,sessionExpired,fallbackReason,company}=model;
  const fallback=useCallback((reason:string)=>void run('start',{reason}),[run]);
  const [restoreError,setRestoreError]=useState('');
  const [employee,setEmployee]=useState('operator');
  useEffect(()=>{
    // 登录和撤权页没有编辑器。直接处理关闭，避免已卸载编辑器的监听拦住退出。
    let disposed=false;
    let unlisten:(()=>void)|undefined;
    const window=getCurrentWindow();
    void window.onCloseRequested(event=>{
      event.preventDefault();
      if(!disposed)void invoke('close_dingtalk_test_workbench').catch(reason=>setRestoreError(String(reason)));
    }).then(remove=>{if(disposed)remove();else unlisten=remove;},()=>{});
    return ()=>{disposed=true;unlisten?.();};
  },[]);
  const activeScan=phase==='waiting'||phase==='scanned';
  const desktop=phase==='desktop-confirm', official=phase==='official';
  const chooseScan=()=>void run('start');
  const showSettings=activeScan||desktop;
  if(company)return <CompanyLoginEntry model={model} restoreError={restoreError}/>;
  return <main className="dingtalk-gate">
    <section className={official?'dingtalk-card dingtalk-card-entry':'dingtalk-card'} aria-labelledby="dingtalk-title">
      <div className="dingtalk-brand"><strong>DIY 配置工作台</strong><WorkbenchThemeToggle/></div>
      <span className="dingtalk-label">{official?'官方入口预览':'离线模拟'}</span>
      <h1 id="dingtalk-title" aria-live="polite">{text[phase]||text.checking}</h1>
      {official&&<EmployeeEntry fallback={fallback}/>}
      {sessionExpired&&(official||phase==='waiting')&&<p>工作台会话已过期，请重新登录。</p>}
      {phase==='waiting'&&<p>{fallbackReason||'工作台内演练扫码与手机确认。'}</p>}
      {phase==='detecting'&&<p className="dingtalk-progress" role="status">正在检查所选演示场景…</p>}
      {desktop&&<div className="dingtalk-desktop-account">
        <strong>{scan.name}</strong><p>模拟电脑钉钉已登录。请确认使用此演示账号进入工作台。</p>
      </div>}
      {phase==='scanned'&&<p>{scan.name} 已模拟扫码，请在下方演练手机确认。</p>}
      {activeScan&&<p className="dingtalk-sim-note">二维码仅用于本机演练，无需打开钉钉或输入凭据。</p>}
      {phase==='waiting'&&scan.qr&&<svg className="dingtalk-qr" viewBox={`0 0 ${scan.qr.size} ${scan.qr.size}`} role="img" aria-label="钉钉离线模拟二维码" shapeRendering="crispEdges">
        <path d={scan.qr.path}/>
      </svg>}
      {phase==='scanned'&&<div className="dingtalk-phone" aria-hidden="true">
        <div><span>手机端预览</span><strong>确认登录</strong><span>DIY 配置工作台</span></div>
      </div>}
      {phase==='authorization-timeout'&&<p>请刷新二维码再扫码。旧二维码已失效。</p>}
      {phase==='blocked'&&<p>{access?.name} · 暂无可进入的店铺。项目组授权更新后可重新核验。</p>}
      {phase==='blocked'&&access?.projectGroups.filter(group=>!group.enabled).map(group=>
        <Button key={group.id} disabled={busy} variant="outline" onClick={()=>void model.call('scenario',
          {kind:'group',employee:access.employeeId,group:group.id,enabled:false}).then(()=>run('verify'),reason=>setRestoreError(String(reason)))}>
          恢复{group.name}成员资格
        </Button>)}
      {phase==='blocked'&&access?.assignedShops.map(shop=>
        <Button key={shop} disabled={busy} variant="outline" onClick={()=>void model.call('scenario',
          {kind:'revoke',employee:access.employeeId,shop,enabled:false}).then(()=>run('verify'),reason=>setRestoreError(String(reason)))}>
          恢复{shopNames[shop]}模拟权限
        </Button>)}
      {restoreError&&<p className="dingtalk-error" role="alert">{restoreError}</p>}
      {error&&<p className="dingtalk-error" role="alert">{error}</p>}
      {official&&<div className="dingtalk-actions">
        <Button onClick={()=>void run('demo-probe',{result:'signed-in'})}>演练电脑钉钉授权</Button>
        <Button variant="outline" onClick={chooseScan}>使用离线模拟扫码</Button>
        <Button variant="outline" onClick={()=>void run('cancel')}>取消本次登录</Button>
      </div>}
      {showSettings&&<><div className="dingtalk-actions">
        {desktop?<><Button disabled={busy} onClick={()=>void run('confirm')}>确认模拟授权</Button>
          <Button disabled={busy} variant="outline" onClick={()=>{setEmployee('operator');chooseScan();}}>切换演示账号</Button></>
          :phase==='scanned'?<Button disabled={busy} onClick={()=>void run('confirm')}>模拟手机确认</Button>
          :<Button disabled={busy} onClick={()=>void run('scan',{employee})}>模拟已扫码</Button>}
        <Button disabled={busy} variant="outline" onClick={()=>void run('cancel')}>取消本次登录</Button>
      </div>
      <details className="dingtalk-simulation">
        <summary>演示设置</summary>
        {phase==='waiting'&&<label>演示员工 <select disabled={busy} value={employee} onChange={event=>setEmployee(event.target.value)}>
          {scan.employees?.map(person=><option key={person.id} value={person.id}>{person.name}</option>)}
        </select></label>}
        <div className="dingtalk-actions">
          <Button disabled={busy} variant="outline" onClick={()=>void run('demo-probe',{result:'signed-in'})}>模拟电脑钉钉已登录</Button>
          <Button disabled={busy} variant="outline" onClick={()=>void run('demo-probe',{result:'signed-out'})}>模拟电脑钉钉未登录</Button>
          <Button disabled={busy} variant="outline" onClick={()=>void run('demo-probe',{result:'unavailable'})}>模拟识别不可用</Button>
          <Button disabled={busy} variant="outline" onClick={()=>void run('demo-probe',{result:'timeout'})}>模拟识别超时</Button>
          {!desktop&&<Button disabled={busy} variant="outline" onClick={chooseScan}>刷新二维码</Button>}
          <Button disabled={busy} variant="outline" onClick={()=>void run('fail')}>模拟授权失败</Button>
        </div>
        <Button disabled={busy} variant="outline" onClick={()=>void run('official')}>返回官方员工入口</Button>
      </details></>}
      {['blocked','fault'].includes(phase)&&<div className="dingtalk-actions">
        <Button disabled={busy} onClick={()=>void run(phase==='fault'?'recover':'verify')}>重新核验权限</Button>
        <Button disabled={busy} variant="outline" onClick={()=>void run('logout')}>退出登录</Button>
      </div>}
      {['cancelled','failed','disabled','used','authorization-timeout'].includes(phase)&&<div className="dingtalk-actions">
        <Button disabled={busy} onClick={chooseScan}>{phase==='authorization-timeout'?'刷新二维码':'重新扫码'}</Button>
        <Button disabled={busy} variant="outline" onClick={()=>void run('official')}>重新打开官方入口</Button>
      </div>}
      {model.validUntil&&phase==='fault'&&<p className="dingtalk-sim-note">本机测试证书有效至 {new Date(model.validUntil).toLocaleDateString('zh-CN')}。</p>}
    </section>
  </main>;
}
export function DingTalkPermissions({model}:{model:Model}) {
  const {access,call,run}=model;
  const [trace,setTrace]=useState<Result['employees']>(),[note,setNote]=useState('');
  const [chosenShop,setChosenShop]=useState('');
  const trigger=useRef<HTMLButtonElement>(null),panel=useRef<HTMLElement>(null);
  const panelId=useId();
  const hasAccess=Boolean(access);
  useEffect(()=>{
    const menu=panel.current,button=trigger.current;
    const view=menu?.ownerDocument.defaultView;
    if(!menu||!button||!view)return;
    // 原生浮层跨过工作台编辑区的层叠上下文，定位使用按钮所在窗口的视口。
    const viewport=view.visualViewport;
    const position=()=>{
      const anchor=button.getBoundingClientRect();
      const start=viewport?.offsetLeft??0;
      const bottom=(viewport?.offsetTop??0)+(viewport?.height??view.innerHeight);
      const width=Math.min(384,(viewport?.width??view.innerWidth)-24);
      const left=Math.max(start+12,Math.min(anchor.right-width,start+(viewport?.width??view.innerWidth)-width-12));
      menu.style.width=width+'px';
      menu.style.left=left+'px';
      menu.style.top=anchor.bottom+6+'px';
      menu.style.maxHeight=Math.max(48,bottom-anchor.bottom-18)+'px';
    };
    menu.addEventListener('beforetoggle',position);
    view.addEventListener('resize',position);
    viewport?.addEventListener('resize',position);
    viewport?.addEventListener('scroll',position);
    return ()=>{
      menu.removeEventListener('beforetoggle',position);
      view.removeEventListener('resize',position);
      viewport?.removeEventListener('resize',position);
      viewport?.removeEventListener('scroll',position);
    };
  },[hasAccess]);
  if(!access)return null;
  const list=(rights:string[])=>rights.map(right=>rightNames[right]??right).join('、');
  // 仅合并权限集合完全相同的店铺，某店的额外授权仍单列。
  const scopes=new Map<string,{shops:string[];rights:string[]}>();
  for(const [shop,rights] of Object.entries(access.shops)){
    const key=[...new Set(rights)].sort().join(',');
    const scope=scopes.get(key)??{shops:[],rights};
    scope.shops.push(shopNames[shop]??shop);
    scopes.set(key,scope);
  }
  async function simulate(kind:string,enabled=true,group?:number){
    try {
      await call('scenario',{kind,enabled,group,employee:access?.employeeId,shop:chosenShop||access?.assignedShops[0]});
      await run('verify');
    } catch(reason){setNote(String(reason));}
  }
  async function changeEmployee(employee:string,enabled:boolean){
    try {
      await call('employee-status',{employee,enabled});
      setTrace((await call('trace')).employees);
    }catch(reason){setNote(String(reason));}
  }
  return <div className="dingtalk-permissions">
    <Button type="button" variant="outline" ref={trigger} popoverTarget={panelId} title={access.displayName}>
      <span className="dingtalk-account-name">已登录：{access.displayName}</span>
    </Button>
    <section id={panelId} ref={panel} className="dingtalk-account-panel" popover="auto" aria-label="当前账号与权限">
      <dl className="dingtalk-account-details">
        <dt>账号</dt><dd><strong>{access.displayName}</strong><small>{model.company?'公司钉钉员工':access.orgId+' · '+access.employeeId}</small></dd>
        <dt>项目组</dt><dd>{access.groups.join('、')||'无'}</dd>
      </dl>
      <div className="dingtalk-account-scopes">
        {[...scopes].map(([key,scope])=><div key={key}>
          <strong>{scope.shops.join('、')}</strong>
          <p>{model.company?(scope.rights.includes('edit')?list(scope.rights)+' · 仅本机副本':
            scope.rights.includes('cost')?'库存数量与授权成本 · 只读':'库存数量 · 只读'):list(scope.rights)||'无访问权限'}</p>
        </div>)}
      </div>
      {access.administrator&&<Button variant="outline" onClick={()=>void call('trace').then(value=>setTrace(value.employees),reason=>setNote(String(reason)))}>查看授权来源</Button>}
      {trace&&<ul>{trace.map(row=><li key={row.id}>{row.name} · {row.enabled?'启用':'停用'} · {(row.groups??[]).join('、')||'未加入项目组'}<br/>{Object.entries(row.shops??{}).filter(([,rights])=>rights.length).map(([shop,rights])=>shopNames[shop]+' '+list(rights)).join(' / ')}
        {row.id!=='admin'&&row.id!=='disabled'&&<Button variant="outline" onClick={()=>void changeEmployee(row.id,!row.enabled)}>{row.enabled?'模拟停用该员工':'恢复模拟员工'}</Button>}</li>)}</ul>}
      {model.company&&!!access.unmappedStores?.length&&<p>未匹配的公司店铺：{access.unmappedStores.join('、')}</p>}
      {!model.company&&<details><summary>模拟验收操作</summary>
        {access.projectGroups.map(group=><Button key={group.id} variant="outline" onClick={()=>void simulate('group',group.enabled,group.id)}>
          {group.enabled?'撤销':'恢复'}{group.name}成员资格
        </Button>)}
        <label>演练店铺 <select value={chosenShop||access.assignedShops[0]||''} onChange={event=>setChosenShop(event.target.value)}>
          {access.assignedShops.map(shop=><option key={shop} value={shop}>{shopNames[shop]}</option>)}
        </select></label>
        <Button variant="outline" disabled={!access.assignedShops.length} onClick={()=>void simulate('revoke')}>撤销本人所选店铺权限</Button>
        <Button variant="outline" disabled={!access.assignedShops.length} onClick={()=>void simulate('revoke',false)}>恢复本人所选店铺权限</Button>
        <Button variant="outline" onClick={()=>void simulate('expire')}>模拟会话过期</Button>
        <Button variant="outline" onClick={()=>void simulate('fault')}>模拟权限服务故障</Button>
      </details>}
      {(note||model.error)&&<p role="alert">{note||model.error}</p>}
      <Button variant="outline" onClick={()=>void run('logout')}>退出登录</Button>
    </section>
  </div>;
}
