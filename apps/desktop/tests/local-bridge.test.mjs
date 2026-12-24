import test from 'node:test';
import assert from 'node:assert/strict';
import { installWorkbenchBridge, resolveWorkbenchAsset, unavailableWorkbenchOperation, validateDoudianEditUrl, LOCAL_WORKBENCH_ROUTES } from '../src/legacy/local-bridge.ts';

// 桌面目录来自本机私有文件，不能误退回内置税价数据；浏览器继续使用空的公开目录。
test('native catalog is read through the local store without fetching bundled business data', async () => {
 const calls=[]; const target=frame(()=>{throw Error('private catalog must not use static fetch');});
 await installWorkbenchBridge(target,{invoke:async(command,args)=>{calls.push({command,args});return {status:200,body:'[{"goodsId":"fixture"}]'};}});
 assert.deepEqual(await (await target.fetch('/catalog.json')).json(),[{goodsId:'fixture'}]);
 assert.equal(calls[0].command,'workbench_request');
 assert.equal(calls[0].args.path,'/api/catalog');
});

function frame(original = async () => new Response('static')) {
  return { location: new URL('http://localhost:1420/workbench/index.html'), fetch: original };
}
test('NAS 桥接不转发本地业务、云同步、ERP、写入或本机原图',async()=>{
 const calls=[],target=frame();
 target.location=new URL('http://localhost:1420/workbench/index.html?workspace=nas');
 await installWorkbenchBridge(target,{invoke:async(command,args)=>{
  calls.push({command,args});return {status:200,body:'{}'};
 }});
 for(const url of ['/api/workspace/index','/api/state','/api/configs/batch','/api/native-cloud/connect','/api/native-cloud/commit','/api/sql-sync/apply','/api/recovery-draft','/catalog.json','/uploads/test.png']){
  assert.equal((await target.fetch(url,{method:'POST',body:'{}'})).status,403,url);
 }
 assert.equal(calls.length,0);
 const id='a'.repeat(64);
 assert.match(target.resolveWorkbenchAsset('/uploads/'+id+'.png'),new RegExp('/images/'+id+'\\.png$'));
 assert.equal(target.resolveWorkbenchAsset('/saved/local.png'),'/workbench/nas-asset-unavailable');
 assert.equal(target.detailLabThumbUrl,undefined);
 assert.equal(target.detailLabOpenDoudianEdit,undefined);
 assert.equal(
  target.resolveWorkbenchAsset('http://detail-lab-img.localhost/thumb?url=https%3A%2F%2Fp3-aio.ecombdimg.com%2Fa.png'),
  '/workbench/nas-asset-unavailable'
 );
 await target.fetch('/api/native-nas/api/v1/operations/workspace-index');
 assert.equal(calls[0].command,'nas_native_request');
});

test('NAS ERP 候选搜索携带当前店与身份交给原生命令',async()=>{
 const target=frame(),calls=[],actor=['test-workspace','test-operator'];
 target.location=new URL('http://localhost:1420/workbench/index.html?workspace=nas');
 await installWorkbenchBridge(target,{invoke:async(command,args)=>{
  calls.push({command,args});return {status:200,body:'{"ok":true}'};
 }});
 const options={method:'POST',body:JSON.stringify({kind:'erp-catalog',goodsIds:[],shopId:'jonsbo'})};
 const path='/api/native-nas/erp-read';
 assert.equal((await target.fetch(path,options)).status,403);
 const headers={'x-workbench-nas-owner':encodeURIComponent(JSON.stringify(actor))};
 assert.equal((await target.fetch(path,{...options,headers})).status,200);
 assert.deepEqual(calls,[{command:'nas_erp_read',args:{kind:'erp-catalog',goodsIds:[],shopId:'jonsbo',connection:null,expectedActor:actor}}]);
});

test('输出源另存为将文件名和字节转发到单文件命令',async()=>{
 const target=frame(),payload={defaultName:'样例.xlsx',base64:'YQ=='};
 await installWorkbenchBridge(target,{invoke:async(command,args)=>{assert.equal(command,'workbench_save_file');assert.deepEqual(args,{payload});return {ok:true};}});
 assert.deepEqual(await target.pywebview.api.save_export_file(payload),{ok:true});
});

test('分批导出桥接逐次传递会话阶段，不拼接整批图片',async()=>{
 const calls=[],target=frame();
 await installWorkbenchBridge(target,{invoke:async(command,args)=>{calls.push({command,args});return {ok:true,token:'test',files:[]};}});
 for(const payload of [{phase:'begin',name:'测试'},{phase:'append',token:'test',files:[{name:'1_配置1.png',base64:'cG5n'}]},{phase:'finish',token:'test'}]){
  await target.pywebview.api.export_image_folder_session(payload);
 }
 assert.deepEqual(calls.map(c=>c.command),Array(3).fill('workbench_export_folder'));
 assert.deepEqual(calls.map(c=>c.args.payload.phase),['begin','append','finish']);
 assert.equal(calls[0].args.payload.files,undefined);assert.equal(calls[2].args.payload.files,undefined);
});

test('native markup CORS covers relative and already resolved material URLs',async()=>{
 const old=globalThis.MutationObserver;
 globalThis.MutationObserver=class{observe(){}disconnect(){}};
 const origin='http://workbench-asset.localhost';
 const images=['/uploads/a.png',origin+'/uploads/b.png',origin+'/saved/c.png','https://example.org/remote.png'].map(src=>({tagName:'IMG',attributes:{src},getAttribute(name){return this.attributes[name]??null;},setAttribute(name,value){this.attributes[name]=value;}}));
 const target=frame();target.document={documentElement:{nodeType:1,tagName:'HTML',querySelectorAll:()=>images}};target.addEventListener=()=>{};
 try{
  await installWorkbenchBridge(target,{invoke:async()=>{},assetOrigin:origin});
  assert.equal(images[0].attributes.src,origin+'/uploads/a.png');
  for(const image of images.slice(0,3))assert.equal(image.attributes.crossorigin,'anonymous');
  assert.equal(images[3].attributes.crossorigin,undefined);
 }finally{if(old===undefined)delete globalThis.MutationObserver;else globalThis.MutationObserver=old;}
});

test('native cloud is POST-only with no query credentials and preserves CAS errors', async () => {
 const calls=[],target=frame();await installWorkbenchBridge(target,{invoke:async(command,args)=>{calls.push({command,args});return{status:409,body:'{"error":"stale"}'};}});
 const response=await target.fetch('/api/native-cloud/commit',{method:'POST',body:'{"cloudVersion":4}'});
 assert.equal(response.status,409);assert.deepEqual(calls,[{command:'cloud_native_json_request',args:{action:'commit',payloadJson:'{"cloudVersion":4}'}}]);
 for(const path of ['/api/native-cloud/login?password=test','/api/native-cloud/unknown'])assert.equal((await target.fetch(path,{method:'POST',body:'{}'})).status,400);
 assert.equal((await target.fetch('/api/native-cloud/login')).status,400);
 assert.equal(calls.length,1);
 await target.fetch('/api/native-cloud/connect',{method:'POST',body:'{}'});
 assert.deepEqual(calls[1],{command:'cloud_native_json_request',args:{action:'connect',payloadJson:'{}'}});
 const browser=frame(()=>{throw Error('must not send login to dev server');});await installWorkbenchBridge(browser,{native:false});assert.equal((await browser.fetch('/api/native-cloud/login',{method:'POST',body:'{}'})).status,503);
});

test('native state writes preserve exact payload, status and backend error', async () => {
  const calls = [];
  const target = frame();
  await installWorkbenchBridge(target, { invoke: async (command, args) => {
    calls.push({ command, args });
    return { status: 409, body: '{"error":"修改冲突","conflicts":["price"]}' };
  } });
  const payload = '{"baseRevision":7,"configs":[{"id":"a","price":8799.01}]}';
  const response = await target.fetch('/api/state', { method: 'POST', body: payload });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: '修改冲突', conflicts: ['price'] });
  assert.deepEqual(calls, [{ command: 'workbench_request', args: { method: 'POST', path: '/api/state', body: payload } }]);
});

test('Request input, local unknown routes and history queries preserve contracts', async () => {
  const calls = [];
  const target = frame();
  await installWorkbenchBridge(target, { invoke: async (command, args) => {
    calls.push({ command, args }); return { status: 404, body: '{"error":"未实现"}' };
  } });
  await target.fetch(new Request('http://localhost:1420/api/versions/preview', { method: 'POST', body: '{"id":"v1"}' }));
  const response = await target.fetch('/api/unknown?before=7');
  assert.equal(response.status, 404);
  assert.equal(calls[0].args.body, '{"id":"v1"}');
  assert.equal(calls[1].args.path, '/api/unknown?before=7');
  assert.equal(calls[1].args.body, null);
  assert.ok(LOCAL_WORKBENCH_ROUTES.includes('/api/configs/batch'));
  assert.ok(LOCAL_WORKBENCH_ROUTES.includes('/api/profit/reset'));
});

test('online API operations fail truthfully without native invocation or network', async () => {
  let invoked = 0, fetched = 0;
  const target = frame(async () => { fetched++; throw Error('network forbidden'); });
  await installWorkbenchBridge(target, { invoke: async () => { invoked++; throw Error('should not run'); } });
  for (const path of ['/api/workspace-sync/config', '/api/cloud-sync/run', '/api/sql-sync/product', '/api/sql-sync/forget', '/api/product-sync/start', '/api/erp-sync/start']) {
    const response = await target.fetch(path, { method: 'POST', body: '{}' });
    assert.equal(response.status, 503, path);
    assert.ok((await response.json()).error.length > 10);
  }
  assert.equal(invoked, 0); assert.equal(fetched, 0);
  assert.equal(unavailableWorkbenchOperation('/api/profit/history', 'GET'), null);
  assert.equal(unavailableWorkbenchOperation('/api/profit/start', 'POST'), null);
  assert.equal(unavailableWorkbenchOperation('/api/workspace-sync/local-history', 'POST'), null);
});

test('offline profit start/status/history/reset dispatch exact requests and preserve stale-result errors', async () => {
  const calls = [], target = frame();
  await installWorkbenchBridge(target, { invoke: async (command, args) => {
    calls.push({ command, args });
    return args.path === '/api/profit/reset'
      ? { status: 409, body: '{"error":"这不是当前配置的最新有效结果"}' }
      : { status: 200, body: '{"offline":true,"erpCollected":false}' };
  } });
  for (const [path, payload] of [
    ['/api/profit/start', { requestId: 'profit-idem-1', shopId: 'intel', configIds: ['00123'] }],
    ['/api/profit/status', { shopId: 'intel', runId: 'profit-run' }],
    ['/api/profit/history', { shopId: 'intel' }],
    ['/api/profit/reset', { requestId: 'reset-idem-1', shopId: 'intel', configId: '00123', metric: 'accounting', resultId: 'old-result' }],
  ]) {
    const body = JSON.stringify(payload);
    const response = await target.fetch(path, { method: 'POST', body });
    assert.equal(response.status, path.endsWith('reset') ? 409 : 200);
    assert.deepEqual(calls.at(-1), { command: 'workbench_request', args: { method: 'POST', path, body } });
    if (response.ok) assert.deepEqual(await response.json(), { offline: true, erpCollected: false });
    else assert.match((await response.json()).error, /最新有效结果/);
  }
});

test('company SQL exact routes dispatch dedicated command and preserve real failures', async () => {
  const calls = [];
  const target = frame();
  await installWorkbenchBridge(target, { invoke: async (command, args) => {
    calls.push({ command, args }); return { status: 409, body: '{"error":"预览已过期"}' };
  } });
  for (const [method, path, body] of [
    ['GET', '/api/sql-sync/credentials', null],
    ['GET', '/api/erp-sync/status', null],
    ['POST', '/api/sql-sync/credentials/clear', '{}'],
    ['POST', '/api/sql-sync/preview', '{"settings":{"database":"company"},"password":"fixture","remember":false,"operator":"test"}'],
    ['POST', '/api/sql-sync/apply', '{"id":"p1"}'],
  ]) {
    const response = await target.fetch(path, { method, ...(body === null ? {} : { body }) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: '预览已过期' });
    assert.deepEqual(calls.at(-1), { command: 'sql_sync_request', args: { method, path, body } });
  }
  for (const [method, path] of [['POST', '/api/sql-sync/credentials'], ['GET', '/api/sql-sync/apply'], ['POST', '/api/erp-sync/status']]) {
    assert.equal((await target.fetch(path, { method })).status, 503);
  }
  assert.equal(calls.length, 5);
});

test('SQL browser mode forwards to real provider and rejects credential URL parameters', async () => {
  const calls = [];
  const target = frame(async (input, init) => {
    calls.push({ input, init }); return new Response('{"error":"SQL 未连接"}', { status: 503 });
  });
  await installWorkbenchBridge(target, { native: false });
  assert.equal((await target.fetch('/api/sql-sync/preview', { method: 'POST', body: '{}' })).status, 503);
  assert.equal(calls[0].input, '/api/sql-sync/preview');
  assert.equal((await target.fetch('/api/sql-sync/credentials?password=fixture')).status, 400);
  assert.equal(calls.length, 1);
});

test('SQL failures sanitize native errors and pre-dispatch aborts cannot start an apply', async () => {
  const target = frame(); let calls = 0;
  await installWorkbenchBridge(target, { invoke: async () => { calls++; throw Error('password=fixture'); } });
  const response = await target.fetch('/api/sql-sync/preview', { method: 'POST', body: '{}' });
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /fixture/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(target.fetch('/api/sql-sync/apply', { method: 'POST', body: '{"id":"p1"}', signal: abort.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal((await target.fetch('/api/sql-sync/apply?password=fixture', { method: 'POST', body: '{}' })).status, 400);
  assert.equal(calls, 1);
});

test('browser preview requires a real local provider and forwards save failure', async () => {
  const calls = [];
  const target = frame(async (input, init) => {
    calls.push({ input, init }); return new Response('{"error":"浏览器预览未启用保存"}', { status: 503 });
  });
  await installWorkbenchBridge(target, { native: false });
  const response = await target.fetch('/api/state', { method: 'POST', body: '{}' });
  assert.equal(response.status, 503);
  assert.equal(calls[0].input, '/api/state');
  assert.equal(target.pywebview, undefined);
  assert.equal(target.resolveWorkbenchAsset('/uploads/photo.png'), '/uploads/photo.png');
});

test('catalog and builtin assets use copied static files; unrelated URLs remain untouched', async () => {
  const calls = [];
  const target = frame(async (input) => { calls.push(String(input)); return new Response('[]'); });
  await installWorkbenchBridge(target, { native: false });
  await target.fetch('/catalog.json'); await target.fetch('/assets/aorus-logo.png');
  await target.fetch('/workbench/core.js'); await target.fetch('https://example.org/api/state');
  assert.deepEqual(calls, ['http://localhost:1420/workbench/catalog.json', 'http://localhost:1420/workbench/assets/aorus-logo.png', '/workbench/core.js', 'https://example.org/api/state']);
});

test('native binary reads and renderer asset URLs do not modify stored values', async () => {
  const calls = [];
  const target = frame();
  await installWorkbenchBridge(target, { assetOrigin: 'http://workbench-asset.localhost', invoke: async (command, args) => {
    calls.push({ command, args }); return { mime: 'image/png', base64: 'AAECAw==' };
  } });
  const source = '/uploads/my%20image.png';
  assert.equal(target.resolveWorkbenchAsset(source), 'http://workbench-asset.localhost/uploads/my%20image.png');
  assert.equal(source, '/uploads/my%20image.png');
  assert.equal(resolveWorkbenchAsset('data:image/png;base64,AA==', 'http://workbench-asset.localhost'), 'data:image/png;base64,AA==');
  const response = await target.fetch(source);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 1, 2, 3]);
  assert.deepEqual(calls[0], { command: 'workbench_read_asset', args: { path: source } });
  assert.equal((await target.fetch('/saved/a.png', { method: 'POST' })).status, 405);
});

test('native command failures and malformed receipts never look saved', async () => {
  for (const invoke of [async () => { throw Error('disk full'); }, async () => ({ status: 200 }), async () => ({ status: 0, body: '{}' })]) {
    const target = frame(); await installWorkbenchBridge(target, { invoke });
    const result = await target.fetch('/api/state', { method: 'POST', body: '{}' });
    assert.equal(result.ok, false); assert.match((await result.json()).error, /本机接口/);
  }
});

test('aborted requests cannot dispatch a write; in-flight abortion retains fetch semantics', async () => {
  let count = 0;
  const target = frame();
  await installWorkbenchBridge(target, { invoke: async () => { count++; return new Promise(() => {}); } });
  const first = new AbortController(); first.abort();
  await assert.rejects(target.fetch('/api/state', { method: 'POST', body: '{}', signal: first.signal }), { name: 'AbortError' });
  assert.equal(count, 0);
  const second = new AbortController();
  const pending = target.fetch('/api/state', { signal: second.signal });
  second.abort(); await assert.rejects(pending, { name: 'AbortError' });
});

test('bridge installation is idempotent; folder export sends exact old payload and propagates errors', async () => {
  const calls = [];
  const target = frame();
  const options = { invoke: async (command, args) => { calls.push({ command, args }); throw Error('export unavailable'); } };
  await installWorkbenchBridge(target, options);
  const fetch = target.fetch;
  await installWorkbenchBridge(target, options); assert.equal(target.fetch, fetch);
  const payload = { name: '图片', files: [{ name: '001.png', base64: 'AA==' }] };
  await assert.rejects(target.pywebview.api.export_image_folder(payload), /export unavailable/);
  assert.deepEqual(calls, [{ command: 'workbench_export_folder', args: { payload } }]);
});


test('iframe reload reinstalls native routes for a new document on the same WindowProxy',async()=>{
 const target=frame(async()=>new Response('<!doctype html>'));
 let calls=0;const options={invoke:async()=>{calls++;return {status:200,body:'{"ok":true}'};}};
 target.document={};await installWorkbenchBridge(target,options);
 const initial=target.fetch;await installWorkbenchBridge(target,options);assert.equal(target.fetch,initial);
 target.document={};target.fetch=async()=>new Response('<!doctype html>');
 await installWorkbenchBridge(target,options);
 assert.deepEqual(await (await target.fetch('/api/workspace/index')).json(),{ok:true});assert.equal(calls,1);
});

test('diagnostics skip native version query and stay readable while native calls hang',async()=>{
 const target=frame(),calls=[];let finish;
 await installWorkbenchBridge(target,{invoke:async command=>{calls.push(command);if(command==='plugin:app|version')return new Promise(()=>{});return new Promise(resolve=>{finish=resolve;});}});
 const exported=target.workbenchExportDiagnostics();
 assert.deepEqual(calls,['workbench_export_folder']);
 const text=JSON.parse(target.workbenchDiagnosticText());assert.match(text.version,/^\d+\.\d+\.\d+$/);
 finish({cancelled:true});assert.equal(await exported,'cancelled');
});

test('save timeout records frontend wait separately from a late native save receipt',async()=>{
 const target=frame();let complete,dispatched;
 const ready=new Promise(resolve=>{dispatched=resolve;});
 await installWorkbenchBridge(target,{invoke:async()=>{dispatched();return new Promise(resolve=>{complete=resolve;});}});
 const controller=new AbortController();
 const response=target.fetch('/api/configs/patch',{method:'POST',body:'{}',signal:controller.signal});
 await ready;controller.abort(new DOMException('signal timed out','TimeoutError'));
 await assert.rejects(response,{name:'TimeoutError'});
 let entries=JSON.parse(target.workbenchDiagnosticText()).events;
 assert(entries.some(e=>e.stage==='local-save-wait'&&e.code==='TIMEOUT'));
 assert.equal(entries.findLast(e=>e.stage==='local-save').phase,'running');
 complete({status:200,body:'{"ok":true}'});
 await new Promise(resolve=>setImmediate(resolve));
 entries=JSON.parse(target.workbenchDiagnosticText()).events;
 assert.equal(entries.findLast(e=>e.stage==='local-save').phase,'ok');
 assert.equal(entries.findLast(e=>e.stage==='local-save-wait').code,'TIMEOUT');
});

test('NAS 启动取消发送同一编号，迟到回包不能覆盖新请求',async()=>{
 const target=frame(),controller=new AbortController();
 const started=Promise.withResolvers(),late=Promise.withResolvers();
 const calls=[];
 await installWorkbenchBridge(target,{nasMain:true,invoke:async(command,args)=>{
  calls.push({command,args});
  if(calls.length===1){started.resolve();return late.promise;}
  return {status:200,body:'{"ok":true}'};
 }});
 const path='/api/native-nas/api/v1/me';
 const previous=assert.rejects(target.fetch(path,{signal:controller.signal,nasStartupRead:true}),{name:'AbortError'});
 await started.promise;
 controller.abort();
 await previous;
 const second=new AbortController();
 const next=await target.fetch(path,{signal:second.signal,nasStartupRead:true});
 second.abort();
 late.resolve({status:401,body:'{"ok":false,"error":"UNAUTHENTICATED"}'});
 assert.deepEqual(await next.json(),{ok:true});
 assert.deepEqual(calls.map(c=>c.command),['nas_native_request','nas_cancel_startup','nas_native_request']);
 assert.match(calls[0].args.startupId,/^[a-f0-9-]{36}$/);
 assert.deepEqual(calls[1].args,{startupId:calls[0].args.startupId});
 assert.notEqual(calls[0].args.startupId,calls[2].args.startupId);
});

test('普通读取和写入不接入启动取消通道',async()=>{
 const calls=[],target=frame();
 await installWorkbenchBridge(target,{nasMain:true,invoke:async(command,args)=>{
  calls.push({command,args});
  return {status:200,body:'{}'};
 }});
 for(const [route,method,nasStartupRead] of [['me','GET',false],['operations/workspace/activity','GET',true],
  ['operations/workspace/configurations','POST',true]]){
  await target.fetch('/api/native-nas/api/v1/'+route,{method,nasStartupRead,...(method==='POST'?{body:'{}'}:{})});
 }
 assert.equal(calls.length,3);
 assert.ok(calls.every(c=>c.command==='nas_native_request'&&!Object.hasOwn(c.args,'startupId')));
});

test('轻量维护表发布和 ERP 写入或同步超时只下发一次原生命令',async()=>{
 const target=frame(),calls=[];
 await installWorkbenchBridge(target,{nasMain:true,invoke:async(command,args)=>{
  calls.push([command,args.input?.action]);
  throw Error('REQUEST_TIMEOUT');
 }});
 await assert.rejects(target.workbenchLiteMaintenance('lite_maintenance_publish',{}),/REQUEST_TIMEOUT/);
 for(const action of ['match_execute','query_goods'])await assert.rejects(target.workbenchErpRequest({action}),/REQUEST_TIMEOUT/);
 assert.deepEqual(calls,[['lite_maintenance_publish',undefined],['erp_session_request','match_execute'],['erp_session_request','query_goods']]);
});

test('详情图定位外链白名单仅放行固定抖店商品编辑页纯数字 product_id',()=>{
 assert.equal(
  validateDoudianEditUrl('https://fxg.jinritemai.com/ffa/g/create?product_id=3836915120076881935'),
  'https://fxg.jinritemai.com/ffa/g/create?product_id=3836915120076881935'
 );
 for(const bad of [
  '',
  'http://fxg.jinritemai.com/ffa/g/create?product_id=123',
  'https://fxg.jinritemai.com/ffa/g/create?product_id=abc',
  'https://fxg.jinritemai.com/ffa/g/create?product_id=123&extra=1',
  'https://fxg.jinritemai.com/ffa/g/list?product_id=123',
  'https://evil.example/ffa/g/create?product_id=123',
  'https://user@fxg.jinritemai.com/ffa/g/create?product_id=123',
  'https://fxg.jinritemai.com:8443/ffa/g/create?product_id=123',
  'https://fxg.jinritemai.com/ffa/g/create?product_id=123#frag',
  'javascript:alert(1)',
  'file:///C:/Windows/System32/cmd.exe'
 ]){
  assert.throws(()=>validateDoudianEditUrl(bad),/受信任的抖店商品编辑页/,bad);
 }
});
