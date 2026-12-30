import assert from 'node:assert/strict';
import {createServer, request} from 'node:https';
import test, {before, after} from 'node:test';
import {checkServerIdentity} from 'node:tls';
import {createWebServer} from '../server.mjs';
import {close, listen, tlsFixture} from './tls-fixture.mjs';

const origin = 'https://127.0.0.1';
const deployment = 'web-lite-unit';
const proxy = '/api/native-nas/api/v1';
const ops = proxy + '/operations';
const credentials = {username: 'member', password: 'synthetic-secret'};
const access = index => 'nasa_' + String(index).repeat(43);
const refresh = index => 'nasr_' + String(index).repeat(43);
const tokens = (index, expiry) => ({ok: true, token_type: 'Bearer', sub: 'actor',
  access_token: access(index), refresh_token: refresh(index), expires_in: expiry});
const profile = {ok: true, uid: 'actor', workspace_id: 'test-workspace', deployment_id: deployment,
  shops: [{shop_id: 'intel', role: 'operations'}], shop_capabilities: {intel: {data_source: 'intel_live'}}};
const calls = [];
const conflict = {ok: false, error: 'DEPENDENCY_CONFLICT', details: {goods_id: '100001', current_version: '42'}};
let upstream, bff, address, tls, currentProfile, loginExpiry, invalidRefresh, businessResponse;
let lastRefresh = 0;

before(async () => {
  tls = await tlsFixture();
  upstream = createServer({cert: tls.cert, key: tls.key}, async (req, res) => {
    const pieces = [];
    for await (const chunk of req) pieces.push(chunk);
    const text = Buffer.concat(pieces).toString(), data = text ? JSON.parse(text) : null;
    calls.push({method: req.method, url: req.url, headers: req.headers, data});
    const send = (status, value) => {
      res.writeHead(status, {'content-type': 'application/json', 'set-cookie': 'upstream=hidden'});
      res.end(JSON.stringify(value));
    };
    if (req.url === '/api/v1/auth/login') return send(200, tokens(1, loginExpiry));
    if (req.url === '/api/v1/auth/refresh') {
      lastRefresh++;
      await new Promise(resolve => setTimeout(resolve, 40));
      return invalidRefresh ? send(401, {ok: false, error: 'UNAUTHENTICATED'}) : send(200, tokens(2, 7200));
    }
    if (req.url === '/api/v1/auth/session') return send(200, {ok: true, uid: 'actor', workspaceId: 'test-workspace', name: '测试成员'});
    if (req.url === '/api/v1/auth/logout') return send(200, {ok: true});
    if (req.url === '/api/v1/me') return send(200, currentProfile);
    const result = businessResponse ?? [200, {ok: true, data: {received: data}}];
    return send(...result);
  });
  const nasOrigin = await listen(upstream);
  bff = await createWebServer({...tls.env, WEB_ORIGIN: origin, NAS_API_ORIGIN: nasOrigin, NAS_DEPLOYMENT_ID: deployment});
  address = await listen(bff);
});

after(async () => {
  if (bff) await close(bff);
  if (upstream) await close(upstream);
});

function send(url, {method = 'GET', sid, body, host = '127.0.0.1', source = origin, headers = {}} = {}) {
  const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(address + url, {ca: tls.cert, method, checkServerIdentity: (_, cert) => checkServerIdentity('127.0.0.1', cert), headers: {host,
      ...(source && {origin: source}), ...(sid && {cookie: sid}),
      ...(payload && {'content-type': 'application/json', 'content-length': payload.length}), ...headers}}, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const content = Buffer.concat(chunks).toString();
      resolve({status: res.statusCode, headers: res.headers, body: JSON.parse(content)});
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const signIn = options => send('/api/web-auth/login', {method: 'POST', body: credentials, ...options});
const cookie = reply => reply.headers['set-cookie'][0].split(';')[0];
const issued = async options => {
  currentProfile = profile;
  loginExpiry = options?.expiry ?? 7200;
  invalidRefresh = options?.invalidRefresh ?? false;
  businessResponse = null;
  const reply = await signIn();
  assert.equal(reply.status, 200);
  return cookie(reply);
};

test('登录核对部署、成员和运营权限，Cookie 仅包含不透明会话号', async () => {
  currentProfile = profile;
  loginExpiry = 7200;
  const first = calls.length;
  const reply = await signIn({headers: {authorization: 'Bearer browser-token', 'x-workbench-deployment': 'bogus'}});
  assert.equal(reply.status, 200);
  const set = reply.headers['set-cookie'][0];
  assert.match(set, /^__Host-diy-web-session=[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=28800$/);
  assert.deepEqual(reply.body, {ok: true, authenticated: true, uid: 'actor', name: '测试成员',
    workspace_id: 'test-workspace', shops: profile.shops, shop_capabilities: profile.shop_capabilities});
  assert.equal(calls[first].headers.origin, undefined);
  assert.equal(calls[first].headers.authorization, undefined);
  assert.equal(calls[first].headers['x-workbench-deployment'], deployment);
  assert.deepEqual(calls[first].data, credentials);
  assert.deepEqual((await send('/api/web-auth/session', {sid: cookie(reply)})).body, reply.body);
});

test('无运营权限、错误部署与错误令牌主体均拒绝并撤销 NAS 会话', async () => {
  for (const changed of [{shops: [{shop_id: 'intel', role: 'sales'}]}, {deployment_id: 'other'}, {uid: 'other'}]) {
    currentProfile = {...profile, ...changed};
    const reply = await signIn();
    assert.equal(reply.status, 403);
    assert.equal(reply.headers['set-cookie'], undefined);
    assert.equal(calls.at(-1).url, '/api/v1/auth/logout');
  }
});

test('并发会话检查与业务写共用一次 refresh，正文及冲突错误只传一次', async () => {
  const sid = await issued({expiry: 1});
  const first = calls.length, before = lastRefresh;
  businessResponse = [409, conflict];
  const body = {operation_id: 'synthetic', document: {id: 'one'}};
  const [a, b, write] = await Promise.all([
    send('/api/web-auth/session', {sid}), send('/api/web-auth/session', {sid}),
    send(ops + '/configurations/one?shop_id=intel', {sid, method: 'PUT', body}),
  ]);
  assert.equal(lastRefresh - before, 1);
  assert.ok(a.body.authenticated && b.body.authenticated);
  assert.equal(write.status, 409);
  assert.deepEqual(write.body, conflict);
  assert.equal(write.headers['set-cookie'], undefined);
  const requests = calls.slice(first), refreshRequest = requests.find(row => row.url.endsWith('/refresh'));
  assert.deepEqual(refreshRequest.data, {grant_type: 'refresh_token', refresh_token: refresh(1)});
  const writes = requests.filter(row => row.method === 'PUT');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].data, body);
  assert.equal(writes[0].headers.authorization, 'Bearer ' + access(2));
  assert.equal(writes[0].headers.cookie, undefined);
  assert.equal(writes[0].headers.origin, undefined);
});

test('两条退出入口撤销服务端会话并让旧 Cookie 失效', async () => {
  for (const path of ['/api/web-auth/logout', '/api/native-nas-identity/logout']) {
    const sid = await issued();
    const reply = await send(path, {method: 'POST', sid, body: {}});
    assert.deepEqual(reply.body, {ok: true, nas_session_revoked: true});
    assert.match(reply.headers['set-cookie'][0], /Max-Age=0$/);
    assert.equal(calls.at(-1).url, '/api/v1/auth/logout');
    assert.deepEqual(calls.at(-1).data, {refresh_token: refresh(1)});
    assert.deepEqual((await send('/api/web-auth/session', {sid})).body, {ok: true, authenticated: false});
    assert.equal((await send(ops + '/workspace-index', {sid})).status, 401);
  }
});

test('轮换被拒绝后立即移除浏览器会话', async () => {
  const sid = await issued({expiry: 1, invalidRefresh: true});
  assert.equal((await send('/api/web-auth/session', {sid})).status, 401);
  assert.deepEqual((await send('/api/web-auth/session', {sid})).body, {ok: true, authenticated: false});
});

test('Origin 和 Host 严格校验，错误请求不接触上游', async () => {
  const sid = await issued(), count = calls.length;
  for (const source of [null, 'null', 'https://evil.invalid', origin + ':444']) {
    assert.equal((await signIn({source})).body.error, 'INVALID_ORIGIN');
    assert.equal((await send(ops + '/configurations/one', {source, sid, method: 'PUT', body: {}})).status, 403);
    assert.equal((await send('/api/web-auth/logout', {source, sid, method: 'POST', body: {}})).status, 403);
  }
  assert.equal((await send('/healthz', {host: 'other.example'})).status, 421);
  assert.equal((await send('/healthz', {host: '127.0.0.1:1234'})).status, 421);
  assert.equal(calls.length, count);
});

test('新 Cookie 不能代表旧工作区或账号继续提交', async () => {
  const sid = await issued(), first = calls.length;
  for (const owner of ['bad', '["test-workspace","someone-else"]', '["other","actor"]', '["test-workspace","actor","extra"]']) {
    const reply = await send(ops + '/configurations/one', {
      sid, method: 'PUT', body: {}, headers: {'x-workbench-nas-owner': owner},
    });
    assert.deepEqual([reply.status, reply.body.error], [403, 'MEMBER_CHANGED']);
  }
  const staleLogout = await send('/api/native-nas-identity/logout', {sid, method: 'POST', body: {},
    headers: {'x-workbench-nas-owner': '["test-workspace","someone-else"]'}});
  assert.deepEqual([staleLogout.status, staleLogout.body.error], [403, 'MEMBER_CHANGED']);
  assert.equal(calls.length, first);
  const owner = encodeURIComponent(JSON.stringify(['test-workspace', 'actor']));
  assert.equal((await send(ops + '/configurations/one', {
    sid, method: 'PUT', body: {}, headers: {'x-workbench-nas-owner': owner},
  })).status, 200);
  assert.equal(calls.at(-1).headers['x-workbench-nas-owner'], undefined);
});

test('白名单放行现有桌面读写、回执、店铺和分页参数', async () => {
  const sid = await issued();
  const info = await send('/api/native-nas/settings', {sid});
  assert.equal(info.body.configured, true);
  assert.equal(info.body.web_lite, true);
  assert.equal(info.body.main_editor, true);
  assert.match(info.body.endpoint_id, /^[a-f0-9]{64}$/);
  const permitted = [
    ['GET', proxy + '/me'], ['GET', ops + '/workspace-index?shop_id=gigabyte'],
    ['GET', ops + '/workspace-catalog?shop_id=jonsbo'], ['GET', ops + '/configurations/a/addons'],
    ['GET', ops + '/configurations/%E9%85%8D%E7%BD%AE'], ['GET', ops + '/catalog/receipts/task'],
    ['GET', ops + '/sources/one'], ['GET', ops + '/costs/100001'], ['GET', ops + '/save-receipts/op'],
    ['GET', ops + '/workspace/costs/sync-preview'], ['GET', ops + '/workspace/activity?page=0&page_size=30'],
    ['GET', ops + '/workspace/receipts/op'], ['POST', ops + '/workspace/configurations'], ['POST', ops + '/workspace/link-zone'],
    ['POST', ops + '/workspace/settings'], ['POST', ops + '/workspace/costs'],
    ['POST', ops + '/workspace/source-usage'], ['POST', ops + '/workspace/profit/status'],
    ['POST', ops + '/workspace/price-history/detail'], ['POST', ops + '/configurations'],
    ['POST', ops + '/configurations/a/archive'], ['POST', ops + '/configurations/a/restore'],
    ['PUT', ops + '/catalog/shared-sources/a'], ['POST', ops + '/catalog/sources/a/purge'],
    ['GET', ops + '/catalog/templates'], ['GET', ops + '/catalog/templates/one'], ['GET', ops + '/templates/one'],
    ['PUT', ops + '/catalog/templates/one'], ['POST', ops + '/catalog/templates'],
    ...['archive', 'restore', 'copy', 'apply'].map(action => ['POST', ops + '/catalog/templates/one/' + action]),
    ['POST', ops + '/catalog/addons'], ['PUT', ops + '/configurations/a'],
  ];
  for (const [method, path] of permitted) {
    const reply = await send(path, {sid, method, body: method === 'GET' ? undefined : {}});
    assert.equal(reply.status, 200, method + ' ' + path);
    assert.equal(calls.at(-1).url, path.slice('/api/native-nas'.length));
  }
});

test('原图、上传、图库、ERP、设计、认证透传及非白名单方法全部拒绝', async () => {
  const sid = await issued(), count = calls.length;
  for (const [method, path] of [
    ['GET', '/images/abc.png'], ['GET', '/case-gallery/v1/images'], ['GET', '/uploads/abc.png'],
    ['POST', '/api/native-nas/upload'], ['POST', '/api/native-nas/erp-read'],
    ['POST', '/api/native-cloud/session'], ['POST', '/api/sql-sync/product'],
    ['POST', proxy + '/auth/login'], ['POST', proxy + '/auth/refresh'],
    ['POST', ops + '/catalog/assets'], ['GET', ops + '/catalog/gallery'],
    ['GET', ops + '/gallery/one'], ['POST', ops + '/catalog/templates/one/purge'],
    ['PUT', ops + '/configurations/one/design'], ['PUT', ops + '/configurations/one/%64esign'],
    ['PUT', ops + '/configurations/one%2fdesign'], ['GET', ops + '/configurations/%ff'],
    ['DELETE', ops + '/configurations/one'], ['POST', ops + '/workspace-index'],
    ['GET', '/api/v1/me'], ['GET', '/workbench/../server.mjs'],
  ]) {
    const reply = await send(path, {sid, method, body: method === 'GET' ? undefined : {}});
    assert.ok([400, 403, 404].includes(reply.status), method + ' ' + path);
  }
  assert.equal(calls.length, count);
});

test('本地账号密码保留原文，超过旧长度限制仍可转交 NAS', async () => {
  currentProfile = profile;
  loginExpiry = 7200;
  const first = calls.length;
  const password = ' 甲' + 'A'.repeat(4097) + ' ';
  assert.equal((await signIn({body: {...credentials, password: ''}})).status, 400);
  assert.equal(calls.length, first);
  assert.equal((await signIn({body: {...credentials, password}})).status, 200);
  assert.equal(calls[first].data.password, password);
});

test('请求格式和体积受限，所有响应禁缓存并携带安全响应头', async () => {
  const count = calls.length;
  assert.equal((await signIn({headers: {'content-type': 'text/plain'}})).status, 415);
  assert.equal((await signIn({body: '{bad'})).status, 400);
  assert.equal((await signIn({body: {password: 'a'.repeat(17000)}})).status, 413);
  const health = await send('/healthz');
  assert.deepEqual(health.body, {ok: true, site: 'diy-workbench-web', mode: 'web-lite'});
  assert.equal(health.headers['cache-control'], 'no-store');
  assert.equal(health.headers['referrer-policy'], 'no-referrer');
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.match(health.headers['content-security-policy'], /frame-src 'self'; frame-ancestors 'self'/);
  assert.equal(calls.length, count);
});

test('登录限流只按真实 TCP 地址计数', async () => {
  const first = calls.length;
  const replies = [];
  for (let index = 0; index < 22; index++) {
    replies.push((await signIn({headers: {'x-forwarded-for': '192.0.2.' + index}})).status);
  }
  assert.ok(replies.includes(200) && replies.includes(429));
  assert.ok(replies.slice(replies.indexOf(429)).every(status => status === 429));
  assert.ok(calls.length > first);
});
