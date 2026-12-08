/** 独立窗使用与主窗相同的 iframe 和 React 配置卡片。 */
import {useState} from 'react';
import {createPortal} from 'react-dom';
import LegacyWorkbench from './LegacyWorkbench';
import WorkbenchThemeToggle from './WorkbenchThemeToggle';
import './App.css';

const shop=new URLSearchParams(location.search).get('shop')||'intel';
const ignoreDirty=()=>{};

export default function PriceWindow(){
 const [header,setHeader]=useState<HTMLElement|null>(null);
 return <main className="independent-price-host">
  <LegacyWorkbench nasMain priceShop={shop} onDirty={ignoreDirty} onHeaderTarget={setHeader}/>
  {header&&createPortal(<WorkbenchThemeToggle/>,header)}
 </main>;
}
