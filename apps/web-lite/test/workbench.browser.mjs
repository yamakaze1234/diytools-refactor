import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {request} from 'node:https';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {chromium} from 'playwright';
import {startSourceAcceptance, fixtureActor, fixtureWorkspace, fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';
import {createLocalAuth, hashPassword} from '../../../services/nas-api/src/local-auth.mjs';
import {serve} from '../../../services/nas-api/src/http.mjs';
import {createWorkbenchViewer} from '../../../services/nas-api/tools/create-workbench-viewer.mjs';
import {createNasMainWorkspace} from '../../desktop/public/workbench/nas-main-workspace.js';
import {createWebServer} from '../server.mjs';
import {close, listen, tlsFixture} from './tls-fixture.mjs';

const username = 'web-lite-fixture', password = 'web-lite-fixture-password';
const viewerLogin = {username: 'workbench-viewer-fixture', password: 'viewer-fixture-password'};
const configId = 'fixture-overlap';
const operations = '/api/v1/operations';
const detailPath = operations + '/configurations/' + configId + '?shop_id=intel';
const fixtures = new URL('../../../services/nas-api/', import.meta.url);
const shopIds = ['intel', 'gigabyte', 'jonsbo'];

function nasCall(origin, cert, path, {method = 'GET', access, data} = {}) {
  const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
  return new Promise((resolve, reject) => {
    const req = request(origin + path, {method, ca: cert, headers: {
      'x-workbench-deployment': fixtureDeployment,
      ...(access && {authorization: 'Bearer ' + access}),
      ...(body && {'content-type': 'application/json', 'content-length': body.length}),
    }}, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString())});
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function startAcceptance(t, {withViewer = false} = {}) {
  const tls = await tlsFixture(), fixture = join(tls.output, 'three-shops');
  const py = process.env.PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
  execFileSync(py, [fileURLToPath(new URL('tools/build-production-three-fixture.py', fixtures)), '--output', fixture],
    {stdio: 'pipe', windowsHide: true, env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  // 复用正式三店 SQL 和店铺角色，另起本地认证 HTTPS 监听器给浏览器验收。
  const seed = await startSourceAcceptance({
    fixture, root: join(tls.output, 'uploads'), verifyError: error => t.diagnostic(error.message),
    authenticate: async () => ({uid: fixtureActor, workspaceId: fixtureWorkspace}),
  });
  t.after(() => seed.close());
  for (const sql of [
    '019-nas-local-auth.sql', '020-workbench-global-tax.sql', '021-workbench-alias-addons.sql',
    '027-quotation-identity-invalidation.sql', '028-cross-shop-cost-sync.sql', '029-manual-tax-protection.sql',
    '030-incoming-stock.sql', '031-erp-category.sql', '033-source-default-tax-and-erp-name.sql',
    '034-activity-filter-and-cleanup.sql',
  ]) {
    await seed.db.exec(await readFile(new URL('sql/' + sql, fixtures), 'utf8'));
  }
  const {salt, hash} = await hashPassword(password);
  await seed.db.query(`INSERT INTO nas_auth.accounts
    (workspace_id,uid,username_key,member_id,display_name,password_salt,password_hash)
    VALUES($1,$2,$3,$2,'网页隔离验收',$4,$5)`, [fixtureWorkspace, fixtureActor, username, salt, hash]);
  if (withViewer) {
    // 模拟已有销售只读组的正式库，确认新迁移保留原销售分配。
    await seed.db.exec(`ALTER TABLE nas_business.operation_group_shops
      DROP CONSTRAINT operation_group_shops_role_check,
      ADD CONSTRAINT operation_group_shops_role_check
       CHECK (role='operations' OR group_code='workbench-sales-readonly' AND role='sales');
      INSERT INTO nas_business.operation_groups(workspace_id,group_code,display_name)
        VALUES ('workbench-main','workbench-sales-readonly','销售只读组');
      INSERT INTO nas_business.operation_group_shops(workspace_id,group_code,shop_id,role)
        VALUES ('workbench-main','workbench-sales-readonly','intel','sales');`);
    await seed.db.exec(await readFile(new URL('sql/037-workbench-viewers.sql', fixtures), 'utf8'));
    const account = {...viewerLogin, name: '只读验收'};
    await createWorkbenchViewer(seed.db, account);
    await assert.rejects(createWorkbenchViewer(seed.db, {...account, password: 'replacement-fixture-password'}), {code: '23505'});
  }
  await seed.db.exec(`INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs)
    VALUES('100002','intel',false,20,21,'{"name":"备用测试 CPU","stockAvailable":12}')`);
  await seed.db.query(`UPDATE intel_live.configurations SET
    design=design||jsonb_build_object('caseImage',(SELECT legacy_uri FROM intel_live.assets ORDER BY legacy_uri LIMIT 1))||'{"modules":[{"id":"fixture-header","type":"header","visible":true,"size":23}],
      "theme":"dark","layout":"square","posterFields":{"subtitle":true},"skuExportMode":"dedicated",
      "textStyles":{"header.subtitle":{"text":"自定义图片文案","weight":800}}}'::jsonb,
    fields=fields||'{"shortName":"配置1：隔离样本｜进阶版","posterSubtitle":"保留的图片副标题","version":"进阶版"}'
    WHERE configuration_id=$1`, [configId]);
  // 英特尔复现线上三组索引模板和八张独立模板，另外两店沿用各自的样本。
  await seed.db.exec(`INSERT INTO intel_live.products(shop_id,product_id)
    SELECT 'intel','web-group-'||n FROM generate_series(1,3) n;
    INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
    SELECT 'web-row-'||n,'intel','web-group-'||n,'配置1','','',100+n,0,
      jsonb_build_object('product','索引模板'||n,'productCategory','主机模板'),'{}' FROM generate_series(1,3) n;
    INSERT INTO intel_live.templates(template_id,shop_id,name,configurations,attrs)
    SELECT 'web-saved-'||n,'intel','独立模板'||n,configurations,attrs
    FROM intel_live.templates CROSS JOIN generate_series(1,7) n WHERE template_id='fixture-template'`);
  const auth = createLocalAuth(seed.db, {workspace: fixtureWorkspace, authMode: 'local'});
  const nas = serve({shopStores: seed.stores, deploymentId: fixtureDeployment, authMode: 'local', localAuth: auth,
    authenticate: auth.authenticate}, {cert: tls.cert, key: tls.key, network: '127.0.0.0', prefix: 24});
  const nasOrigin = await listen(nas);
  t.after(() => close(nas));
  const call = (path, options) => nasCall(nasOrigin, tls.cert, path, options);
  const peer = await call('/api/v1/auth/login', {method: 'POST', data: {username, password}});
  assert.equal(peer.status, 200);
  const access = peer.data.access_token;
  const read = async path => {
    const reply = await call(path, {access});
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    return reply.data.data ?? reply.data;
  };
  const portProbe = createServer();
  const webOrigin = await listen(portProbe);
  await close(portProbe);
  const bff = await createWebServer({...tls.env, WEB_ORIGIN: webOrigin, NAS_API_ORIGIN: nasOrigin, NAS_DEPLOYMENT_ID: fixtureDeployment});
  await new Promise((resolve, reject) => {
    bff.once('error', reject);
    bff.listen(Number(new URL(webOrigin).port), '127.0.0.1', resolve);
  });
  t.after(() => close(bff));
  const externalEdit = async fields => {
    const before = await read(detailPath);
    const reply = await call(detailPath, {method: 'PUT', access, data: {
      operation_id: randomUUID(), expected_version: before.version, dependencies: before.dependencies,
      document: {...before.document, ...fields},
    }});
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    return reply.data.data;
  };
  return {webOrigin, read, externalEdit, db: seed.db, call};
}

const spin = async (read, check, label) => {
  for (let tries = 0; tries < 70; tries++) {
    const value = await read();
    if (check(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(label);
};
const picker = (frame, selector) => frame.locator(selector).filter({visible: true});

test('工作台只读角色能查看三店配置并被 NAS 拒绝业务写入', {timeout: 75000}, async t => {
  const app = await startAcceptance(t, {withViewer: true});
  const before = await app.read(detailPath);
  const identity = await app.call('/api/v1/auth/login', {method: 'POST', data: viewerLogin});
  assert.equal(identity.status, 200);
  const access = identity.data.access_token;
  const profile = await app.call('/api/v1/me', {access});
  assert.deepEqual(profile.data.shops.map(row => [row.shop_id, row.role]), shopIds.map(shop => [shop, 'viewer']));
  for (const shop of shopIds) {
    const capabilities = profile.data.shop_capabilities[shop];
    assert.equal(capabilities.configuration_writes || capabilities.workspace_writes ||
      capabilities.catalog_writes || capabilities.image_upload, false);
    const index = await app.call(operations + '/workspace-index?shop_id=' + shop, {access});
    assert.equal(index.status, 200);
    assert.ok(index.data.data.summaries.length > 0);
  }
  const configs = await app.call(detailPath, {access});
  assert.equal(configs.status, 200);
  assert.deepEqual(configs.data.data.document, before.document);
  const catalog = await app.call(operations + '/catalog/sources?shop_id=intel', {access});
  assert.equal(catalog.status, 200);
  assert.ok(catalog.data.data.length && catalog.data.data.every(row => row.editable === false));
  for (const [method, path] of [
    ['POST', '/configurations'], ['PUT', '/configurations/' + configId],
    ['PUT', '/configurations/' + configId + '/design'], ['POST', '/configurations/' + configId + '/archive'],
    ['POST', '/configurations/' + configId + '/restore'], ['POST', '/workspace/configurations'],
    ['POST', '/workspace/settings'], ['POST', '/workspace/costs'], ['POST', '/workspace/link-zone'],
    ['POST', '/workspace/activity/purge'], ['POST', '/workspace/price-history/handle'],
    ['POST', '/catalog/templates'], ['POST', '/catalog/sources/example/purge'],
    ['POST', '/catalog/assets'], ['GET', '/workspace-export-snapshot'],
  ]) {
    const result = await app.call(operations + path + '?shop_id=intel', {method, access, ...(method!=='GET'?{data:{}}:{})});
    assert.equal(result.status, 403, method + ' ' + path);
  }
  assert.deepEqual(await app.read(detailPath), before);

  // 桌面模式走原生请求形状，连接同一个真实 NAS 夹具。
  const desktop = createNasMainWorkspace({
    storage: {length: 0, getItem: () => null}, planStorage: null, detailCache: null,
    nativeRequest: async (path, options) => {
      if (path === '/settings') return Response.json({
        configured: true, main_editor: true, endpoint_id: 'native-viewer-fixture', deployment_id: fixtureDeployment,
      });
      const reply = await app.call(path, {access, method: options.method, ...(options.body && {data: JSON.parse(options.body)})});
      return Response.json(reply.data, {status: reply.status});
    },
  });
  t.after(() => desktop.close());
  await desktop.initialize();
  assert.deepEqual(desktop.shops(), shopIds);
  const head = await desktop.request('/api/workspace/index');
  const loaded = await desktop.request('/api/configs/load', {method: 'POST', body: JSON.stringify({ids: [configId], revision: head.revision})});
  assert.equal(loaded.configs[0].skuId, before.document.skuId);
  assert.equal(desktop.canWrite(), false);
  assert.throws(() => desktop.stage(loaded.configs[0]), {code: 'WRITES_DISABLED'});
  await assert.rejects(desktop.submit(loaded.configs[0]), {code: 'WRITES_DISABLED'});

  const channel = (process.env.PLAYWRIGHT_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : '')) || undefined;
  const browser = await chromium.launch({channel, headless: true});
  t.after(() => browser.close());
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1580, height: 980}});
  const page = await context.newPage();
  const frame = page.frameLocator('.legacy-workbench-frame');
  await page.goto(app.webOrigin);
  await page.getByLabel('账号', {exact: true}).fill(viewerLogin.username);
  await page.getByLabel('密码', {exact: true}).fill(viewerLogin.password);
  await page.getByRole('button', {name: '登录', exact: true}).click();
  await frame.locator('[data-continuous-config="' + configId + '"]').waitFor({timeout: 15000});
  assert.equal(await frame.locator('.topbar .prototype').textContent(), '英特尔 · 只读查看');
  assert.equal(await frame.locator('#save').isVisible(), false);
  assert.equal(await frame.locator('#shop-picker option').count(), 3);
  const priceEntry = frame.locator('#price-profit-open');
  assert.equal(await priceEntry.getAttribute('hidden'), null);
  await priceEntry.evaluate(button => button.click());
  const price = frame.locator('[data-pp-row="' + configId + '"] [data-pp-cell="price"]');
  await price.waitFor({timeout: 15000});
  assert.equal(await price.evaluate(input => input.readOnly), true);
  assert.equal(await frame.locator('#pp-save').isVisible(), false);
  await frame.locator('#pp-stock-check').click();
  await frame.locator('#stock-title').waitFor();
  assert.equal(await frame.locator('.stock-side').isVisible(), false);
  assert.equal(await frame.locator('#stock-erp-tasks').isVisible(), false);
  const session = await context.request.get(app.webOrigin + '/api/web-auth/session');
  assert.equal((await session.json()).shops.every(shop => shop.role === 'viewer'), true);
  const proxyWrite = await context.request.put(app.webOrigin + '/api/native-nas' + detailPath, {
    data: {},
    headers: {origin: app.webOrigin},
  });
  assert.equal(proxyWrite.status(), 403);
});

test('Web Lite 构建产物的真实三店 HTTPS 工作流', {timeout: 210000}, async t => {
  const app = await startAcceptance(t);
  const channel = (process.env.PLAYWRIGHT_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : '')) || undefined;
  const browser = await chromium.launch({channel, headless: true});
  t.after(() => browser.close());
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1580, height: 980}});
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [], requests = [], rejected = [], canvas = [];
  page.on('pageerror', error => { errors.push(error.message); t.diagnostic(error.stack); });
  page.on('console', msg => { if (msg.type() === 'error' && !/status of 409/.test(msg.text())) errors.push(msg.text()); });
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  page.on('response', response => {
    if (response.status() >= 400 && response.status() !== 409) {
      rejected.push([response.request().method(), new URL(response.url()).pathname, response.status()]);
    }
  });
  page.on('dialog', dialog => void dialog.accept());
  await page.clock.install();
  await page.exposeBinding('workbenchTestCanvas', (_, kind) => canvas.push(kind));
  await page.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      void window.workbenchTestCanvas(args[0]);
      return get.apply(this, args);
    };
  });
  const frame = page.frameLocator('.legacy-workbench-frame');
  const table = frame.locator('[data-continuous-config="' + configId + '"]');
  const short = picker(table, '.ov-short-name');
  const total = picker(table, 'input[aria-label$="到手价"]');
  const readConfig = async () => (await app.read(detailPath)).document;
  const initial = await readConfig();
  assert.match(initial.caseImage, /^\/uploads\/[a-f0-9]{64}\.png$/);
  const names = ['modules','caseImage','theme','layout','skuExportMode','posterFields','textStyles','posterSubtitle'];
  const design = c => Object.fromEntries(names.map(k => [k,c[k]]));
  const save = () => frame.locator('#save').click();
  const waitTable = () => short.waitFor();
  const waitName = value => short.evaluate((el, value) => new Promise(resolve => {
    if (el.value === value) return resolve(el.value);
    const timer = setInterval(() => {
      if (el.value === value) { clearInterval(timer); resolve(el.value); }
    }, 15);
    setTimeout(() => { clearInterval(timer); resolve(el.value); }, 3000);
  }), value).then(actual => assert.equal(actual, value));
  const menu = async (category, name) => {
    await frame.getByRole('navigation', {name: '工作台功能'}).getByRole('button', {name: category, exact: true}).click();
    await frame.locator('#rail-tool-panel').getByRole('button', {name, exact: true}).click();
  };
  const closeDialog = () => frame.locator('#dialog .dialog-title .close').click();
  const toConfigs = () => frame.getByRole('navigation', {name: '工作台功能'}).getByRole('button', {name: '配置', exact: true}).click();

  const step = async (name, run) => {
    let failure;
    await t.test(name, async () => { try { await run(); } catch (error) { failure = error; throw error; } });
    if (failure) throw Error(name + ' 未通过', {cause: failure});
  };

  await step('真实 Cookie 登录、默认总表、三店入口和窄屏侧栏', async () => {
    await page.goto(app.webOrigin);
    await page.getByLabel('账号', {exact: true}).fill(username);
    await page.getByLabel('密码', {exact: true}).fill(password);
    await page.getByRole('button', {name: '显示密码'}).click();
    assert.equal(await page.getByLabel('密码', {exact: true}).getAttribute('type'), 'text');
    await page.getByRole('button', {name: '登录', exact: true}).click();
    await waitTable().catch(async error => { t.diagnostic(JSON.stringify({rejected, errors, body: await page.locator('body').innerText()})); throw error; });
    const session = await context.request.get(app.webOrigin + '/api/web-auth/session');
    assert.deepEqual((await session.json()).shops.map(row => row.shop_id), shopIds);
    const [cookie] = await context.cookies();
    assert.equal(cookie.httpOnly && cookie.secure && cookie.sameSite === 'Strict', true);
    assert.equal(await frame.locator('.preview-side').isVisible(), false);
    assert.equal(await frame.locator('#workspace-tools').evaluate(el => el.open), false);
    assert.equal(await frame.locator('#shop-picker option').count(), 3);
    assert.equal(await frame.getByRole('navigation', {name: '工作台功能'}).getByRole('button', {name: '图片', exact: true}).count(), 0);
    await frame.locator('#template-section-toggle').waitFor();
    await page.setViewportSize({width: 1024, height: 760});
    await frame.locator('#desktop-host-actions .web-lite-label').waitFor();
    assert.equal(await frame.locator('#web-lite-links-toggle').count(), 0);
    // 桌面权限菜单和原生任务桥接都不进入网页版。
    assert.equal(await frame.locator('.agent-permission-entry').count(), 0);
    assert.equal(await frame.locator('body').evaluate(() =>
      ['workbenchAgentActor', 'workbenchAgentShop', 'workbenchAgentExecute', 'workbenchAgentNative']
        .some(key => key in window)), false);
    await frame.locator('.sidebar').waitFor();
    await page.setViewportSize({width: 1580, height: 980});
    await frame.locator('#nas-data-time[datetime]').waitFor();
    for (const shop of ['gigabyte', 'jonsbo', 'intel']) {
      await frame.locator('#shop-picker').selectOption(shop);
      await frame.locator('.shop[data-shop="' + shop + '"]').waitFor();
      await waitTable();
      assert.equal(await frame.locator('#shop-picker').inputValue(), shop);
      await frame.locator('#template-section-toggle').filter({hasText: shop === 'intel' ? '11 张' : '1 张'}).waitFor();
    }
  });

  await step('索引与目录合计 11 张，模板可编辑、复制、归档和恢复', async () => {
    const heading = frame.locator('#template-section-toggle');
    await heading.filter({hasText: '11 张'}).waitFor();
    await heading.locator('.zone-arrow').click();
    const card = frame.locator('[data-template-snapshot="fixture-template"]');
    await card.waitFor();
    assert.equal(await frame.locator('[data-template-product-toggle]').count(), 3);
    assert.equal(await frame.locator('[data-template-snapshot]').count(), 8);
    const actions = frame.locator('.template-library-toolbar button');
    assert.equal(await actions.count(), 5);
    assert.ok(await actions.evaluateAll(buttons => buttons.every(button => {
      const text = document.createRange();
      text.selectNodeContents(button);
      const box = button.getBoundingClientRect(), label = text.getBoundingClientRect();
      return box.height >= 28 && label.top >= box.top && label.bottom <= box.bottom;
    })));
    await card.click();
    await card.locator('strong').dblclick();
    await frame.locator('.host-template-rename').fill('已编辑的独立模板');
    await frame.locator('.host-template-rename').press('Enter');
    await frame.locator('#host-template-save').click();
    await spin(() => app.read(operations + '/catalog/templates/fixture-template?shop_id=intel'),
      row => row.document.name === '已编辑的独立模板', '模板名称未保存');
    await frame.locator('[data-template-area-action="duplicate"]').click();
    const duplicate = frame.locator('[data-template-snapshot]').filter({hasText: '已编辑的独立模板 副本'});
    await duplicate.waitFor();
    const id = await duplicate.getAttribute('data-template-snapshot');
    await duplicate.click();
    await frame.locator('[data-template-area-action="delete"]').click();
    await duplicate.waitFor({state: 'detached'});
    await menu('维护', '配置模板');
    await frame.locator('.template-deleted summary').click();
    await frame.locator('[data-template-restore="' + id + '"]').click();
    await duplicate.waitFor({state: 'attached'});
    await closeDialog();
    await heading.locator('.zone-arrow').click();
    await waitTable();
  });

  await step('表头简称就地提交、Escape、Ctrl 和 Meta 撤销重做及多选', async () => {
    const original = initial.shortName, name = '配置1：网页整机｜进阶版';
    await short.fill('将取消的简称');
    await short.press('Escape');
    await waitName(original);
    await short.fill(name);
    await short.press('Enter');
    await waitName(name);
    const rows = table.locator('button[data-row-slot]');
    await rows.nth(0).click();
    await rows.nth(1).click({modifiers: ['Meta']});
    assert.equal(await rows.nth(0).getAttribute('aria-pressed'), 'true');
    assert.equal(await rows.nth(1).getAttribute('aria-pressed'), 'true');
    const grid = frame.locator('.ov-sheet-scroll');
    await grid.press('Meta+z');
    await waitName(original);
    await grid.press('Meta+Shift+z');
    await waitName(name);
    await grid.press('Control+z');
    await waitName(original);
    await short.fill(name);
    await short.press('Tab');
    await waitName(name);
    assert.equal(await picker(table, 'select[aria-label$="版本"]').inputValue(), '进阶版');
  });

  await step('配置总表修改配件、数量、到手价并回读，原图和布局资料完整', async () => {
    const cell = table.locator('.ov-actual[aria-label$=" CPU 实际配件"]');
    await cell.dblclick();
    const combo = cell.getByRole('combobox');
    await combo.fill('100002');
    await frame.getByRole('option').filter({hasText: '100002'}).first().click();
    const qty = table.getByRole('textbox', {name: /CPU实际数量/});
    await qty.fill('2');
    await qty.press('Enter');
    const display = table.getByRole('textbox', {name: 'CPU展示明细', exact: true});
    await display.fill('Web Lite 验收 CPU');
    await display.press('Tab');
    await total.fill('6288');
    await total.press('Enter');
    await save();
    const c = await spin(readConfig, c => c.price === 6288, '配置到手价未保存');
    assert.equal(c.shortName, '配置1：网页整机｜进阶版');
    assert.equal(c.actualParts.find(row => row.slot === 'CPU').goodsId, '100002');
    assert.equal(c.actualParts.find(row => row.slot === 'CPU').qty, 2);
    assert.equal(c.parts.find(row => row.slot === 'CPU').displayName, 'Web Lite 验收 CPU');
    assert.deepEqual(design(c), design(initial));
  });

  await step('价格页改价、Meta 撤销重做与服务端回读', async () => {
    await frame.getByRole('navigation', {name: '工作台功能'}).getByRole('button', {name: '价格', exact: true}).click();
    const price = frame.locator('[data-row-id="' + configId + '"][data-pp-cell="price"]');
    await price.fill('6488');
    await price.press('Tab');
    const grid = frame.locator('#price-profit-page .pp-grid');
    await grid.press('Meta+z');
    await spin(() => price.inputValue(), value => /6,?288/.test(value), '价格页 Meta+Z 没有撤销');
    await grid.press('Meta+Shift+z');
    await spin(() => price.inputValue(), value => /6,?488/.test(value), '价格页 Meta+Shift+Z 没有重做');
    await frame.locator('#pp-save').click();
    assert.deepEqual(design(await spin(readConfig, c => c.price === 6488, '价格页改价未保存')), design(initial));
    await toConfigs();
    await waitTable();
  });

  await step('同源工作表在点击内另存，取消及无选择器下载均有明确回执', async () => {
    await menu('维护', '输出源维护');
    const sheet=frame.locator('#source-sheet-page'),button=sheet.locator('[data-sheet-action=export]');
    await button.waitFor();
    await page.evaluate(()=>{
      const workbench=document.querySelector('.legacy-workbench-frame').contentWindow;
      Object.defineProperty(workbench,'showSaveFilePicker',{value:undefined,configurable:true});
      window.exportProbe={actions:[],cancel:false};
      Object.defineProperty(window,'showSaveFilePicker',{configurable:true,value:({suggestedName})=>{
        const probe=window.exportProbe;
        probe.actions.push(['picker',navigator.userActivation.isActive,suggestedName]);
        if(probe.cancel)throw new DOMException('cancel','AbortError');
        return Promise.resolve({name:'网页另存.xlsx',createWritable:async()=>({
          write:async blob=>probe.actions.push(['write',blob.size,blob.type,await blob.text()]),
          close:async()=>probe.actions.push(['close']),
        })});
      }});
    });
    await button.click();
    await sheet.getByText(/已保存为：网页另存.xlsx/).waitFor();
    const actions=await page.evaluate(()=>window.exportProbe.actions);
    assert.deepEqual(actions.map(row=>row[0]),['picker','write','close']);
    assert.equal(actions[0][1],true);
    assert.match(actions[0][2],/输出源_.*\.xlsx$/);
    assert(actions[1][1]>0);
    assert.equal(actions[1][2],'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(actions[1][3],/<autoFilter ref="A1:H\d+"\/>/);
    for(const header of ['加购配件ID','加购价格','加购ERP利润','加购核算利润'])assert.ok(actions[1][3].includes(header),header);
    await page.evaluate(()=>{window.exportProbe.cancel=true;});
    let downloads=0;const onDownload=()=>downloads++;
    page.on('download',onDownload);
    await button.click();
    await sheet.getByText('已取消输出源表格导出',{exact:true}).waitFor();
    assert.equal(downloads,0);
    page.off('download',onDownload);
    await page.evaluate(()=>Object.defineProperty(window,'showSaveFilePicker',{value:undefined,configurable:true}));
    const download=page.waitForEvent('download');
    await button.click();
    assert.match((await download).suggestedFilename(),/输出源_.*\.xlsx$/);
    await sheet.getByText(/已发起下载.*浏览器下载记录/).waitFor();
    await toConfigs();
    await waitTable();
  });

  await step('输出源结构化加购抽屉编辑并回读保存结果', async () => {
    await menu('维护', '输出源维护');
    const sheet = frame.locator('#source-sheet-page');
    await sheet.waitFor();
    assert.equal(await sheet.locator('#source-sheet-erp').isVisible(), false);
    const row = sheet.locator('tr').filter({hasText: '9900012'}).first();
    await row.locator('[data-sheet-action="addons"]').first().click();
    const drawer = sheet.locator('.addon-choices-editor');
    await drawer.waitFor();
    await drawer.locator('[data-choice-label]').first().fill('真实三店加购保存验收');
    await sheet.locator('[data-sheet-action="apply-drawer"]').click();
    await sheet.locator('[data-sheet-action="save"]').click();
    const source = await spin(() => app.read(operations + '/catalog/shared-sources/9900012?shop_id=intel'),
      item => JSON.stringify(item).includes('真实三店加购保存验收'), '输出源的结构化加购未保存');
    assert.match(JSON.stringify(source), /真实三店加购保存验收/);
    await toConfigs();
    await waitTable();
  });

  await step('同一账号另一会话写入触发刷新提醒', async () => {
    await app.externalEdit({shortName: '另一会话更新的简称'});
    await page.clock.fastForward(3_600_500);
    await frame.getByRole('button', {name: '刷新工作台 · 有更新', exact: true}).waitFor();
    await frame.getByText(/服务端有更新/, {exact: false}).filter({visible: true}).first().waitFor();
    assert.equal(await short.inputValue(), '配置1：网页整机｜进阶版');
    await frame.locator('#workspace-sync').click();
    await waitTable();
    await waitName('另一会话更新的简称');
  });

  await step('库存、价格变化、操作记录、回收站、加购包与含税核算价入口', async () => {
    await menu('库存', '检查商品库存');
    await frame.locator('#inventory-check-page').waitFor();
    await toConfigs();
    await menu('库存', '检查价格变化');
    await frame.locator('#dialog[open]').waitFor();
    await closeDialog();
    await frame.getByRole('navigation', {name: '工作台功能'}).getByRole('button', {name: '记录', exact: true}).click();
    await frame.locator('#dialog[open] #activity-kind').waitFor();
    await closeDialog();
    await frame.locator('#link-recycle-shortcut').click();
    await frame.locator('.rb-config [data-close]').click();
    await menu('维护', '加购包维护');
    await frame.locator('#pack-maintenance-list').waitFor();
    await closeDialog();
    await menu('维护', '当前店铺核算价');
    await frame.locator('#cost-source-rows tr').first().waitFor();
    assert.equal(await frame.locator('#cost-workbook-refresh').count(), 0);
    await closeDialog();
    await menu('维护', '批量修改配件 / 加购');
    await frame.locator('#global-candidates').waitFor();
    assert.equal(await frame.locator('#global-export').isVisible(), false);
    await closeDialog();
  });

  await step('刷新恢复 IndexedDB 草稿，冲突显示服务端与草稿值', async () => {
    const draft = '刷新后仍存在的简称';
    await short.fill(draft);
    await short.press('Enter');
    await waitName(draft);
    const iframe = await page.locator('.legacy-workbench-frame').elementHandle();
    await (await iframe.contentFrame()).waitForFunction(() => !window.workbenchHasPendingChanges());
    await page.reload();
    await waitTable();
    await waitName(draft);
    assert.equal((await readConfig()).shortName, '另一会话更新的简称');
    await app.externalEdit({shortName: '冲突中的服务端简称'});
    await save();
    const conflict = frame.locator('#dialog[open]');
    await conflict.getByRole('button', {name: '处理冲突', exact: true}).click();
    await conflict.getByText(draft, {exact: true}).waitFor();
    await conflict.getByText('冲突中的服务端简称', {exact: true}).waitFor();
    await closeDialog();
    assert.equal((await readConfig()).shortName, '冲突中的服务端简称');
  });

  await step('共享宿主主题、自动保存、清理缓存和真实 NAS 退出', async () => {
    await frame.locator('#workbench-theme-toggle').click();
    assert.equal(await frame.locator('html').getAttribute('data-workbench-theme'), 'dark');
    const more = frame.locator('#desktop-host-actions .app-more');
    await more.locator('summary').click();
    await more.getByRole('button', {name: '自动保存设置'}).click();
    await frame.getByText('自动保存设置', {exact: true}).filter({visible: true}).first().waitFor();
    await closeDialog();
    await more.locator('summary').click();
    await more.getByRole('button', {name: '清理缓存'}).click();
    const cache = page.locator('.cache-cleanup-dialog');
    await cache.getByRole('button', {name: '确认放弃草稿后清理'}).click();
    await cache.getByText(/已重新加载服务端最新资料/).waitFor();
    await cache.getByRole('button', {name: '完成'}).click();
    await waitName('冲突中的服务端简称');
    const sessions = async () => Number((await app.db.query('SELECT count(*) AS n FROM nas_auth.sessions')).rows[0].n);
    const before = await sessions();
    await frame.getByRole('button', {name: '退出账号', exact: true}).click();
    await page.getByRole('button', {name: '登录', exact: true}).waitFor();
    assert.equal(await sessions(), before - 1);
    assert.equal((await context.cookies()).length, 0);
    const state = await context.request.get(app.webOrigin + '/api/web-auth/session');
    assert.deepEqual(await state.json(), {ok: true, authenticated: false});
  });

  assert.deepEqual(requests.filter(path => /^\/(images|uploads|case-gallery)\//.test(path)), []);
  assert.deepEqual(canvas, []);
  assert.deepEqual(rejected, []);
  assert.deepEqual(errors, []);
});
