import {useCallback,useEffect,useRef,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {Button} from '@/components/ui/button';
import WorkbenchThemeToggle from './WorkbenchThemeToggle';
import './StartupLogin.css';

type Employee={status:string;uid?:string;name?:string;shops?:Record<string,unknown>;companyScope?:{assigned_company_stores?:string[]|null}};
type Stage='checking'|'recheck'|'revoked'|'idle'|'loading'|'loaded'|'ready'|'verifying'|'closing'|'cancelled'|'expired'|'failed'|'verified';
type Scan={id:string;registered:Promise<Employee>;timer?:number;expiryStarted?:boolean;closing?:boolean};
type Binding={name:string;corpId:string;userid:string;unionid:string};
type Event={scanId:string;stage:string;error?:string;binding?:Binding};

// 只显示本次扫码的身份字段。复制由员工主动触发，不持久化、不自动发送。
function BindingNotice({info}:{info:Binding}){
  const [feedback,setFeedback]=useState('');
  const entries=[['姓名',info.name],['CorpId',info.corpId],['UserId',info.userid],['UnionId',info.unionid]];
  async function copy(){
    try{
      await navigator.clipboard.writeText(entries.map(([key,value])=>key+'：'+value).join('\n'));
      setFeedback('已复制');
    }catch{setFeedback('请手动选择文字复制');}
  }
  return <section className="company-binding">
    <h1>钉钉身份尚未绑定公司账号</h1>
    <p>请将以下信息发给公司管理员，绑定后重新扫码。</p>
    <dl>{entries.map(([key,value])=><div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
    <button type="button" onClick={()=>void copy()}>复制绑定信息</button>
    <span role="status">{feedback}</span>
  </section>;
}
const stores:Record<string,string>={intel:'英特尔',gigabyte:'技嘉',jonsbo:'乔思伯'};
const request=(action:string,scanId?:string,bounds?:number[],dark?:boolean)=>
  invoke<Employee>('company_employee_auth',{action,scanId,bounds,dark});
const currentTheme=()=>document.documentElement.dataset.workbenchTheme==='dark';
const labels:Record<Stage,string>={
  checking:'正在核验已保留授权',recheck:'已保留授权核验失败',revoked:'员工授权已失效',idle:'尚未登录',loading:'正在连接公司扫码入口',loaded:'正在加载钉钉二维码',
  ready:'请在官方页面扫码确认',verifying:'正在核验授权',closing:'正在关闭扫码子页',
  cancelled:'已取消本次钉钉登录',expired:'登录二维码已过期',failed:'登录未完成',verified:'员工身份已核验',
};

export default function CompanyEmployeeGate({onAuthorized,identityOnly=false}:{onAuthorized:(uid:string,shops:Record<string,unknown>)=>void;identityOnly?:boolean}){
  const [stage,setStage]=useState<Stage>('checking');
  const [employee,setEmployee]=useState<Employee|null>(null);
  const [error,setError]=useState('');
  const [binding,setBinding]=useState<Binding|null>(null);
  const [available,setAvailable]=useState(false);
  const region=useRef<HTMLDivElement>(null);
  const mounted=useRef(false),active=useRef<Scan|null>(null),started=useRef(false);
  const checking=useRef(false);
  const nativeScale=useRef(window.devicePixelRatio);
  const bounds=useCallback(()=>{
    const rect=region.current?.getBoundingClientRect(),ratio=window.devicePixelRatio/nativeScale.current;
    return rect?[Math.max(0,rect.left*ratio),Math.max(0,rect.top*ratio),rect.width*ratio,rect.height*ratio]:undefined;
  },[]);
  const refresh=useCallback(async(verified?:Employee)=>{
    // 关窗回执只来自当前扫码。手动核验仍走原生远端校验。
    if(checking.current||active.current)return;
    checking.current=true;
    setBinding(null);setStage('checking');setError('');
    try{
      const value=verified?.uid?verified:await request('verify');
      if(!mounted.current)return;
      setEmployee(value.uid?value:null);
      if(value.uid&&(identityOnly||value.shops&&Object.keys(value.shops).length)){
        setStage('verified');
        onAuthorized(value.uid,value.shops??{});
      }else if(value.uid){
        setStage('verified');setError('当前公司项目组没有获准的线上店铺。');
      }else{setStage(value.status==='expired'?'revoked':'idle');}
    }catch(reason){
      if(mounted.current){setError(String(reason));setStage('recheck');}
    }finally{checking.current=false;}
  },[onAuthorized,identityOnly]);
  const end=useCallback(async(scan:Scan,next:Stage,message='')=>{
    if(active.current!==scan||scan.closing)return false;
    scan.closing=true;window.clearTimeout(scan.timer);setStage('closing');
    try{
      await scan.registered.catch(()=>{});
      const result=await request('close',scan.id);
      if(active.current!==scan)return false;
      active.current=null;
      if(mounted.current&&next==='checking')void refresh(result);
      else if(mounted.current){setError(message);setStage(next);}
      return true;
    }catch(reason){
      // 仍保留这代标识，只有收到闭窗确认后才允许开始下一轮。
      scan.closing=false;
      if(mounted.current){setStage('failed');setError(String(reason));}
      return false;
    }
  },[refresh]);
  async function start(){
    if(active.current||checking.current||!available)return;
    setBinding(null);setError('');setStage('loading');
    const id=crypto.randomUUID(),scan:Scan={id,registered:request('begin',id)};
    active.current=scan;
    scan.timer=window.setTimeout(()=>void end(scan,'failed','无法加载钉钉授权页面，请重试。'),18000);
    try{
      await scan.registered;
      if(active.current!==scan||scan.closing)return;
      await request('open',id,bounds(),currentTheme());
      if(active.current===scan&&!scan.closing)void request('theme',id,undefined,currentTheme()).catch(()=>{});
    }catch(reason){await end(scan,'failed',String(reason));}
  }
  useEffect(()=>{
    mounted.current=true;
    let disposed=false;
    const subscription=listen<Event>('dingtalk-employee-preview',({payload})=>{
      const scan=active.current;
      if(!mounted.current||!scan||scan.closing||scan.id!==payload.scanId)return;
      switch(payload.stage){
        case 'loaded':setStage('loaded');break;
        case 'qr-ready':
          if(!scan.expiryStarted){
            window.clearTimeout(scan.timer);
            scan.timer=window.setTimeout(()=>void end(scan,'expired'),295000);
            scan.expiryStarted=true;
          }
          setStage('ready');break;
        case 'verifying':window.clearTimeout(scan.timer);setStage('verifying');break;
        case 'complete':void end(scan,'checking');break;
        case 'expired':void end(scan,'expired');break;
        case 'failed':
          setBinding(payload.binding??null);
          void end(scan,'failed',payload.error||'钉钉授权页面无法加载，请重试。');
          break;
      }
    });
    void subscription.then(()=>{
      if(!disposed){setAvailable(true);void refresh();}
    },()=>{
      if(!disposed){setStage('failed');setError('无法订阅本机扫码状态，请重开工作台。');}
    });
    return ()=>{
      disposed=true;mounted.current=false;
      void subscription.then(remove=>remove(),()=>{});
      const scan=active.current;
      if(scan) {
        window.clearTimeout(scan.timer);scan.closing=true;active.current=null;
        void scan.registered.catch(()=>{}).then(()=>request('close',scan.id)).catch(()=>{});
      }
    };
  },[end,refresh]);
  useEffect(()=>{
    let disposed=false;
    const resize=()=>{
      const scan=active.current;
      if(!disposed&&scan&&!scan.closing)void request('resize',scan.id,bounds()).catch(()=>{});
    };
    const theme=()=>{
      const scan=active.current;
      if(scan&&!scan.closing)void request('theme',scan.id,undefined,currentTheme()).catch(()=>{});
    };
    const observer=new ResizeObserver(resize);
    if(region.current)observer.observe(region.current);
    window.addEventListener('resize',resize);
    window.addEventListener('scroll',resize,true);
    window.addEventListener('workbench-ui-theme-applied',theme);
    const windowHandle=getCurrentWindow();
    void windowHandle.scaleFactor().then(scale=>{if(!disposed){nativeScale.current=scale;resize();}},()=>{});
    const unregister=windowHandle.onScaleChanged(({payload})=>{if(!disposed){nativeScale.current=payload.scaleFactor;resize();}});
    return ()=>{
      disposed=true;observer.disconnect();window.removeEventListener('resize',resize);
      window.removeEventListener('scroll',resize,true);window.removeEventListener('workbench-ui-theme-applied',theme);
      void unregister.then(remove=>remove(),()=>{});
    };
  },[bounds]);
  useEffect(()=>{
    if(available&&stage==='idle'&&!started.current){started.current=true;void start();}
  },[available,stage]);
  const scan=active.current;
  const visible=['loaded','ready','verifying'].includes(stage);
  const busy=stage==='checking'||stage==='closing';
  const retry=stage==='failed'||stage==='expired'||stage==='cancelled';
  const logout=async()=>{
    if(active.current||checking.current)return;
    checking.current=true;setBinding(null);
    setStage('checking');setError('');
    try{await request('logout');if(mounted.current){setEmployee(null);setStage('idle');}}
    catch(reason){if(mounted.current){setError(String(reason));setStage('failed');}}
    finally{checking.current=false;}
  };
  return <main className="company-login-shell" aria-label="公司员工身份验证">
    <section className="company-login-card">
      <header className="company-login-header">
        <strong><span className="company-login-mark" aria-hidden="true"><i/><i/><i/></span>DIY 配置工作台</strong>
        <WorkbenchThemeToggle/>
      </header>
      <div className="company-login-body"><div className="company-login-panel">
        <div ref={region} className="company-login-webview" aria-label="官方钉钉扫码区域"/>
        {!visible&&<div className="company-login-state" role={error?'alert':undefined}>
          {(busy||stage==='loading')&&<span className="company-login-spinner" aria-hidden="true"/>}
          {binding&&stage==='failed'&&!scan?<BindingNotice info={binding}/>:<>
            <h1>{stage==='idle'?'公司员工登录':labels[stage]}</h1>
            {error&&<p>{error}</p>}
          </>}
          {employee&&stage==='verified'&&<>
            <p>已核验 {employee.name} 的公司员工身份。</p>
            {employee.companyScope?.assigned_company_stores&&<p>公司店铺范围 {employee.companyScope.assigned_company_stores.map(shop=>stores[shop]).filter(Boolean).join('、')||'无匹配线上店'}</p>}
          </>}
          {stage==='recheck'&&<Button className="company-login-primary" onClick={()=>void refresh()}>重试核验已保留授权</Button>}
          {!scan&&available&&!busy&&stage!=='verified'&&stage!=='recheck'&&<Button className="company-login-primary" onClick={()=>void start()}>
            {binding?'重新扫码登录':retry?'重新打开公司扫码':'打开公司扫码'}
          </Button>}
        </div>}
      </div></div>
      <footer className="company-login-footer">
        <span role="status">{labels[stage]}</span>
        {scan?<div>
          {stage==='ready'&&<button type="button" onClick={()=>void end(scan,'idle').then(closed=>{if(closed&&mounted.current)void start();})}>刷新二维码</button>}
          <button type="button" disabled={stage==='closing'} onClick={()=>void end(scan,'cancelled')}>取消扫码</button>
        </div>:!busy&&available&&<div>
          {stage!=='recheck'&&<button type="button" onClick={()=>void refresh()}>核验已保留授权</button>}
          <button type="button" onClick={()=>void logout()}>从本机退出公司账号</button>
        </div>}
      </footer>
    </section>
  </main>;
}
