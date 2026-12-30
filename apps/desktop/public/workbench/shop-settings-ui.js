/** 店铺设置 V2 界面：保留原有 ERP / 优惠券 / 服务承诺 / 费率分期全部能力，新增本店默认图片样式、独立图片显示店名、真实 Canvas 三版式预览与统一草稿/红框放弃底栏。 */
import {bindRuntimeBanner,runtimeBannerHtml} from './erp-runtime-ui.js';
import {defaultErpExtrasForShop,normalizeErpDefaultExtras} from './erp-default-extras.js';
import {renderPoster} from './poster.js';
import {SHOP_DEFAULT_META} from './poster-theme.js';
import {
 POSTER_BRAND_TEXT_MAX,
 POSTER_FOOTER_TEXT_MAX,
 POSTER_PALETTE_KEYS,
 POSTER_SHOP_NAME_MAX,
 POSTER_TEMPLATE_FONTS,
 POSTER_TEMPLATE_UPGRADE_WEIGHTS,
 POSTER_UPGRADE_SIZE_MAX,
 POSTER_UPGRADE_SIZE_MIN,
 applyShopPosterTemplateToConfig,
 defaultShopPosterTemplate,
 normalizePosterShopName,
 normalizeShopPosterTemplate,validBrandPng,BRAND_PNG_MAX_BYTES
} from './shop-poster-template.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

const PALETTE_LABELS=Object.freeze({
 bg:'画布背景',
 panel:'配件底色',
 text:'主体文字',
 accent:'强调与数量',
 muted:'辅助文字',
 line:'分隔线',
 serviceBg:'服务条底色'
});

const WEIGHT_LABELS=Object.freeze({
 400:'400 常规',
 500:'500 中等',
 600:'600 半粗',
 700:'700 粗体'
});

const DOWNLOAD_ICON='<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
const UNDO_ICON='<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>';

/** 渲染店铺设置弹窗顶栏附加区域（作用域标签 + 右上角全店按链接分批导出快捷入口）。 */
export function shopSettingsHeaderHtml({shopId,name}){
 return `<div class="ss-header-extra">
  <span class="ss-scope-chip"><span class="ss-shop-dot" data-shop="${esc(shopId)}"></span>${esc(name)} · 仅对本店生效</span>
  <div class="ss-header-right">
   <button type="button" id="shop-settings-open-batch-export">${DOWNLOAD_ICON}<span>全店按链接分批导出</span></button>
  </div>
 </div>`;
}

/** 渲染店铺设置 V2 四分区内容与统一底栏。 */
export function shopSettingsHtml({shopId='intel',name,settings={},serviceText='',pricingHtml='',erpShopId='',extrasCount=0}){
 const meta=SHOP_DEFAULT_META[shopId]||{name:''};
 const posterShopName=normalizePosterShopName(settings?.posterShopName);
 const tpl=normalizeShopPosterTemplate(shopId,settings?.posterTemplate);
 const erpNameDisplay=String(settings?.erpShopName||'').trim()||'尚未填写 ERP 店铺名称';
 const erpIdDisplay=String(erpShopId||'').trim()||'未填';

 return `<section id="shop-settings-panel" data-shop-id="${esc(shopId)}">
  <nav class="shop-settings-tabs" role="tablist" aria-label="店铺设置标签">
   <button type="button" role="tab" data-shop-tab="erp" aria-selected="true">ERP 店铺与固定附加 <span class="ss-tab-count" id="shop-tab-extras-count">${Number(extrasCount)||0}</span> <span class="ss-dirty-dot" data-dirty-dot="erp" hidden aria-label="有未保存修改"></span></button>
   <button type="button" role="tab" data-shop-tab="base" aria-selected="false">店铺券与服务承诺 <span class="ss-dirty-dot" data-dirty-dot="base" hidden aria-label="有未保存修改"></span></button>
   <button type="button" role="tab" data-shop-tab="rule" aria-selected="false">运营费率与分期息点 <span class="ss-dirty-dot" data-dirty-dot="rule" hidden aria-label="有未保存修改"></span></button>
   <button type="button" role="tab" data-shop-tab="poster" aria-selected="false">本店默认图片样式 <span class="ss-dirty-dot" data-dirty-dot="poster" hidden aria-label="有未保存修改"></span></button>
  </nav>

  <div class="ss-scroll-body">
   <!-- Tab 1：ERP 店铺与固定附加 -->
   <section data-shop-panel="erp" role="tabpanel">
    <div class="ss-banner">
     <div><strong>ERP 店铺名称与图片显示店名分离：</strong>此处的「ERP 店铺名称」仅用于本机 ERP 匹配映射，不作配置图顶部标题；如需修改配置图顶部店名，请前往「本店默认图片样式」修改「图片显示店名」。</div>
     <button type="button" id="shop-go-poster-name">去改图片显示店名 →</button>
    </div>

    <div class="ss-panel-box">
     <div class="shop-erp-identity">
      <label class="field">
       <span class="field-label-row"><span>ERP 店铺 ID</span><span class="field-subhint">长数字编码</span></span>
       <input id="shop-erp-id" inputmode="numeric" value="${esc(erpShopId)}">
      </label>
      <label class="field">
       <span class="field-label-row"><span>ERP 店铺名称</span><span class="field-subhint">仅用于 ERP 映射，不作配置图标题</span></span>
       <input id="shop-erp-name" maxlength="200" value="${esc(settings.erpShopName||'')}">
      </label>
     </div>

     <div class="ss-section-head">
      <div>
       <h3>ERP 匹配默认固定附加明细</h3>
       <p class="ss-hint">本店勾选匹配时自动加入；同 GoodID 合并数量。</p>
      </div>
      <div class="ss-head-actions">
       <button type="button" id="shop-extra-restore">恢复本店默认</button>
       <button type="button" id="shop-extra-toggle" aria-expanded="false">+ 新增配件</button>
      </div>
     </div>

     ${runtimeBannerHtml}
     <div id="shop-extra-session" class="erp-session-status" role="status" data-connected="false">
      <span id="shop-extra-session-text">正在读取本机 ERP 状态…</span>
      <button type="button" id="shop-extra-banner-login" hidden>登录 ERP</button>
     </div>

     <div id="shop-extras-table"></div>

     <section id="shop-extra-add" hidden>
      <div class="ss-inline-row">
       <label class="field">通过 ERP 搜索选件<input id="shop-extra-query" type="search" placeholder="ERP 配件名称或 GoodID"></label>
       <button id="shop-extra-search" type="button">搜索 ERP</button>
       <button id="shop-extra-connect" type="button">连接 ERP</button>
      </div>
      <div id="shop-extra-login" hidden>
       <div class="ss-inline-row">
        <label class="field">ERP 账号<input id="shop-extra-user" autocomplete="off"></label>
        <label class="field">ERP 密码<input id="shop-extra-password" type="password" autocomplete="new-password"></label>
        <button class="primary" id="shop-extra-signin" type="button">登录本机 ERP 会话</button>
       </div>
      </div>
      <div id="shop-extra-results" role="group" aria-label="ERP 配件搜索结果"></div>
      <div class="ss-inline-row">
       <label class="field" style="max-width:160px;">默认数量<input id="shop-extra-qty" type="number" min="1" step="1" value="1"></label>
       <button class="primary" id="shop-extra-add-button" type="button" disabled>添加所选配件</button>
      </div>
     </section>
     <p id="shop-extra-status" role="status" class="ss-hint"></p>
     <div class="ss-tab-actions">
      <button class="primary" id="shop-erp-save" type="button">保存 ERP 店铺与固定附加</button>
     </div>
    </div>
   </section>

   <!-- Tab 2：店铺券与服务承诺 -->
   <section data-shop-panel="base" role="tabpanel" hidden>
    <div class="ss-panel-box">
     <div class="ss-section-head"><h3>店铺优惠券金额</h3></div>
     <label class="field" style="max-width:260px;">店铺优惠券金额（元）<input id="shop-coupon" type="number" min="0" step=".01" value="${esc(settings.coupon??0)}"></label>
     <p class="ss-hint" style="margin-top:6px;">售价 = 到手价 + 店铺优惠券。</p>
     <div class="ss-tab-actions">
      <button class="primary" id="coupon-save" type="button">保存店铺优惠券</button>
     </div>
    </div>

    <div class="ss-panel-box">
     <div class="ss-section-head">
      <div>
       <h3>默认服务承诺</h3>
       <p class="ss-hint">新建空白配置和商品链接时使用，修改后可立即在「本店默认图片样式」预览效果。</p>
      </div>
      <button id="service-reset" type="button">填入系统默认文案</button>
     </div>
     <label class="field"><textarea id="shop-service-text" rows="3" maxlength="1000">${esc(serviceText)}</textarea></label>
     <label class="ss-check-item" style="margin-top:8px;"><input id="shop-service-existing" type="checkbox"> <span>同时更新本店仍使用旧默认文案的配置</span></label>
     <div class="ss-tab-actions">
      <button class="primary" id="service-save" type="button">保存默认服务承诺</button>
     </div>
    </div>
   </section>

   <!-- Tab 3：运营费率与分期息点 -->
   <section data-shop-panel="rule" role="tabpanel" hidden>
    <div class="ss-panel-box">
     <div class="ss-section-head"><h3>全局修改本店运营费率</h3></div>
     <label class="field" style="max-width:260px;">运营费率（%）<input id="shop-overview-fee-rate" type="number" min="0" max="30" step="0.0001" required disabled></label>
     <small id="shop-fee-rate-note" role="status" class="ss-hint" style="display:block;margin-top:6px;"></small>
     <div class="ss-tab-actions">
      <button type="button" id="shop-fee-rate-save" class="primary" disabled>应用到本店全部在用配置</button>
     </div>
    </div>

    <div class="ss-panel-box">
     <div class="ss-section-head">
      <div>
       <h3>分期息点设置</h3>
       <p class="ss-hint">6 / 12 期读取本店设置，24 期固定 10%。</p>
      </div>
     </div>
     ${pricingHtml}
     <div class="ss-tab-actions">
      <button class="primary" id="shop-price-save" type="button">保存分期息点</button>
     </div>
    </div>
   </section>

   <!-- Tab 4：本店默认图片样式与图片显示店名 -->
   <section data-shop-panel="poster" role="tabpanel" hidden>
    <div class="ss-poster-layout" id="shop-poster-layout">
     <div class="ss-poster-controls">
      <div class="ss-panel-box">
       <div class="ss-section-head">
        <h3>图片显示店名（与 ERP 店铺名分离）</h3>
        <span class="sbe-tag">实时反映到清单图 / SKU 补白 / SKU 专用</span>
       </div>
       <div class="ss-name-sep-grid">
        <div class="ss-erp-readonly-box">
         <div class="field-subhint">ERP 店铺名称（只读对照 · ID <span id="shop-poster-erp-id-ref">${esc(erpIdDisplay)}</span>）</div>
         <div class="ss-erp-val" id="shop-poster-erp-ref">${esc(erpNameDisplay)}</div>
         <div class="field-subhint" style="margin-top:3px;">修改图片店名不会影响 ERP 映射</div>
        </div>
        <div>
         <label class="field">
          <span class="field-label-row">
           <span>图片显示店名</span>
           <button type="button" id="shop-poster-copy-erp" style="min-height:22px;padding:1px 7px;font-size:11px;">填入ERP名</button>
          </span>
          <input id="shop-poster-shop-name" type="text" maxlength="${POSTER_SHOP_NAME_MAX}" placeholder="${esc(meta.name)}" value="${esc(posterShopName)}">
         </label>

        </div>
       </div>
      </div>

      <div class="ss-panel-box">
       <div class="ss-section-head">
        <div>
         <h3>本店默认图片样式</h3>
         <p class="ss-hint">链接指定主题时优先使用该主题。浅深模板分别保存品牌标识、配色和升级字色，其余设置共用。</p>
        </div>
        <button type="button" id="shop-poster-reset-palette">恢复当前配色</button>
       </div>

       <label class="field">
        <span>默认出图主题</span>
        <select id="shop-poster-default-theme">
         <option value="light">浅色</option>
         <option value="dark"${tpl.theme==='dark'?' selected':''}>深色</option>
        </select>
       </label>
       <div class="ss-grid-3" style="margin-bottom:10px;">
        <div class="field">
         <span>当前编辑模板</span>
         <div class="ss-seg-group" role="group" aria-label="当前编辑模板">
          <button type="button" data-poster-theme="light" aria-pressed="${String(tpl.theme==='light')}">浅色</button>
          <button type="button" data-poster-theme="dark" aria-pressed="${String(tpl.theme==='dark')}">深色</button>
         </div>
        </div>
        <label class="field">
         <span>内置字体</span>
         <select id="shop-poster-font" aria-label="内置字体">
          ${POSTER_TEMPLATE_FONTS.map(font=>`<option value="${esc(font)}"${tpl.fontFamily===font?' selected':''}>${esc(font)}</option>`).join('')}
         </select>
        </label>
        <div class="field">
         <span>默认 SKU 图模式</span>
         <div class="ss-seg-group" role="group" aria-label="默认 SKU 图模式">
          <button type="button" data-poster-sku-mode="padded" aria-pressed="${String(tpl.skuMode==='padded')}">SKU 补白</button>
          <button type="button" data-poster-sku-mode="dedicated" aria-pressed="${String(tpl.skuMode==='dedicated')}">SKU 专用</button>
         </div>
        </div>
       </div>

       <div id="shop-brand-editor" style="margin-bottom:12px">
        <div class="ss-grid-3">
         <label class="field"><span>图片品牌标识</span><select id="shop-brand-mode">
          <option value="default">沿用本店标识</option><option value="text">自定义文字</option>
          <option value="png">上传 PNG</option><option value="off">关闭</option>
         </select></label>
         <label class="field" data-brand-text><span>品牌文字</span><input id="shop-poster-brand-text" maxlength="${POSTER_BRAND_TEXT_MAX}"></label>
         <label class="field" data-brand-text><span>品牌字体</span><select id="shop-brand-font">${POSTER_TEMPLATE_FONTS.map(f=>`<option>${esc(f)}</option>`).join('')}</select></label>
         <label class="field" data-brand-text><span>文字颜色</span><input type="color" id="shop-brand-color"></label>
         <label class="field" data-brand-png><span id="shop-brand-status">透明 PNG · 256 KiB 内</span><input type="file" accept="image/png" id="shop-brand-file"></label>
         <label class="field" data-brand-size><span id="shop-brand-size-label">字号</span><input type="number" min="10" max="96" id="shop-brand-size"></label>
        </div>
        <p class="ss-hint">只影响当前主题的图片标识，位置可在排版工具中调整。</p>
       </div>
       <div class="field">
        <span>整体配色（对应真实色板，修改即时生效）</span>
        <div class="ss-palette-grid">
         ${POSTER_PALETTE_KEYS.map(key=>`<label class="ss-pal-cell"><span>${esc(PALETTE_LABELS[key])}</span><input type="color" id="shop-pal-${esc(key)}" data-poster-palette="${esc(key)}" value="${esc(tpl.palette[key])}" aria-label="${esc(PALETTE_LABELS[key])}"></label>`).join('')}
        </div>
       </div>

       <div class="ss-grid-3">
        <label class="field">
         <span>升级说明字色</span>
         <div class="ss-color-inline">
          <input type="color" id="shop-poster-upgrade-color" value="${esc(tpl.upgradeColor)}" aria-label="升级说明字色">
          <span class="ss-color-hex" id="shop-poster-upgrade-hex">${esc(tpl.upgradeColor)}</span>
         </div>
        </label>
        <label class="field">
         <span>升级文字字号 (px)</span>
         <input type="number" id="shop-poster-upgrade-size" min="${POSTER_UPGRADE_SIZE_MIN}" max="${POSTER_UPGRADE_SIZE_MAX}" step="1" value="${esc(tpl.upgradeSize)}">
        </label>
        <label class="field">
         <span>升级字重</span>
         <select id="shop-poster-upgrade-weight" aria-label="升级字重">
          ${POSTER_TEMPLATE_UPGRADE_WEIGHTS.map(w=>`<option value="${w}"${tpl.upgradeWeight===w?' selected':''}>${esc(WEIGHT_LABELS[w])}</option>`).join('')}
         </select>
        </label>
       </div>

       <div class="ss-check-row">
        <label class="ss-check-item"><input type="checkbox" id="shop-poster-case-visible"${tpl.caseVisible?' checked':''}><span>显示机箱图（清单图/补白）</span></label>
        <label class="ss-check-item"><input type="checkbox" id="shop-poster-show-upgrades"${tpl.showUpgrades?' checked':''}><span>显示升级说明</span></label>
        <label class="ss-check-item"><input type="checkbox" id="shop-poster-show-addons"${tpl.showAddons?' checked':''}><span>显示加购与选配区</span></label>
        <label class="ss-check-item"><input type="checkbox" id="shop-poster-show-service"${tpl.showService?' checked':''}><span>显示底部服务承诺条</span></label>
       </div>

       <label class="field">
        <span class="field-label-row"><span>页脚说明 (footer)</span><span class="field-subhint">上限 ${POSTER_FOOTER_TEXT_MAX} 字</span></span>
        <input id="shop-poster-footer" type="text" maxlength="${POSTER_FOOTER_TEXT_MAX}" value="${esc(tpl.footerText)}">
       </label>
      </div>
     </div>

     <!-- 右侧真实 Canvas 预览台 -->
     <aside class="ss-preview-stage" aria-label="本店图片样式实时预览台">
      <div class="ss-preview-view-tabs" role="group" aria-label="预览版式切换">
       <button type="button" data-preview-format="long" aria-pressed="true">清单图</button>
       <button type="button" data-preview-format="padded" aria-pressed="false">SKU 补白</button>
       <button type="button" data-preview-format="dedicated" aria-pressed="false">SKU 专用</button>
      </div>
      <div class="ss-preview-toolbar">
       <select id="shop-preview-config" aria-label="选择当前店铺在用配置预览"></select>
       <div class="ss-seg-group" role="group" aria-label="预览对照模式">
        <button type="button" data-preview-compare="single" aria-pressed="true">单图实时</button>
        <button type="button" data-preview-compare="compare" aria-pressed="false">改前 / 改后对照</button>
       </div>
      </div>
      <div class="ss-preview-canvas-wrap" id="shop-preview-viewport">
       <div class="ss-preview-empty" id="shop-preview-empty">正在准备预览…</div>
       <div class="ss-preview-col" id="shop-preview-col-before" hidden>
        <span class="ss-compare-label">修改前（当前已保存）</span>
        <canvas id="shop-preview-canvas-before" aria-label="修改前真实配置图预览"></canvas>
       </div>
       <div class="ss-preview-col" id="shop-preview-col-after" hidden>
        <span class="ss-compare-label" id="shop-preview-label-after" hidden>修改后（本次草稿）</span>
        <canvas id="shop-preview-canvas-after" aria-label="当前草稿真实配置图预览"></canvas>
       </div>
      </div>
      <div class="ss-preview-foot">
       <span id="shop-preview-meta">读取当前店铺真实配置进行 Canvas 渲染</span>
       <span id="shop-preview-size"></span>
      </div>
     </aside>
    </div>
   </section>
  </div>

  <!-- 底部统一操作栏 -->
  <footer class="ss-footer">
   <div class="ss-footer-status">
    <span class="ss-status-tag" id="shop-dirty-badge" data-dirty="false">已同步</span>
    <span id="shop-dirty-summary">当前无未保存修改 · 仅对${esc(name)}生效</span>
   </div>
   <div class="ss-footer-actions">
    <button type="button" id="shop-discard-changes" hidden>${UNDO_ICON}<span>放弃未保存修改</span></button>
    <span class="ss-footer-sep" id="shop-discard-sep" hidden aria-hidden="true"></span>
    <button type="button" id="shop-save-only">仅保存本店设置</button>
    <button type="button" id="shop-save-and-export" class="ss-btn-primary">${DOWNLOAD_ICON}<span>保存并按链接分批导出全店配置图</span></button>
   </div>
  </footer>
 </section>`;
}

/** 绑定店铺设置 V2 全部交互、统一草稿脏态追踪、ERP 登录复用与真实 Canvas 预览。 */
export function bindShopSettings(root,{
 shopId='intel',
 shopName='',
 settings={},
 serviceText='',
 erpShopId='',
 extras=[],
 search,
 connect,
 sessionStatus,
 errorText=error=>error?.message||String(error),
 readPricingRule=null,
 writePricingRule=null,
 previewConfigs=[],
 loadPreviewConfig=null,
 projectPreviewConfig=null,
 renderImage=renderPoster,
 onSaveAll=null,
 onOpenBatchExport=null,
 onToast=()=>{}
}){
 const $=selector=>root.querySelector(selector);
 const $$=selector=>[...root.querySelectorAll(selector)];
 const status=$('#shop-extra-status');
 const meta=SHOP_DEFAULT_META[shopId]||{name:''};
 const effectiveShopName=shopName||meta.name;

 let rows=normalizeErpDefaultExtras(extras);
 let selected=null;
 let generation=0;
 let previewFormat='long';
 let previewCompare='single';
 let previewToken=0;
 let previewTimer=null;
 let savingAll=false;
 const detailCache=new Map();

 // 记录已保存基线（用于脏态比较、一键放弃还原与改前/改后对照）
 const readCurrentPricingSafe=()=>{
  if(typeof readPricingRule!=='function')return null;
  try{return readPricingRule();}catch{return null;}
 };
 const initialHasSavedTemplate=Boolean(settings?.posterTemplate&&typeof settings.posterTemplate==='object');
 let savedState={
  erpShopId:String(erpShopId||'').trim(),
  erpShopName:String(settings?.erpShopName||'').trim(),
  extras:structuredClone(rows),
  coupon:String(settings?.coupon??0),
  serviceText:String(serviceText??''),
  pricingRule:readCurrentPricingSafe(),
  posterShopName:normalizePosterShopName(settings?.posterShopName),
  posterTemplate:normalizeShopPosterTemplate(shopId,settings?.posterTemplate),
  hasSavedTemplate:initialHasSavedTemplate
 };

 // 当前编辑侧只属于界面，不参与脏状态、持久化或全店出图。
 let editingTheme=savedState.posterTemplate.theme;
 let draftTemplate=structuredClone(savedState.posterTemplate);
 let activeTab='erp';

 function switchTab(tabName){
  activeTab=tabName;
  $$('[data-shop-tab]').forEach(tab=>tab.setAttribute('aria-selected',String(tab.dataset.shopTab===tabName)));
  $$('[data-shop-panel]').forEach(panel=>panel.hidden=panel.dataset.shopPanel!==tabName);
  if(tabName==='poster'){
   syncErpReference();
   schedulePreview(true);
  }
 }

 $$('[data-shop-tab]').forEach(button=>{
  button.onclick=()=>switchTab(button.dataset.shopTab);
 });

 // Tab 1 → Tab 4 快捷跳转「去改图片显示店名」
 $('#shop-go-poster-name').onclick=()=>{
  switchTab('poster');
  $('#shop-poster-shop-name')?.focus();
 };

 function syncErpReference(){
  const nameVal=$('#shop-erp-name')?.value?.trim()||'';
  const idVal=$('#shop-erp-id')?.value?.trim()||'';
  const refEl=$('#shop-poster-erp-ref');
  const idRefEl=$('#shop-poster-erp-id-ref');
  if(refEl)refEl.textContent=nameVal||'尚未填写 ERP 店铺名称';
  if(idRefEl)idRefEl.textContent=idVal||'未填';
 }

 // Tab 4「填入ERP名」：仅复制到图片显示店名，不改 ERP 店铺名称
 $('#shop-poster-copy-erp').onclick=()=>{
  const erpName=$('#shop-erp-name')?.value?.trim()||'';
  if(!erpName){
   onToast('请先在「ERP 店铺与固定附加」填写 ERP 店铺名称');
   return;
  }
  $('#shop-poster-shop-name').value=erpName.slice(0,POSTER_SHOP_NAME_MAX);
  syncDirty();
  schedulePreview();
 };

 function readExtrasSafe(){
  try{return read();}
  catch{return rows;}
 }

 // 仅用户实际修改品牌时升级旧模板，避免首次打开即出现未保存提示。
 let uploadId=0;
 function brandFor(theme){
  return draftTemplate.brands?.[theme]??{mode:'default',text:draftTemplate.brandText,fontFamily:draftTemplate.fontFamily,color:draftTemplate.themes[theme].palette.accent,size:44,png:''};
 }
 function showBrandFields(mode){
  for(const field of $$('[data-brand-text]'))field.style.display=mode==='text'?'':'none';
  $('[data-brand-png]').style.display=mode==='png'?'':'none';
  $('[data-brand-size]').style.display=['text','png'].includes(mode)?'':'none';
  $('#shop-brand-size-label').textContent=mode==='png'?'最大高度 · 等比':'字号';
 }
 function showPngStatus(png){
  $('#shop-brand-status').textContent=png?'已载入 PNG · 可重新选择':'透明 PNG · 256 KiB 内';
  $('#shop-brand-file').dataset.ready=String(Boolean(png));
 }
 function writeBrand(){
  uploadId++;
  const b=brandFor(editingTheme);
  $('#shop-brand-file').value='';
  $('#shop-brand-mode').value=b.mode;
  $('#shop-poster-brand-text').value=b.text;
  $('#shop-brand-font').value=b.fontFamily;
  $('#shop-brand-color').value=b.color;
  $('#shop-brand-size').value=b.size;
  showBrandFields(b.mode);
  showPngStatus(b.png);
 }
 function updateBrand(png=brandFor(editingTheme).png){
  const mode=$('#shop-brand-mode').value;
  draftTemplate.brands??={light:brandFor('light'),dark:brandFor('dark')};
  draftTemplate.brands[editingTheme]={mode,text:$('#shop-poster-brand-text').value,fontFamily:$('#shop-brand-font').value,
   color:$('#shop-brand-color').value,size:Number($('#shop-brand-size').value),png};
  showBrandFields(mode);
  showPngStatus(png);
  syncDirty();schedulePreview();
 }
 function readDraftTemplate(){
  const palette={};
  for(const key of POSTER_PALETTE_KEYS){
   palette[key]=String($(`#shop-pal-${key}`)?.value||draftTemplate.themes[editingTheme].palette[key]).toLowerCase();
  }
  const rawSize=Number($('#shop-poster-upgrade-size')?.value);
  const upgradeSize=Number.isFinite(rawSize)?rawSize:draftTemplate.upgradeSize;
  const upgradeWeight=Number($('#shop-poster-upgrade-weight')?.value)||draftTemplate.upgradeWeight;
  const theme=$('#shop-poster-default-theme').value;
  const upgradeColor=$('#shop-poster-upgrade-color').value.toLowerCase();
  const themes={...draftTemplate.themes,[editingTheme]:{palette,upgradeColor}};
  return {
   brandText:draftTemplate.brandText,
   ...(draftTemplate.brands?{brands:draftTemplate.brands}:{}),
   theme,
   fontFamily:$('#shop-poster-font')?.value||POSTER_TEMPLATE_FONTS[0],
   skuMode:draftTemplate.skuMode,
   themes,
   ...themes[theme],
   upgradeSize,
   upgradeWeight,
   caseVisible:Boolean($('#shop-poster-case-visible')?.checked),
   showUpgrades:Boolean($('#shop-poster-show-upgrades')?.checked),
   showAddons:Boolean($('#shop-poster-show-addons')?.checked),
   showService:Boolean($('#shop-poster-show-service')?.checked),
   footerText:String($('#shop-poster-footer')?.value??'')
  };
 }

 function writeTemplateToDom(tpl){
  draftTemplate=structuredClone(tpl);
  $('#shop-poster-default-theme').value=tpl.theme;
  writeEditingColors();
  $('#shop-poster-font').value=tpl.fontFamily;
  $$('[data-poster-sku-mode]').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.posterSkuMode===tpl.skuMode)));
  $('#shop-poster-upgrade-size').value=String(tpl.upgradeSize);
  $('#shop-poster-upgrade-weight').value=String(tpl.upgradeWeight);
  $('#shop-poster-case-visible').checked=tpl.caseVisible;
  $('#shop-poster-show-upgrades').checked=tpl.showUpgrades;
  $('#shop-poster-show-addons').checked=tpl.showAddons;
  $('#shop-poster-show-service').checked=tpl.showService;
  $('#shop-poster-footer').value=tpl.footerText;
 }

 // 仅回填当前侧颜色，避免重写正在输入的共享字段。
 function writeEditingColors(){
  writeBrand();
  const tpl=draftTemplate.themes[editingTheme];
  $$('[data-poster-theme]').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.posterTheme===editingTheme)));
  for(const key of POSTER_PALETTE_KEYS)$('#shop-pal-'+key).value=tpl.palette[key];
  $('#shop-poster-upgrade-color').value=tpl.upgradeColor;
  $('#shop-poster-upgrade-hex').textContent=tpl.upgradeColor;
 }

 function computeDirtyTabs(){
  const dirtyTabs={erp:false,base:false,rule:false,poster:false};
  // Tab 1
  const curErpId=String($('#shop-erp-id')?.value||'').trim();
  const curErpName=String($('#shop-erp-name')?.value||'').trim();
  const curExtras=readExtrasSafe();
  if(curErpId!==savedState.erpShopId||curErpName!==savedState.erpShopName||JSON.stringify(curExtras)!==JSON.stringify(savedState.extras)){
   dirtyTabs.erp=true;
  }
  // Tab 2
  const curCoupon=String($('#shop-coupon')?.value??'');
  const curService=String($('#shop-service-text')?.value??'');
  if(Number(curCoupon)!==Number(savedState.coupon)||curService!==savedState.serviceText){
   dirtyTabs.base=true;
  }
  // Tab 3（分期息点；运营费率由独立「应用到本店全部在用配置」操作）
  if(typeof readPricingRule==='function'&&savedState.pricingRule){
   const curRule=readCurrentPricingSafe();
   if(!curRule||JSON.stringify(curRule)!==JSON.stringify(savedState.pricingRule)){
    dirtyTabs.rule=true;
   }
  }
  // Tab 4
  const curPosterName=String($('#shop-poster-shop-name')?.value??'').trim();
  const curTpl=readDraftTemplate();
  if(curPosterName!==savedState.posterShopName||JSON.stringify(curTpl)!==JSON.stringify(savedState.posterTemplate)){
   dirtyTabs.poster=true;
  }
  return dirtyTabs;
 }

 function syncDirty(){
  const dirtyTabs=computeDirtyTabs();
  const labels=[];
  if(dirtyTabs.erp)labels.push('ERP 与固定附加');
  if(dirtyTabs.base)labels.push('店铺券与服务承诺');
  if(dirtyTabs.rule)labels.push('分期息点');
  if(dirtyTabs.poster)labels.push('默认图片样式/显示店名');
  const anyDirty=labels.length>0;

  for(const key of ['erp','base','rule','poster']){
   const dot=$(`[data-dirty-dot="${key}"]`);
   if(dot)dot.hidden=!dirtyTabs[key];
  }
  const badge=$('#shop-dirty-badge');
  if(badge){
   badge.dataset.dirty=String(anyDirty);
   badge.textContent=anyDirty?'有未保存修改':'已同步';
  }
  const summary=$('#shop-dirty-summary');
  if(summary){
   summary.textContent=anyDirty
    ? `已调整：${labels.join('、')} · 仅对${effectiveShopName}生效`
    : `当前无未保存修改 · 仅对${effectiveShopName}生效`;
  }
  const discardBtn=$('#shop-discard-changes');
  const discardSep=$('#shop-discard-sep');
  if(discardBtn)discardBtn.hidden=!anyDirty;
  if(discardSep)discardSep.hidden=!anyDirty;
  return {anyDirty,dirtyTabs};
 }

 // Tab 1 固定附加明细渲染
 function drawExtras(){
  const countBadge=$('#shop-tab-extras-count');
  if(countBadge)countBadge.textContent=String(rows.length);
  $('#shop-extras-table').innerHTML=`<table class="shop-extras-table"><thead><tr><th>序</th><th>ERP 配件名称</th><th>GoodID</th><th>默认数量</th><th>操作</th></tr></thead><tbody>${rows.map((row,i)=>`<tr><td>${i+1}</td><td>${esc(row.name)}</td><td class="sbe-mono">${esc(row.goodsId)}</td><td><input type="number" min="1" step="1" data-extra-qty="${i}" aria-label="${esc(row.name)}默认数量" value="${row.qty}"></td><td><button type="button" data-extra-remove="${i}">移除</button></td></tr>`).join('')||'<tr><td colspan="5">尚未配置固定附加</td></tr>'}</tbody></table>`;
  $$('[data-extra-remove]').forEach(button=>button.onclick=()=>{
   try{
    rows=read();
    rows.splice(Number(button.dataset.extraRemove),1);
    drawExtras();
    syncDirty();
   }catch(error){status.textContent=errorText(error);}
  });
  $$('[data-extra-qty]').forEach(input=>{
   input.oninput=()=>syncDirty();
  });
 }

 // 仅向本机 worker 查询内存会话；未连接时在提示条右侧直接放「登录 ERP」复用现有本机登录表单，严禁模拟登录成功。
 function showSession(session){
  const badge=$('#shop-extra-session'),textEl=$('#shop-extra-session-text'),bannerLogin=$('#shop-extra-banner-login');
  const connected=session?.connected===true;
  if(textEl){
   textEl.textContent=connected
    ? `已连接本机 ERP：${session.user||'当前账号'}（仅留本机内存）`
    : '未连接本机 ERP · 登录后可搜索 ERP 配件并加入本店默认固定附加';
  }
  badge.dataset.connected=String(connected);
  if(bannerLogin)bannerLogin.hidden=connected;
  $('#shop-extra-connect').hidden=connected;
  $('#shop-extra-search').disabled=!connected;
  if(connected)$('#shop-extra-login').hidden=true;
 }

 let sessionRevision=0;
 async function refreshSession(){
  const revision=++sessionRevision;
  try{
   const session=await sessionStatus();
   if(root.isConnected&&revision===sessionRevision)showSession(session);
  }catch(error){
   if(root.isConnected&&revision===sessionRevision){
    const textEl=$('#shop-extra-session-text');
    if(textEl)textEl.textContent=errorText(error);
    const bannerLogin=$('#shop-extra-banner-login');
    if(bannerLogin)bannerLogin.hidden=false;
   }
  }
 }

 // ERP 提示条右侧「登录 ERP」：展开新增区并直接显示现有真实登录表单、聚焦账号框
 $('#shop-extra-banner-login').onclick=()=>{
  const panel=$('#shop-extra-add'),toggleBtn=$('#shop-extra-toggle'),loginBox=$('#shop-extra-login');
  panel.hidden=false;
  toggleBtn.setAttribute('aria-expanded','true');
  toggleBtn.textContent='收起新增区';
  loginBox.hidden=false;
  $('#shop-extra-user')?.focus();
 };

 // 恢复只修改当前表单草稿，点击保存后才替换本店设置
 $('#shop-extra-restore').onclick=()=>{
  rows=defaultErpExtrasForShop(shopId);
  drawExtras();
  syncDirty();
  status.textContent='已填入本店默认明细，保存后生效。';
 };
 bindRuntimeBanner(root,refreshSession);
 void refreshSession();

 $('#shop-extra-toggle').onclick=()=>{
  const panel=$('#shop-extra-add'),button=$('#shop-extra-toggle');
  panel.hidden=!panel.hidden;
  button.setAttribute('aria-expanded',String(!panel.hidden));
  button.textContent=panel.hidden?'+ 新增配件':'收起新增区';
  if(!panel.hidden){void refreshSession();$('#shop-extra-query').focus();}
 };
 $('#shop-extra-connect').onclick=()=>{
  $('#shop-extra-login').hidden=!$('#shop-extra-login').hidden;
  if(!$('#shop-extra-login').hidden)$('#shop-extra-user')?.focus();
 };

 for(const [input,action] of [['#shop-extra-query','#shop-extra-search'],['#shop-extra-user','#shop-extra-signin'],['#shop-extra-password','#shop-extra-signin']]){
  $(input).onkeydown=event=>{
   if(event.key!=='Enter'||event.isComposing)return;
   event.preventDefault();
   if(!event.repeat&&!$(action).disabled)$(action).click();
  };
 }

 $('#shop-extra-signin').onclick=async()=>{
  const password=$('#shop-extra-password'),button=$('#shop-extra-signin');
  button.disabled=true;
  try{
   const session=await connect({username:$('#shop-extra-user').value.trim(),password:password.value});
   if(root.isConnected&&session){
    sessionRevision++;
    showSession(session);
    status.textContent='ERP 已连接，可搜索配件。';
   }
  }catch(error){
   if(root.isConnected)status.textContent=errorText(error);
  }finally{
   password.value='';
   button.disabled=false;
  }
 };

 function clearSelection(){
  selected=null;
  $('#shop-extra-add-button').disabled=true;
  $('#shop-extra-results').replaceChildren();
 }
 $('#shop-extra-query').oninput=()=>{generation++;clearSelection();};
 $('#shop-extra-search').onclick=async()=>{
  const token=++generation;
  status.textContent='正在查询 ERP…';
  clearSelection();
  try{
   const response=await search($('#shop-extra-query').value.trim());
   if(!root.isConnected||generation!==token)return;
   const found=normalizeErpDefaultExtras((response.rows??[]).map(row=>({...row,qty:1})));
   $('#shop-extra-results').innerHTML=found.map((row,i)=>`<button type="button" data-extra-pick="${i}" aria-pressed="false"><strong>${esc(row.name)}</strong><span>GoodID ${esc(row.goodsId)}</span></button>`).join('');
   $$('[data-extra-pick]').forEach(button=>button.onclick=()=>{
    selected=found[Number(button.dataset.extraPick)];
    $('#shop-extra-add-button').disabled=false;
    $$('[data-extra-pick]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
   });
   status.textContent=found.length?'选择配件并填写数量。':'未找到配件。';
  }catch(error){
   if(root.isConnected&&generation===token)status.textContent=errorText(error);
  }
 };
 $('#shop-extra-add-button').onclick=()=>{
  if(!selected)return;
  try{
   const qty=Number($('#shop-extra-qty').value);
   rows=normalizeErpDefaultExtras([...read(),{...selected,qty}]);
   drawExtras();
   syncDirty();
   status.textContent=`已添加「${selected.name}」× ${qty}，列表共 ${rows.find(row=>row.goodsId===selected.goodsId).qty} 件。保存后生效。`;
   generation++;
   clearSelection();
   $('#shop-extra-qty').value='1';
   $('#shop-extra-query').value='';
   $('#shop-extra-query').focus();
  }catch(error){status.textContent=errorText(error);}
 };

 // 监听 Tab 1 / 2 / 3 输入变化以刷新统一脏态（Tab 2 服务承诺修改同步触发 Tab 4 预览）
 $('#shop-erp-id').oninput=()=>{syncErpReference();syncDirty();};
 $('#shop-erp-name').oninput=()=>{syncErpReference();syncDirty();};
 $('#shop-coupon').oninput=()=>syncDirty();
 $('#shop-service-text').oninput=()=>{syncDirty();if(activeTab==='poster')schedulePreview();};
 $$('[data-shop-panel="rule"] input[id^="shop-price-"]').forEach(input=>{
  input.addEventListener('input',()=>syncDirty());
 });

 // Tab 4 控件绑定
 $('#shop-poster-shop-name').oninput=()=>{syncDirty();schedulePreview();};
 writeBrand();
 for(const input of $$('#shop-brand-editor input:not([type=file]),#shop-brand-editor select'))input.oninput=()=>{
  if(input.id==='shop-brand-mode')uploadId++;
  updateBrand();
 };
 $('#shop-brand-file').onchange=async event=>{
  const file=event.target.files[0],id=++uploadId;
  if(!file)return;
  try{
   if(file.size>BRAND_PNG_MAX_BYTES)throw Error('PNG 请控制在 256 KiB 内');
   const src=await new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('读取失败'));
    reader.readAsDataURL(file);
   });
   if(!validBrandPng(src))throw Error('请选择宽高均不超过 2048 的 PNG');
   const image=new Image();image.src=src;await image.decode();
   // 切换主题或放弃后忽略迟到的读取结果。
   if(id===uploadId)updateBrand(src);
  }catch(error){if(id===uploadId){event.target.value='';onToast(error.message);}}
 };
 $('#shop-poster-font').onchange=()=>{syncDirty();schedulePreview();};
 $('#shop-poster-upgrade-size').oninput=()=>{syncDirty();schedulePreview();};
 $('#shop-poster-upgrade-weight').onchange=()=>{syncDirty();schedulePreview();};
 $('#shop-poster-footer').oninput=()=>{syncDirty();schedulePreview();};
 for(const id of ['shop-poster-case-visible','shop-poster-show-upgrades','shop-poster-show-addons','shop-poster-show-service']){
  $(`#${id}`).onchange=()=>{syncDirty();schedulePreview();};
 }
 for(const key of POSTER_PALETTE_KEYS){
  $(`#shop-pal-${key}`).oninput=()=>{
   syncDirty();
   schedulePreview();
  };
 }
 $('#shop-poster-upgrade-color').oninput=event=>{
  $('#shop-poster-upgrade-hex').textContent=String(event.target.value||'').toLowerCase();
  syncDirty();
  schedulePreview();
 };

 $('#shop-poster-default-theme').onchange=()=>{syncDirty();};
 $$('[data-poster-theme]').forEach(btn=>btn.onclick=()=>{
  if(btn.dataset.posterTheme===editingTheme)return;
  draftTemplate=readDraftTemplate();
  editingTheme=btn.dataset.posterTheme;
  writeEditingColors();
  syncDirty();
  schedulePreview();
 });

 // SKU 补白 / SKU 专用默认模式切换
 $$('[data-poster-sku-mode]').forEach(btn=>btn.onclick=()=>{
  const nextMode=btn.dataset.posterSkuMode;
  draftTemplate={...readDraftTemplate(),skuMode:nextMode};
  $$('[data-poster-sku-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.posterSkuMode===nextMode)));
  syncDirty();
  schedulePreview();
 });

 // 恢复本店当前主题默认真实色板
 $('#shop-poster-reset-palette').onclick=()=>{
  const cur=readDraftTemplate();
  cur.themes[editingTheme]=defaultShopPosterTemplate(shopId).themes[editingTheme];
  draftTemplate={...cur,...cur.themes[cur.theme]};
  writeEditingColors();
  syncDirty();
  schedulePreview();
  onToast(`已恢复${effectiveShopName}${editingTheme==='dark'?'深色':'浅色'}主题默认配色`);
 };

 // 右侧预览台：下拉仅读取当前店铺真实在用配置列表（严禁硬编码样本）
 const previewSelect=$('#shop-preview-config');
 const realPreviewList=Array.isArray(previewConfigs)?previewConfigs.filter(Boolean):[];
 if(realPreviewList.length){
  previewSelect.innerHTML=realPreviewList.map(cfg=>{
   const title=[cfg.product||'',cfg.name||'',cfg.version||''].filter(Boolean).join(' · ');
   const spuNote=cfg.spu?` (SPU ${cfg.spu})`:'';
   return `<option value="${esc(cfg.id)}">${esc(title+spuNote)}</option>`;
  }).join('');
  previewSelect.disabled=false;
 }else{
  previewSelect.innerHTML='<option value="">当前店铺暂无在用配置</option>';
  previewSelect.disabled=true;
 }
 previewSelect.onchange=()=>schedulePreview(true);

 $$('[data-preview-format]').forEach(btn=>btn.onclick=()=>{
  previewFormat=btn.dataset.previewFormat;
  $$('[data-preview-format]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.previewFormat===previewFormat)));
  schedulePreview(true);
 });

 $$('[data-preview-compare]').forEach(btn=>btn.onclick=()=>{
  previewCompare=btn.dataset.previewCompare;
  $$('[data-preview-compare]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.previewCompare===previewCompare)));
  $('#shop-poster-layout')?.classList.toggle('is-compare',previewCompare==='compare');
  schedulePreview(true);
 });

 async function resolvePreviewBaseConfig(configId){
  if(!configId)return null;
  if(detailCache.has(configId))return detailCache.get(configId);
  let found=realPreviewList.find(c=>c.id===configId)||null;
  if(typeof loadPreviewConfig==='function'){
   const loaded=await loadPreviewConfig(configId);
   if(loaded)found=loaded;
  }
  if(!found)return null;
  const projected=typeof projectPreviewConfig==='function'?projectPreviewConfig(found):structuredClone(found);
  if(!Array.isArray(projected.actualParts))projected.actualParts=structuredClone(projected.parts||[]);
  detailCache.set(configId,projected);
  return projected;
 }

 function formatConfigForPreview(baseConfig,shopSettingsObj,serviceCopy,{forceApply,overrideServiceText=false}){
  const applied=applyShopPosterTemplateToConfig(baseConfig,shopSettingsObj,{
   previewTheme:editingTheme,
   serviceText:serviceCopy,
   overrideServiceText,
   forceApply,
   skuMode:previewFormat==='dedicated'?'dedicated':previewFormat==='padded'?'padded':null
  });
  if(previewFormat==='long'){
   applied.layout='long';
  }else{
   applied.layout='square';
   applied.skuMode=previewFormat;
   applied.skuExportMode=previewFormat;
  }
  return applied;
 }

 async function paintCanvas(targetCanvas,config,renderWidth,token){
  const rendered=await renderImage(config,renderWidth);
  try{
   // 异步渲染返回时必须先核对最新令牌，严禁过期画布覆盖当前预览结果。
   if(!root.isConnected||token!==previewToken)return null;
   targetCanvas.width=rendered.canvas.width;
   targetCanvas.height=rendered.canvas.height;
   const ctx=targetCanvas.getContext('2d');
   ctx.clearRect(0,0,targetCanvas.width,targetCanvas.height);
   ctx.drawImage(rendered.canvas,0,0);
   return {width:rendered.canvas.width,height:rendered.canvas.height,overflow:rendered.overflow};
  }finally{
   if(rendered?.canvas){rendered.canvas.width=0;rendered.canvas.height=0;}
  }
 }

 async function renderPreviewNow(token){
  const emptyEl=$('#shop-preview-empty');
  const colBefore=$('#shop-preview-col-before');
  const colAfter=$('#shop-preview-col-after');
  const labelAfter=$('#shop-preview-label-after');
  const metaEl=$('#shop-preview-meta');
  const sizeEl=$('#shop-preview-size');

  if(!realPreviewList.length){
   emptyEl.hidden=false;
   emptyEl.textContent='当前店铺暂无在用配置，新建配置后即可在此实时预览清单图、SKU 补白与 SKU 专用三版式效果。';
   colBefore.hidden=true;
   colAfter.hidden=true;
   metaEl.textContent='暂无可预览的在用配置';
   sizeEl.textContent='';
   return;
  }

  try{
   const selectedId=previewSelect.value||realPreviewList[0].id;
   const baseConfig=await resolvePreviewBaseConfig(selectedId);
   if(!root.isConnected||token!==previewToken||!baseConfig)return;

   const curDraftTpl=normalizeShopPosterTemplate(shopId,readDraftTemplate());
   const draftShopSettings={
    posterShopName:normalizePosterShopName($('#shop-poster-shop-name')?.value??''),
    posterTemplate:curDraftTpl
   };
   const draftService=String($('#shop-service-text')?.value??savedState.serviceText);
   const savedShopSettings={
    ...(savedState.posterShopName?{posterShopName:savedState.posterShopName}:{}),
    ...(savedState.hasSavedTemplate?{posterTemplate:savedState.posterTemplate}:{})
   };

   const renderWidth=previewCompare==='compare'?540:720;
   const isCompare=previewCompare==='compare';
   const serviceEdited=draftService!==savedState.serviceText;
   const afterConfig=formatConfigForPreview(baseConfig,draftShopSettings,draftService,{forceApply:true,overrideServiceText:serviceEdited});
   const afterInfo=await paintCanvas($('#shop-preview-canvas-after'),afterConfig,renderWidth,token);
   if(!afterInfo||!root.isConnected||token!==previewToken)return;

   if(isCompare){
    const beforeConfig=formatConfigForPreview(
     baseConfig,
     savedShopSettings,
     savedState.serviceText,
     {forceApply:true,overrideServiceText:false}
    );
    const beforeInfo=await paintCanvas($('#shop-preview-canvas-before'),beforeConfig,renderWidth,token);
    if(!beforeInfo||!root.isConnected||token!==previewToken)return;
   }

   emptyEl.hidden=true;
   colBefore.hidden=!isCompare;
   colAfter.hidden=false;
   labelAfter.hidden=!isCompare;
   $('#shop-preview-viewport').dataset.renderToken=String(token);

   const formatText=previewFormat==='long'?'清单图':previewFormat==='padded'?'SKU 补白（1:1 完整留白）':'SKU 专用（1:1 专用排版）';
   metaEl.textContent=`${baseConfig.product||''} · ${baseConfig.name||''}${baseConfig.spu?' · SPU '+baseConfig.spu:''} · ${formatText}`;
   sizeEl.textContent=`${afterInfo.width} × ${afterInfo.height} px`;
  }catch(error){
   if(root.isConnected&&token===previewToken){
    emptyEl.hidden=false;
    emptyEl.textContent='预览生成失败：'+errorText(error);
    colBefore.hidden=true;
    colAfter.hidden=true;
   }
  }
 }

 function schedulePreview(immediate=false){
  if(previewTimer){clearTimeout(previewTimer);previewTimer=null;}
  const token=++previewToken;
  if(immediate){
   void renderPreviewNow(token);
  }else{
   previewTimer=setTimeout(()=>{
    previewTimer=null;
    void renderPreviewNow(token);
   },70);
  }
 }

 // 醒目红框「放弃未保存修改」：一键还原全部 4 个 Tab 的未保存草稿
 function resetDraft(){
  $('#shop-erp-id').value=savedState.erpShopId;
  $('#shop-erp-name').value=savedState.erpShopName;
  rows=structuredClone(savedState.extras);
  drawExtras();
  $('#shop-coupon').value=savedState.coupon;
  $('#shop-service-text').value=savedState.serviceText;
  $('#shop-service-existing').checked=false;
  if(typeof writePricingRule==='function'&&savedState.pricingRule){
   writePricingRule(savedState.pricingRule);
  }
  $('#shop-poster-shop-name').value=savedState.posterShopName;
  editingTheme=savedState.posterTemplate.theme;
  writeTemplateToDom(savedState.posterTemplate);
  syncErpReference();
  syncDirty();
  if(activeTab==='poster')schedulePreview(true);
  onToast('已放弃未保存修改');
 }
 $('#shop-discard-changes').onclick=resetDraft;

 function read(){
  return normalizeErpDefaultExtras(rows.map((row,i)=>({
   ...row,
   qty:Number(root.querySelector(`[data-extra-qty="${i}"]`).value)
  })));
 }

 function readAll({strict=true}={}){
  const couponInput=$('#shop-coupon');
  const couponNum=Number(couponInput.value);
  if(strict&&(!couponInput.value||!Number.isFinite(couponNum)||couponNum<0)){
   throw Error('请输入有效的店铺优惠券金额（须大于等于 0）');
  }
  const sizeInput=$('#shop-poster-upgrade-size');
  const sizeNum=Number(sizeInput.value);
  if(strict&&(!sizeInput.value||!Number.isFinite(sizeNum)||sizeNum<POSTER_UPGRADE_SIZE_MIN||sizeNum>POSTER_UPGRADE_SIZE_MAX)){
   throw Error(`升级文字字号须在 ${POSTER_UPGRADE_SIZE_MIN}-${POSTER_UPGRADE_SIZE_MAX} px 之间`);
  }
  const posterShopName=normalizePosterShopName($('#shop-poster-shop-name').value,{strict});
  const posterTemplate=normalizeShopPosterTemplate(shopId,readDraftTemplate(),{strict});
  const extrasList=read();
  const pricingRule=typeof readPricingRule==='function'?readPricingRule():null;
  return {
   erpShopId:$('#shop-erp-id').value.trim(),
   erpShopName:$('#shop-erp-name').value.trim(),
   erpDefaultExtras:extrasList,
   coupon:couponNum,
   serviceText:$('#shop-service-text').value,
   updateServiceExisting:Boolean($('#shop-service-existing').checked),
   pricingRule,
   posterShopName,
   posterTemplate
  };
 }

 function markSaved(partial={}){
  if(Object.hasOwn(partial,'erpShopId'))savedState.erpShopId=String(partial.erpShopId||'').trim();
  if(Object.hasOwn(partial,'erpShopName'))savedState.erpShopName=String(partial.erpShopName||'').trim();
  if(Object.hasOwn(partial,'erpDefaultExtras')){
   rows=normalizeErpDefaultExtras(partial.erpDefaultExtras);
   savedState.extras=structuredClone(rows);
   drawExtras();
  }
  if(Object.hasOwn(partial,'coupon'))savedState.coupon=String(partial.coupon);
  if(Object.hasOwn(partial,'serviceText'))savedState.serviceText=String(partial.serviceText);
  if(Object.hasOwn(partial,'pricingRule')&&partial.pricingRule)savedState.pricingRule=structuredClone(partial.pricingRule);
  if(Object.hasOwn(partial,'posterShopName'))savedState.posterShopName=normalizePosterShopName(partial.posterShopName);
  if(Object.hasOwn(partial,'posterTemplate')&&partial.posterTemplate){
   savedState.posterTemplate=normalizeShopPosterTemplate(shopId,partial.posterTemplate);
   savedState.hasSavedTemplate=true;
  }
  syncErpReference();
  syncDirty();
  if(activeTab==='poster')schedulePreview(true);
 }

 async function handleUnifiedSave({openExportAfter=false}={}){
  if(savingAll)return;
  const {anyDirty,dirtyTabs}=syncDirty();
  if(!anyDirty){
   if(openExportAfter&&typeof onOpenBatchExport==='function'){
    onOpenBatchExport({
     savedSettings:{
      posterShopName:savedState.posterShopName,
      posterTemplate:savedState.hasSavedTemplate?savedState.posterTemplate:null
     },
     serviceText:savedState.serviceText
    });
   }else{
    onToast('当前没有需要保存的修改');
   }
   return;
  }
  if(typeof onSaveAll!=='function')return;
  const saveOnlyBtn=$('#shop-save-only'),saveExportBtn=$('#shop-save-and-export');
  savingAll=true;
  if(saveOnlyBtn)saveOnlyBtn.disabled=true;
  if(saveExportBtn)saveExportBtn.disabled=true;
  try{
   const payload=readAll({strict:true});
   const ok=await onSaveAll({...payload,dirtyTabs});
   if(ok===false)return;
   markSaved(payload);
   if(openExportAfter&&typeof onOpenBatchExport==='function'){
    onOpenBatchExport({
     savedSettings:{
      posterShopName:savedState.posterShopName,
      posterTemplate:savedState.hasSavedTemplate?savedState.posterTemplate:null
     },
     serviceText:savedState.serviceText
    });
   }
  }catch(error){
   onToast(errorText(error));
  }finally{
   savingAll=false;
   if(saveOnlyBtn)saveOnlyBtn.disabled=false;
   if(saveExportBtn)saveExportBtn.disabled=false;
  }
 }

 $('#shop-save-only').onclick=()=>void handleUnifiedSave({openExportAfter:false});
 $('#shop-save-and-export').onclick=()=>void handleUnifiedSave({openExportAfter:true});

 // 顶栏右上角快捷入口：无改动直接打开分批导出；有改动先确认提示或保存后打开
 const headerExportBtn=root.closest('dialog')?.querySelector('#shop-settings-open-batch-export');
 if(headerExportBtn){
  headerExportBtn.onclick=()=>{
   const {anyDirty}=syncDirty();
   if(anyDirty){
    void handleUnifiedSave({openExportAfter:true});
   }else if(typeof onOpenBatchExport==='function'){
    onOpenBatchExport({
     savedSettings:{
      posterShopName:savedState.posterShopName,
      posterTemplate:savedState.hasSavedTemplate?savedState.posterTemplate:null
     },
     serviceText:savedState.serviceText
    });
   }
  };
 }

 drawExtras();
 syncErpReference();
 syncDirty();

 return {
  read,
  readAll,
  isDirty:()=>syncDirty().anyDirty,
  resetDraft,
  markSaved,
  switchTab,
  refreshPreview:()=>schedulePreview(true),
  getSavedState:()=>structuredClone(savedState)
 };
}
