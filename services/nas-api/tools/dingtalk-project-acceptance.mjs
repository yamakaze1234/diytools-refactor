// 钉钉扫码和项目组数据均为合成。整个服务只监听本机，业务读写复用真实 NAS API。
import { randomBytes, createHash, createHmac, X509Certificate } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Fault, requireValue } from '../src/config.mjs';
import { crossShopCostAction } from '../src/cost-sync.mjs';
import QRCode from 'qrcode';
import {pathToFileURL} from 'node:url';
import {startApprovedLocal} from './cq360-approved-local.mjs';
import {mockInventory} from './cq360-inventory-test.mjs';
import {shops,people,projectGroups,groupLabels,companyMe,companyStoreIds,workbenchRights} from './cq360-test-contract.mjs';
import {companyFixture,companyDifference,importedCompanyInput} from './cq360-company-preview.mjs';
import { startSourceAcceptance } from './shared-sources-acceptance.mjs';

const workspaceId = 'workbench-main';
const orgId = 'demo-cq360';
const deploymentId = 'intel-production-dingtalk-test';
const random = () => randomBytes(24).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
const uid = id => orgId + ':' + people[id].id;
const ensure = (value, code='FORBIDDEN', status=403) => requireValue(value,code,status);

export async function createDemoAccess({ data, secret, now=Date.now, certificateUntil=null, authorizationMs=120_000, company=[], samples=null }) {
  const sessions = new DatabaseSync(join(data,'simulated-identity.sqlite'));
  sessions.exec("CREATE TABLE IF NOT EXISTS staff_keys (hash TEXT PRIMARY KEY, employee TEXT NOT NULL) STRICT;"+
    "CREATE TABLE IF NOT EXISTS disabled_employees (employee TEXT PRIMARY KEY) STRICT;"+
    "CREATE TABLE IF NOT EXISTS revoked_shops (employee TEXT NOT NULL, shop TEXT NOT NULL, PRIMARY KEY(employee,shop)) STRICT;"+
    "CREATE TABLE IF NOT EXISTS revoked_groups (employee TEXT NOT NULL, group_id INTEGER NOT NULL, PRIMARY KEY(employee,group_id)) STRICT");
  const active = new Map(), attempts = new Map();
  // 联调样本使用短范围的本机票据。公司密钥、JWT 和真实商品字段不进入这个服务。
  const companySampleOnly=process.env.DIYTOOLS_COMPANY_SAMPLE_READONLY==='1';
  const companyLocalEdits=companySampleOnly&&process.env.DIYTOOLS_COMPANY_LOCAL_EDITS==='1';
  // 既有真实样本导入可能由原生投影补形，空数组不足以证明正式保存时没有加购。
  let importedSample=Boolean(samples);
  let sampleProvenance=new Map();
  const companyRights=(member,shop)=>ensure(permission(member.employeeId,shop).includes('sync'));
  let sampleSession=null;
  let fault = false, disconnected = false, inventoryMode = 'normal', businessDb, withDatabase;
  const queryInventory=mockInventory(samples,now);
  const person = id => Object.hasOwn(people,id) ? people[id] : null;
  const isDisabled = id => person(id)?.disabled===true||!!sessions.prepare('SELECT 1 FROM disabled_employees WHERE employee=?').get(id);
  const flow = id => {
    const attempt = attempts.get(id);
    if (attempt && ['waiting','scanned','desktop-confirm'].includes(attempt.status) && attempt.expires <= now()) {
      attempt.status = 'authorization-timeout';
    }
    return attempt;
  };
  const groupsFor=id=>person(id).groups.filter(group=>!sessions.prepare('SELECT 1 FROM revoked_groups WHERE employee=? AND group_id=?').get(id,group));
  const me=id=>companyMe(person(id),groupsFor(id));
  const permission = (id,shop) => companySampleOnly ? (sampleSession?.uid===id?sampleSession.rights[shop]??[]:[]) :
    isDisabled(id)||sessions.prepare('SELECT 1 FROM revoked_shops WHERE employee=? AND shop=?').get(id,shop) ? [] :
    workbenchRights(person(id),me(id),shop);
  const checkService = () => ensure(!fault,'PERMISSION_SERVICE_UNAVAILABLE',503);
  const jwtSecret = randomBytes(32);
  const jwtPart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const clampTtl = input => /^\d+$/.test(input??'') ? Math.max(5,Math.min(Number(input),600)) : 600;
  const ttl = clampTtl(process.env.DIYTOOLS_DINGTALK_TEST_JWT_SECONDS);
  const counts = {issued:0, exchanged:0, checked:0};
  const keyRow = hash => sessions.prepare('SELECT employee FROM staff_keys WHERE hash=?').get(hash);
  const invalidateKeys = id => {
    // 保留短票索引到原到期时间，核权能明确区分已撤销和普通 JWT 过期。
    sessions.prepare('DELETE FROM staff_keys WHERE employee=?').run(id);
  };
  const identity = id => {
    const employee = person(id);
    ensure(employee && !isDisabled(id),'EMPLOYEE_DISABLED',401);
    return { uid: uid(id), workspaceId, name: employee.name, orgId, employeeId: id };
  };
  const authorize = (header, { verify=true }={}) => {
    if(companySampleOnly){
      ensure(sampleSession&&header==='Bearer '+sampleSession.token,'UNAUTHENTICATED',401);
      const {uid}=sampleSession;
      return {uid,workspaceId,name:'隔离配置样本',employeeId:uid};
    }
    if (verify) checkService();
    const token = active.get(header?.startsWith('Bearer ') ? header.slice(7) : '');
    ensure(token && token.expires>now(),'UNAUTHENTICATED',401);
    const member=identity(token.id);
    ensure(keyRow(token.hash)?.employee===token.id,'ACCESS_KEY_REVOKED',401);
    return member;
  };
  const issue = id => {
    identity(id);
    const personalKey='staff_'+randomBytes(32).toString('base64url');
    sessions.prepare('INSERT INTO staff_keys VALUES (?,?)').run(digest(personalKey),id);
    counts.issued++;
    return personalKey;
  };
  const localAuth = {
    login() { throw new Fault('DINGTALK_REQUIRED',401); },
    refresh() { throw new Fault('UNAUTHENTICATED',401); },
    logout() { return {}; },
    authenticate: authorize,
  };
  function access(member) {
    const id=member.employeeId;
    // 已核验会话使用员工显示名，保留演示账号选择中的职责说明。
    return { uid:member.uid, name:member.name, displayName:person(id).displayName??member.name, orgId, employeeId:id, administrator:id==='admin',
      groups:groupLabels(groupsFor(id)), projectGroups:person(id).groups.map(group=>({id:group,name:projectGroups.get(group).name,enabled:groupsFor(id).includes(group)})),
      assignedShops:shops.filter(shop=>workbenchRights(person(id),companyMe(person(id),person(id).groups),shop).includes('read')),
      shops:Object.fromEntries(shops.map(shop=>[shop,permission(id,shop)]).filter(([,rights])=>rights.includes('read'))) };
  }
  const writeRoles = async id => {
    const db=businessDb;
    await db.query('DELETE FROM nas_business.operation_group_members WHERE workspace_id=$1 AND uid=$2',[workspaceId,uid(id)]);
    await db.query('DELETE FROM nas_business.shop_roles WHERE workspace_id=$1 AND uid=$2',[workspaceId,uid(id)]);
    await db.query('DELETE FROM nas_business.dingtalk_test_viewers WHERE workspace_id=$1 AND uid=$2',[workspaceId,uid(id)]);
    await db.query('INSERT INTO nas_business.members(workspace_id,uid,enabled) VALUES ($1,$2,$3) ON CONFLICT (workspace_id,uid) DO UPDATE SET enabled=EXCLUDED.enabled',[workspaceId,uid(id),!isDisabled(id)]);
    for(const shop of shops){
      const rights=permission(id,shop);
      if(rights.includes('edit'))await db.query('INSERT INTO nas_business.operation_group_members(workspace_id,group_code,uid) VALUES ($1,$2,$3)',[workspaceId,'dingtalk-'+shop,uid(id)]);
      else if(rights.includes('read'))await db.query('INSERT INTO nas_business.dingtalk_test_viewers VALUES ($1,$2,$3)',[workspaceId,uid(id),shop]);
    }
  };
  const updateRoles=async(id,update)=>withDatabase(async()=>{
    update();
    await businessDb.exec('BEGIN');
    try{await writeRoles(id);await businessDb.exec('COMMIT');}
    catch(error){await businessDb.exec('ROLLBACK');fault=true;throw error;}
  });
  const control = async (command,body) => {
    if (command==='scenario') {
      if (body.kind==='fault') {
        fault=body.enabled===true;
        if(!fault)disconnected=false;
      }
      else if (body.kind==='disconnect') disconnected=body.enabled===true;
      else if (body.kind==='inventory') {
        ensure(['normal','partial','timeout','empty','drift','no-name'].includes(body.mode),'INVALID_SCENARIO',400);
        inventoryMode=body.mode;
      }
      else if (body.kind==='revoke') {
        ensure(person(body.employee)&&shops.includes(body.shop),'INVALID_SCENARIO',400);
        await updateRoles(body.employee,()=>{
          if(body.enabled===true)sessions.prepare('INSERT OR IGNORE INTO revoked_shops VALUES (?,?)').run(body.employee,body.shop);
          else sessions.prepare('DELETE FROM revoked_shops WHERE employee=? AND shop=?').run(body.employee,body.shop);
        });
      } else if(body.kind==='group'){
        ensure(person(body.employee)?.groups.includes(body.group),'INVALID_SCENARIO',400);
        await updateRoles(body.employee,()=>{
          if(body.enabled===true)sessions.prepare('INSERT OR IGNORE INTO revoked_groups VALUES (?,?)').run(body.employee,body.group);
          else sessions.prepare('DELETE FROM revoked_groups WHERE employee=? AND group_id=?').run(body.employee,body.group);
        });
      } else if (body.kind==='expire') {
        ensure(person(body.employee),'INVALID_SCENARIO',400);
        invalidateKeys(body.employee);
      } else if (body.kind==='disable') {
        ensure(person(body.employee)&&body.employee!=='admin','INVALID_SCENARIO',400);
        await updateRoles(body.employee,()=>{
          sessions.prepare('INSERT OR IGNORE INTO disabled_employees VALUES (?)').run(body.employee);
        });
        invalidateKeys(body.employee);
      } else throw new Fault('INVALID_SCENARIO',400);
      return {ok:true};
    }
    if (command==='start') {
      for (const [id, value] of attempts) {
        if (value.expires <= now()) attempts.delete(id);
      }
      ensure(attempts.size<100,'TOO_MANY_ATTEMPTS',429);
      const id=random(), expires=now()+authorizationMs;
      if(body.channel==='desktop-demo'){
        // 固定演示身份，页面不能替换此轮电脑确认和授权的人。
        attempts.set(id,{expires,status:'desktop-confirm',employee:'operator'});
        return {status:'desktop-confirm',id,expiresAt:expires,name:person('operator').name};
      }
      ensure(body.channel===undefined||body.channel==='scan','INVALID_AUTHORIZATION',400);
      // 二维码载荷仅为无链接的演练标记，与原生保存的授权尝试 ID 相互独立。
      const {modules}=QRCode.create('DIY-WORKBENCH-OFFLINE:'+random());
      let path='';
      for (let row=0; row<modules.size; row++) {
        for (let column=0; column<modules.size; column++) {
          if (modules.get(row,column)) path+=`M${column+4} ${row+4}h1v1h-1z`;
        }
      }
      attempts.set(id,{expires,status:'waiting'});
      return {status:'waiting',id,expiresAt:expires,qr:{size:modules.size+8,path},
        employees:Object.entries(people).map(([id,person])=>({id,name:person.name}))};
    }
    ensure(['scan','confirm','cancel','fail'].includes(command),'NOT_FOUND',404);
    const attempt=flow(body.id);
    if (!attempt) return {status:'authorization-timeout'};
    const status=()=>({status:attempt.status});
    if (!['waiting','scanned','desktop-confirm'].includes(attempt.status)) return status();
    if (command==='cancel'||command==='fail') {
      attempt.status=command==='cancel'?'cancelled':'failed';
      return status();
    }
    if (command==='scan') {
      ensure(attempt.status!=='desktop-confirm','INVALID_AUTHORIZATION',409);
      if (attempt.status==='waiting') {
        ensure(person(body.employee),'INVALID_AUTHORIZATION',400);
        attempt.employee=body.employee;
        attempt.status='scanned';
      }
      return {status:'scanned',name:person(attempt.employee).name,expiresAt:attempt.expires};
    }
    // 手机扫码或电脑演示确认才能签发会话，每次尝试只签发一次。
    ensure(['scanned','desktop-confirm'].includes(attempt.status),'SCAN_REQUIRED',409);
    if (isDisabled(attempt.employee)) {
      attempt.status='disabled';
      return status();
    }
    checkService();
    const personalKey=issue(attempt.employee);
    attempt.status='used';
    return {status:'verified',personal_key:personalKey,employee_id:person(attempt.employee).id,workspace_id:workspaceId};
  };
  const maySyncInventory=member=>shops.every(shop=>['edit','cost','sync'].every(right=>permission(member.employeeId,shop).includes(right)));
  async function findFullSaves(shop,configs){
    const candidates=configs.filter(row=>!row.savedInputError).map(row=>({id:row.id,version:row.nasVersion}));
    if(!candidates.length)return new Set();
    ensure(shops.includes(shop));
    // 仅在本机隔离数据库取保存凭证的存在性，不授予读者审计表权限，也不返回原回执。
    const schema=shop+'_live';
    const {rows}=await withDatabase(()=>businessDb.query(`SELECT c.id FROM jsonb_to_recordset($2::jsonb) c(id text,version bigint)
     WHERE EXISTS (SELECT 1 FROM ${schema}.audit_events a WHERE a.shop_id=$1 AND a.configuration_id=c.id
       AND a.next_version=c.version AND a.action IN ('create','replace'))
     OR EXISTS (SELECT 1 FROM ${schema}.workspace_audit a JOIN ${schema}.workspace_receipts r USING(workspace_id,actor_uid,operation_id)
       WHERE r.shop_id=$1 AND r.kind='configurations' AND a.resource_id=c.id AND a.next_version=c.version
       AND a.action IN ('create','replace') AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.result->'changes') x
        WHERE x->>'configuration_id'=c.id AND x->>'version'=c.version::text))`,[shop,JSON.stringify(candidates)]));
    return new Set(rows.map(row=>row.id));
  }
  const policy = {
    localInventoryApply:companyLocalEdits,
    employeeConnectionDown(){return disconnected;},
    requireProjectKey(headers){ensure(headers.apikey==='cq360-local-demo','UNAUTHENTICATED',401);},
    inventory(query,headers){
      const shop=headers['x-workbench-test-shop'], encoded=headers['x-project-group'];
      ensure(headers.apikey==='cq360-local-demo','UNAUTHENTICATED',401);
      const actor=authorize(headers.authorization);
      ensure(shops.includes(shop),'INVALID_SHOP',400);
      ensure(me(actor.employeeId).permissions.module_levels.库存>=1,'FORBIDDEN',403);
      let group;
      try{group=encoded?decodeURIComponent(encoded):null;}
      catch{throw new Fault('INVALID_INVENTORY_GROUP',400);}
      return queryInventory(query,{shop,group,full:actor.employeeId==='admin',groups:groupsFor(actor.employeeId),
        rights:permission(actor.employeeId,shop),mode:inventoryMode});
    },
    exchange(personalKey){
      checkService();
      ensure(typeof personalKey==='string'&&/^staff_[a-zA-Z0-9_-]{43}$/.test(personalKey),'INVALID_PERSONAL_KEY',401);
      const hash=digest(personalKey), row=keyRow(hash);
      ensure(row,'ACCESS_KEY_REVOKED',401);
      identity(row.employee);
      for(const [key,value] of active)if(value.expires<=now())active.delete(key);
      const deadline=Math.floor(now()/1000)+ttl;
      const payload=jwtPart({sub:person(row.employee).id,exp:deadline,iat:Math.floor(now()/1000),jti:random()});
      const claims=jwtPart({alg:'HS256',typ:'JWT'})+'.'+payload;
      const token=claims+'.'+createHmac('sha256',jwtSecret).update(claims).digest('base64url');
      active.set(token,{id:row.employee,hash,expires:deadline*1000});
      counts.exchanged++;
      return {apikey:'cq360-local-demo',access_token:token,expires_in:ttl,expires_at:deadline,...me(row.employee)};
    },
    companyMe(header,apikey){
      ensure(apikey==='cq360-local-demo','UNAUTHENTICATED',401);
      const member=authorize(header), employee=member.employeeId;
      const grants=access(member);
      const inventoryGroups=Object.fromEntries(Object.keys(grants.shops).map(shop=>[shop,
        groupsFor(employee).map(group=>projectGroups.get(group)).filter(group=>group?.stores.includes(companyStoreIds[shop])).map(group=>group.name)]));
      counts.checked++;
      // workbench 为模拟夹具的店铺映射，外部公司协议仍以 user 与 permissions 为准。
      return {...me(employee),workbench:{member,access:grants,inventoryGroups}};
    },
    async companyPreview(member,shop,ids,store){
      ensure(permission(member.employeeId,shop).includes('read'));
      const snapshot=await store.companyPreviewSnapshot(shop,ids);
      const full=importedSample?await findFullSaves(shop,snapshot.configs):null;
      checkService();
      ensure(permission(member.employeeId,shop).includes('read'));
      const rows=full?snapshot.configs.map(row=>({...row,savedFull:full.has(row.id)})):snapshot.configs;
      return {...companyDifference({shop,productIds:ids,rows,sources:snapshot.sources,company,
        inputIssue:importedSample?importedCompanyInput(samples,shop,sampleProvenance.get(shop)):null,
        revision:snapshot.revision}),
        syncSupported:false};
    },
    async companySync(member,shop){
      companyRights(member,shop);
      ensure(false,'COMPANY_SHIPMENT_WRITE_BLOCKED',409);
    },
    async command(command, body, header, apikey) {
      if(companySampleOnly){
        if(command==='capability'){
          const actor=authorize(header);
          ensure(shops.includes(body.shop)&&['cost','export','sync'].includes(body.right));
          ensure(permission(actor.employeeId,body.shop).includes(body.right));
          return {ok:true};
        }
        ensure(header==='Bearer '+secret,'UNAUTHENTICATED',401);
        if(command==='company-sample-clear'){sampleSession=null;return {ok:true};}
        ensure(command==='company-sample','NOT_FOUND',404);
        ensure(/^cq360-local:[a-f0-9]{64}$/.test(body.uid??'')&&Array.isArray(body.shops)&&body.shops.length>0&&
          new Set(body.shops).size===body.shops.length&&body.shops.every(shop=>shops.includes(shop)),'INVALID_REQUEST',400);
        const rights=Object.fromEntries(body.shops.map(shop=>{
          if(!companyLocalEdits)return [shop,['read']];
          const granted=body.rights?.[shop];
          ensure(Array.isArray(granted)&&new Set(granted).size===granted.length&&granted.includes('read')&&
            granted.every(right=>['read','edit','cost','sync','export','inventory'].includes(right))&&
            (!granted.includes('sync')||granted.includes('edit'))&&
            (!granted.includes('export')||granted.includes('edit')&&granted.includes('cost')),'INVALID_REQUEST',400);
          return [shop,granted];
        }));
        // 每次核权范围变化都作废旧本机票据，同一人失去写权时也撤回数据库角色。
        sampleSession=null;
        await withDatabase(async()=>{
          await businessDb.exec('BEGIN');
          try{
            await businessDb.query('INSERT INTO nas_business.members(workspace_id,uid,enabled) VALUES ($1,$2,true) ON CONFLICT DO NOTHING',[workspaceId,body.uid]);
            await businessDb.query('DELETE FROM nas_business.dingtalk_test_viewers WHERE workspace_id=$1 AND uid=$2',[workspaceId,body.uid]);
            await businessDb.query('DELETE FROM nas_business.operation_group_members WHERE workspace_id=$1 AND uid=$2',[workspaceId,body.uid]);
            for(const shop of body.shops){
              if(rights[shop].includes('edit'))await businessDb.query(
                'INSERT INTO nas_business.operation_group_members(workspace_id,group_code,uid) VALUES ($1,$2,$3)',
                [workspaceId,'dingtalk-'+shop,body.uid]);
              else await businessDb.query('INSERT INTO nas_business.dingtalk_test_viewers VALUES ($1,$2,$3)',[workspaceId,body.uid,shop]);
            }
            await businessDb.exec('COMMIT');
          }catch(error){await businessDb.exec('ROLLBACK');throw error;}
        });
        const token=random();
        sampleSession={uid:body.uid,rights,token};
        return {sample_access:token};
      }
      if(header!=='Bearer '+secret)ensure(apikey==='cq360-local-demo','UNAUTHENTICATED',401);
      if(command==='permissions')return access(authorize(header));
      if(command==='trace') {
        const actor=authorize(header);
        ensure(actor.employeeId==='admin');
        return {employees:Object.keys(people).map(id=>({id,name:person(id).name,enabled:!isDisabled(id),
          groups:groupLabels(groupsFor(id)), shops:Object.fromEntries(shops.map(shop=>[shop,permission(id,shop)]))}))};
      }
      if(command==='employee-status') {
        ensure(authorize(header).employeeId==='admin');
        ensure(person(body.employee)&&body.employee!=='admin'&&!person(body.employee).disabled&&typeof body.enabled==='boolean');
        await updateRoles(body.employee,()=>{
          if(body.enabled)sessions.prepare('DELETE FROM disabled_employees WHERE employee=?').run(body.employee);
          else sessions.prepare('INSERT OR IGNORE INTO disabled_employees VALUES (?)').run(body.employee);
        });
        if(!body.enabled)await control('scenario',{kind:'expire',employee:body.employee});
        return {ok:true};
      }
      if(command==='capability') {
        const actor=authorize(header);
        ensure(shops.includes(body.shop)&&['cost','export','sync'].includes(body.right));
        ensure(permission(actor.employeeId,body.shop).includes(body.right));
        return {ok:true};
      }
      ensure(header==='Bearer '+secret,'UNAUTHENTICATED',401);
      if(command==='certificate')return {validUntil:certificateUntil};
      if(command==='metrics')return {...counts};
      return control(command,body);
    },
    roles(member,shop,current) {
      const rights=permission(member.employeeId,shop);
      return rights.includes('read') ? current.map(row=>({...row,role:rights.includes('edit')?'operations':'viewer'})) : [];
    },
    capabilities(member,shop) {
      const rights=permission(member.employeeId,shop);
      return { cost_view:rights.includes('cost'), export_allowed:rights.includes('export'),
        sync_allowed:rights.includes('sync'), shared_sources:shops.every(id=>permission(member.employeeId,id).includes('shared')) };
    },
    authorize(member,shop,method,path) {
      const rights=permission(member.employeeId,shop);
      if(companySampleOnly){
        ensure(rights.includes('read'));
        if(method!=='GET'){
          ensure(companyLocalEdits&&rights.includes('edit'));
          // 外部同步在完整测试版内禁用。只准回环工作区、目录和凭据无关的本机操作。
          ensure(!/\/workspace\/(?:sales-publish|sales-recovery)(?:\/|$)/.test(path));
          if(/\/workspace\/costs(?:\/|$)/.test(path))ensure(rights.includes('cost')&&rights.includes('sync'));
        }
        if(path.endsWith('/workspace-export-snapshot'))ensure(rights.includes('export'));
        if(/\/workspace\/(?:profit|price-history)(?:\/|$)/.test(path))ensure(rights.includes('cost'));
        if(companyLocalEdits&&!rights.includes('inventory')){
          return value=>stripSampleInventory(rights.includes('cost')?value:stripCosts(value));
        }
        return rights.includes('cost')?null:stripCosts;
      }
      if (path.endsWith('/workspace/costs/sync-preview'))ensure(maySyncInventory(member));
      if (/\/workspace\/(?:profit|price-history)(?:\/|$)/.test(path))
        ensure(rights.includes('cost'));
      if (path.endsWith('/workspace-export-snapshot'))ensure(rights.includes('export'));
      if (/\/workspace\/(?:sales-publish|costs)(?:\/|$)/.test(path)&&method!=='GET')ensure(rights.includes('sync'));
      if (method!=='GET' && /\/catalog\/(?:shared-sources|gallery)(?:\/|$)/.test(path)) {
        ensure(shops.every(id => ['edit','shared'].every(right=>permission(member.employeeId,id).includes(right))));
      }
      return rights.includes('cost') ? null : stripCosts;
    },
    workspaceWrite(member,shop,kind,body){
      if(kind!=='costs'||!Array.isArray(body?.changes))return;
      if(companyLocalEdits&&body.changes.some(row=>row?.action==='erp_snapshot'||row?.action==='erp_sync')){
        ensure(permission(member.employeeId,shop).includes('inventory'));
      }
      if(body.changes.some(row=>row?.action==='erp_sync'))ensure(maySyncInventory(member));
      if(body.changes.some(row=>row?.action==='global_tax'||crossShopCostAction(row?.action)&&row.action!=='erp_sync')){
        ensure(shops.every(id=>['edit','cost','sync','shared'].every(right=>permission(member.employeeId,id).includes(right))));
      }
    },
    protectCosts(member,shop){return !permission(member.employeeId,shop).includes('cost');},
    restoreCosts(document,previous,costs){
      const clean=stripCosts(document);
      for(const list of ['parts','actualParts']){
        const prior=new Map((previous?.[list]??[]).map(row=>[row.lineId,row]));
        for(const part of clean[list]){
          const old=prior.get(part.lineId);
          // 同一行且仍为原货号及来源时沿用快照。换件后只采用当前店已核验的成本。
          const same=old&&old.goodsId===part.goodsId&&(old.sourceId??null)===(part.sourceId??null);
          const source=same?old:costs.get(part.goodsId);
          for(const key of Object.keys(source??{}))if(same?costKeys.test(key):['erp','tax'].includes(key))part[key]=source[key];
        }
      }
      if(previous?.wpsImport)clean.wpsImport=previous.wpsImport;
      return clean;
    },
    catalogWrite(member,shop,kind,body) {
      if(companyLocalEdits&&['sources','shared-sources'].includes(kind)){
        // 输出源的整体替换包含成本字段，只授权成本可见的编辑者，避免空值覆盖。
        ensure(permission(member.employeeId,shop).includes('cost'));
      }
      if(kind==='sources'&&body?.document?.shared===true) {
        ensure(shops.every(id=>['edit','shared'].every(right=>permission(member.employeeId,id).includes(right))));
      }
    },
    async image(member,hash,extension) {
      // 摘要不是授权。按店铺的可见素材入口核验，再读取图片。
      for(const shop of shops) if(permission(member.employeeId,shop).includes('read')){
        const schema=shop+'_live';
        const content=await withDatabase(()=>businessDb.query('SELECT 1 FROM '+schema+'.assets WHERE sha256=$1 AND extension=$2 LIMIT 1',
          [hash,extension]));
        if(content.rows.length)return;
      }
      throw new Fault('NOT_FOUND',404);
    },
  };
  return {policy,localAuth,async prepare(db,enqueue){
    businessDb=db;
    withDatabase=enqueue;
    // 再次启动时，即使外部样本文件已移走，仍保留本机已导入样本的来源判断。
    const {rows:[provenance]}=await db.query("SELECT to_regclass('public.real_sample_provenance') IS NOT NULL AS present");
    if(provenance.present){
      importedSample=true;
      const {rows}=await db.query('SELECT shop,digest FROM public.real_sample_provenance');
      sampleProvenance=new Map(rows.map(row=>[row.shop,row.digest]));
    }
    // 在随包装载的隔离数据库安装现有三店同步事务，沿用版本、回执和人工价保护。
    for(const file of ['028-cross-shop-cost-sync.sql','029-manual-tax-protection.sql',
      '030-incoming-stock.sql','031-erp-category.sql','033-source-default-tax-and-erp-name.sql']){
      await db.exec(await readFile(new URL('../sql/'+file,import.meta.url),'utf8'));
    }
    await db.exec("CREATE TABLE IF NOT EXISTS nas_business.dingtalk_test_viewers (workspace_id text NOT NULL, uid text NOT NULL, shop_id text NOT NULL, PRIMARY KEY(workspace_id,uid,shop_id)); REVOKE ALL ON nas_business.dingtalk_test_viewers FROM PUBLIC");
    // 模拟项目组的有效角色落到各店数据库授权视图。只读使用 sales 行，不具备数据库写权。
    for(const shop of shops){
      const group='dingtalk-'+shop;
      await db.query('INSERT INTO nas_business.operation_groups(workspace_id,group_code,display_name) VALUES ($1,$2,$2) ON CONFLICT DO NOTHING',[workspaceId,group]);
      await db.query("INSERT INTO nas_business.operation_group_shops VALUES ($1,$2,$3,'operations') ON CONFLICT DO NOTHING",[workspaceId,group,shop]);
      await db.exec("CREATE OR REPLACE VIEW "+shop+"_access.shop_roles WITH (security_barrier=true) AS "+
        "SELECT workspace_id,uid,shop_id,CASE WHEN bool_or(role='operations') THEN 'operations' ELSE 'sales' END AS role FROM ("+
        "SELECT r.workspace_id,r.uid,r.shop_id,r.role FROM nas_business.shop_roles r JOIN nas_business.members m USING (workspace_id,uid) WHERE m.enabled "+
        "UNION ALL SELECT workspace_id,uid,shop_id,role FROM nas_business.group_shop_roles "+
        "UNION ALL SELECT v.workspace_id,v.uid,v.shop_id,'sales' FROM nas_business.dingtalk_test_viewers v JOIN nas_business.members m USING(workspace_id,uid) WHERE m.enabled"+
        ") roles WHERE shop_id='"+shop+"' GROUP BY workspace_id,uid,shop_id");
    }
    for(const id of Object.keys(people))await writeRoles(id);
  },close(){ sessions.close(); }};
}
const costKeys=/^(?:defaultTax|erp|tax|(?:erp|tax)(?:Price|Cost|Profit|Missing|Unknown|UnitCents)|(?:nas|manual)?TaxOverride|cost|costs|profit|margin|costSource|costVersions|manualTax|unitCost|originalCost|profitHistory|costPolicy|erp_unit_cents|tax_unit_cents|cost_policy)$/i;
function stripCosts(value,parent='') {
  if(Array.isArray(value))return value.map(item=>stripCosts(item,parent));
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key,item])=>{
    // 库存和版本仍供查看及版本校验，金额从内层每一条记录移除。
    if(key==='costSource'||key==='costVersions'||parent==='dependencies'&&(key==='costs'||key==='sources'))
      return [[key,parent==='dependencies'||key==='costVersions'?item:stripCosts(item,key)]];
    if(parent==='wpsImport'&&key==='sourceText')return [];
    return costKeys.test(key)?[]:[[key,stripCosts(item,key)]];
  }));
}

function stripSampleInventory(value){
 if(Array.isArray(value))return value.map(stripSampleInventory);
 if(!value||typeof value!=='object')return value;
 return Object.fromEntries(Object.entries(value).filter(([key])=>!/^stock(?:Available|IncomingAvailable|UpdatedAt|Source|Status|Missing|Quantity)$/i.test(key))
  .map(([key,item])=>[key,stripSampleInventory(item)]));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
const [fixture,data]=process.argv.slice(2).map(path=>resolve(path));
const secret=process.env.DIYTOOLS_ACCEPTANCE_TOKEN;
if(!/^[0-9a-f-]{36}$/.test(secret??''))throw Error('缺少隔离启动标识');
delete process.env.DIYTOOLS_ACCEPTANCE_TOKEN;
await mkdir(data,{recursive:true});
const tls={key:await readFile(join(fixture,'test-key.pem')),cert:await readFile(join(fixture,'test-cert.pem')),network:'127.0.0.1',prefix:32};
if(process.env.DIYTOOLS_COMPANY_LOCAL_EDITS==='1'){
 const service=await startApprovedLocal({fixture,data,tls,deploymentId,secret,samplePath:process.env.DIYTOOLS_APPROVED_SAMPLE,
  createDemoAccess,companyFixture});
 const stop=async()=>{await service.close();process.exit();};
 process.once('SIGTERM',stop);process.once('SIGINT',stop);
 process.stdin.once('end',stop);process.stdin.resume();
 process.stdout.write(service.url+'\n');
}else{
const samples=await readFile(join(fixture,'real-samples.json'),'utf8').then(JSON.parse,error=>{
  if(error.code!=='ENOENT')throw error;
  return null;
});
const demo=await createDemoAccess({data,secret,certificateUntil:new Date(new X509Certificate(tls.cert).validTo).toISOString(),
  authorizationMs:process.argv[4]==='--short-test-timeout'?500:120_000,company:companyFixture(samples),samples});
const service=await startSourceAcceptance({fixture,folder:join(data,'pg'),root:join(data,'uploads'),
  tls,deploymentId,localAuth:demo.localAuth,accessPolicy:demo.policy,prepareAccess:demo.prepare,authenticate:demo.localAuth.authenticate,
  onStartupRequest:(path,status)=>console.error(status,path),verifyError:error=>console.error(error.code??'DB_ERROR',error.message)});
let stopping=false;
async function stop(){
  if(stopping)return;
  stopping=true;
  try {await service.close(); await demo.close();}
  finally { process.exit(); }
}
process.once('SIGTERM',stop);process.once('SIGINT',stop);
process.stdin.on('end',stop);process.stdin.resume();
process.stdout.write(service.url+'\n');

}

}
