import {useEffect, useRef, useState, type FormEvent} from 'react';
import {createPortal} from 'react-dom';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import WorkbenchThemeToggle from '../../desktop/src/WorkbenchThemeToggle';
import CacheCleanupDialog from '../../desktop/src/CacheCleanupDialog';
import '../../desktop/src/reui.css';
import '../../desktop/src/App.css';
import '../../desktop/src/StartupLogin.css';
import '../../desktop/src/LegacyWorkbench.css';

type WorkbenchWindow = Window & {workbenchHasPendingChanges?: () => boolean; cancelWorkbenchStartup?: () => void};
type Session = {ok: boolean; authenticated?: boolean; error?: string; nas_session_revoked?: boolean};
const authErrors: Record<string, string> = {
  INVALID_CREDENTIALS: '账号或密码不正确。',
  PAYLOAD_TOO_LARGE: '登录请求过大，请检查账号和密码输入。',
  MEMBER_NOT_AUTHORIZED: '账号没有此工作区的店铺访问权限，或部署身份不一致。',
  LOGIN_RATE_LIMIT: '登录尝试过多，请稍后再试。',
  SESSION_CAPACITY: '在线会话已满，请稍后再试。',
};

async function auth(path: string, body?: Record<string, string>, signal?: AbortSignal): Promise<Session> {
  const response = await fetch('/api/web-auth/' + path, {
    credentials: 'same-origin', redirect: 'error', signal,
    ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}),
  });
  if (path === 'session' && response.status === 401) return {ok: true, authenticated: false};
  const data = await response.json();
  if (!response.ok || !data.ok) throw Error(authErrors[data.error] || '无法连接工作台，请稍后重试。');
  return data;
}

export default function WebLiteApp() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [workbenchError, setWorkbenchError] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [hostActions, setHostActions] = useState<HTMLElement | null>(null);
  const [cacheOpen, setCacheOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void auth('session', undefined, controller.signal).then(
      session => setAuthenticated(session.authenticated === true),
      reason => { if (!controller.signal.aborted) setError(reason.message); },
    ).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const message = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== location.origin) return;
      if (event.data?.type === 'workbench-ready' || event.data?.type === 'workbench-loading') setWorkbenchError('');
      if (event.data?.type === 'workbench-error') setWorkbenchError(String(event.data.message));
      if (event.data?.type === 'workbench-signed-out') {
        resetWorkbench(event.data.nasLogoutUnconfirmed === true ? '已退出网页，NAS 会话撤销未确认。' : '');
      }
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if ((frame.current?.contentWindow as WorkbenchWindow | null)?.workbenchHasPendingChanges?.()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('message', message);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('message', message);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, []);

  function resetWorkbench(notice = '') {
    // 只释放当前编辑面。已持久化的配置草稿继续由原成员和店铺的 IndexedDB 键隔离。
    setHostActions(null);
    setCacheOpen(false);
    setWorkbenchError('');
    setAuthenticated(false);
    setUsername('');
    setPassword('');
    setShowPassword(false);
    setError(notice);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const request = auth('login', {username, password});
    setPassword('');
    setShowPassword(false);
    setBusy(true);
    setError('');
    try { setAuthenticated((await request).authenticated === true); }
    catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }

  async function logoutAfterLoadError() {
    // 退出账号时不再接收这一轮店铺初始读取的回包。
    (frame.current?.contentWindow as WorkbenchWindow | null)?.cancelWorkbenchStartup?.();
    try {
      const session = await auth('logout', {});
      resetWorkbench(session.nas_session_revoked === false ? '已退出网页，NAS 会话撤销未确认。' : '');
    } catch (reason) { setWorkbenchError((reason as Error).message); }
  }

  if (!authenticated) return <main className="startup-login-shell">
    <section className="startup-login-card" aria-labelledby="startup-login-title">
      <div className="startup-login-mark" aria-hidden="true"><span/><span/><span/></div>
      <h1 id="startup-login-title">DIY配置工作台</h1>
      <p className="startup-login-intro">网页轻量版 · NAS</p>
      <form className="startup-login-form" onSubmit={submit}>
        <label htmlFor="startup-username">账号</label>
        <Input id="startup-username" name="username" autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} disabled={busy} required/>
        <label htmlFor="startup-password">密码</label>
        <div className="startup-password-field">
          <Input id="startup-password" name="password" type={showPassword ? 'text' : 'password'} autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} disabled={busy} required/>
          <Button type="button" variant="outline" aria-pressed={showPassword} disabled={busy} onClick={() => setShowPassword(value => !value)}>{showPassword ? '隐藏密码' : '显示密码'}</Button>
        </div>
        {error && <p className="startup-login-error" role="alert">{error}</p>}
        <Button type="submit" className="startup-login-submit" disabled={busy}>{busy ? '请稍候…' : '登录'}</Button>
      </form>
      <p className="startup-login-storage">配置从服务端加载，编辑后保存到服务端。</p>
    </section>
  </main>;

  return <main className="app-shell app-shell-workbench">
    <section className="legacy-workbench-host" aria-label="完整配置工作台">
      {workbenchError && <p className="legacy-workbench-error" role="alert">
        工作台载入失败：{workbenchError} <button type="button" onClick={() => void logoutAfterLoadError()}>退出账号</button>
      </p>}
      <iframe ref={frame} className="legacy-workbench-frame" title="DIY 配置工作台"
        src="/workbench/index.html?workspace=nas&mode=web-lite" onLoad={() => {
          const doc = frame.current?.contentDocument;
          setHostActions(doc?.getElementById('desktop-host-actions') ?? null);
        }}/>
    </section>
    {hostActions && createPortal(<header className="app-header">
      <span className="web-lite-label">网页轻量版 · NAS</span>
      <WorkbenchThemeToggle/>
      <details className="app-more"><summary>更多</summary><div className="app-more-menu">
        <Button type="button" variant="outline" onClick={event => {
          frame.current?.contentWindow?.postMessage({type: 'workbench-nas-autosave-settings'}, location.origin);
          event.currentTarget.closest('details')?.removeAttribute('open');
        }}>自动保存设置</Button>
        <Button type="button" variant="outline" onClick={event => {
          setCacheOpen(true);
          event.currentTarget.closest('details')?.removeAttribute('open');
        }}>清理缓存</Button>
      </div></details>
    </header>, hostActions)}
    {cacheOpen && <CacheCleanupDialog webLite onClose={() => setCacheOpen(false)} onFreeze={value => {
      if (frame.current) frame.current.inert = value;
    }}/>}
  </main>;
}
