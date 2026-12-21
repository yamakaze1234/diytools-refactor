import {useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Button} from '@/components/ui/button';

type Result={checked?:number;matches?:number;names?:unknown[][];status?:string;skuCount?:number;sha256?:string;readback?:string;writeAttempted?:boolean;http?:number|null;reason?:string;postStatus?:string};
type Action='shipment-check'|'shipment-submit'|'check-spus'|'shipment-names'|'ff07-preflight'|'ff07-submit'|'ff07-readback'|'logout';

export default function Ff07CompanyTrial({onSignedOut}:{onSignedOut:()=>void}){
  const [ready,setReady]=useState(false);
  const [consumed,setConsumed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState('');
  async function run(action:Action){
    setBusy(true);
    setResult('');
    setReady(false);
    try{
      const reply=await invoke<Result>('company_employee_auth',{action});
      if(action==='shipment-check'){setReady(reply.checked===371);setResult('预检 '+reply.checked+' 个，已有 '+reply.matches+' 个。按清单核对，仅追补首轮回读与当前工作台之间的已核实换件。');return;}
      if(action==='shipment-submit'){setResult('回读一致 '+reply.checked+' 个');return;}
      // 只展示精确查询结果，不触发任何保存。
      if(action==='check-spus'){setResult(`已查 ${reply.checked} 个 SPU，命中 ${reply.matches} 条记录，未上传。`);return;}
      if(action==='shipment-names'){setResult(JSON.stringify(reply.names));return;}
      if(action==='logout'){onSignedOut();return;}
      if(reply.status==='empty_global_view'){
        setReady(true);
        setResult(`全局精确查询确认暂无该 SPU。文件匹配，含 ${reply.skuCount} 个 SKU。提交前将再次查询。\nSHA256 ${reply.sha256}`);
      }else{
        if(reply.writeAttempted)setConsumed(true);
        const state=reply.readback==='verified'?'逐字段回读一致':reply.readback==='field_mismatch'?'回读字段不一致':
          reply.readback==='not_found'?'未读到该 SPU':'回读未能确认';
        setResult([reply.writeAttempted?`单次提交 HTTP ${reply.http??'未知'}（${reply.postStatus==='accepted'?'已接收':'未确认'}）`:'独立回读',state,reply.reason].filter(Boolean).join(' · '));
      }
    }catch(reason){
      const message=String(reason);
      if(message.includes('FF07_POST_ALREADY_ATTEMPTED'))setConsumed(true);
      setResult(message==='FF07_ALREADY_EXISTS'?'已存在相同 SPU，提交已停止。':message);
    }finally{setBusy(false);}
  }
  // 仅本次授权范围，向公司写入前核对已保存版本。
  if(import.meta.env.VITE_SHIPMENT_BATCH==='1')return <main style={{margin:'4rem auto',maxWidth:800}}>
    <h1>三店实际出货同步</h1>
    <Button disabled={busy} onClick={()=>void run('shipment-names')}>补查库存原名</Button>
    <Button disabled={busy} onClick={()=>void run('shipment-check')}>核对三店商品</Button>
    <Button disabled={!ready||busy} onClick={()=>void run('shipment-submit')}>同步并回读</Button>
    <p role="status">{busy?'正在核对…':result.startsWith('[[')?'原名查询完成':result}</p>
  </main>;
  // 查重模式仅显示读取入口，原生层同时拒绝提交。
  if(import.meta.env.VITE_SPU_CHECK_ONLY==='1')return <main className="startup-page" style={{margin:'4rem auto',maxWidth:680}}>
    <h1>三店商品只读查重</h1>
    <Button disabled={busy} onClick={()=>void run('check-spus')}>开始只读查重</Button>
    <p role="status">{busy?'正在核对公司商品…':result}</p>
  </main>;
  // 提交必须由此按钮明确触发。预检和独立回读只发商品 GET。
  return <main className="startup-page" style={{margin:'4rem auto',maxWidth:680,padding:'0 1.5rem'}}>
    <h1>FF07 单商品试验</h1>
    <p>固定商品试验已结束</p>
    <p>只提交固定文件中的基础商品和实际出货配置。已存在时停止。</p>
    <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
      <Button disabled={busy} onClick={()=>void run('shipment-names')}>只读补查 ERP 原名</Button>
      <Button disabled={busy||consumed} onClick={()=>void run('ff07-preflight')}>只读预检</Button>
      <Button disabled={busy||!ready||consumed} onClick={()=>void run('ff07-submit')}>明确提交一次</Button>
      <Button disabled={busy} onClick={()=>void run('ff07-readback')}>独立回读</Button>
      <Button disabled={busy} onClick={()=>void run('logout')}>退出</Button>
    </div>
    <p role="status" style={{whiteSpace:'pre-wrap'}}>{busy?'正在核对…':result}</p>
  </main>;
}
