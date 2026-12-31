// 弹窗只包含静态控件，商品和页面文本均由 DOM 填入。
export const layout=`<dialog id="doudian-detail-dialog" aria-labelledby="dd-dialog-title">
  <!-- [A] 顶栏 44px -->
  <header class="dd-head">
    <div class="dd-head-title">
      <h2 id="dd-dialog-title">详情图定位</h2>
      <span class="dd-test-pill" id="dd-mode-pill">测试版</span>
      <div class="dd-mode-tabs" role="tablist" aria-label="工作模式">
        <button id="tab-overview" type="button" role="tab" aria-selected="false">全店总览</button>
        <button id="tab-single" type="button" role="tab" aria-selected="true">维护补全</button>
        <button id="tab-publish" type="button" role="tab" aria-selected="false">上新定位</button>
        <button id="tab-pending" type="button" role="tab" aria-selected="false" class="dd-tab-pending" data-has-pending="false"><span>脚本待核对</span><span id="dd-tab-pending-badge" class="dd-tab-pending-badge" hidden></span></button>
      </div>
    </div>
    <div class="dd-head-right">

      <button id="btn-open-login" class="dd-browser-capsule">去登录抖店</button>
      <details id="dd-more"><summary>更多 ▾</summary><div>
       <button id="dd-browser-capsule">手动打开抖店页</button>
       <button id="btn-pair">脚本持久配对码</button>
       <button id="bridge-load">查看脚本待核对</button>
       <button id="dd-details">身份、SKU 与共用图明细</button>
      </div></details>
      <button id="dd-close-x" class="dd-close-btn" type="button" aria-label="关闭弹窗">×</button>
    </div>
  </header>

  <div>
    <div id="dd-item-tools">
    <div class="dd-context" id="tools">
      <label id="bind-title" for="dd-compact-prod-select" hidden>工作台商品</label>
      <select id="dd-compact-prod-select" aria-label="切换本店商品"></select>
      <span id="dd-mini"></span>
      <div class="dd-config-controls" id="dd-maint-config">
       <div class="dd-param-bar" id="dd-params">
        <div class="dd-num-group dd-total-group">
         <label for="dd-total-count">配置图</label>
         <input id="dd-total-count" type="number" min="1" class="mono" aria-describedby="dd-config-note">
         <span>张</span>
        </div>
        <span id="dd-gap-hint" class="dd-gap-pill" hidden></span>
        <button id="dd-clear-gaps" type="button" class="dd-clear-gaps-btn" hidden>清除间隔</button>
       </div>
       <button id="dd-skip-toggle" type="button" aria-controls="dd-skip-list" aria-expanded="false">跳过配置</button>
      </div>


      <button id="refresh">重新采集</button>
      <div id="batch-options">
        <button id="batch"></button>
        <details id="dd-batch-settings">
         <summary aria-label="批量设置">设置</summary>
         <div>
          <select id="batch-size" aria-label="每批补全条数">
           <option value="10">每批 10 条</option>
           <option value="15" selected>每批 15 条</option>
           <option value="20">每批 20 条</option>
          </select>
         </div>
        </details>
      </div>
    </div>
    <!-- 跳过配置和预设共用上方的两版张数。展开清单时独立滚动。 -->
    <section id="dd-config-settings" aria-label="配置范围">
      <div id="dd-preset" role="group" aria-label="上新定位预设" hidden>
        <strong>① 配置范围</strong>
        <span id="dd-active-count"></span>
        <div class="dd-config-controls" id="dd-publish-config"></div>
        <span id="dd-preset-state" role="status"></span>
        <button id="dd-save-preset" type="button" hidden>重试记住</button>
      </div>
      <div id="dd-skip-bar" hidden>
        <span id="dd-skip-summary" hidden></span>
        <button id="dd-skip-suggested" type="button" hidden>一键跳过</button>
      </div>
      <div id="dd-skip-list" hidden></div>
      <div id="dd-config-guidance" hidden>
        <span id="dd-config-note" role="status"></span>
      </div>
    </section>
    </div>
    <section id="jobs" hidden>
      后台静默补全 · 已完成 <b id="progress"></b> <progress id="meter"></progress>
      <button id="q-pause">暂停</button> <button id="q-next" hidden>继续下一批</button> <button id="fold">收起</button>
      <span id="batch-done" hidden>本批已完成，可先选首图保存或点继续下一批</span>
      <div id="job-list"></div>
    </section>
    <div id="dd-background" hidden>正在后台读取详情图 <button id="dd-cancel-reader">取消读取</button></div>
    <div id="dd-companion" hidden>请在抖店窗口操作，完成后返回工作台</div>
    <div id="dd-pending-error" class="dd-pending-notice" role="alert" hidden>
      <span>读取脚本待核对失败，当前内容已保留。请核对登录账号和店铺后重试。</span>
      <button id="dd-pending-retry" type="button">重新读取待核对</button>
    </div>
    <div id="dd-pending-notice" class="dd-pending-notice" role="status" hidden>
      <span id="dd-pending-notice-text"></span>
      <div class="dd-pending-notice-actions">
        <button id="dd-pending-notice-go" type="button" class="signal">直达脚本待核对</button>
        <button id="dd-pending-notice-close" type="button" aria-label="关闭提醒">知道了</button>
      </div>
    </div>
    <div id="dd-login-note" role="status" hidden></div>
    <div id="dd-alerts" class="dd-alerts" role="alert"></div>
    <div id="partial" hidden><span id="partial-text"></span> <button id="scroll" class="primary">打开抖店页面继续滚屏加载</button></div>
  </div>
  <section id="dd-open-error" class="dd-open-error" role="alert" hidden>
    <article class="dd-open-error-card">
      <div class="dd-open-error-head">
        <span class="dd-tag-soft danger">读取失败</span>
        <h3 id="dd-open-error-title">未能载入本店详情图定位</h3>
      </div>
      <p id="dd-open-error-msg" class="dd-open-error-msg"></p>
      <div class="dd-open-error-actions">
        <button id="dd-open-retry" type="button" class="primary">重试读取</button>
        <button id="dd-open-close" type="button" class="plain-btn">关闭</button>
      </div>
    </article>
  </section>
  <div id="dd-body" class="dd-body">
    <section id="dd-pending-empty" class="dd-pending-empty" aria-labelledby="tab-pending" hidden>
      <article class="dd-pending-empty-card">
        <h3>当前没有需要人工核对的脚本回传项</h3>
        <p>仅显示当前账号、本店、本次工作台进程收到的待核对项。退出工作台后暂存清空，保存结果请在全店总览核对。</p>
        <button id="dd-pending-empty-overview" type="button" class="primary">查看全店总览</button>
      </article>
    </section>
    <aside id="dd-pending-rail" class="dd-pending-rail" aria-label="待核对队列" hidden>
      <div class="dd-pending-rail-head">
        <strong id="dd-pending-rail-title">待核对队列 (0 条)</strong>
        <span id="dd-pending-rail-time" class="dd-pending-rail-time"></span>
      </div>
      <div id="dd-pending-list" class="dd-pending-list" role="listbox" aria-label="待核对商品列表"></div>
      <div id="dd-pending-rail-foot" class="dd-pending-rail-foot">提示：无冲突项已自动保存，这里只列需要你确认的少数项。</div>
    </aside>
    <section id="dd-overview" aria-labelledby="tab-overview" hidden>
      <div class="dd-overview-tools">
        <div id="dd-overview-filters" role="group" aria-label="按定位状态筛选">
          <button type="button" id="dd-filter-all" aria-pressed="true">全部</button>
          <button type="button" id="dd-filter-missing" aria-pressed="false">未定位</button>
          <button type="button" id="dd-filter-mapped" aria-pressed="false">已定位</button>
          <button type="button" id="dd-filter-upgrade" aria-pressed="false">含升级包</button>
        </div>
        <input type="search" id="dd-overview-search" aria-label="搜索商品名或 SPU" placeholder="搜索商品名或 SPU">
      </div>
      <div class="dd-overview-actions">
        <button type="button" class="primary" id="dd-overview-batch">一键分批采集未定位 (0)</button>
        <button type="button" id="dd-overview-update" disabled>一键更新定位</button>
        <button type="button" id="dd-overview-replace" disabled aria-describedby="dd-overview-note">批量换图（已选 0 个 · 离线演练）</button>
        <span id="dd-overview-note">仅已定位商品可勾选，当前测试版只读不写线上抖店</span>
      </div>
      <div id="dd-update-progress" class="dd-overview-actions">
        <span id="dd-update-status" role="status"></span>
        <button type="button" id="dd-update-pause">暂停</button>
        <button type="button" id="dd-update-stop">停止</button>
        <details id="dd-update-review"><summary>需人工核对</summary><ol id="dd-update-errors" style="max-height:120px;overflow:auto"></ol></details>
      </div>
      <ul id="dd-overview-list" aria-label="本店商品定位清单"></ul>
    </section>
    <section id="guide" hidden>
     <article>
      <h2 id="guide-title"></h2><p id="guide-text"></p>
      <progress id="loading" hidden></progress>
      <div id="inline" hidden>
       <input id="inline-id" placeholder="粘贴 SPU 或抖店商品链接">
       <button id="identify" class="primary">立即识别并采集</button>
       <p><button id="switch">改用上新定位进入商品管理</button></p>
      </div>
      <form id="dd-publish-form" hidden>
       <label for="dd-publish-id">粘贴刚发布的新商品 ID 或抖店后台编辑链接</label>
       <div>
        <input id="dd-publish-id" inputmode="url" autocomplete="off" spellcheck="false" placeholder="新商品 ID 或抖店后台编辑链接">
        <button class="primary" type="submit">后台一键抓图</button>
       </div>
      </form>
      <button id="guide-go" class="primary"></button>
      <button id="dd-publish-manual" hidden>打开抖店商品管理去新建/发布</button>
     </article>
    </section>
    <section class="dd-center">
      <!-- 脚本待核对顶部高亮「需确认原因」横幅 -->
      <section id="dd-pending-banner" class="dd-pending-banner is-conflict" aria-live="polite" hidden>
        <div id="dd-pending-banner-reason" class="dd-pending-banner-reason"></div>
        <div id="dd-pending-banner-conflict" class="dd-pending-conflict-box" hidden></div>
        <div id="dd-pending-banner-source" class="dd-pending-banner-source"></div>
        <div id="dd-pending-bind-box" class="dd-pending-bind-box" hidden>
          <label for="dd-pending-bind-select" class="dd-pending-bind-label">手动指定本店对应商品</label>
          <div class="dd-pending-bind-row">
            <input id="dd-pending-bind-search" type="search" autocomplete="off" placeholder="搜索本店商品名或 SPU" aria-label="搜索本店对应商品">
            <select id="dd-pending-bind-select" aria-label="手动指定对应商品"></select>
          </div>
        </div>
      </section>
      <div id="dd-pending-controls" class="dd-pending-controls" hidden>
        <strong id="dd-pending-preview-title" class="dd-pending-preview-title">详情图预览</strong>
        <div class="dd-config-controls" id="dd-pending-config"></div>
      </div>
      <div id="dd-pending-settings-slot"></div>
      <!-- 详情图缩略图网格 -->
      <div class="dd-grid-wrap">
        <div class="dd-grid-head">
          <div>
            <strong id="dd-grid-origin">尚未读取</strong>
            <span id="dd-grid-hint">点击任意缩略图设为首张配置图</span>
            <button id="dd-gap-mark-toggle" type="button" class="dd-bind-mode-btn" aria-pressed="false" hidden>标间隔图</button>
            <button id="dd-manual-bind-toggle" type="button" class="dd-bind-mode-btn" aria-pressed="false" hidden>手工绑定</button>
          </div>
        <div class="dd-legend" id="dd-legend" aria-label="高亮色板图例">
          <span><i class="dd-swatch seg-0"></i>配置图</span>
          <span><i class="dd-swatch gap"></i>间隔原图</span>
          <span id="dd-legend-protect" hidden><i class="dd-swatch protect"></i>固定保护</span>
          <span id="dd-legend-manual" hidden><i class="dd-swatch manual"></i>手工绑定</span>
          <span><i class="dd-swatch orig"></i>原图不替换</span>
        </div>
          <span id="dd-range-badge" class="mono" hidden></span>
        </div>
        <div id="dd-gap-mark-bar" class="dd-gap-mark-bar" hidden>
          <span id="dd-gap-mark-summary">标间隔图模式：点击首图之后的缩略图跳过为间隔原图（再点取消），后续配置自动顺移</span>
          <button id="dd-gap-mark-done" type="button">完成标间隔</button>
        </div>
        <div id="dd-manual-bind-bar" class="dd-manual-bind-bar" hidden>
          <span id="dd-manual-bind-summary"></span>
          <button id="dd-manual-bind-reset" type="button">恢复自动顺位</button>
        </div>
        <div id="dd-grid" class="dd-grid" role="listbox" aria-label="详情图顺序列表"></div>
      </div>


    </section>
    <aside class="dd-right">
      <section id="spu-check" hidden>
        <div id="dd-spu-match" hidden>
          <span id="dd-spu-match-text"></span>
          <button id="dd-edit-spu" type="button" aria-controls="dd-spu-editor">修改</button>
        </div>
        <div id="dd-spu-editor" hidden>
          <label for="manual-spu">人工核对 / 填入 SPU</label>
          <div>链接商品 ID <span id="spu-link-id" class="mono"></span> · 上市时间（参考） <span id="spu-detected" class="mono"></span></div>
          <div>工作台当前 SPU <span id="spu-workbench" class="mono"></span></div>
          <input id="manual-spu" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" aria-describedby="spu-error">
          <div id="spu-error" role="alert"></div>
        </div>
      </section>
      <div class="dd-right-scroll">
        <!-- 预览定位核对单 -->
        <section class="dd-card">
          <div class="dd-card-head">
            <span>配置图编号清单</span>
            <span id="dd-preview-badge" class="dd-tag-soft">待选首图</span>
          </div>
          <div class="dd-card-body">
            <div id="dd-preview-empty" style="color:var(--ef-ink-2);line-height:1.6;">
              点击左侧第 1 张配置图，核对编号后保存。
            </div>
            <div id="dd-preview-content" hidden>
              <dl id="dd-preview-meta"></dl>
              <ul id="dd-preview-list" class="dd-preview-list"></ul>
              <ul id="dd-warn-list" class="dd-warn-list"></ul>
            </div>
          </div>
        </section>
      </div>

      <!-- 底部确认与独立动作区 -->
      <div class="dd-right-footer">
        <div id="dd-backfill-notes" hidden>
          <div id="dd-url-backfill"></div>
        </div>
        <label id="dd-confirm-label" class="dd-confirm-check">
          <input id="dd-confirm-ok" type="checkbox" disabled>
          <b id="risk"></b>
        </label>
        <label id="dd-spu-backfill-label" class="dd-confirm-check" hidden>
          <input id="dd-spu-backfill" type="checkbox" disabled>
          <span>同时补填工作台空白 SPU</span>
        </label>
        <div id="dd-action-row" class="dd-action-row">
          <button id="btn-pending-ignore" type="button" class="plain-btn" hidden>忽略此条</button>
          <button id="btn-save-db" class="primary" disabled>保存定位</button>
        </div>
      </div>
    </aside>
  </div>
  <dialog id="extra">
    <button id="back">返回画廊</button>
   <details id="dd-inspect"><summary>核对详情 ▾</summary><div>      <!-- 身份与 SPU 核对条 -->
      <div class="dd-identity-bar">
        <div class="dd-field">
          <label>
            <span>工作台商品 · 链接 SPU / 商品 ID</span>
            <span id="dd-detected-pid-tag" class="mono" style="font-size:10px;">待核对</span>
          </label>
          <div class="val-row">
            <div id="dd-wb-prod-name" class="readonly-box" title=""></div>
            <input id="dd-product-id" type="text" class="mono" style="width:168px;flex:none;" aria-label="商品 ID" placeholder="粘贴商品ID或链接">
          </div>
        </div>
        <div class="dd-field">
          <label>
            <span>店铺全名（识别值 / 核对值）</span>
            <span id="dd-shop-detect-note" style="font-size:10px;">待采集</span>
          </label>
          <div class="val-row">
            <input id="dd-shop-input" type="text" aria-label="店铺全名" placeholder="未识别时请核对后手填店铺全名">
          </div>
        </div>
        <div class="dd-field">
          <label>
            <span>上市时间（仅参考提示，核对以链接商品 ID 为准）</span>
            <span id="dd-spu-diff-tag" class="dd-spu-diff" hidden>仅参考提示</span>
          </label>
          <div class="val-row">
            <input id="dd-spu-input" type="text" class="mono" aria-label="SPU（来自上市时间）" placeholder="上市时间为空（仅参考，按链接 ID 核对）">
          </div>
        </div>
      </div>

      <div id="dd-binding"></div>
</div></details>
        <!-- 规格 / SKU / 共用图统计 -->
        <section class="dd-card">
          <div class="dd-card-head">
            <span>规格 / SKU / 共用图</span>
            <span id="dd-catalog-source" class="dd-tag-soft">表单读取</span>
          </div>
          <div class="dd-card-body">
            <div class="dd-stat-grid">
              <div class="dd-stat-box"><small>有效规格值</small><strong id="stat-specs">15</strong></div>
              <div class="dd-stat-box"><small>SKU 组合</small><strong id="stat-skus">15</strong></div>
              <div class="dd-stat-box"><small>共用图</small><strong id="stat-shared">2</strong></div>
            </div>
            <details style="font-size:11px;">
              <summary style="cursor:pointer;color:var(--ef-ink-2);">展开查看共用图与 SKU 归属明细</summary>
              <pre id="dd-catalog-detail" class="mono" style="margin:6px 0 0;padding:6px;background:var(--ef-panel);border:1px solid var(--ef-rule);max-height:115px;overflow:auto;font-size:10px;white-space:pre-wrap;"></pre>
            </details>
          </div>
        </section>

        <!-- 已有本机/测试库定位记录卡片 -->
        <section id="dd-saved-card" class="dd-card" hidden>
          <div class="dd-card-head">
            <span id="dd-saved-card-title">本机已存定位</span>
            <span class="dd-tag-soft ok">回读已验真</span>
          </div>
          <div class="dd-card-body" id="dd-saved-summary" style="font-size:11px;line-height:1.55;"></div>
        </section>


  </dialog>
  <!-- [D] 固定底栏 38px -->
  <footer class="dd-foot">
    <div class="dd-save-state">
      <span id="dd-foot-pill" class="dd-tag-soft">草稿未保存</span>
      <span id="dd-foot-msg" role="status">请选择首张配置图并核对张数。</span>
    </div>
    <div class="dd-foot-right">
      <span>Esc 关闭弹窗</span>
      <button id="dd-close-foot" type="button" class="plain-btn" style="min-height:26px;font-size:11px;">关闭</button>
    </div>
  </footer>
<dialog id="dd-guard">
 <h3>请先核对未保存内容</h3>
 <p id="dd-guard-text"></p>
 <button class="primary" id="dd-keep">留在当前页</button>
 <button class="danger-btn" id="dd-discard">放弃本次定位并继续</button>
</dialog>
<dialog id="bridge-box" aria-label="脚本持久配对码">
 <strong>脚本持久配对码</strong><p id="bridge-state" role="status"></p>
 <input id="bridge-code" aria-label="配对码" readonly>
 <p>首次绑定后可连续传送。请勿分享配对码。</p>
 <button id="bridge-copy">复制</button> <button id="bridge-reset">重置</button> <button id="bridge-close">关闭</button>
</dialog>
</dialog>`;
