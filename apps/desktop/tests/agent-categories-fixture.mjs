/** 真 CLI 和 JS 回归共用的隔离工作台。只有内存 SQLite，无网络客户端和登录信息。 */
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createInterface} from 'node:readline';
import {createNasAgentWorkflow} from '../public/workbench/nas-agent-workflow.js';

const fail=code=>{throw Object.assign(Error(code),{code});};
export function fixture(native=async()=>{}){
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE configs(id TEXT PRIMARY KEY, version INTEGER, doc TEXT)');
 for(const [id,productId,productCategory,shopId='intel'] of [
  ['a1','A',null],['a2','A',''],['b','B','本店专区'],['c','C','日常主推链接'],
  ['d','D',''],['e','E',''],['x','X','外店专区','jonsbo'],['t','T','主机模板'],['m1','M',''],['m2','M','本店专区']
 ]){
  const doc={shopId,id,productId,productCategory,product:'商品'+productId,spu:'001'+productId,
   skuId:id,price:6500,parts:[{qty:2}],actualParts:[{goodsId:'007'}],productCardColor:'#ffffff',custom:{keep:true}};
  db.prepare('INSERT INTO configs VALUES (?,1,?)').run(id,JSON.stringify(doc));
 }
 const all=()=>db.prepare('SELECT * FROM configs').all().map(r=>({...JSON.parse(r.doc),nasVersion:String(r.version)}));
 const read=id=>db.prepare('SELECT * FROM configs WHERE id=?').get(id);
 const calls={writes:[],reads:[],drafts:new Set(['d']),receipts:new Map()};
 const client={
  workspaceIndex:async()=>({revision:'example',summaries:all().filter(c=>c.shopId==='intel')}),
  async detail(id){
   const row=read(id),document=JSON.parse(row.doc);
   calls.reads.push([id,row.version]);
   if(calls.corrupt===id&&row.version>1)document.productCategory='错误';
   return {document,version:String(row.version),dependencies:{costs:{'007':'3'}}};
  },
  async workspaceReceipt(id){return calls.receipts.get(id)??fail('RECEIPT_NOT_FOUND');},
  async workspaceWrite(kind,{group,changes,operation_id}){
   const shop_id='intel';
   assert.equal(kind,'configurations');
   const members=all().filter(c=>c.shopId===shop_id&&c.productId===group.product_id).map(c=>c.id);
   assert.deepEqual(group.configuration_ids,members);
   assert.deepEqual(changes.map(c=>c.id),members);
   if(calls.conflict===group.product_id)fail('VERSION_CONFLICT');
   for(const {id,document,action,expected_version,dependencies} of changes){
    const row=read(id);
    assert.equal(action,'replace');
    assert.equal(expected_version,String(row.version));
    assert.deepEqual(dependencies,{costs:{'007':'3'}});
    assert.deepEqual(document,{...JSON.parse(row.doc),productCategory:document.productCategory});
   }
   const receipt={kind,operation_id,shop_id,changes:changes.map(({id,document})=>{
    db.prepare('UPDATE configs SET version=version+1,doc=? WHERE id=?').run(JSON.stringify(document),id);
    return {operation_id,shop_id,configuration_id:id,version:String(read(id).version),archived:false};
   })};
   calls.writes.push(group.product_id);
   calls.receipts.set(operation_id,receipt);
   if(calls.lost)fail('NETWORK_ERROR');
   return receipt;
  },
 };
 const run=createNasAgentWorkflow({
  access:async shop=>{
   assert.equal(shop,'intel');
   return {client,assertWritable(){},async assertDrafts(ids){if(ids.some(id=>calls.drafts.has(id)))fail('UNSAVED_DRAFT');}};
  },
  blocked:()=>calls.busy,lock:()=>()=>{},native,refresh:async()=>true,
 });
 return {run,calls,all,db};
}

// 仅由 Rust 集成测试启动，stdin/stdout 模拟 WebView 领取和回执桥接。
if(process.argv[2]==='--category-bridge'){
 const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();
 const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
 const {run,db}=fixture(async(action,payload)=>{
  send({action,payload});
  assert.equal((await lines.next()).value,'ok');
 });
 for await(const line of lines){
  try{send({result:await run(JSON.parse(line))});}
  catch(error){send({error:{code:error.code??'ERROR',message:error.message}});}
 }
 db.close();
}
