import {extractClaimedMemory,resolveConfigMemory} from './memory-consistency.js';
import {partCapacity,capacityText} from './component-capacity.js';
import {categoryFromName,observedErpCategory} from './component-category.js';
/** 配置命名兼容规则：解析旧编号、压缩 CPU/GPU 和容量名称，提供批量命名建议。 */
// Naming functions extracted read-only from user supplied V5.0 HTML.
    /** 从旧配置名称识别顺序编号，供命名和排序复用。 */
    function configOrdinal(value) {
      const text = String(value || "").trim().replace(/^配置/, "");
      if (/^\d+$/.test(text)) return Number(text);
      const cn = ["一","二","三","四","五","六","七","八","九","十","十一","十二","十三","十四","十五","十六","十七","十八","十九","二十","二十一","二十二","二十三","二十四","二十五","二十六","二十七","二十八","二十九","三十"];
      const index = cn.indexOf(text);
      return index >= 0 ? index + 1 : 0;
    }


    function arabicConfigName(value) {
      const text = String(value || "").trim();
      const ordinal = configOrdinal(text);
      return ordinal ? `配置${ordinal}` : text;
    }


    export function shortCpu(text) {
      const value = String(text || "").toUpperCase();
      let m = value.match(/(?:ULTRA\s*[3579]|\bU[3579])\s*[- ]?\s*([0-9]{3}(?:KF|K|F|T|HX|H|U|V)?(?:\s*PLUS)?)(?![A-Z0-9])/);
      if (m) return m[1].replace(/\s+/g, " ").trim();
      m = value.match(/\bI[3579]\s*[- ]?\s*([0-9]{4,5}[A-Z]{0,3})\b/);
      if (m) return m[1];
      m = value.match(/\bRYZEN\s*[3579]\s*[- ]?\s*([0-9]{4,5}(?:[A-Z][A-Z0-9]{0,4})?)\b/);
      if (m) return m[1];
      m = value.match(/\b([0-9]{4,5}(?:X3D|[A-Z]{0,3}))\b/);
      if (m) return m[1];
      m = value.match(/\b([0-9]{3}(?:KF|K|F|T)(?:\s*PLUS)?)(?![A-Z0-9])/);
      return m ? m[1].replace(/\s+/g, " ").trim() : "";
    }


    function gpuInfo(text) {
      const value = String(text || "");
      const compact = value.toUpperCase().replace(/\s+/g, "");
      // Keep the China-market 5090D distinct; V2 uses the same short label.
      const is5090D = /(?:^|[^0-9])5090\s*D(?:\s*V2)?(?![A-Z0-9])/i.test(value);
      const modelMatch = is5090D ? [null, "RTX5090D"] : compact.match(/(RTX[0-9]{4}(?:TI|SUPER)?|RX[0-9]{4}(?:XT|GRE)?|ARC[A-Z0-9]+)/);
      let model = modelMatch ? modelMatch[1].replace("RTX", "RTX ").replace("TI", "Ti") : "";
      const vramMatches = [...value.toUpperCase().matchAll(/(?:^|[^A-Z0-9])(\d{1,2})\s*G(?:B)?\b/g)];
      const vram = vramMatches.length ? vramMatches[vramMatches.length - 1][1] : "";
      const keepVram = /RTX\s*5060\s*TI/i.test(model) && vram === "16";
      return { model, vram: keepVram ? "16GB" : "" };
    }


    function formatOneGpuTail(value) {
      const text = String(value || "").trim();
      const is5060Ti = /(?:RTX\s*)?5060\s*Ti/i.test(text);
      return text
        .replace(/(^|\s)(\d{1,2})\s*G(?:B)?\b/ig, (match, prefix, amount) =>
          is5060Ti && amount === "16" ? `${prefix}16GB` : ""
        )
        .replace(/\s+/g, " ")
        .trim();
    }


    /** 将 ERP 套装信息转为标准配置名。 */
    function normalizedErpConfigName(pkg) {
      const raw = String(pkg.erpConfigNameRaw || "").trim();
      const actualCpu = pkg.cpuShort || shortCpu((pkg.parts.CPU || {}).display) || "CPU";
      const colonIndex = Math.max(raw.indexOf("："), raw.indexOf(":"));
      const rawPrefix = colonIndex >= 0 ? raw.slice(0, colonIndex).trim() : "";
      const prefix = arabicConfigName(/^配置(?:\d+|[一二三四五六七八九十]+)$/.test(rawPrefix) ? rawPrefix : pkg.name);
      const body = colonIndex >= 0 ? raw.slice(colonIndex + 1).trim() : "";
      const dividerIndex = body.indexOf("丨");
      const rawCpu = dividerIndex >= 0 ? body.slice(0, dividerIndex).trim() : "";
      const rawTail = dividerIndex >= 0 ? body.slice(dividerIndex + 1).trim() : body;
      const cpu = !rawCpu || rawCpu === "无" || rawCpu === "0" ? actualCpu : rawCpu;
      const tail = rawTail
        .split(/\s+/)
        .map(value => value.trim())
        .filter(value => value && value !== "无" && value !== "0");
      const versionOnlyTail = pkg.version && tail.length === 1 && tail[0] === pkg.version;
      if (!tail.length || versionOnlyTail) {
        tail.length = 0;
        if (pkg.gpu === "无卡" || pkg.gpu === "无" || !pkg.gpu) tail.push("无卡");
        else tail.push(pkg.gpu);
        if (pkg.vram && pkg.vram !== "无" && !String(tail.join(" ")).includes(pkg.vram)) tail.push(pkg.vram);
      }
      if (pkg.version && !tail.includes(pkg.version)) tail.push(pkg.version);
      return `${prefix || pkg.name}：${cpu}丨${(pkg.gpuManual?tail.join(" "):formatOneGpuTail(tail.join(" ")))}`;
    }


    function shortCapacityText(value, qty = "") {
      const text = String(value || "")
        .replace(/[Ｇｇ]/g, "G")
        .replace(/[Ｔｔ]/g, "T")
        .replace(/[Ｂｂ]/g, "B")
        .trim();
      if (!text || text === "0" || text === "无") return "";
      const explicitQty = Number((text.match(/(?:x|×|\*)\s*(\d+)\s*$/i) || [])[1] || 0);
      const suffixQty = explicitQty > 0 && explicitQty <= 16 ? explicitQty : 0;
      const multiplier = Math.max(1, Number(suffixQty || qty || 1) || 1);
      const capacityText = suffixQty ? text.replace(/(?:x|×|\*)\s*\d+\s*$/i, "") : text;
      const candidates = [];
      const pattern = /(\d+(?:\.\d+)?)\s*(TB|T|GB|G)(?![A-Z])/ig;
      let match;
      while ((match = pattern.exec(capacityText))) {
        const before = capacityText[match.index - 1] || "";
        if (/[A-Z]/i.test(before)) continue;
        const amount = Number(match[1]);
        const unit = match[2].toUpperCase();
        candidates.push({ amount, gb: unit.startsWith("T") ? amount * 1024 : amount });
      }
      if (!candidates.length) return "";
      let selected = candidates[candidates.length - 1];
      if (suffixQty && candidates.length > 1) {
        const perStick = candidates[candidates.length - 1];
        const total = candidates.find(item => Math.abs(item.gb - perStick.gb * suffixQty) < 0.001);
        if (total) selected = { ...total, noMultiply: true };
      }
      const totalGb = selected.gb * (selected.noMultiply ? 1 : multiplier);
      if (totalGb >= 1024 && totalGb % 1024 === 0) return `${totalGb / 1024}T`;
      return `${Number.isInteger(totalGb) ? totalGb : totalGb.toFixed(1).replace(/\.0$/, "")}G`;
    }


    function compactPartCapacity(pkg, type) {
      const part = (pkg.parts || {})[type] || {};
      return part.capacityGb!=null?capacityText(part.capacityGb,part.qty):shortCapacityText(part.displayWithQty || part.display, part.qty);
    }


    function compactGpuText(value) {
      const text = String(value || "")
        .replace(/\b(?:RTX|GTX)\s*/ig, "")
        .replace(/(\d+)\s*GB\b/ig, "$1G")
        .replace(/\s+/g, " ")
        .trim();
      const keepVram = /5060\s*Ti/i.test(text) && /\b16G\b/i.test(text);
      return keepVram ? text : text.replace(/\s+\d+G\b/ig, "").trim();
    }


    function compactCpuText(value) {
      return String(value || "")
        .replace(/\b(250K|270K)\s+PLUS\b/ig, "$1")
        .replace(/\s+/g, " ")
        .trim();
    }


    /** 缩短 ERP 配件描述，生成适合列表和图片展示的名称。 */
    function compactErpConfigName(pkg, rows) {
      const parts = pkg.parts || {};
      const cpu = compactCpuText(pkg.cpuShort
        || (typeof shortCpu === "function" ? shortCpu((parts.CPU || {}).display) : "")
        || (parts.CPU || {}).display
        || "CPU");
      const isNoGpu = pkg.gpu === "无卡" || pkg.gpu === "无" || (parts.显卡 || {}).id === "0";
      let gpuText = isNoGpu ? "无卡" : (pkg.gpu || (parts.显卡 || {}).display || "显卡");
      if (!isNoGpu && pkg.vram && pkg.vram !== "无" && !String(gpuText).includes(pkg.vram)) {
        gpuText = `${gpuText} ${pkg.vram}`;
      }
      // 人工简称按原文显示，保留专业卡后缀及用户填写的显存。
      gpuText = pkg.gpuManual ? gpuText : compactGpuText(gpuText);
      const memory = compactPartCapacity(pkg, "内存") || "内存";
      const storage = compactStorage(pkg, rows) || "固态";
      const version = String(pkg.version || "").trim();
      const body = `${cpu}+${gpuText}+${memory}+${storage}`;
      return `${arabicConfigName(pkg.name) || "配置"}：${version ? `${body}丨${version}` : body}`;
    }


// 旧配置名可能自带已过期的内存承诺。自动简称只沿用其编号，避免修复后又把错误容量拼回前缀。
function automaticPrefix(name,memory){
 if(memory.status!=='resolved'||!/[0-9０-９]\s*[gGｇＧ]/.test(name))return name;
 const claim=extractClaimedMemory(name);
 if(claim.status!=='resolved'||claim.claimedGb===memory.totalGb)return name;
 return name.trim().match(/^配置(?:[0-9０-９]+|[一二三四五六七八九十]+)/)?.[0]||'配置';
}

// 仅格式二的单条硬盘行显示双盘规格。先检查原始行，避免同槽被覆盖后误判混搭。
function compactStorage(pkg, rows) {
 const disk=pkg.parts.硬盘;
 if(Number(disk?.qty)===2 && [500,512].includes(disk.capacityGb)){
  const disks=rows.filter(p=>p.slot==='硬盘'||(observedErpCategory(p.erpCategory)||categoryFromName(p.slot)||categoryFromName(p.name))==='硬盘');
  // 多容量名称和套装仍走原来的总量展示，数量只认配置行。
  const name=String(disk.display||'').normalize('NFKC');
  if(disks.length===1 && (name.match(/\d+(?:\.\d+)?\s*[GT]B?(?![A-Z])/ig)||[]).length<=1 &&
     !/(?:[GT]B?\s*[x×*]\s*\d+|\d+\s*[x×*]\s*\d+\s*[GT])/i.test(name))return `${disk.capacityGb}*2`;
 }
 return compactPartCapacity(pkg,'硬盘');
}

/** 按选定命名格式返回建议名称，不直接覆盖手工名称。 */
export function suggestedName(c,format="compact",memory=resolveConfigMemory(c,{side:'display'})) {
 const parts=Object.fromEntries((c.parts||[]).map(p=>[p.slot,{id:p.goodsId||"0",display:p.name,qty:p.qty,capacityGb:partCapacity(p,p.slot==='内存'?'memoryGb':p.slot==='硬盘'?'storageGb':'vramGb')}]));
 // 按所有展示行合计一次，不让同名槽或配件列丢失，也不拿多档位的最后一档充当标配。
 if(memory.status==='resolved')parts.内存={capacityGb:memory.totalGb,qty:1};
 else delete parts.内存;
 const g=parts.显卡?.id!=="0" ? gpuInfo(parts.显卡?.display||"") : {model:"无卡",vram:"无"}; const manualGpu=c.parts.find(p=>p.slot==='显卡')?.hardwareOverrides?.gpuName?.trim(); if(manualGpu&&parts.显卡?.id!=="0"){g.model=manualGpu;g.vram="";} if(!manualGpu&&/5060\s*TI/i.test(g.model))g.vram=parts.显卡?.capacityGb===16?'16GB':''; const pkg={name:automaticPrefix(c.name,memory),version:c.version,parts,cpuShort:(c.parts.find(p=>p.slot==='CPU')?.hardwareOverrides?.cpuName||c.parts.find(p=>p.slot==='CPU')?.hardwareFacts?.cpuName||shortCpu(parts.CPU?.display||"")),gpu:g.model,gpuManual:!!manualGpu,vram:g.vram,erpConfigNameRaw:""}; return format==="compact"?compactErpConfigName(pkg,c.parts):normalizedErpConfigName(pkg); }
