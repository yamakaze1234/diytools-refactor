import {createHash, randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Agent, createServer, request} from 'node:https';
import {extname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const cookie = '__Host-diy-web-session';
const cookieFlags = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const sessionAge = 8 * 3600;
const jsonType = /^application\/json(?:\s*;|$)/i;
export const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:", "img-src 'self' data: blob:", "connect-src 'self'",
  "frame-src 'self'", "frame-ancestors 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
].join('; ');
const headers = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer', 'content-security-policy': csp,
};
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon',
};

class Fault extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

function httpsOrigin(raw, name) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/') {
    throw Error(name + ' 必须是 HTTPS 源地址');
  }
  return url;
}

async function readBody(stream, limit, tooLarge) {
  if (Number(stream.headers['content-length']) > limit) {
    stream.resume();
    throw tooLarge;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > limit) {
      stream.resume();
      throw tooLarge;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(body) {
  try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body)); }
  catch { throw new Fault(400, 'INVALID_JSON'); }
}

// 业务白名单按读写方法分开，动态段允许桌面客户端编码后的现有记录 ID。
const id = '(?:[A-Za-z0-9_.!~*\'()-]|%[0-9A-Fa-f]{2}){1,1024}';
// 模板允许复制和应用，永久清理仍只限原有目录。
const catalog = 'catalog/(?:sources|shared-sources|addons)';
const routes = Object.fromEntries(Object.entries({
  GET: [
    `operations/catalog/templates(?:/${id})?`, `operations/templates/${id}`,
    'me', 'operations/workspace-(?:index|catalog)',
    `operations/configurations(?:/${id}(?:/addons)?)?`,
    `operations/(?:save-receipts|sources|costs)/${id}`,
    `operations/${catalog}(?:/${id})?`, `operations/catalog/receipts/${id}`,
    'operations/workspace/(?:costs/sync-preview|activity)', `operations/workspace/receipts/${id}`,
  ],
  POST: [
    `operations/catalog/templates(?:/${id}/(?:archive|restore|copy|apply))?`,
    `operations/configurations(?:/${id}/(?:archive|restore))?`,
    `operations/${catalog}(?:/${id}/(?:archive|restore|purge))?`,
    'operations/workspace/(?:configurations|link-zone|costs|settings|activity/purge|source-usage)',
    'operations/workspace/profit/(?:start|status|history|reset)',
    'operations/workspace/price-history/(?:list|detail|day|handle)',
  ],
  PUT: [`operations/catalog/templates/${id}`, `operations/configurations/${id}`, `operations/${catalog}/${id}`],
}).map(([method, paths]) => [method, new RegExp(`^/api/v1/(?:${paths.join('|')})$`)]));

function allowed(method, path) {
  if (!Object.hasOwn(routes, method) || !routes[method].test(path)) return false;
  return path.split('/').every(raw => {
    let value;
    try { value = decodeURIComponent(raw); } catch { return false; }
    return value !== '.' && value !== '..' && value.length <= 256 && !/[\/\\\x00-\x1f\x7f]/.test(value);
  });
}

function siteAsset(path) {
  if (path === '/') return 'index.html';
  if (!/^\/(?:assets|workbench)\/(?:[\w.-]+\/)*[\w.-]+$/.test(path) ||
      path.split('/').some(part => part.startsWith('.')) || !Object.hasOwn(mime, extname(path))) return null;
  return path.slice(1);
}

// 上游只连配置中的 HTTPS 源，使用指定 CA，浏览器传来的 Cookie、Origin 等头不转发。
function upstream(origin, agent, deployment, path, {method = 'GET', access, body} = {}) {
  return new Promise((resolveReply, reject) => {
    const operation = request(new URL(path, origin), {
      agent, method, signal: AbortSignal.timeout(12000),
      headers: {
        'x-workbench-deployment': deployment,
        ...(access && {authorization: 'Bearer ' + access}),
        ...(body && {'content-type': 'application/json', 'content-length': body.length}),
      },
    }, async response => {
      try {
        if (response.statusCode >= 300 && response.statusCode < 400) throw Error('NAS redirect');
        const content = await readBody(response, 48 * 1024 * 1024, Error('NAS response too large'));
        const data = parseJson(content);
        resolveReply({status: response.statusCode, data});
      } catch {
        response.destroy();
        reject(new Fault(502, 'INVALID_API_RESPONSE'));
      }
    });
    operation.on('error', () => reject(new Fault(502, 'NAS_UNAVAILABLE')));
    operation.end(body);
  });
}

const encoded = data => Buffer.from(JSON.stringify(data));
const validString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const validTokens = data => data?.ok === true && data.token_type === 'Bearer' &&
  /^nasa_[A-Za-z0-9_-]{43}$/.test(data.access_token ?? '') && /^nasr_[A-Za-z0-9_-]{43}$/.test(data.refresh_token ?? '') &&
  validString(data.sub, 256) && Number.isInteger(data.expires_in) && data.expires_in > 0 && data.expires_in <= 86400;
const sessionCookie = (sid, age) => `${cookie}=${sid}; ${cookieFlags}; Max-Age=${age}`;
const publicSession = session => ({
  ok: true, authenticated: true, uid: session.uid, name: session.name,
  workspace_id: session.workspaceId, shops: session.shops, shop_capabilities: session.shopCapabilities,
});

export async function createWebServer(env = process.env) {
  const origin = httpsOrigin(env.WEB_ORIGIN, 'WEB_ORIGIN');
  const nas = httpsOrigin(env.NAS_API_ORIGIN, 'NAS_API_ORIGIN');
  const deployment = env.NAS_DEPLOYMENT_ID;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(deployment || '')) throw Error('NAS_DEPLOYMENT_ID 无效');
  const endpoint = createHash('sha256').update(JSON.stringify([nas.origin, deployment])).digest('hex');
  const [cert, key, ca] = await Promise.all([
    readFile(env.WEB_CERT_FILE), readFile(env.WEB_KEY_FILE), readFile(env.NAS_CA_FILE),
  ]);
  const agent = new Agent({ca, keepAlive: true, maxSockets: 32});
  const sessions = new Map();
  const attempts = new Map();
  let logins = 0;
  const cleanExpired = () => {
    const now = Date.now();
    for (const [id, entry] of sessions) if (entry.until <= now) sessions.delete(id);
    for (const [ip, entry] of attempts) if (entry.until <= now) attempts.delete(ip);
  };
  const call = (path, options) => upstream(nas, agent, deployment, path, options);
  const auth = (action, body, access) => call('/api/v1/auth/' + action, {method: 'POST', body: encoded(body), access});

  async function revoke(session) {
    if (!session) return true;
    // 退出先摘除 Cookie 对应会话，等待已开始的轮换后使用最新的刷新令牌撤销。
    await session.refreshing?.catch(() => {});
    return auth('logout', {refresh_token: session.refresh}).then(
      reply => reply.status === 200 && reply.data?.ok === true, () => false,
    );
  }

  function freshToken(session) {
    if (session.refreshing) return session.refreshing;
    if (session.accessUntil > Date.now() + 30000) return;
    session.refreshing = (async () => {
      const {status, data} = await auth('refresh', {grant_type: 'refresh_token', refresh_token: session.refresh});
      if (status === 401 || status === 403) throw new Fault(401, 'UNAUTHENTICATED');
      if (status !== 200 || !validTokens(data)) throw new Fault(502, 'INVALID_API_RESPONSE');
      if (data.sub !== session.uid) {
        await revoke({refresh: data.refresh_token});
        throw new Fault(401, 'UNAUTHENTICATED');
      }
      session.access = data.access_token;
      session.refresh = data.refresh_token;
      session.accessUntil = Date.now() + data.expires_in * 1000;
    })().finally(() => { session.refreshing = null; });
    return session.refreshing;
  }

  async function memberDetails(access, uid) {
    const [profile, identity] = await Promise.all([call('/api/v1/me', {access}), auth('session', {}, access)]);
    const me = profile.data;
    if ([401, 403, 409].includes(profile.status) || [401, 403, 409].includes(identity.status)) {
      throw new Fault(403, 'MEMBER_NOT_AUTHORIZED');
    }
    if (profile.status !== 200 || identity.status !== 200 || me?.ok !== true || identity.data?.ok !== true) {
      throw new Fault(502, 'INVALID_API_RESPONSE');
    }
    if (me.uid !== uid || me.deployment_id !== deployment || !validString(me.workspace_id, 256) ||
        identity.data.uid !== uid || identity.data.workspaceId !== me.workspace_id) {
      throw new Fault(403, 'MEMBER_NOT_AUTHORIZED');
    }
    // 销售接口账号不能进入工作台。浏览账号的业务请求仍由 NAS 逐次鉴权。
    const shops = Array.isArray(me.shops) ? me.shops.filter(row =>
      ['operations', 'viewer'].includes(row?.role) && validString(row.shop_id, 128)) : [];
    if (!shops.length) throw new Fault(403, 'MEMBER_NOT_AUTHORIZED');
    return {uid, workspaceId: me.workspace_id, name: typeof identity.data.name === 'string' ? identity.data.name : '',
      shops, shopCapabilities: me.shop_capabilities || {}};
  }

  async function login(req, sid) {
    if (!jsonType.test(req.headers['content-type'] || '')) throw new Fault(415, 'INVALID_CONTENT_TYPE');
    const ip = req.socket.remoteAddress;
    const now = Date.now();
    const attempt = attempts.get(ip) || {count: 0, until: now + 60000};
    if (attempt.count >= 20 || (attempts.size >= 1024 && !attempts.has(ip))) throw new Fault(429, 'LOGIN_RATE_LIMIT');
    attempts.set(ip, attempt);
    attempt.count++;
    if (sessions.size + logins >= 500) throw new Fault(503, 'SESSION_CAPACITY');
    const credentials = parseJson(await readBody(req, 16 * 1024, new Fault(413, 'PAYLOAD_TOO_LARGE')));
    const username = typeof credentials?.username === 'string' ? credentials.username.trim() : '', password = credentials?.password;
    // 沿用认证整包限制，旧账号密码中的空白也要原样交给 NAS 验证。
    if (!validString(username, 192) || typeof password !== 'string' || !password) throw new Fault(400, 'INVALID_CREDENTIALS');
    // 读取请求体期间可能已有另一个登录进入，拿到名额后才调用 NAS。
    if (sessions.size + logins >= 500) throw new Fault(503, 'SESSION_CAPACITY');
    logins++;
    try {
      const {status, data} = await auth('login', {username, password});
      if ([400, 401].includes(status)) throw new Fault(401, 'INVALID_CREDENTIALS');
      if ([403, 409].includes(status)) throw new Fault(403, 'MEMBER_NOT_AUTHORIZED');
      if (status === 429) throw new Fault(429, 'LOGIN_RATE_LIMIT');
      if (status !== 200 || !validTokens(data)) throw new Fault(502, 'INVALID_API_RESPONSE');
      const session = {access: data.access_token, refresh: data.refresh_token,
        accessUntil: Date.now() + data.expires_in * 1000, until: now + sessionAge * 1000};
      try { Object.assign(session, await memberDetails(session.access, data.sub)); }
      catch (error) { await revoke(session); throw error; }
      const old = sessions.get(sid);
      sessions.delete(sid);
      if (old) await revoke(old);
      const newId = randomBytes(32).toString('hex');
      sessions.set(newId, session);
      return {session, newId};
    } finally { logins--; }
  }

  const server = createServer({cert, key, minVersion: 'TLSv1.2', requestTimeout: 15000, headersTimeout: 10000}, async (req, res) => {
    const send = (status, data, extra = {}) => {
      res.writeHead(status, {...headers, 'content-type': 'application/json; charset=utf-8', ...extra});
      res.end(JSON.stringify(data));
    };
    const sid = /(?:^|;\s*)__Host-diy-web-session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const method = req.method;
    try {
      if (req.headers.host !== origin.host) throw new Fault(421, 'INVALID_HOST');
      // 只接受原始同源路径，拒绝被 URL 归一化的路径段。
      const url = new URL(req.url, origin);
      if (!req.url.startsWith('/') || url.origin !== origin.origin || req.url.split('?')[0] !== url.pathname || url.hash) {
        throw new Fault(400, 'INVALID_REQUEST');
      }
      const path = url.pathname;
      const write = method === 'POST' || method === 'PUT';
      if (write && req.headers.origin !== origin.origin) throw new Fault(403, 'INVALID_ORIGIN');
      if (method === 'GET' && path === '/healthz') return send(200, {ok: true, site: 'diy-workbench-web', mode: 'web-lite'});
      const asset = method === 'GET' && siteAsset(path);
      if (asset) {
        const content = await readFile(new URL('dist/web/' + asset, import.meta.url)).catch(error => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Fault(404, 'NOT_FOUND');
          throw error;
        });
        res.writeHead(200, {...headers, 'content-type': mime[extname(asset)]});
        return res.end(content);
      }
      cleanExpired();
      if (method === 'POST' && path === '/api/web-auth/login' && !url.search) {
        const {session, newId} = await login(req, sid);
        return send(200, publicSession(session), {'set-cookie': sessionCookie(newId, sessionAge)});
      }
      const session = sessions.get(sid);
      const owner = req.headers['x-workbench-nas-owner'];
      if (owner !== undefined && session) {
        let actor;
        try { actor = JSON.parse(owner.startsWith('[') ? owner : decodeURIComponent(owner)); } catch { /* 按成员不符处理。 */ }
        if (!Array.isArray(actor) || actor.length !== 2 || actor[0] !== session.workspaceId || actor[1] !== session.uid) {
          throw new Fault(403, 'MEMBER_CHANGED');
        }
      }
      if (method === 'POST' && ['/api/web-auth/logout', '/api/native-nas-identity/logout'].includes(path) && !url.search) {
        sessions.delete(sid);
        return send(200, {ok: true, nas_session_revoked: await revoke(session)}, {'set-cookie': sessionCookie('', 0)});
      }
      const checkSession = method === 'GET' && path === '/api/web-auth/session' && !url.search;
      const settings = method === 'GET' && path === '/api/native-nas/settings' && !url.search;
      const target = path.startsWith('/api/native-nas/') ? path.slice('/api/native-nas'.length) : '';
      if (!checkSession && !settings && !allowed(method, target)) throw new Fault(404, 'NOT_FOUND');
      if (!session) {
        if (checkSession) return send(200, {ok: true, authenticated: false}, {'set-cookie': sessionCookie('', 0)});
        throw new Fault(401, 'UNAUTHENTICATED');
      }
      let body;
      if (write) {
        if (!jsonType.test(req.headers['content-type'] || '')) throw new Fault(415, 'INVALID_CONTENT_TYPE');
        body = await readBody(req, 1024 * 1024, new Fault(413, 'PAYLOAD_TOO_LARGE'));
        parseJson(body);
      }
      await freshToken(session);
      if (sessions.get(sid) !== session) throw new Fault(401, 'UNAUTHENTICATED');
      if (checkSession) {
        try {
          const current = await memberDetails(session.access, session.uid);
          if (current.workspaceId !== session.workspaceId) throw new Fault(403, 'MEMBER_NOT_AUTHORIZED');
          if (sessions.get(sid) !== session) throw new Fault(401, 'UNAUTHENTICATED');
          Object.assign(session, current);
        } catch (error) {
          if (![401, 403].includes(error.status)) throw error;
          sessions.delete(sid);
          return send(200, {ok: true, authenticated: false}, {'set-cookie': sessionCookie('', 0)});
        }
        return send(200, publicSession(session));
      }
      if (settings) return send(200, {configured: true, main_editor: true, web_lite: true, endpoint_id: endpoint, deployment_id: deployment});
      // 写请求只发送一次。NAS 的状态与版本冲突正文交给桌面工作台的回执和草稿控制器。
      const reply = await call(target + url.search, {method, access: session.access, body});
      return send(reply.status, reply.data);
    } catch (error) {
      if (!req.complete) req.resume();
      if (error instanceof Fault) {
        if (error.status === 401 && error.message === 'UNAUTHENTICATED') sessions.delete(sid);
        return send(error.status, {ok: false, error: error.message});
      }
      return send(500, {ok: false, error: 'INTERNAL_ERROR'});
    }
  });
  const expiry = setInterval(cleanExpired, 60000).unref();
  server.once('close', () => { clearInterval(expiry); agent.destroy(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const origin = httpsOrigin(process.env.WEB_ORIGIN, 'WEB_ORIGIN');
  const server = await createWebServer();
  server.listen(Number(origin.port || 443), process.env.WEB_LISTEN_HOST || '127.0.0.1',
    () => console.log('Web Lite 已监听 ' + origin.origin));
}
