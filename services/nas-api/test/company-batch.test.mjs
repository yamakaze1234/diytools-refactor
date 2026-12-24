import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/http.mjs';
import {createCompanyIdentity} from '../src/company-identity.mjs';
import {createFormalCompanyAccess,parseCompanyAccess} from '../src/company-access.mjs';

// 使用合成员工与内存店铺，所有公司请求均由测试替身处理。
function fixture(){
 const storeName='DY-英特尔官方旗舰店';
 const state={calls:0,checks:0,syncs:0,enabled:true,status:200,groups:['甲']};
 const workspace='workbench-main',deploymentId='intel-production-fixture';
 const mapping=parseCompanyAccess(JSON.stringify({mode:'cq360-project-v1',workspace,deploymentId,
  endpoint:'https://supabase.cq360.top:33333/rest/v1/rpc/me',
  rules:[{groupId:'1',groupName:'甲',position:'运营',store:storeName,role:'operations'}]}));
 const verify=createCompanyIdentity({projectAccess:true,request:async()=>{
  state.calls++;
  const {groups,wait}=state,status=state.sequence?.shift()??state.status;
  if(status instanceof Error)throw status;
  if(wait)await wait();
  return status===200?Response.json({user:{id:'00000000-0000-4000-8000-000000000001',name:'员工',positions:['运营']},
   permissions:{store_names:[storeName],project_groups:groups,project_group_ids:groups.map(()=>1)}}):new Response(null,{status});
 }});
 const store={roles:async()=>{state.checks++;return state.enabled?[{shop_id:'intel',role:'operations'}]:[];},
  configurations:async()=>[]};
 const policy=createFormalCompanyAccess(mapping,{workspace,deploymentId,verify,storeFor:()=>store,
  projectDb:()=>({query:async()=>{state.syncs++;return {rows:[{accepted:true}]};}})});
 const handle=createHandler({companyLogin:true,formalAccess:policy,authenticate:policy.authenticate,shopStores:new Map([['intel',store]])});
 state.policy=policy;
 state.read=async(token='a',key='fixture',url='/api/v1/operations/configurations',method='GET')=>{
  const headers={authorization:'Bearer '+token+'.test.jwt',apikey:key};
  if(state.expected)headers['x-workbench-company-uid']=state.expected;
  const req={method,url,headers,headersDistinct:{authorization:token?[headers.authorization]:[],apikey:[key]}};
  let status;
  await policy.requestScope(req,()=>handle(req,{writeHead(code){status=code;},end(body){state.reply=JSON.parse(body);}}));
  return status;
 };
 return state;
}

test('并发普通读取共享一次公司验票，逐请求核本地权限，后续重新查询',async()=>{
 const s=fixture();
 assert.deepEqual(await Promise.all(Array.from({length:10},()=>s.read())),Array(10).fill(200));
 assert.deepEqual([s.calls,s.checks],[1,10]);
 assert.equal(await s.read(null),401);
 s.enabled=false;
 assert.equal(await s.read(),403);
 assert.deepEqual([s.calls,s.checks],[2,11]);
 s.enabled=true;
 s.groups=[];
 assert.equal(await s.read(),403);
 assert.equal(s.calls,3);
});

test('隔离账号、短票、项目密钥及部署，登录和写入不参加合并',async()=>{
 const a=fixture(),b=fixture();
 assert.deepEqual(await Promise.all([a.read(),a.read('b'),a.read('a','another'),b.read(),
  a.read('a','fixture','/api/v1/me'),a.read('a','fixture',undefined,'PUT')]),[200,200,200,200,200,405]);
 assert.deepEqual([a.calls,b.calls],[5,1]);
});

test('短票过期、拒绝、公司不可用均不放行，恢复后重新验票',async()=>{
 const s=fixture();
 for(const [status,expected] of [[200,200],[401,401],[403,401],[503,503],[200,200]]){
  s.status=status;
  assert.deepEqual(await Promise.all([s.read(),s.read()]),[expected,expected]);
 }
 assert.equal(s.calls,6);
});

test('本人信息按能力返回，主体不符时不建档，旧客户端响应不变',async()=>{
 const s=fixture(),login=()=>s.read('a','fixture','/api/v1/me');
 await s.read('a','fixture','/healthz');
 assert.equal(s.reply.company_identity,'verified-name-v1');
 assert.equal(await login(),200);
 assert.equal(s.reply.company_name,undefined);
 s.expected='cq360:other';
 assert.equal(await login(),403);
 assert.equal(s.syncs,1);
 s.expected='cq360:00000000-0000-4000-8000-000000000001';
 s.sequence=[503,200];
 assert.equal(await login(),200);
 assert.equal(s.reply.company_name,'员工');
 assert.deepEqual([s.calls,s.syncs],[4,2]);
 assert.equal(await s.read('a','fixture','/api/v1/operations/configurations?shop_id=jonsbo'),403);
});

test('瞬断同批只补一次，持续故障拒绝，写入及提交前不补查',async()=>{
 const s=fixture();
 const reset=Object.assign(new Error('模拟断网'),{cause:{code:'ECONNRESET'}});
 s.sequence=[reset,200,503,503,200,503,200,503];
 assert.deepEqual(await Promise.all([s.read(),s.read()]),[200,200]);
 assert.equal(s.calls,2);
 assert.equal(await s.read(),503);
 assert.equal(s.calls,4);
 assert.equal(await s.read(),200);
 assert.equal(await s.read('a','fixture',undefined,'POST'),503);
 await s.policy.requestScope({},async()=>{
  await s.policy.authenticate(null,{headers:{authorization:['Bearer a.test.jwt'],apikey:['fixture']}});
  await assert.rejects(s.policy.beforeCommit({shop:'intel'}),{status:503});
 });
 assert.equal(s.calls,8);
});

test('验票发出后新请求不复用旧结果，提交前再次检查撤权',async()=>{
 const s=fixture(),started=Promise.withResolvers(),release=Promise.withResolvers();
 s.wait=()=>{started.resolve();return release.promise;};
 const old=s.read();
 await started.promise;
 s.wait=null;
 s.groups=[];
 assert.equal(await s.read(),403);
 release.resolve();
 assert.equal(await old,200);
 s.groups=['甲'];
 await s.policy.requestScope({},async()=>{
  await s.policy.authenticate(null,{headers:{authorization:['Bearer a.test.jwt'],apikey:['fixture']}});
  s.groups=[];
  await assert.rejects(s.policy.beforeCommit({shop:'intel'}),{status:403});
 });
 assert.equal(s.calls,4);
});
