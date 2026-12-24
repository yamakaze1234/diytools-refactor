import { diagnostics, diagnosticText, exportDiagnostics, trackDiagnostic, cloudDiagnosticStage } from '../diagnostics.ts';
/** 旧页面本机桥接：将受支持的 fetch 路由映射到 Tauri IPC，素材 URL 仅在渲染时转换。 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { openUrl as tauriOpenUrl } from '@tauri-apps/plugin-opener';
import {installAgentBridge} from './agent-bridge.ts';

/** Adapter for the legacy renderer. Business state stays in the Rust local store. */
export type WorkbenchInvoke = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;
export interface WorkbenchResponse { status: number; body: string }
export interface WorkbenchAsset { mime: string; base64: string }
export interface WorkbenchFolderPayload { name: string; files: Array<{ name: string; base64: string }> }
export interface PriceWindowUpdate {
    shop: string;
    shared: boolean;
    kind: string;
    ids: string[];
    scope?: [string, string, string];
    versions?: { configuration_id: string; version: string }[];
}
export interface WorkbenchBridgeOptions {
  /** Explicit dependency injection for tests. Never supplies an implicit success fixture. */
  invoke?: WorkbenchInvoke;
  native?: boolean;
  assetOrigin?: string;
  nasMain?: boolean;
}
export type WorkbenchWindow = Window & {
  workbenchPriceWindow?: {
    open(shop: string): Promise<void>;
    updated(update: PriceWindowUpdate): Promise<void>;
    locate(target: {shop: string; linkId: string; configurationId: string | null; actor: [string,string]}): Promise<void>;
  };
  workbenchFloatingTasks?: {
    sync(snapshot: unknown): Promise<void>;
    listenAction(handler: (payload: unknown) => void): Promise<() => void>;
  };
  workbenchLiteMaintenance?: WorkbenchInvoke;
  workbenchExportDiagnostics?: () => Promise<string>;
  workbenchDiagnosticText?: () => string;
  workbenchRecordDiagnostic?: (stage: string, error?: unknown) => void;
  resolveWorkbenchAsset?: (url: string, shop?: string) => string;
  pywebview?: { api?: { save_export_file?: (payload: {defaultName: string; base64: string}) => Promise<unknown>; export_image_folder?: (payload: WorkbenchFolderPayload) => Promise<unknown>; export_image_folder_session?: (payload: Record<string, unknown>) => Promise<unknown> } };
};

/** Inventory of the old UI's local contracts; unknown /api routes still reach the backend. */
export const LOCAL_WORKBENCH_ROUTES = [
  '/api/state', '/api/configs/batch', '/api/session', '/api/catalog', '/api/recovery-draft',
  '/api/workspace/index', '/api/configs/load', '/api/configs/patch', '/api/activity',
  '/api/derived/status', '/api/derived/wait', '/api/image', '/api/asset',
  '/api/products/standard', '/api/versions', '/api/versions/status',
  '/api/versions/name', '/api/versions/preview', '/api/versions/restore',
  '/api/versions/delete-named', '/api/versions/cleanup', '/api/cache/preview',
  '/api/cache/clear', '/api/cache/maintain', '/api/profit/start', '/api/profit/history', '/api/profit/status',
  '/api/cache/shops/preview', '/api/cache/shops/clear',
  '/api/profit/reset', '/api/profit/publish', '/api/workspace-sync/local-history',
  '/api/legacy-history/status', '/api/legacy-history/versions', '/api/legacy-history/preview',
  '/api/legacy-history/restore', '/api/legacy-history/profit',
] as const;

const installations = new WeakMap<object, Promise<void>>();
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const CLOUD_ACTIONS = new Set(['login', 'logout', 'resume', 'status', 'connect', 'load', 'commit', 'call', 'assetsEnsure', 'assetsDownload', 'assetsCancel', 'planPreview', 'planApply']);

/** Only the company SQL read/preview/confirmed-apply contract is enabled. */
/** 只放行已实现的公司 SQL 只读查询、预览和确认应用路由。 */
export function isSqlSyncRoute(path: string, method: string): boolean {
  return (method === 'GET' && ['/api/sql-sync/credentials', '/api/erp-sync/status'].includes(path)) ||
    (method === 'POST' && ['/api/sql-sync/cost-file', '/api/sql-sync/cost-current', '/api/sql-sync/cost-preview', '/api/sql-sync/credentials/clear', '/api/sql-sync/preview', '/api/sql-sync/apply'].includes(path));
}

function errorResponse(message: string, status = 503): Response {
  return new Response(JSON.stringify({ error: message }), { status, headers: JSON_HEADERS });
}

/** Online operations remain visible failures, so no login or live ERP result is fabricated. */
/** 对尚未接通的旧接口返回明确错误，不伪造登录或业务成功结果。 */
export function unavailableWorkbenchOperation(path: string, method: string): string | null {
  if (isSqlSyncRoute(path, method)) return null;
  if (path.startsWith('/api/cloud-sync/') ||
      (path.startsWith('/api/workspace-sync/') && path !== '/api/workspace-sync/local-history')) {
    return '当前为本机工作台，云端登录与同步尚未接通；本机修改可以继续保存。';
  }
  if (path.startsWith('/api/erp-sync/') || path.startsWith('/api/erp-bridge/') || path.startsWith('/api/sql-sync/')) {
    return '当前版本尚未接通 ERP 或公司数据库；保留原有成本和库存，不会生成同步结果。';
  }
  if (path.startsWith('/api/product-sync/')) {
    return 'ERP 商品查询尚未接通；可使用标准 JSON 预览导入或导出当前链接。';
  }
  if (path === '/api/profit/publish' && method !== 'GET') {
    return '发布到后台监控的目录接口尚未接通，未写入外部目录。';
  }
  return null;
}

function assetPath(path: string): boolean {
  return path.startsWith('/uploads/') || path.startsWith('/saved/');
}

/** 详情图定位外链白名单校验：仅放行抖店商品编辑页纯数字 product_id 链接。 */
export function validateDoudianEditUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw Error('仅允许打开受信任的抖店商品编辑页链接');
  }
  const keys = [...parsed.searchParams.keys()];
  const productId = parsed.searchParams.get('product_id') ?? '';
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'fxg.jinritemai.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/ffa/g/create' ||
    parsed.hash !== '' ||
    keys.length !== 1 ||
    keys[0] !== 'product_id' ||
    !/^\d{1,40}$/.test(productId)
  ) {
    throw Error('仅允许打开受信任的抖店商品编辑页链接');
  }
  return `https://fxg.jinritemai.com/ffa/g/create?product_id=${productId}`;
}

/** Resolve only renderer URLs, never mutate persisted caseImage/posterImages state. */
/** 解析绘图所需的本机素材地址，持久化字段仍保留原始路径。 */
export function resolveWorkbenchAsset(url: string, origin?: string): string {
  if (url.startsWith('/assets/')) return '/workbench' + url;
  if (assetPath(url) && origin) return origin.replace(/\/$/, '') + url;
  return url;
}

/** 仅在图片读取时把迁移后的内容摘要映射到独立原生协议，不改业务文档。 */
export function resolveNasWorkbenchAsset(url: string, origin: string, shop?: string): string {
  const match=/^\/uploads\/([0-9a-f]{64}\.(?:png|jpg|jpeg))$/.exec(url);
  if(match){
    const scoped=shop&&/^(?:intel|gigabyte|jonsbo)$/.test(shop);
    // 浏览器可能复用同文档内的 IMG；随机读取标识只留在本机协议，不进入 NAS 请求。
    return origin+'/images/'+match[1]+(scoped?'?shop_id='+shop+'&image_request='+crypto.randomUUID():'');
  }
  if(url.startsWith(origin+'/images/') || /^(?:blob:|data:image\/|\/workbench\/assets\/)/.test(url))return url;
  if(url.startsWith('/assets/'))return '/workbench'+url;
  return '/workbench/nas-asset-unavailable';
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('请求已取消', 'AbortError');
}

/** 在异步 IPC 与取消信号间竞争，并在结束后移除监听。 */
async function abortable<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let listener: (() => void) | undefined;
  const canceled = new Promise<never>((_, reject) => {
    listener = () => reject(abortError(signal));
    signal.addEventListener('abort', listener, { once: true });
  });
  try { return await Promise.race([task(), canceled]); }
  finally { if (listener) signal.removeEventListener('abort', listener); }
}

function inputUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return 'url' in input ? input.url : input.href;
}

function nativeAssetOrigin(): string {
  return /Windows|Android/.test(globalThis.navigator?.userAgent ?? '')
    ? 'http://workbench-asset.localhost' : 'workbench-asset://localhost';
}

/** Install before importing app.js. A browser preview uses the explicit Vite local provider. */
/** 每份文档只安装一次；iframe 重载复用 WindowProxy，但新 Document 必须重新桥接。 */
export function installWorkbenchBridge(targetWindow: Window, options: WorkbenchBridgeOptions = {}): Promise<void> {
  const documentKey = targetWindow.document ?? targetWindow;
  const installed = installations.get(documentKey);
  if (installed) return installed;
  const pending = install(targetWindow as WorkbenchWindow, options);
  installations.set(documentKey, pending);
  pending.catch(() => installations.delete(documentKey));
  return pending;
}

/** 按运行环境安装请求与图片解析适配，原有浏览器行为只在明确路由范围内被接管。 */
async function install(targetWindow: WorkbenchWindow, options: WorkbenchBridgeOptions): Promise<void> {
  const native = options.native ?? Boolean(options.invoke || '__TAURI_INTERNALS__' in globalThis);
  const invoke: WorkbenchInvoke | undefined = options.invoke ?? (native ? tauriInvoke : undefined);
  const originalFetch = targetWindow.fetch.bind(targetWindow);
  const nasMain=options.nasMain??(new URLSearchParams(targetWindow.location.search).get('workspace')==='nas');
  const independentPrice=nasMain&&new URLSearchParams(targetWindow.location.search).get('window')==='price-profit';
  const origin = native ? options.assetOrigin ?? nativeAssetOrigin() : undefined;
  const nasOrigin=/Windows|Android/.test(globalThis.navigator?.userAgent??'')?'http://nas-workbench-asset.localhost':'nas-workbench-asset://localhost';
  targetWindow.resolveWorkbenchAsset = (url,shop) => nasMain?resolveNasWorkbenchAsset(url,nasOrigin,
    shop??(targetWindow.document?.querySelector<HTMLSelectElement>('#shop-picker')?.value||
      new URLSearchParams(targetWindow.location.search).get('shop')||undefined)):resolveWorkbenchAsset(url, origin);

  // 两个编辑窗共用 NAS 桥，仅跨窗导航和通知需要单独命令。
  if (nasMain && invoke) targetWindow.workbenchPriceWindow = {
    open: shop => invoke<void>('open_price_profit_window', {shop}),
    updated: update => invoke<void>('broadcast_workbench_updated', {update}),
    locate: payload => invoke<void>('focus_main_and_locate', {payload}),
  };
  targetWindow.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(inputUrl(input), targetWindow.location.href);
    // Only this frame's local routes are adapted. No unrelated website request becomes a local API call.
    if (url.origin !== targetWindow.location.origin) return originalFetch(input, init);
    let path = url.pathname;
    const nasIdentity=nasMain&&path==='/api/native-nas-identity/logout';
    const nasUpload=nasMain&&path==='/api/native-nas/upload';
    const nasErp=nasMain&&path==='/api/native-nas/erp-read';
    // 在路由入口总拦截旧数据库、ERP、云同步和本机素材；即使误触旧按钮也不会调用旧 IPC。
    if(nasMain&&(path==='/catalog.json'||assetPath(path)||path.startsWith('/api/'))&&
      !path.startsWith('/api/native-nas/')&&!nasIdentity)return errorResponse('服务端工作区不提供此本机功能',403);
    if (path === '/catalog.json') {
      // 真实配件目录只在本机 data 中读取，发布程序仅内置空目录。
      if (!invoke) return originalFetch(new URL('/workbench/catalog.json' + url.search, url).href, init);
      path = '/api/catalog';
    }
    if (path.startsWith('/assets/')) {
      return originalFetch(new URL('/workbench' + path + url.search, url).href, init);
    }
    if (!path.startsWith('/api/') && !assetPath(path)) return originalFetch(input, init);
    const request = new Request(typeof input === 'object' && 'url' in input ? input : url.href, init);
    if(nasIdentity&&(request.method!=='POST'||url.search||!invoke))return errorResponse('服务端账号操作无效',400);
    const unavailable = unavailableWorkbenchOperation(path, request.method);
    if (request.signal.aborted) throw abortError(request.signal);
    if (unavailable) return errorResponse(unavailable);
    if (isSqlSyncRoute(path, request.method) && url.search) return errorResponse('公司数据库接口不接受 URL 参数', 400);
    const cloud = path.startsWith('/api/native-cloud/');
    const nas = path.startsWith('/api/native-nas/');
    const cloudAction = cloud ? path.slice('/api/native-cloud/'.length) : '';
    if (cloud && (!CLOUD_ACTIONS.has(cloudAction) || url.search || request.method !== 'POST')) return errorResponse('云同步接口参数或方法无效', 400);
    if (cloud && !invoke) return errorResponse('请在 Windows 工作台中使用成员登录与云同步');
    if (nas && !invoke) return new Response(JSON.stringify({ok:false,error:'NAS_NOT_CONFIGURED',configured:false}), {status:400,headers:JSON_HEADERS});
    if (!invoke) return originalFetch(input, init);
    const localSave = request.method === 'POST' && ['/api/state', '/api/configs/batch', '/api/configs/patch'].includes(path);
    const finishWait = localSave ? diagnostics.begin('local-save-wait') : undefined;
    try { return await abortable(request.signal, async () => {
      if (assetPath(path)) {
        if (!['GET', 'HEAD'].includes(request.method)) return errorResponse('本地素材只支持读取', 405);
        let asset: WorkbenchAsset;
        try { asset = await invoke<WorkbenchAsset>('workbench_read_asset', { path }); }
        catch (error) { return errorResponse(String(error), 404); }
        if (!asset || typeof asset.mime !== 'string' || typeof asset.base64 !== 'string') {
          return errorResponse('本地素材返回格式无效', 502);
        }
        const bytes = Uint8Array.from(atob(asset.base64), char => char.charCodeAt(0));
        return new Response(request.method === 'HEAD' ? null : bytes, {
          status: 200, headers: { 'Content-Type': asset.mime, 'Cache-Control': 'no-store' },
        });
      }
      const body = ['GET', 'HEAD'].includes(request.method) ? null : await request.text();
      // Reading a POST body can yield; an abort before native dispatch must not start a save.
      if (request.signal.aborted) throw abortError(request.signal);
      let result: WorkbenchResponse;
      const sql = isSqlSyncRoute(path, request.method);
      // Credentials belong in the body only. SQL routes do not accept query parameters.
      try {
        if(nasUpload){
          const sampleScope=url.searchParams.get('sample_scope');
          if(request.method!=='POST'||url.search&&([...url.searchParams].length!==1||!sampleScope||!/^[a-f0-9]{64}$/.test(sampleScope))||!body)
            return errorResponse('服务端图片请求无效',400);
          const owner=request.headers.get('x-workbench-nas-owner');
          if(!owner)return errorResponse('服务端图片请求缺少已确认的身份',403);
          const expectedActor:unknown=JSON.parse(decodeURIComponent(owner));
          const image=JSON.parse(body) as {mime?:unknown;operationId?:unknown;base64?:unknown;shopId?:unknown};
          if(typeof image.mime!=='string'||typeof image.operationId!=='string'||typeof image.base64!=='string')
            return errorResponse('服务端图片请求无效',400);
          result=await invoke<WorkbenchResponse>('nas_upload_request',{mime:image.mime,operationId:image.operationId,base64:image.base64,shopId:image.shopId??'intel',expectedActor,sampleScope});
        } else if(nasErp){
          if(request.method!=='POST'||url.search||!body)return errorResponse('服务端 ERP 只读请求无效',400);
          const owner=request.headers.get('x-workbench-nas-owner');
          if(!owner)return errorResponse('服务端 ERP 请求缺少已确认的身份',403);
          const input=JSON.parse(body) as {kind?:unknown;goodsIds?:unknown;connection?:unknown;shopId?:unknown;requireSyncSnapshot?:unknown};
          if(!['erp','erp-saved','erp-status','erp-clear','erp-form','erp-catalog','tax-file','tax-status','tax-choose','tax-read','tax-current','quote-file'].includes(String(input.kind))||!Array.isArray(input.goodsIds))
            return errorResponse('服务端 ERP 查询范围无效',400);
          // 连接表单只交给本机命令，不能进入 NAS HTTP 请求或诊断记录。
          result=await invoke<WorkbenchResponse>('nas_erp_read',{kind:input.kind,goodsIds:input.goodsIds,shopId:input.shopId??'intel',connection:input.connection??null,expectedActor:JSON.parse(decodeURIComponent(owner)),...(input.requireSyncSnapshot===true?{requireSyncSnapshot:true}:{})});
        } else if(nasIdentity){
          result=await invoke<WorkbenchResponse>('nas_identity_request',{action:'logout',payloadJson:'{}'});
        } else if (nas) {
          const route = path.slice('/api/native-nas'.length) + url.search;
          const owner = request.headers.get('x-workbench-nas-owner');
          const expectedActor: unknown = owner ? JSON.parse(decodeURIComponent(owner)) : null;
          const args = { method: request.method, route, body, expectedActor };
          const startup = (init as RequestInit & {nasStartupRead?: boolean} | undefined)?.nasStartupRead;
          if (startup && request.method === 'GET' &&
              /^\/api\/v1\/(me|operations\/workspace-(index|catalog))$/.test(path.slice('/api/native-nas'.length))) {
            // 每次尝试单独编号。关闭 iframe 或前端超时也要撤销 Rust 正在读取的 HTTP。
            const startupId = crypto.randomUUID();
            const cancel = () => { void invoke('nas_cancel_startup', {startupId}).catch(() => {}); };
            request.signal.addEventListener('abort', cancel, {once:true});
            try {
              result = await invoke<WorkbenchResponse>('nas_native_request', {...args, startupId});
            } finally {
              request.signal.removeEventListener('abort', cancel);
            }
          } else {
            result = await invoke<WorkbenchResponse>('nas_native_request', args);
          }
        } else if (cloud) {
          // Large snapshots are parsed by Rust/worker, never by the UI thread.
          result = await trackDiagnostic(cloudDiagnosticStage(cloudAction, body || ''), () => invoke<WorkbenchResponse>('cloud_native_json_request', { action: cloudAction, payloadJson: body || '{}' }));
        } else result = await trackDiagnostic(sql ? 'sql-request' : localSave ? 'local-save' : 'local-request', () => invoke<WorkbenchResponse>(sql ? 'sql_sync_request' : 'workbench_request', { method: request.method, path: path + url.search, body }));
      }
      catch (error) { return errorResponse(cloud ? '云同步接口调用失败，本机修改已保留' : sql ? '公司数据库接口调用失败，请检查连接后重试' : '本机接口调用失败：' + String(error)); }
      if (!result || !Number.isInteger(result.status) || result.status < 200 || result.status > 599 || typeof result.body !== 'string') {
        return errorResponse('本机接口返回格式无效，未确认保存成功', 502);
      }
      return new Response([204, 205, 304].includes(result.status) ? null : result.body,
        { status: result.status, headers: JSON_HEADERS });
    }); } catch (error) { finishWait?.(error); throw error; }
    finally { finishWait?.(); }
  };

  // Native batch export preserves the old file contract; a failed native command rejects visibly.
  // Browser preview has no pywebview bridge, so the existing browser ZIP download remains active.
  if (invoke) {
    // 仅在启用详情图定位/自动换图测试版的主窗口安装窄接口，未启用特性时不暴露命令。
    if (nasMain && !independentPrice && (import.meta as ImportMeta & {env:Record<string,string>}).env?.VITE_DETAIL_LAB === '1') {
      const detailLabImgOrigin = /Windows|Android/.test(globalThis.navigator?.userAgent ?? '')
        ? 'http://detail-lab-img.localhost' : 'detail-lab-img://localhost';
      // 详情图由原生协议限定来源，跳过 NAS 图片哈希解析。
      const resolve = targetWindow.resolveWorkbenchAsset;
      targetWindow.resolveWorkbenchAsset = (url,shop) =>
        url.startsWith(detailLabImgOrigin + '/thumb?') ? url : resolve(url,shop);
      Object.assign(targetWindow,{
        detailLab:(input:unknown)=>invoke('detail_lab',{input}),
        // 工作台 iframe 内无全局 __TAURI__，仅通过窄桥转发换图实时进度事件。
        detailLabListenProgress:(handler:(payload:unknown)=>void)=>tauriListen('detail-replace-progress',event=>handler(event.payload)),
        // 正式主窗口 WebView2 网络隔离，抖店缩略图统一经受限原生协议代理拉取。
        detailLabBridgeEvents:async(request:(v:unknown)=>void,result:(v:unknown)=>void)=>{
          // 每次重载工作台 iframe 时注销旧处理器，避免跨店重复响应。
          const cancel=await Promise.all([tauriListen('detail-bridge-request',e=>request(e.payload)),tauriListen('detail-bridge-result',e=>result(e.payload))]);
          targetWindow.addEventListener('unload',()=>cancel.forEach(stop=>stop()),{once:true});
        },
        detailLabThumbUrl:(rawUrl:string)=>detailLabImgOrigin+'/thumb?url='+encodeURIComponent(rawUrl),
        // 仅放行抖店商品编辑页白名单，通过系统默认浏览器打开，不放宽通用外链权限。
        detailLabOpenDoudianEdit:async(rawUrl:string)=>{
          const safeUrl=validateDoudianEditUrl(rawUrl);
          if(options.invoke)await invoke('plugin:opener|open_url',{url:safeUrl});
          else await tauriOpenUrl(safeUrl);
          return {ok:true,url:safeUrl};
        },
      });
    }
    if (!independentPrice) {
      // 主工作台通用桌面悬浮任务窗桥接，独立价格窗不覆盖主窗汇总状态。
      targetWindow.workbenchFloatingTasks = {
        sync: snapshot => invoke<void>('floating_tasks_sync', { snapshot }),
        listenAction: async handler => {
          const unlisten = await tauriListen('floating-tasks:action', event => handler(event.payload), { target: 'main' });
          targetWindow.addEventListener('unload', () => unlisten(), { once: true });
          return unlisten;
        },
      };
    }
    // 只开放固定的公司商品命令，凭据和请求地址留在原生层。
    (targetWindow as Window & {workbenchCompanyProduct?: (input:Record<string,unknown>)=>Promise<unknown>}).workbenchCompanyProduct =
      input => invoke('company_saved_product',input);
    (targetWindow as Window & {workbenchCompanyInventory?: (input:unknown)=>Promise<WorkbenchResponse>}).workbenchCompanyInventory =
      input => invoke('cq360_inventory_page', input as Record<string,unknown>);
    // 维护表在桌面 iframe 内沿用当前宿主，只开放固定命令。
    // 指纹核验与完整读表分别暴露，写回既有预览时无需重复传输整表。
    const sheetCommands = new Set(['status', 'pick_file', 'read', 'verify', 'publish', 'sales_settle', 'open'].map(action => 'lite_maintenance_' + action));
    targetWindow.workbenchLiteMaintenance = (command, args) => {
      if (!sheetCommands.has(command)) return Promise.reject(Error('未知的轻量维护表操作'));
      return invoke(command, args);
    };
    if (!independentPrice && typeof targetWindow.setInterval === 'function') installAgentBridge(targetWindow, invoke);
    // 导出不排队等待同步锁，卡住时仍能保存当前运行阶段。
    targetWindow.workbenchExportDiagnostics = () => exportDiagnostics(invoke);
    // 仅通过固定原生会话协议访问本机 ERP，页面不能指定适配器路径或远端地址。
    (targetWindow as Window & {workbenchErpRequest?: (input:unknown)=>Promise<unknown>}).workbenchErpRequest = input => invoke('erp_session_request',{input});
    // 工作台只能检查或安装受信任通道的组件，下载位置由原生层决定。
    (targetWindow as Window & {workbenchErpRuntime?: (action:'check'|'install')=>Promise<unknown>}).workbenchErpRuntime =
      action => action === 'check' ? invoke('erp_runtime_check') : action === 'install' ? invoke('erp_runtime_install') : Promise.reject(Error('未知组件操作'));
    targetWindow.workbenchDiagnosticText = () => diagnosticText();
    targetWindow.workbenchRecordDiagnostic = (stage, error) => { diagnostics.begin(stage)(error); };
    const testShop = () => (targetWindow as Window & {workbenchAgentShop?:()=>string}).workbenchAgentShop?.();
    const exportArgs = (payload:unknown) => {
      const shop=testShop();
      return shop?{payload,testShopId:shop}:{payload};
    };
    targetWindow.pywebview = { api: {
      // 单文件另存为沿用用户在系统对话框里选择的位置。
      save_export_file: payload => invoke('workbench_save_file', exportArgs(payload)),
      export_image_folder: payload => invoke('workbench_export_folder', exportArgs(payload)),
      export_image_folder_session: payload => invoke('workbench_export_folder', exportArgs(payload))
    } };
  }

  // Markup images need the same runtime URL transformation as detached canvas Image objects.
  // The renderer explicitly calls resolveWorkbenchAsset for detached images and download anchors.
  if (targetWindow.document && typeof MutationObserver !== 'undefined') {
    const rewrite = (element: Element) => {
      if (element.tagName !== 'IMG') return;
      const source = element.getAttribute('src');
      if (!source) return;
      const resolved = targetWindow.resolveWorkbenchAsset!(source);
      // Some renderers already resolve src before inserting markup. They still
      // need CORS when their decoded image is later reused by a canvas.
      if ((nasMain&&resolved.startsWith(nasOrigin+'/images/')||origin && (resolved.startsWith(origin + '/uploads/') || resolved.startsWith(origin + '/saved/'))) && element.getAttribute('crossorigin') !== 'anonymous') {
        element.setAttribute('crossorigin', 'anonymous');
      }
      if (resolved !== source) {
        element.setAttribute('src', resolved);
      }
    };
    const scan = (node: Node) => {
      if (node.nodeType !== 1) return;
      rewrite(node as Element);
      (node as Element).querySelectorAll('img[src]').forEach(rewrite);
    };
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') rewrite(record.target as Element);
        else record.addedNodes.forEach(scan);
      }
    });
    scan(targetWindow.document.documentElement);
    observer.observe(targetWindow.document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    targetWindow.addEventListener('unload', () => observer.disconnect(), { once: true });
  }
}
