using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using static DoudianLab.Engine;
namespace DoudianLab;

// 子进程只继承一次 stdin/stdout 管道。远端网页看不到工作台窗口、文件路径或原生接口。
sealed class WorkbenchReader : Form
{
    JsonElement input;
    readonly bool manual, mock, publish, probe, replaceTakeover, replaceReconcile, takeoverAutoPublish;
    readonly string mode, shop, expectedShop;
    bool takeoverReadyForUser;
    bool takeoverExposedToUser;
    int alreadySameDetailCount, alreadySameSkuCount;
    string takeoverOutcome = "unknown_outcome";
    List<string> takeoverBeforeDetailKeys = [];
    List<string> takeoverAfterDetailKeys = [];
    List<JsonElement> takeoverDetailReplaced = [];
    List<JsonElement> takeoverSkuReplaced = [];
    List<string> takeoverExpectedSkuIds = [];
    List<JsonElement> takeoverExpectedSkus = [];
    string id;
    readonly Guid? batchId;
    readonly bool lazyFixture;
    readonly Label note = new() { Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleLeft,AutoEllipsis=true };
    readonly System.Windows.Forms.Timer watcher = new() {Interval=800};
    readonly System.Windows.Forms.Timer takeoverPublishTimer = new() { Interval = 600 };
    bool closing;
    bool takeoverAutoChecking;
    bool takeoverAutoTriggered;
    CoreWebView2? takeoverWatchedCore;
    DateTime? takeoverNavAwayFirstUtc;
    string? takeoverNavAwayTargetPath;
    int takeoverSpaSuccessStreak;
    DateTime? takeoverSpaSuccessFirstUtc;
    string? takeoverSpaSuccessUrl;
    bool takeoverPublishClickObserved;
    DateTime? takeoverPublishClickUtc;
    DateTime? takeoverAutoPublishFallbackUtc;
    string takeoverReadyHint = "";
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr h,int key,ref int value,int size);
    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    const int GwlExStyle = -20;
    const long WsExNoActivate = 0x08000000L;
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct MinMaxPoint { public int X, Y; }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct MinMaxInfo { public MinMaxPoint Reserved, MaxSize, MaxPosition, MinTrackSize, MaxTrackSize; }
    const int ProbeMinCssWidth = 1360;
    const int ProbeTargetCssWidth = 1400;
    const int ProbeTargetCssHeight = 820;
    Size probeClientTarget;

    static Size ProbeClientSizeForScale(double scale)
    {
        var factor = Math.Clamp(scale, 1.0, 4.0);
        return new Size((int)Math.Ceiling(ProbeTargetCssWidth * factor), (int)Math.Ceiling(ProbeTargetCssHeight * factor));
    }

    protected override void WndProc(ref Message m)
    {
        base.WndProc(ref m);
        // 隐藏登录探测在高 DPI 或窄屏下不受物理屏宽上限截断，保证顶栏店名落入逻辑视口内。
        if (probe && m.Msg == 0x0024 && probeClientTarget.Width > 0)
        {
            var info = System.Runtime.InteropServices.Marshal.PtrToStructure<MinMaxInfo>(m.LParam);
            info.MaxTrackSize.X = Math.Max(info.MaxTrackSize.X, probeClientTarget.Width + 64);
            info.MaxTrackSize.Y = Math.Max(info.MaxTrackSize.Y, probeClientTarget.Height + 64);
            System.Runtime.InteropServices.Marshal.StructureToPtr(info, m.LParam, false);
        }
    }

    void ApplyProbeSize(double scale)
    {
        probeClientTarget = ProbeClientSizeForScale(scale);
        ClientSize = probeClientTarget;
    }

    async Task EnsureProbeViewport(CancellationToken token)
    {
        if (!probe || core == null || view == null || releasing || IsDisposed) return;
        ApplyProbeSize(Math.Max(1.0, DeviceDpi / 96.0));
        await Task.Delay(50, token);
        if (releasing || IsDisposed) return;
        var metrics = JsonSerializer.Deserialize<double[]>(
            await core.ExecuteScriptAsync("[window.innerWidth, window.devicePixelRatio || 1]").WaitAsync(token));
        if (metrics is [var cssWidth, var dpr] && cssWidth > 0 && cssWidth < ProbeMinCssWidth)
        {
            var effectiveScale = Math.Max(dpr > 0 ? dpr : 1.0, ClientSize.Width / cssWidth);
            ApplyProbeSize(effectiveScale);
            await Task.Delay(80, token);
            if (releasing || IsDisposed) return;
            var after = JsonSerializer.Deserialize<double>(
                await core.ExecuteScriptAsync("window.innerWidth").WaitAsync(token));
            if (after > 0 && after < ProbeMinCssWidth)
                view.ZoomFactor = Math.Clamp(view.ZoomFactor * after / ProbeTargetCssWidth, 0.5, 1.0);
        }
    }
    // 标题栏只调整本进程窗口，不支持的旧系统保留默认颜色。
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        if (!manual || !OperatingSystem.IsWindowsVersionAtLeast(10,0,22000)) return;
        int dark=1,background=0x161616,foreground=0xededed;
        DwmSetWindowAttribute(Handle,20,ref dark,4);
        DwmSetWindowAttribute(Handle,35,ref background,4);
        DwmSetWindowAttribute(Handle,36,ref foreground,4);
    }
    // 自绘圆角只用于本机工具栏，抖店页面保留平台原样。
    sealed class RoundButton : Button
    {
        public bool Pill;
        protected override void OnPaint(PaintEventArgs e)
        {
            var g=e.Graphics;
            g.Clear(Parent?.BackColor??Color.Black);
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            using var path=new System.Drawing.Drawing2D.GraphicsPath();
            int d=Math.Min(Pill?Height:16,Math.Min(Width-2,Height-2));
            if(d<=0)return;
            path.AddArc(1,1,d,d,180,90);
            path.AddArc(Width-d-1,1,d,d,270,90);
            path.AddArc(Width-d-1,Height-d-1,d,d,0,90);
            path.AddArc(1,Height-d-1,d,d,90,90);
            path.CloseFigure();
            using var brush=new SolidBrush(BackColor);
            using var pen=new Pen(Focused?Color.White:FlatAppearance.BorderColor);
            g.FillPath(brush,path);g.DrawPath(pen,path);
            TextRenderer.DrawText(g,Text,Font,ClientRectangle,ForeColor,TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter|TextFormatFlags.EndEllipsis);
        }
    }
    readonly RoundButton read = new() { Text = "采集并返回工作台", AutoSize = true, Enabled = false };
    readonly Panel host = new() { Dock = DockStyle.Fill };
    CoreWebView2? core;
    CoreWebView2Environment? environment;
    WebView2? view;
    Task? opening;
    bool releasing, released;
    string? result;
    bool resultWritten;
    Stopwatch? readClock;
    long launchMs, navigateMs, scrollMs, settleMs;
    long? exitMs;
    bool reused;
    bool? fixturePageLoading;
    static readonly string ProgressScript = Resource("progress.js");
    static readonly string SessionScript = Resource("session.js");
    static readonly string FormDetailScript = Resource("form-detail.js").TrimEnd().TrimEnd(';');
    static readonly string SkuImageSwitchScript = Resource("sku-image-switch.js");
    static readonly string ReplacePreflightScript = Resource("replace-preflight.js").TrimEnd().TrimEnd(';');
    static readonly string ReplaceDetailScript = Resource("replace-detail.js").TrimEnd().TrimEnd(';');
    static readonly string ReplaceSkuScript = Resource("replace-sku.js").TrimEnd().TrimEnd(';');
    static readonly string ReplaceSkuBatchScript = Resource("replace-sku-batch.js").TrimEnd().TrimEnd(';');
    const int SkuBatchSize = 4;
    bool usedFastPath;
    bool takeoverActive;

    /// <summary>
    /// 模式 A 同一会话可见接管：受管模式换图校验完成后，把离屏窗口安全切回主屏可见并置顶，
    /// 供人工扫一眼后手动点击「发布商品」，不销毁会话、不重复打开页面。
    /// </summary>
    internal void EnterVisibleTakeover(string hint)
    {
        if (IsDisposed || releasing) return;
        takeoverActive = true;
        if (IsHandleCreated)
        {
            var exStyle = GetWindowLongPtr(Handle, GwlExStyle).ToInt64();
            if ((exStyle & WsExNoActivate) != 0)
                SetWindowLongPtr(Handle, GwlExStyle, new IntPtr(exStyle & ~WsExNoActivate));
        }
        FormBorderStyle = FormBorderStyle.Sizable;
        var area = Screen.PrimaryScreen!.WorkingArea;
        Size = new Size(Math.Min(1350, area.Width - 60), Math.Min(880, area.Height - 60));
        Location = new Point(area.Left + (area.Width - Width) / 2, area.Top + (area.Height - Height) / 2);
        ShowInTaskbar = true;
        Opacity = 1.0;
        takeoverReadyHint = string.IsNullOrWhiteSpace(hint)
            ? $"已替换 {takeoverDetailReplaced.Count} 张配置图、{takeoverSkuReplaced.Count} 张 SKU 图。确认无误后点击底部「发布商品」，发布完成自动继续下一条；如需中止，点击右上角 × 关闭即可。"
            : hint;
        note.ForeColor = Color.White;
        note.Text = takeoverReadyHint;
        if (!Visible) Show();
        Activate();
        BringToFront();
        if (replaceTakeover && takeoverActive && takeoverReadyForUser && takeoverExposedToUser)
            StartTakeoverPublishWatcher();
    }

    const string InstallTakeoverPublishObserverScript = """
        (() => {
          try {
            if (window !== window.top || location.protocol !== 'https:' || location.port || location.hostname !== 'fxg.jinritemai.com') return false;
            if (window.__ddTakeoverPublishObserverInstalled) return true;
            window.__ddTakeoverPublishObserverInstalled = true;
            const publishRe = /(?:发布商品|提交审核|立即发布|保存并发布|提交发布|确认发布|确认提交|保存修改|提交商品)/;
            const excludeRe = /(?:取消|返回|删除|草稿)/;
            const isDisabledBtn = el => {
              if (!el) return true;
              return Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true' ||
                el.classList.contains('ecom-btn-disabled') || el.classList.contains('ant-btn-disabled');
            };
            const recordIfPublishAction = el => {
              if (!el || isDisabledBtn(el)) return;
              const normPath = (location.pathname || '').replace(/\/+$/, '');
              if (normPath !== '/ffa/g/create') return;
              const pid = (new URLSearchParams(location.search).get('product_id') || '').trim();
              if (!/^\d{1,40}$/.test(pid)) return;
              const txt = (el.innerText || el.textContent || el.value || '').replace(/\s+/g, '').trim();
              if (!txt || txt.length > 40) return;
              if (publishRe.test(txt) && !excludeRe.test(txt)) {
                window.__ddTakeoverPublishState = { clickedAt: Date.now(), productId: pid };
              }
            };
            document.addEventListener('click', e => {
              if (!e || e.isTrusted !== true) return;
              const btn = e.target && e.target.closest ? e.target.closest('button,[role="button"],input[type="submit"],.ecom-btn,.ant-btn,.arco-btn') : null;
              if (btn) recordIfPublishAction(btn);
            }, true);
            document.addEventListener('submit', e => {
              if (!e || e.isTrusted !== true) return;
              if (e.submitter) recordIfPublishAction(e.submitter);
            }, true);
            return true;
          } catch {
            return false;
          }
        })()
        """;

    const string TakeoverPublishStateProbeScript = """
        ((expectedProductId) => {
          const fallback = { clicked: false, clickedAgeMs: -1, clickedProductId: '', spaSuccess: false, strongResultPage: false, hasPublishBtn: false, hasEditForm: false, hasFormError: false, hasBlockingModal: false, modalHint: '', cueCount: 0, targetProductVerified: false, targetProductMismatch: false, observedProductId: '' };
          try {
            if (window !== window.top || location.protocol !== 'https:' || location.port || location.hostname !== 'fxg.jinritemai.com') return fallback;
            const visible = el => {
              if (!el || !el.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"],template')) return false;
              if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
              const st = getComputedStyle(el);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 4 && r.height >= 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
            };
            const expectedId = String(expectedProductId || '').trim();
            const pubState = window.__ddTakeoverPublishState;
            const clicked = Boolean(pubState && typeof pubState.clickedAt === 'number' && typeof pubState.productId === 'string' && pubState.productId.length > 0);
            const clickedAgeMs = clicked ? Math.max(0, Date.now() - pubState.clickedAt) : -1;
            const clickedProductId = clicked ? String(pubState.productId) : '';

            // 1. 检查可见表单校验错误与 React 表单 errorFields
            let hasFormError = false;
            const errNodes = document.querySelectorAll('.ecom-form-item-explain-error,.ant-form-item-explain-error,[class*="form-item-explain-error"]');
            for (const el of errNodes) {
              if (visible(el) && (el.innerText || '').trim().length > 0) { hasFormError = true; break; }
            }
            if (!hasFormError) {
              const getFiber = el => {
                if (!el) return null;
                const k = Object.getOwnPropertyNames(el).find(s => s.startsWith('__reactFiber$'));
                return k ? el[k] : null;
              };
              const extractErr = err => {
                if (!err) return '';
                if (typeof err === 'string') return err.trim();
                if (Array.isArray(err)) return err.map(extractErr).filter(Boolean).join('; ');
                if (typeof err === 'object') {
                  const st = String(err.status || err.validateStatus || '').trim().toLowerCase();
                  if (st === 'success' || st === 'valid' || st === 'validating' || st === 'normal' || st === 'warning') return '';
                  const help = Array.isArray(err.help) ? err.help.map(extractErr).filter(Boolean) : (typeof err.help === 'string' && err.help.trim() ? [err.help.trim()] : []);
                  const msg = String(err.message || err.msg || err.text || '').trim();
                  if (st) return [...help, msg].filter(Boolean).join('; ') || st;
                  if (help.length || msg) return [...help, msg].filter(Boolean).join('; ');
                }
                return '';
              };
              for (const el of document.querySelectorAll('[id^="skuValue-"]')) {
                if (!el.isConnected || !el.getClientRects().length) continue;
                let f = getFiber(el), editor = null;
                for (let i = 0; f && i < 150 && !editor; i++, f = f.return) {
                  let h = f.memoizedState;
                  for (let j = 0; h && j < 150; j++, h = h.next) {
                    const cand = h.memoizedState?.[1]?.[1];
                    if (cand?.form?.getAllChildren && cand.originData?.sku_detail) { editor = cand; break; }
                  }
                }
                if (editor) {
                  const nodes = Array.from(editor.form.getAllChildren() || []);
                  for (const n of nodes) {
                    if (extractErr(n?.state?.error)) { hasFormError = true; break; }
                  }
                  break;
                }
              }
            }

            // 2. 检查商品编辑表单及发布按钮是否仍可见（若编辑表单仍在，绝不将普通 toast 误判为已发布）
            let hasEditForm = false;
            const editFormSelectors = '[id^="skuValue-"],[class*="previewInstanceImgSortableList"],[class*="previewInstanceImgSortableItem"],[attr-field-id="上市时间"],[attr-field-id="商品标题"],[attr-field-id="description"]';
            for (const el of document.querySelectorAll(editFormSelectors)) {
              if (visible(el)) { hasEditForm = true; break; }
            }
            let hasPublishBtn = false;
            const publishBtnRe = /(?:发布商品|提交审核|立即发布|保存并发布|提交发布|确认发布)/;
            const excludeBtnRe = /(?:取消|返回|删除|草稿)/;
            for (const b of document.querySelectorAll('button,[role="button"],.ecom-btn,.ant-btn,.arco-btn')) {
              if (!visible(b)) continue;
              const txt = (b.innerText || b.textContent || '').replace(/\s+/g, '').trim();
              if (txt && txt.length <= 40 && publishBtnRe.test(txt) && !excludeBtnRe.test(txt)) {
                const disabled = Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' ||
                  b.classList.contains('ecom-btn-disabled') || b.classList.contains('ant-btn-disabled');
                if (!disabled) { hasPublishBtn = true; break; }
              }
            }

            // 3. 检测抖店真实商品提交/发布结果页并严格核验目标商品归属（兼容 CSS Module 匿名 div/p，避免受类名混淆影响；仍禁止裸匹配泛化「提交成功」）
            const successRe = /(?:商品提交成功|商品发布成功|商品修改成功|发布成功|提交审核成功|已提交审核)/;
            const negRe = /失败|报错|异常|未能|不可|无法/;
            const auditNoticeRe = /(?:变更商品信息需审核通过后生效|审核通过后生效|审核周期为?\d|商品管理[-—]审核记录|审核进度|审核中)/;
            const videoPromptRe = /(?:继续发布商品视频|分享到抖音)/;
            const idParamKeys = ['product_id', 'productId', 'spu_id', 'spuId', 'item_id', 'itemId', 'goods_id', 'goodsId'];
            const hrefIdRe = /[?&](?:product_id|productId|spu_id|spuId|item_id|itemId|goods_id|goodsId)=(\d{6,40})(?!\d)/gi;
            // 统一正文商品 ID 匹配：兼容半角/全角空格、制表符、换行、常见中英文分隔符及同标签多 ID 列举，全程按字符串精确比对防长 ID 精度丢失
            const textIdGroupRe = /(?:商品\s*(?:ID|编号)|产品\s*(?:ID|编号)|(?<![A-Za-z0-9])SPU(?:\s*(?:ID|编号))?|(?<![A-Za-z0-9])(?:product|spu|item|goods)[\s_-]*id)[\s:：=—\-]*((?<!\d)\d{6,40}(?!\d)(?:\s*(?:[/、,，|]|和|与)\s*(?<!\d)\d{6,40}(?!\d))*)/gi;

            // 3a. 收集 URL 查询参数与 hash 查询参数中的商品 ID
            const observedIds = new Set();
            const extractIdsFromText = raw => {
              const s = String(raw || '');
              if (!s) return;
              hrefIdRe.lastIndex = 0;
              let m;
              while ((m = hrefIdRe.exec(s)) !== null) observedIds.add(m[1]);
              textIdGroupRe.lastIndex = 0;
              while ((m = textIdGroupRe.exec(s)) !== null) {
                const ids = m[1].match(/\d{6,40}/g);
                if (ids) {
                  for (const item of ids) observedIds.add(item);
                }
              }
            };
            const collectQueryIds = searchStr => {
              if (!searchStr) return;
              try {
                const sp = new URLSearchParams(searchStr);
                for (const k of idParamKeys) {
                  for (const v of sp.getAll(k)) {
                    const s = String(v || '').trim();
                    if (/^\d{1,40}$/.test(s)) observedIds.add(s);
                  }
                }
              } catch {}
            };
            collectQueryIds(location.search);
            const hashStr = String(location.hash || '');
            const hashQ = hashStr.indexOf('?');
            if (hashQ >= 0) collectQueryIds(hashStr.slice(hashQ + 1));

            // 3b. 收集结果页可见链接、data-* 商品属性及可见文本中显式出现的商品 ID
            for (const a of document.querySelectorAll('a[href]')) {
              if (!visible(a)) continue;
              const rawHref = String(a.getAttribute('href') || '');
              const fullHref = String(a.href || '');
              for (const href of [rawHref, fullHref]) {
                hrefIdRe.lastIndex = 0;
                let m;
                while ((m = hrefIdRe.exec(href)) !== null) observedIds.add(m[1]);
              }
            }
            for (const el of document.querySelectorAll('[data-product-id],[data-spu-id],[data-item-id],[data-goods-id]')) {
              if (!visible(el)) continue;
              for (const attr of ['data-product-id', 'data-spu-id', 'data-item-id', 'data-goods-id']) {
                const v = String(el.getAttribute(attr) || '').trim();
                if (/^\d{1,40}$/.test(v)) observedIds.add(v);
              }
            }

            let hasSuccessHint = false;
            const resultCueKeys = new Set();
            const inspectText = raw => {
              const txt = (raw || '').replace(/\s+/g, ' ').trim();
              if (!txt || txt.length > 260) return;
              if (successRe.test(txt) && !negRe.test(txt)) hasSuccessHint = true;
              if (auditNoticeRe.test(txt)) resultCueKeys.add('audit_notice');
              if (videoPromptRe.test(txt)) resultCueKeys.add('video_prompt');
            };
            if (document.body) {
              // 仅以全页完整可见正文 document.body.innerText 为正文商品 ID 唯一来源（不设 260 字截断），
              // 既覆盖跨兄弟元素/换行/长段落，又避免局部文本节点重复抽取拆分数字的前缀造成误报
              extractIdsFromText(document.body.innerText || '');
              const seenParents = new Set();
              const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                const raw = (node.nodeValue || '').trim();
                if (!raw) continue;
                const parent = node.parentElement;
                if (!parent || !visible(parent)) continue;
                inspectText(raw);
                if (!seenParents.has(parent)) {
                  seenParents.add(parent);
                  inspectText(parent.innerText || parent.textContent || '');
                }
              }
            }
            for (const el of document.querySelectorAll('a,button,[role="button"],.ecom-btn,.ant-btn,.arco-btn')) {
              if (!visible(el)) continue;
              const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
              if (!txt || txt.length > 32) continue;
              if (/(?:继续发布|发布下一款)/.test(txt)) resultCueKeys.add('continue_publish');
              if (/(?:返回商品列表|返回列表)/.test(txt)) resultCueKeys.add('back_list');
              if (/(?:编辑商品|继续编辑|查看商品)/.test(txt)) resultCueKeys.add('edit_product');
              if (/复制链接/.test(txt)) resultCueKeys.add('copy_link');
            }

            // 3c. 目标商品归属核验：只要出现任何与 expectedProductId 不同的商品 ID 即标 mismatch；必须存在且仅匹配目标商品 ID 才可标 verified
            let targetProductMismatch = false;
            let matchedExpectedId = false;
            let observedProductId = '';
            for (const oid of observedIds) {
              if (!observedProductId) observedProductId = oid;
              if (expectedId && oid !== expectedId) {
                targetProductMismatch = true;
                observedProductId = oid;
              } else if (expectedId && oid === expectedId) {
                matchedExpectedId = true;
              }
            }
            const targetProductVerified = Boolean(expectedId && !targetProductMismatch && matchedExpectedId);

            const clickValid = clicked && clickedProductId === expectedId && clickedAgeMs >= 0 && clickedAgeMs <= 120000;
            // 强结果页组合证据：严格绑定目标商品归属，原编辑表单与发布按钮均已消失、无表单报错、可见正文命中商品提交/发布成功，且同时命中 >= 2 项抖店结果页专属特征
            const strongResultPage = Boolean(targetProductVerified && !targetProductMismatch && !hasPublishBtn && !hasEditForm && !hasFormError && hasSuccessHint && resultCueKeys.size >= 2);
            const spaSuccess = Boolean(targetProductVerified && !targetProductMismatch && !hasPublishBtn && !hasEditForm && !hasFormError && ((clickValid && hasSuccessHint && resultCueKeys.size >= 1) || strongResultPage));

            // 4. 检测阻塞型二次确认弹窗/对话框/滑块遮罩（自动发布模式下仅允许按严格白名单确认允许的价格风险提醒，其余一律切人工接管）
            let hasBlockingModal = false;
            let modalHint = '';
            const modalSelectors = '.ecom-g-modal,.ecom-g-modal-content,.ecom-modal,.ant-modal,.arco-modal,.ecom-modal-content,.ant-modal-content,.arco-modal-content,[role="dialog"],[role="alertdialog"],[class*="captcha"],[class*="verify-modal"]';
            for (const m of document.querySelectorAll(modalSelectors)) {
              if (!visible(m)) continue;
              const r = m.getBoundingClientRect();
              if (r.width < 120 || r.height < 60) continue;
              const txt = (m.innerText || '').replace(/\s+/g, ' ').trim();
              if (!txt) continue;
              // 若弹窗本身呈现目标商品完整提交成功页而非确认拦截弹窗，不视为阻塞
              if (strongResultPage && successRe.test(txt) && !negRe.test(txt)) continue;
              hasBlockingModal = true;
              modalHint = txt.slice(0, 60);
              break;
            }
            return { clicked, clickedAgeMs, clickedProductId, spaSuccess, strongResultPage, hasPublishBtn, hasEditForm, hasFormError, hasBlockingModal, modalHint, cueCount: resultCueKeys.size, targetProductVerified, targetProductMismatch, observedProductId };
          } catch {
            return fallback;
          }
        })
        """;

    const string AutoPublishPrecheckScript = """
        ((expectedProductId) => {
          const fail = reason => ({ ok: false, reason, buttonText: '' });
          try {
            if (window !== window.top || location.protocol !== 'https:' || location.port || location.hostname !== 'fxg.jinritemai.com')
              return fail('当前不在抖店商品编辑页');
            const normPath = (location.pathname || '').replace(/\/+$/, '');
            const pid = (new URLSearchParams(location.search).get('product_id') || '').trim();
            if (normPath !== '/ffa/g/create' || pid !== expectedProductId)
              return fail('页面商品地址已变化');
            const visible = el => {
              if (!el || !el.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"],template')) return false;
              if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
              const st = getComputedStyle(el);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 4 && r.height >= 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
            };
            // 1. 表单红字报错检查（DOM + React Fiber）
            for (const el of document.querySelectorAll('.ecom-form-item-explain-error,.ant-form-item-explain-error,[class*="form-item-explain-error"]')) {
              if (visible(el) && (el.innerText || '').trim().length > 0) return fail('页面存在表单校验红字提示');
            }
            const getFiber = el => {
              if (!el) return null;
              const k = Object.getOwnPropertyNames(el).find(s => s.startsWith('__reactFiber$'));
              return k ? el[k] : null;
            };
            const hasFiberErr = err => {
              if (!err) return false;
              if (typeof err === 'string') return err.trim().length > 0;
              if (Array.isArray(err)) return err.some(hasFiberErr);
              if (typeof err === 'object') {
                const st = String(err.status || err.validateStatus || '').trim().toLowerCase();
                if (st === 'success' || st === 'valid' || st === 'validating' || st === 'normal' || st === 'warning') return false;
                if (Array.isArray(err.help) && err.help.some(hasFiberErr)) return true;
                if (typeof err.help === 'string' && err.help.trim()) return true;
                if (String(err.message || err.msg || err.text || '').trim()) return true;
                return Boolean(st);
              }
              return false;
            };
            for (const el of document.querySelectorAll('[id^="skuValue-"]')) {
              if (!el.isConnected || !el.getClientRects().length) continue;
              let f = getFiber(el), editor = null;
              for (let i = 0; f && i < 150 && !editor; i++, f = f.return) {
                let h = f.memoizedState;
                for (let j = 0; h && j < 150; j++, h = h.next) {
                  const cand = h.memoizedState?.[1]?.[1];
                  if (cand?.form?.getAllChildren && cand.originData?.sku_detail) { editor = cand; break; }
                }
              }
              if (editor) {
                for (const n of Array.from(editor.form.getAllChildren() || [])) {
                  if (hasFiberErr(n?.state?.error)) return fail('编辑页表单存在未通过的校验项');
                }
                break;
              }
            }
            // 2. 可见弹窗/对话框/验证码遮罩检查
            const modalSelectors = '.ecom-g-modal,.ecom-g-modal-content,.ecom-modal,.ant-modal,.arco-modal,.ecom-modal-content,.ant-modal-content,.arco-modal-content,[role="dialog"],[role="alertdialog"],[class*="captcha"],[class*="verify-modal"]';
            for (const m of document.querySelectorAll(modalSelectors)) {
              if (!visible(m)) continue;
              const r = m.getBoundingClientRect();
              if (r.width >= 120 && r.height >= 60 && (m.innerText || '').trim().length > 0) {
                return fail('页面已打开弹窗或提示框');
              }
            }
            // 3. 精准锁定唯一可见可用的底部主发布按钮（严格排除草稿/预览/下架/删除/取消/返回）
            const exactPublishRe = /^(?:发布商品|提交商品)$/;
            const excludeRe = /(?:草稿|预览|下架|删除|取消|返回|定时|继续发布)/;
            const candidates = [];
            for (const b of document.querySelectorAll('button,[role="button"],input[type="submit"],.ecom-btn,.ant-btn,.arco-btn')) {
              if (!visible(b)) continue;
              // 忽略嵌套在已命中按钮内部的子节点
              if (candidates.some(prev => prev.contains(b))) continue;
              const txt = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, '').trim();
              if (!txt || txt.length > 16 || excludeRe.test(txt) || !exactPublishRe.test(txt)) continue;
              const disabled = Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' ||
                b.classList.contains('ecom-btn-disabled') || b.classList.contains('ant-btn-disabled');
              if (disabled) return fail('「' + txt + '」按钮当前不可用');
              candidates.push(b);
            }
            if (candidates.length === 0) return fail('未找到可用的「发布商品」主按钮');
            if (candidates.length > 1) return fail('检测到多个「发布商品」按钮，存在歧义');
            const btnText = (candidates[0].innerText || candidates[0].textContent || candidates[0].value || '').replace(/\s+/g, '').trim();
            return { ok: true, reason: '', buttonText: btnText };
          } catch (e) {
            return fail('发布前页面检查异常：' + String(e?.message || e));
          }
        })
        """;

    const string AutoPublishClickOnceScript = """
        ((expectedProductId) => {
          const fail = reason => ({ clicked: false, reason, buttonText: '' });
          try {
            if (window !== window.top || location.protocol !== 'https:' || location.port || location.hostname !== 'fxg.jinritemai.com')
              return fail('当前不在抖店商品编辑页');
            if (window.__ddAutoPublishClickDone === expectedProductId)
              return fail('本次已点击过发布，禁止重复点击');
            const normPath = (location.pathname || '').replace(/\/+$/, '');
            const pid = (new URLSearchParams(location.search).get('product_id') || '').trim();
            if (normPath !== '/ffa/g/create' || pid !== expectedProductId)
              return fail('页面商品地址已变化');
            const visible = el => {
              if (!el || !el.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"],template')) return false;
              if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
              const st = getComputedStyle(el);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 4 && r.height >= 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
            };
            const exactPublishRe = /^(?:发布商品|提交商品)$/;
            const excludeRe = /(?:草稿|预览|下架|删除|取消|返回|定时|继续发布)/;
            const candidates = [];
            for (const b of document.querySelectorAll('button,[role="button"],input[type="submit"],.ecom-btn,.ant-btn,.arco-btn')) {
              if (!visible(b)) continue;
              if (candidates.some(prev => prev.contains(b))) continue;
              const txt = (b.innerText || b.textContent || b.value || '').replace(/\s+/g, '').trim();
              if (!txt || txt.length > 16 || excludeRe.test(txt) || !exactPublishRe.test(txt)) continue;
              const disabled = Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' ||
                b.classList.contains('ecom-btn-disabled') || b.classList.contains('ant-btn-disabled');
              if (disabled) return fail('「' + txt + '」按钮当前不可用');
              candidates.push(b);
            }
            if (candidates.length !== 1) return fail('未能唯一锁定「发布商品」主按钮');
            const btn = candidates[0];
            const btnText = (btn.innerText || btn.textContent || btn.value || '').replace(/\s+/g, '').trim();
            window.__ddAutoPublishClickDone = expectedProductId;
            window.__ddTakeoverPublishState = { clickedAt: Date.now(), productId: expectedProductId };
            btn.scrollIntoView({ block: 'center', inline: 'nearest' });
            btn.click();
            return { clicked: true, reason: '', buttonText: btnText };
          } catch (e) {
            return fail('点击发布按钮异常：' + String(e?.message || e));
          }
        })
        """;

    const string AutoPublishConfirmDiscountRiskModalOnceScript = """
        ((expectedProductId, inspectOnly = false) => {
          const fail = reason => ({ confirmed: false, matched: false, matchedKind: '', reason, buttonText: '' });
          try {
            // 1. 页面与顶层窗口前置守卫：仅允许在当前商品的抖店编辑页顶层窗口执行
            if (window !== window.top || location.protocol !== 'https:' || location.port || location.hostname !== 'fxg.jinritemai.com')
              return fail('当前不在抖店商品编辑页');
            const normPath = (location.pathname || '').replace(/\/+$/, '');
            const pid = (new URLSearchParams(location.search).get('product_id') || '').trim();
            if (normPath !== '/ffa/g/create' || pid !== expectedProductId)
              return fail('页面商品地址已变化');

            // 2. 必须已由本轮自动发布发起过「发布商品」点击，且同一商品最多只允许自动确认 1 次
            if (window.__ddAutoPublishClickDone !== expectedProductId)
              return fail('尚未在本轮自动发布中触发「发布商品」点击');
            if (!inspectOnly && window.__ddAutoPublishDiscountConfirmDone === expectedProductId)
              return fail('本次已自动确认过价格风险发布提醒，禁止重复确认');

            const visible = el => {
              if (!el || !el.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"],template')) return false;
              if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
              const st = getComputedStyle(el);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 4 && r.height >= 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
            };

            // 3. 表单校验红字报错检查（DOM + React Fiber）
            for (const el of document.querySelectorAll('.ecom-form-item-explain-error,.ant-form-item-explain-error,[class*="form-item-explain-error"]')) {
              if (visible(el) && (el.innerText || '').trim().length > 0) return fail('页面存在表单校验红字提示');
            }
            const getFiber = el => {
              if (!el) return null;
              const k = Object.getOwnPropertyNames(el).find(s => s.startsWith('__reactFiber$'));
              return k ? el[k] : null;
            };
            const hasFiberErr = err => {
              if (!err) return false;
              if (typeof err === 'string') return err.trim().length > 0;
              if (Array.isArray(err)) return err.some(hasFiberErr);
              if (typeof err === 'object') {
                const st = String(err.status || err.validateStatus || '').trim().toLowerCase();
                if (st === 'success' || st === 'valid' || st === 'validating' || st === 'normal' || st === 'warning') return false;
                if (Array.isArray(err.help) && err.help.some(hasFiberErr)) return true;
                if (typeof err.help === 'string' && err.help.trim()) return true;
                if (String(err.message || err.msg || err.text || '').trim()) return true;
                return Boolean(st);
              }
              return false;
            };
            for (const el of document.querySelectorAll('[id^="skuValue-"]')) {
              if (!el.isConnected || !el.getClientRects().length) continue;
              let f = getFiber(el), editor = null;
              for (let i = 0; f && i < 150 && !editor; i++, f = f.return) {
                let h = f.memoizedState;
                for (let j = 0; h && j < 150; j++, h = h.next) {
                  const cand = h.memoizedState?.[1]?.[1];
                  if (cand?.form?.getAllChildren && cand.originData?.sku_detail) { editor = cand; break; }
                }
              }
              if (editor) {
                for (const n of Array.from(editor.form.getAllChildren() || [])) {
                  if (hasFiberErr(n?.state?.error)) return fail('编辑页表单存在未通过的校验项');
                }
                break;
              }
            }

            // 4. 验证码 / 安全验证遮罩检查
            const captchaSelectors = '[class*="captcha"],[class*="verify-modal"],[class*="secsdk"],[id*="captcha"],iframe[src*="captcha"],iframe[src*="verify"]';
            for (const c of document.querySelectorAll(captchaSelectors)) {
              if (visible(c)) return fail('检测到验证码或安全验证遮罩');
            }

            // 5. 查找当前全部独立可见弹窗根容器（兼容 ecom-g-modal/ecom-modal/ant/arco/dialog，父子去重，独立弹窗必须恰好 1 个）
            const modalSelectors = '.ecom-g-modal,.ecom-g-modal-content,.ecom-modal,.ant-modal,.arco-modal,.ecom-modal-content,.ant-modal-content,.arco-modal-content,[role="dialog"],[role="alertdialog"],[class*="captcha"],[class*="verify-modal"]';
            const rawModals = [];
            for (const m of document.querySelectorAll(modalSelectors)) {
              if (!visible(m)) continue;
              const r = m.getBoundingClientRect();
              if (r.width < 120 || r.height < 60) continue;
              if (!(m.innerText || '').trim()) continue;
              rawModals.push(m);
            }
            const modalRoots = rawModals.filter(el => !rawModals.some(other => other !== el && other.contains(el)));
            if (modalRoots.length === 0) return fail('未检测到可见弹窗');
            if (modalRoots.length !== 1) return fail('检测到多个独立可见弹窗');
            const modal = modalRoots[0];

            // 仅允许空白规范化与全角/半角括号、逗号、冒号、人民币符号兼容，严禁放宽任何文字语义或阈值
            const normalizePunct = s => String(s || '')
              .replace(/（/g, '(')
              .replace(/）/g, ')')
              .replace(/，/g, ',')
              .replace(/：/g, ':')
              .replace(/￥/g, '¥');
            const compact = s => normalizePunct(s).replace(/\s+/g, '').trim();

            // 6. 校验弹窗标题必须精确为「发布提醒」（优先 aria-labelledby，其次 modal-title/header 与首行标题）
            const labelledBy = (modal.getAttribute('aria-labelledby') || '').trim();
            const labelledEl = labelledBy ? document.getElementById(labelledBy) : null;
            if (labelledEl && visible(labelledEl)) {
              if (compact(labelledEl.innerText || labelledEl.textContent || '') !== '发布提醒')
                return fail('弹窗标题不是「发布提醒」');
            } else {
              const titleEls = Array.from(modal.querySelectorAll('.ecom-g-modal-title,.ecom-modal-title,.ant-modal-title,.arco-modal-title,[class*="modal-title"]')).filter(visible);
              const uniqueTitleEls = titleEls.filter(el => !titleEls.some(other => other !== el && other.contains(el)));
              if (uniqueTitleEls.length > 1) return fail('检测到多个弹窗标题');
              if (uniqueTitleEls.length === 1) {
                if (compact(uniqueTitleEls[0].innerText || uniqueTitleEls[0].textContent || '') !== '发布提醒')
                  return fail('弹窗标题不是「发布提醒」');
              } else {
                const headerEls = Array.from(modal.querySelectorAll('.ecom-g-modal-header,.ecom-modal-header,.ant-modal-header,.arco-modal-header,[class*="modal-header"]')).filter(visible);
                const uniqueHeaderEls = headerEls.filter(el => !headerEls.some(other => other !== el && other.contains(el)));
                if (uniqueHeaderEls.length > 1) return fail('检测到多个弹窗标题栏');
                if (uniqueHeaderEls.length === 1) {
                  const headerTxt = compact(uniqueHeaderEls[0].innerText || uniqueHeaderEls[0].textContent || '').replace(/[×✕]/g, '');
                  if (headerTxt !== '发布提醒') return fail('弹窗标题栏不是「发布提醒」');
                }
              }
            }
            const visibleLines = String(modal.innerText || '').split(/\r?\n/).map(l => compact(l)).filter(Boolean);
            const firstNonCloseVisible = visibleLines.find(l => !/^[×✕]+$/.test(l)) || '';
            if (firstNonCloseVisible.replace(/^[×✕]+|[×✕]+$/g, '') !== '发布提醒')
              return fail('弹窗首行标题不是「发布提醒」');

            // 7. 结构防混合核验：禁止多张提醒卡片、多个警告图标或多个「去确认」/「返回确认」按钮
            const alertContainers = Array.from(modal.querySelectorAll('.ecom-g-alert,.ecom-alert,.ant-alert,.arco-alert,[role="alert"]')).filter(visible);
            const uniqueAlertContainers = alertContainers.filter(el => !alertContainers.some(other => other !== el && other.contains(el)));
            if (uniqueAlertContainers.length > 1) return fail('弹窗内存在多张提醒卡片');

            const warnIcons = Array.from(modal.querySelectorAll('[data-icon*="exclamation"],[data-icon*="warning"],.ecom-g-alert-icon,.ecom-alert-icon,.ant-alert-icon,.arco-alert-icon,[class*="warnIcon"],[class*="warningIcon"]')).filter(visible);
            const uniqueWarnIcons = warnIcons.filter(el => !warnIcons.some(other => other !== el && other.contains(el)));
            if (uniqueWarnIcons.length > 1) return fail('弹窗内存在多个警告图标');

            const modalActionEls = Array.from(modal.querySelectorAll('a,button,[role="button"],.ecom-g-btn,.ecom-btn,.ant-btn,.arco-btn')).filter(visible);
            const uniqueActionEls = modalActionEls.filter(el => !modalActionEls.some(other => other !== el && other.contains(el)));
            let goConfirmBtnCount = 0;
            let backConfirmBtnCount = 0;
            for (const el of uniqueActionEls) {
              const t = compact(el.innerText || el.textContent || el.value || '');
              if (t === '去确认') goConfirmBtnCount++;
              if (t === '返回确认') backConfirmBtnCount++;
            }
            if (goConfirmBtnCount > 1) return fail('弹窗内存在多个「去确认」按钮');
            if (backConfirmBtnCount > 1) return fail('弹窗内存在多个「返回确认」按钮');

            // 8. 逐行全量 DOM 语法校验（覆盖可见文本与折叠隐藏容器内的全部 DOM 文本，绝不因折叠隐藏而漏检）
            const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
            const BLOCK_TAGS = new Set([
              'DIV', 'P', 'LI', 'UL', 'OL', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE',
              'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'TD', 'TH', 'TABLE', 'TBODY', 'THEAD', 'TFOOT',
              'DT', 'DD', 'DL', 'BLOCKQUOTE', 'PRE', 'FORM', 'FIELDSET', 'HR', 'BR', 'BUTTON'
            ]);
            const rawDomLines = [];
            let curBuf = '';
            const flushBuf = () => {
              const parts = curBuf.split(/\r?\n/);
              for (const p of parts) {
                const t = p.trim();
                if (t) rawDomLines.push(t);
              }
              curBuf = '';
            };
            const walkDom = node => {
              if (!node) return;
              if (node.nodeType === 3) {
                curBuf += node.nodeValue || '';
                return;
              }
              if (node.nodeType !== 1) return;
              const tag = (node.tagName || '').toUpperCase();
              if (SKIP_TAGS.has(tag)) return;
              const isBoundary = BLOCK_TAGS.has(tag) || node.getAttribute('role') === 'button';
              if (isBoundary) flushBuf();
              for (let child = node.firstChild; child; child = child.nextSibling) {
                walkDom(child);
              }
              if (isBoundary) flushBuf();
            };
            walkDom(modal);
            flushBuf();

            // 两种白名单精确正文（允许单独出现，也允许同窗按任意顺序共存，各自最多 1 次）
            const EXACT_HIGH_PRICE_BODY = '系统识别到商品价格超出近30日最低成交价20%以上,价格过高,将影响商品的曝光转化,建议设置更合理的价格';
            const EXACT_LOW_DISCOUNT_BODY = '优惠后到手折扣价格(到手价/原价)低于风险折扣价,可能存在资损风险,建议修改后提交';

            // 拆分极少数与正文/标题同行的关闭符或折叠词，避免误伤正常内联排版
            const domLines = [];
            for (const rawLine of rawDomLines) {
              const c = compact(rawLine);
              if (!c) continue;
              if (c === '发布提醒×' || c === '发布提醒✕') {
                domLines.push('发布提醒', c.slice(-1));
                continue;
              }
              if (c === '×发布提醒' || c === '✕发布提醒') {
                domLines.push(c[0], '发布提醒');
                continue;
              }
              if (c === EXACT_HIGH_PRICE_BODY + '展开' || c === EXACT_HIGH_PRICE_BODY + '收起') {
                domLines.push(EXACT_HIGH_PRICE_BODY, c.slice(-2));
                continue;
              }
              if (c === EXACT_LOW_DISCOUNT_BODY + '展开' || c === EXACT_LOW_DISCOUNT_BODY + '收起') {
                domLines.push(EXACT_LOW_DISCOUNT_BODY, c.slice(-2));
                continue;
              }
              domLines.push(rawLine);
            }

            // 严禁在规格或算价行中混入任何异常/违规/非价格提醒关键词
            const FORBIDDEN_DETAIL_RE = /(?:异常|违规|风险|提示|提醒|库存|类目|主图|详情图|标题|资质|合规|审核|报错|失败|错误|禁售|侵权|假货|违禁|敏感词|下架|拦截|限流|处罚|扣分|保证金|售后|退货|请确认|建议修改|去确认|低于历史|价格波动|超出近\d+日)/;
            const HIGH_PRICE_METRIC_RE = /^SKU价格¥\d[\d,]*(?:\.\d+)?比近30日最低成交价¥\d[\d,]*(?:\.\d+)?高出比例\d+(?:\.\d+)?%$/;
            const LOW_DISCOUNT_METRIC_RE = /^预估到手折扣:\d+(?:\.\d+)?折低于风险折扣:\d+(?:\.\d+)?折$/;
            const CURRENCY_LINE_RE = /^[+-]?¥\d[\d,]*(?:\.\d+)?$/;
            const INLINE_PRICE_LABEL_RE = /^(?:SKU最低到手价|SKU原价)¥\d[\d,]*(?:\.\d+)?$/;
            const PROMO_LABEL_RE = /(?:限时限量购|秒杀|立减|直降|直减|折扣|满减|满折|券|优惠|补贴|红包|促销|拼团|定金|预售|新人价|会员价|粉丝价|百亿补贴|平台补贴|大促|活动价|单品直降|官方立减|跨店满减)/;
            const PROMO_VALUE_RE = /(?:¥\d|满\d|(?:直减|立减|立省|减|省)\d|\d+(?:\.\d+)?(?:元|折|%|件))/;

            let modalTitleCount = 0;
            let priceTitleCount = 0;
            let goConfirmTextCount = 0;
            let backConfirmTextCount = 0;
            let continueTextCount = 0;
            let foldCount = 0;
            let closeCharCount = 0;
            let highPriceCount = 0;
            let lowDiscountCount = 0;

            let section = ''; // '' | 'high_price_30d' | 'discount_risk'
            let expectHighPriceMetric = false;
            let expectDiscountMetric = false;
            let allowCalcDetailStart = false;
            let inCalcDetail = false;
            let currentDiscountSpec = '';

            for (const rawLine of domLines) {
              const normLine = normalizePunct(rawLine).trim();
              const c = compact(rawLine);
              if (!c) continue;

              // 结构固定词
              if (c === '发布提醒') {
                modalTitleCount++;
                if (modalTitleCount > 1) return fail('弹窗内出现多个「发布提醒」标题');
                continue;
              }
              if (c === '×' || c === '✕') {
                closeCharCount++;
                if (closeCharCount > 1) return fail('弹窗内出现多个关闭符号');
                continue;
              }
              if (c === '请确认价格') {
                priceTitleCount++;
                if (priceTitleCount > 1) return fail('弹窗内出现多个「请确认价格」提醒项');
                continue;
              }
              if (c === '去确认') {
                goConfirmTextCount++;
                if (goConfirmTextCount > 1) return fail('弹窗内出现多个「去确认」');
                continue;
              }
              if (c === '返回确认') {
                if (expectHighPriceMetric || expectDiscountMetric) return fail('SKU 明细结构不完整');
                backConfirmTextCount++;
                if (backConfirmTextCount > 1) return fail('弹窗内出现多个「返回确认」');
                section = '';
                inCalcDetail = false;
                allowCalcDetailStart = false;
                continue;
              }
              if (c === '不修改,继续发布') {
                if (expectHighPriceMetric || expectDiscountMetric) return fail('SKU 明细结构不完整');
                continueTextCount++;
                if (continueTextCount > 1) return fail('弹窗内出现多个「不修改，继续发布」');
                section = '';
                inCalcDetail = false;
                allowCalcDetailStart = false;
                continue;
              }
              if (c === '展开' || c === '收起') {
                if (expectHighPriceMetric || expectDiscountMetric) return fail('SKU 明细结构不完整');
                foldCount++;
                if (foldCount > 2) return fail('弹窗内出现过多展开/收起折叠项');
                continue;
              }

              // 两种允许的精确提醒正文
              if (c === EXACT_HIGH_PRICE_BODY) {
                if (expectHighPriceMetric || expectDiscountMetric) return fail('前序价格提醒 SKU 明细不完整');
                highPriceCount++;
                if (highPriceCount > 1) return fail('弹窗内重复出现高价提醒正文');
                section = 'high_price_30d';
                inCalcDetail = false;
                allowCalcDetailStart = false;
                currentDiscountSpec = '';
                continue;
              }
              if (c === EXACT_LOW_DISCOUNT_BODY) {
                if (expectHighPriceMetric || expectDiscountMetric) return fail('前序价格提醒 SKU 明细不完整');
                lowDiscountCount++;
                if (lowDiscountCount > 1) return fail('弹窗内重复出现低折扣提醒正文');
                section = 'discount_risk';
                inCalcDetail = false;
                allowCalcDetailStart = false;
                currentDiscountSpec = '';
                continue;
              }

              // 高价段合法 SKU 明细行
              if (section === 'high_price_30d') {
                if (!expectHighPriceMetric && /^规格\(.{1,160}\)$/.test(normLine)) {
                  const specInner = normLine.slice(3, -1).trim();
                  if (!specInner || FORBIDDEN_DETAIL_RE.test(specInner))
                    return fail('高价明细规格行包含异常文本：' + normLine.slice(0, 40));
                  expectHighPriceMetric = true;
                  continue;
                }
                if (expectHighPriceMetric && HIGH_PRICE_METRIC_RE.test(c)) {
                  expectHighPriceMetric = false;
                  continue;
                }
                return fail('高价提醒折叠明细包含未知或非法行：' + normLine.slice(0, 40));
              }

              // 低折扣段合法 SKU 明细行与计算明细子块
              if (section === 'discount_risk') {
                if (!expectDiscountMetric && /^规格\(.{1,160}\)$/.test(normLine)) {
                  const specInner = normLine.slice(3, -1).trim();
                  if (!specInner || FORBIDDEN_DETAIL_RE.test(specInner))
                    return fail('低折扣明细规格行包含异常文本：' + normLine.slice(0, 40));
                  currentDiscountSpec = specInner;
                  expectDiscountMetric = true;
                  allowCalcDetailStart = false;
                  inCalcDetail = false;
                  continue;
                }
                if (expectDiscountMetric && LOW_DISCOUNT_METRIC_RE.test(c)) {
                  expectDiscountMetric = false;
                  allowCalcDetailStart = true;
                  continue;
                }
                if (!expectDiscountMetric && allowCalcDetailStart && c === '计算明细') {
                  allowCalcDetailStart = false;
                  inCalcDetail = true;
                  continue;
                }
                if (inCalcDetail) {
                  if (normLine.startsWith('规格:')) {
                    const detailSpec = normLine.slice(3).trim();
                    if (!detailSpec || FORBIDDEN_DETAIL_RE.test(detailSpec))
                      return fail('计算明细规格行包含异常文本：' + normLine.slice(0, 40));
                    if (currentDiscountSpec && compact(detailSpec) !== compact(currentDiscountSpec))
                      return fail('计算明细规格与当前 SKU 规格不一致');
                    continue;
                  }
                  if (c === 'SKU最低到手价' || c === 'SKU原价' || CURRENCY_LINE_RE.test(c) || INLINE_PRICE_LABEL_RE.test(c)) {
                    continue;
                  }
                  // 明确优惠券/活动算价行（必须包含促销标签+数字金额/门槛，且绝不含任何异常/非价格关键词）
                  const colonIdx = normLine.indexOf(':');
                  if (colonIdx > 0 && colonIdx < normLine.length - 1 && normLine.length <= 80 && !FORBIDDEN_DETAIL_RE.test(normLine)) {
                    const promoLabel = normLine.slice(0, colonIdx).trim();
                    const promoVal = normLine.slice(colonIdx + 1).trim();
                    if (PROMO_LABEL_RE.test(promoLabel) && PROMO_VALUE_RE.test(promoVal)) {
                      continue;
                    }
                  }
                }
                return fail('低折扣提醒折叠明细包含未知或非法行：' + normLine.slice(0, 40));
              }

              // 其余任何无法识别的文本行一律拦截
              return fail('弹窗包含未在白名单内的提醒或未知内容：' + normLine.slice(0, 40));
            }

            if (expectHighPriceMetric || expectDiscountMetric)
              return fail('弹窗 SKU 价格明细未完整配对');
            if (modalTitleCount !== 1) return fail('弹窗缺少唯一「发布提醒」标题');
            if (priceTitleCount !== 1) return fail('弹窗缺少唯一「请确认价格」提醒标题');
            if (continueTextCount !== 1) return fail('弹窗内「不修改，继续发布」文本数量不为 1');
            const totalBodies = highPriceCount + lowDiscountCount;
            if (totalBodies < 1 || totalBodies > 2) return fail('弹窗正文未精确命中允许的价格风险提醒');
            if (foldCount > totalBodies) return fail('弹窗内折叠项数量超出允许范围');

            const matchedKind = (highPriceCount === 1 && lowDiscountCount === 1)
              ? 'both_price_alerts'
              : (highPriceCount === 1 ? 'high_price_30d' : 'discount_risk');

            // 9. 精准按钮作用域：优先在页脚容器内唯一锁定可见可用的「不修改，继续发布」按钮，严禁点击「去确认」或「返回确认」（含 d21434）
            const allModalContinueBtns = [];
            for (const b of modal.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"],.ecom-g-btn,.ecom-btn,.ant-btn,.arco-btn')) {
              if (!visible(b)) continue;
              if (allModalContinueBtns.some(prev => prev.contains(b))) continue;
              const txt = compact(b.innerText || b.textContent || b.value || '');
              if (!txt || txt === '去确认' || txt === '返回确认') continue;
              if (txt !== '不修改,继续发布') continue;
              allModalContinueBtns.push(b);
            }
            if (allModalContinueBtns.length === 0) return fail('弹窗内未找到「不修改，继续发布」按钮');
            if (allModalContinueBtns.length > 1) return fail('弹窗内检测到多个「不修改，继续发布」按钮');

            const footerContainers = Array.from(modal.querySelectorAll('.ecom-g-modal-footer,.ecom-modal-footer,.ant-modal-footer,.arco-modal-footer')).filter(visible);
            const targetBtn = allModalContinueBtns[0];
            if (footerContainers.length > 0 && !footerContainers.some(f => f.contains(targetBtn))) {
              return fail('「不修改，继续发布」按钮不在弹窗页脚区域内');
            }
            const dataBtm = (targetBtn.getAttribute('data-btm') || '').trim();
            if (dataBtm === 'd21434') {
              return fail('检测到按钮 data-btm 为「返回确认」标识 d21434，禁止点击');
            }
            const disabled = Boolean(targetBtn.disabled) || targetBtn.getAttribute('aria-disabled') === 'true' ||
              targetBtn.classList.contains('ecom-g-btn-disabled') || targetBtn.classList.contains('ecom-btn-disabled') ||
              targetBtn.classList.contains('ant-btn-disabled') || targetBtn.classList.contains('arco-btn-disabled');
            if (!inspectOnly && disabled) return fail('弹窗内「不修改，继续发布」按钮当前不可用');

            const btnText = (targetBtn.innerText || targetBtn.textContent || targetBtn.value || '').replace(/\s+/g, '').trim();
            if (inspectOnly) {
              return { confirmed: false, matched: true, matchedKind, reason: '', buttonText: btnText };
            }

            // 10. 锁定单次确认标记并刷新发布点击态，仅触发 1 次点击
            window.__ddAutoPublishDiscountConfirmDone = expectedProductId;
            window.__ddTakeoverPublishState = { clickedAt: Date.now(), productId: expectedProductId };
            targetBtn.scrollIntoView({ block: 'center', inline: 'nearest' });
            targetBtn.click();
            return { confirmed: true, matched: true, matchedKind, reason: '', buttonText: btnText };
          } catch (e) {
            return fail('检查或确认价格风险发布提醒弹窗异常：' + String(e?.message || e));
          }
        })
        """;

    sealed record AutoPublishPrecheckResult(bool Ok, string Reason, string ButtonText);
    sealed record AutoPublishClickResult(bool Clicked, string Reason, string ButtonText);
    sealed record AutoPublishDiscountRiskConfirmResult(bool Confirmed, bool Matched, string MatchedKind, string Reason, string ButtonText);

    sealed record TakeoverPublishProbe(
        bool Clicked,
        long ClickedAgeMs,
        string ClickedProductId,
        bool SpaSuccess,
        bool StrongResultPage,
        bool HasPublishBtn,
        bool HasEditForm,
        bool HasFormError,
        bool HasBlockingModal,
        string ModalHint,
        int CueCount,
        bool TargetProductVerified = false,
        bool TargetProductMismatch = false,
        string ObservedProductId = ""
    );

    // 核查 URL query/hash 中携带的商品标识，若出现与当前目标商品 ID 不同的数字 ID 则判定为错商品
    static readonly HashSet<string> UrlProductIdParamKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "product_id", "productId", "spu_id", "spuId", "item_id", "itemId", "goods_id", "goodsId"
    };

    static bool TryGetConflictingUrlProductId(Uri? u, string expectedProductId, out string conflictingProductId)
    {
        conflictingProductId = "";
        if (u == null || string.IsNullOrEmpty(expectedProductId)) return false;

        static bool ScanQuery(string rawQuery, string expectedId, out string conflict)
        {
            conflict = "";
            if (string.IsNullOrEmpty(rawQuery)) return false;
            var q = rawQuery.TrimStart('?');
            foreach (var pair in q.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var eq = pair.IndexOf('=');
                if (eq <= 0) continue;
                string key, val;
                try
                {
                    key = Uri.UnescapeDataString(pair[..eq]).Trim();
                    val = Uri.UnescapeDataString(pair[(eq + 1)..]).Trim();
                }
                catch (UriFormatException)
                {
                    continue;
                }
                if (!UrlProductIdParamKeys.Contains(key)) continue;
                if (val.Length is >= 1 and <= 40 && val.All(char.IsAsciiDigit)
                    && !string.Equals(val, expectedId, StringComparison.Ordinal))
                {
                    conflict = val;
                    return true;
                }
            }
            return false;
        }

        if (ScanQuery(u.Query, expectedProductId, out conflictingProductId)) return true;
        var frag = u.Fragment ?? "";
        var hashQ = frag.IndexOf('?');
        if (hashQ >= 0 && ScanQuery(frag[(hashQ + 1)..], expectedProductId, out conflictingProductId)) return true;
        return false;
    }

    static bool IsBlockedAuthOrVerifyPath(Uri u)
    {
        var p = (u.AbsolutePath ?? "").ToLowerInvariant();
        return p.Contains("login", StringComparison.Ordinal)
            || p.Contains("passport", StringComparison.Ordinal)
            || p.Contains("verify", StringComparison.Ordinal)
            || p.Contains("captcha", StringComparison.Ordinal)
            || p.Contains("logout", StringComparison.Ordinal)
            || p.Contains("signin", StringComparison.Ordinal)
            || p.Contains("session-expired", StringComparison.Ordinal);
    }

    static bool TryParseFxgUri(string? url, out Uri? uri)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var u)
            && u.Scheme == "https"
            && u.IsDefaultPort
            && string.IsNullOrEmpty(u.UserInfo)
            && string.Equals(u.IdnHost, "fxg.jinritemai.com", StringComparison.OrdinalIgnoreCase))
        {
            uri = u;
            return true;
        }
        uri = null;
        return false;
    }

    bool IsSafeLeftEditPage(Uri? u)
    {
        if (u == null || IsBlockedAuthOrVerifyPath(u)) return false;
        var pathNorm = u.AbsolutePath.TrimEnd('/');
        return CurrentId() != id && !string.Equals(pathNorm, "/ffa/g/create", StringComparison.OrdinalIgnoreCase);
    }

    bool HasRecentPublishClick() =>
        takeoverPublishClickObserved
        && takeoverPublishClickUtc.HasValue
        && (DateTime.UtcNow - takeoverPublishClickUtc.Value).TotalMilliseconds is >= 0 and <= 120000;

    void ResetTakeoverPublishCounters()
    {
        takeoverNavAwayFirstUtc = null;
        takeoverNavAwayTargetPath = null;
        takeoverSpaSuccessStreak = 0;
        takeoverSpaSuccessFirstUtc = null;
        takeoverSpaSuccessUrl = null;
    }

    static async Task InstallTakeoverPublishObserverAsync(CoreWebView2 page)
    {
        await page.ExecuteScriptAsync(InstallTakeoverPublishObserverScript);
    }

    static async Task<TakeoverPublishProbe?> ProbeTakeoverPublishStateAsync(CoreWebView2 page, string expectedProductId)
    {
        var raw = await page.ExecuteScriptAsync($"({TakeoverPublishStateProbeScript})({JsonSerializer.Serialize(expectedProductId)})");
        if (string.IsNullOrWhiteSpace(raw) || raw == "null") return null;
        return JsonSerializer.Deserialize<TakeoverPublishProbe>(raw, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
    }

    void StartTakeoverPublishWatcher()
    {
        if (takeoverWatchedCore != null || core == null || releasing || IsDisposed || closing || takeoverAutoTriggered) return;
        takeoverWatchedCore = core;
        takeoverPublishClickObserved = false;
        takeoverPublishClickUtc = null;
        ResetTakeoverPublishCounters();
        takeoverWatchedCore.SourceChanged += OnTakeoverNavigationSignal;
        takeoverWatchedCore.HistoryChanged += OnTakeoverNavigationSignal;
        takeoverWatchedCore.NavigationCompleted += OnTakeoverNavigationSignal;
        takeoverPublishTimer.Start();
        var currentCore = takeoverWatchedCore;
        try
        {
            BeginInvoke(async () =>
            {
                if (releasing || IsDisposed || closing || currentCore != core) return;
                try { await InstallTakeoverPublishObserverAsync(currentCore); }
                catch (System.Runtime.InteropServices.COMException) { }
                catch (InvalidOperationException) { }
            });
        }
        catch (InvalidOperationException) { }
    }

    void StopTakeoverPublishWatcher()
    {
        takeoverPublishTimer.Stop();
        ResetTakeoverPublishCounters();
        if (takeoverWatchedCore != null)
        {
            try
            {
                takeoverWatchedCore.SourceChanged -= OnTakeoverNavigationSignal;
                takeoverWatchedCore.HistoryChanged -= OnTakeoverNavigationSignal;
                takeoverWatchedCore.NavigationCompleted -= OnTakeoverNavigationSignal;
            }
            catch { }
            takeoverWatchedCore = null;
        }
    }

    void OnTakeoverNavigationSignal(object? sender, object e)
    {
        if (!replaceTakeover || !takeoverActive || !takeoverReadyForUser || !takeoverExposedToUser ||
            takeoverAutoTriggered || closing || releasing || IsDisposed) return;
        try { BeginInvoke(async () => await CheckTakeoverPublishCompletionAsync()); }
        catch (InvalidOperationException) { }
    }

    async Task RunGuardedAutoPublishAsync(int detailTotal, int skuTotal, Action<string, int, int, int, int, string> emitProgress)
    {
        async Task FallbackManualAsync(string reason)
        {
            if (takeoverAutoTriggered || closing || releasing || IsDisposed) return;
            // 切回人工接管前清空自动发布产生的点击态，防止人工监听定时器读到旧点击态后在列表页误判关窗（保留 __ddAutoPublishClickDone 防止重发）
            takeoverAutoPublishFallbackUtc = DateTime.UtcNow;
            takeoverPublishClickObserved = false;
            takeoverPublishClickUtc = null;
            ResetTakeoverPublishCounters();
            if (core != null)
            {
                try { await core.ExecuteScriptAsync("(() => { try { window.__ddTakeoverPublishState = null; } catch {} })()"); }
                catch (System.Runtime.InteropServices.COMException) { }
                catch (InvalidOperationException) { }
            }
            if (takeoverAutoTriggered || closing || releasing || IsDisposed) return;
            EnterVisibleTakeover($"自动发布已暂停：{reason}。请人工核对后点击底部「发布商品」，或点右上角 × 关闭。");
            note.ForeColor = Color.Khaki;
        }

        if (core == null || releasing || IsDisposed || closing) return;
        var sessionBlock = await SessionBlock(fast: false, strict: true);
        if (sessionBlock != null) { await FallbackManualAsync(SessionMessage(sessionBlock)); return; }
        await InstallTakeoverPublishObserverAsync(core);

        var preRaw = await core.ExecuteScriptAsync($"({AutoPublishPrecheckScript})({JsonSerializer.Serialize(id)})");
        var pre = string.IsNullOrWhiteSpace(preRaw) || preRaw == "null"
            ? null
            : JsonSerializer.Deserialize<AutoPublishPrecheckResult>(preRaw, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        if (pre == null || !pre.Ok)
        {
            await FallbackManualAsync(string.IsNullOrWhiteSpace(pre?.Reason) ? "检测到页面提醒或状态异常" : pre.Reason);
            return;
        }

        emitProgress("publish", takeoverDetailReplaced.Count, detailTotal, takeoverSkuReplaced.Count, skuTotal, "正在自动点击「发布商品」并等待抖店确认…");
        var clickRaw = await core.ExecuteScriptAsync($"({AutoPublishClickOnceScript})({JsonSerializer.Serialize(id)})");
        var clickRes = string.IsNullOrWhiteSpace(clickRaw) || clickRaw == "null"
            ? null
            : JsonSerializer.Deserialize<AutoPublishClickResult>(clickRaw, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        if (clickRes == null || !clickRes.Clicked)
        {
            await FallbackManualAsync(string.IsNullOrWhiteSpace(clickRes?.Reason) ? "未能安全触发发布按钮" : clickRes.Reason);
            return;
        }

        takeoverPublishClickObserved = true;
        takeoverPublishClickUtc = DateTime.UtcNow;
        var deadline = DateTime.UtcNow.AddSeconds(12);
        // 同一商品本轮自动发布流程内，最多允许自动确认 1 次白名单价格风险发布提醒弹窗（C# 侧状态锁）
        bool discountRiskConfirmAttempted = false;
        bool discountRiskModalClosedObserved = false;
        string? confirmedPriceAlertKind = null;
        DateTime? discountRiskModalClosingGraceUntilUtc = null;
        const int DiscountRiskModalClosingGraceMs = 1000;
        DateTime? successFirstUtc = null;
        string? successUrl = null;
        DateTime? navAwayFirstUtc = null;
        string? navAwayPath = null;

        while (DateTime.UtcNow < deadline && !takeoverAutoTriggered && !closing && !releasing && !IsDisposed && core != null)
        {
            await Task.Delay(300);
            if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;

            var src = core.Source ?? "";
            bool isFxg = TryParseFxgUri(src, out var u);
            bool authPath = u != null && IsBlockedAuthOrVerifyPath(u);
            var fastBlock = await SessionBlock(fast: true, strict: true);
            if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
            if (!isFxg || authPath || fastBlock != null)
            {
                await FallbackManualAsync(fastBlock != null ? SessionMessage(fastBlock) : "检测到登录或安全验证页面");
                return;
            }
            if (TryGetConflictingUrlProductId(u, id, out _))
            {
                await FallbackManualAsync("当前页面已切换到其他商品，未核实目标商品发布结果，请人工核对");
                return;
            }

            var probeState = await ProbeTakeoverPublishStateAsync(core, id);
            if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
            if (probeState == null) continue;

            if (probeState.TargetProductMismatch)
            {
                await FallbackManualAsync("当前页面已切换到其他商品，未核实目标商品发布结果，请人工核对");
                return;
            }
            if (probeState.HasFormError)
            {
                await FallbackManualAsync("检测到表单校验红字提示，请人工核对修正");
                return;
            }
            if (probeState.HasBlockingModal)
            {
                // 仅在点击「发布商品」后的等待阶段，且本轮尚未尝试自动确认时，按严格白名单检查价格风险提醒弹窗
                if (!discountRiskConfirmAttempted)
                {
                    discountRiskConfirmAttempted = true;
                    var confirmRaw = await core.ExecuteScriptAsync($"({AutoPublishConfirmDiscountRiskModalOnceScript})({JsonSerializer.Serialize(id)}, false)");
                    if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
                    var confirmRes = string.IsNullOrWhiteSpace(confirmRaw) || confirmRaw == "null"
                        ? null
                        : JsonSerializer.Deserialize<AutoPublishDiscountRiskConfirmResult>(confirmRaw, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                    if (confirmRes != null && confirmRes.Confirmed)
                    {
                        // 绝不把点击「不修改，继续发布」当作发布成功：刷新等待窗口与短暂关闭宽限期，继续走完整发布结果核验
                        var confirmedAt = DateTime.UtcNow;
                        takeoverPublishClickUtc = confirmedAt;
                        deadline = confirmedAt.AddSeconds(12);
                        discountRiskModalClosedObserved = false;
                        confirmedPriceAlertKind = confirmRes.MatchedKind;
                        discountRiskModalClosingGraceUntilUtc = confirmedAt.AddMilliseconds(DiscountRiskModalClosingGraceMs);
                        successFirstUtc = null;
                        successUrl = null;
                        navAwayFirstUtc = null;
                        navAwayPath = null;
                        var progressMsg = confirmRes.MatchedKind switch
                        {
                            "both_price_alerts" => "已自动确认价格偏高与低折扣风险发布提醒，正在继续等待抖店发布结果核验…",
                            "high_price_30d" => "已自动确认单一价格偏高发布提醒，正在继续等待抖店发布结果核验…",
                            _ => "已自动确认单一折扣风险发布提醒，正在继续等待抖店发布结果核验…"
                        };
                        emitProgress("publish", takeoverDetailReplaced.Count, detailTotal, takeoverSkuReplaced.Count, skuTotal, progressMsg);
                        continue;
                    }
                    // 非白名单价格风险弹窗、混合提醒、其他价格提示或按钮异常：严禁盲点，立即交还人工处理
                    var rejectReason = string.IsNullOrWhiteSpace(confirmRes?.Reason)
                        ? "抖店弹出提示或确认框，已自动停手，请人工查看后处理"
                        : $"抖店弹出提示或确认框（{confirmRes.Reason}），已自动停手，请人工查看后处理";
                    await FallbackManualAsync(rejectReason);
                    return;
                }

                // 已自动确认过 1 次：仅在原弹窗尚未关闭且处于短暂关闭宽限期内，复核其仍为同一种白名单价格风险弹窗时允许等待；
                // 宽限期内若出现其他/换型/混合弹窗，或宽限期后仍未关闭/重复弹出，一律立即交还人工处理
                if (!discountRiskModalClosedObserved
                    && discountRiskModalClosingGraceUntilUtc.HasValue
                    && DateTime.UtcNow < discountRiskModalClosingGraceUntilUtc.Value)
                {
                    var inspectRaw = await core.ExecuteScriptAsync($"({AutoPublishConfirmDiscountRiskModalOnceScript})({JsonSerializer.Serialize(id)}, true)");
                    if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
                    var inspectRes = string.IsNullOrWhiteSpace(inspectRaw) || inspectRaw == "null"
                        ? null
                        : JsonSerializer.Deserialize<AutoPublishDiscountRiskConfirmResult>(inspectRaw, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                    if (inspectRes != null && inspectRes.Matched
                        && !string.IsNullOrEmpty(confirmedPriceAlertKind)
                        && string.Equals(inspectRes.MatchedKind, confirmedPriceAlertKind, StringComparison.Ordinal))
                    {
                        continue;
                    }
                    await FallbackManualAsync("自动确认价格风险提醒后检测到新的或异常弹窗，已自动停手，请人工查看后处理");
                    return;
                }

                await FallbackManualAsync(discountRiskModalClosedObserved
                    ? "抖店再次弹出提示或确认框，已自动停手，请人工查看后处理"
                    : "自动确认价格风险提醒后弹窗未关闭，已自动停手，请人工查看后处理");
                return;
            }
            if (discountRiskConfirmAttempted && !discountRiskModalClosedObserved)
            {
                // 观测到原价格风险提醒弹窗已关闭，此后若再次出现任何阻塞弹窗一律立即转人工
                discountRiskModalClosedObserved = true;
            }

            // 必须同时核实目标商品归属且命中结果页成功证据，稳定 550ms 后再做二次归属与会话复核，才允许自动完成关窗
            if (probeState.TargetProductVerified
                && !probeState.TargetProductMismatch
                && (probeState.StrongResultPage || probeState.SpaSuccess))
            {
                if (successFirstUtc == null || !string.Equals(successUrl, src, StringComparison.Ordinal))
                {
                    successFirstUtc = DateTime.UtcNow;
                    successUrl = src;
                }
                else if ((DateTime.UtcNow - successFirstUtc.Value).TotalMilliseconds >= 550)
                {
                    var fullBlock = await SessionBlock(fast: false, strict: true);
                    if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
                    var confirmSrc = core.Source ?? "";
                    bool confirmFxg = TryParseFxgUri(confirmSrc, out var confirmUri);
                    if (fullBlock == null
                        && confirmFxg
                        && !IsBlockedAuthOrVerifyPath(confirmUri!)
                        && !TryGetConflictingUrlProductId(confirmUri, id, out _)
                        && string.Equals(confirmSrc, successUrl, StringComparison.Ordinal))
                    {
                        // 二次实测结果页，确保稳定窗口结束时仍为目标商品可核实的提交成功页
                        var confirmProbe = await ProbeTakeoverPublishStateAsync(core, id);
                        if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
                        if (confirmProbe != null
                            && confirmProbe.TargetProductVerified
                            && !confirmProbe.TargetProductMismatch
                            && !confirmProbe.HasFormError
                            && !confirmProbe.HasBlockingModal
                            && (confirmProbe.StrongResultPage || confirmProbe.SpaSuccess))
                        {
                            await CompleteTakeoverSubmittedAuto();
                            return;
                        }
                    }
                    await FallbackManualAsync(fullBlock != null ? SessionMessage(fullBlock) : "发布确认状态不稳定或未能核实目标商品归属，请人工查看");
                    return;
                }
                continue;
            }

            successFirstUtc = null;
            successUrl = null;
            if (IsSafeLeftEditPage(u))
            {
                // 仅离开编辑页（如跳回商品列表）且无目标商品可核实提交成功证据时，严禁判为发布成功或自动关窗；
                // 等待短暂过渡（800ms）后仍无目标成功证据即立即转人工核对
                var pathNorm = u!.AbsolutePath.TrimEnd('/');
                if (navAwayFirstUtc == null || !string.Equals(navAwayPath, pathNorm, StringComparison.OrdinalIgnoreCase))
                {
                    navAwayFirstUtc = DateTime.UtcNow;
                    navAwayPath = pathNorm;
                }
                else if ((DateTime.UtcNow - navAwayFirstUtc.Value).TotalMilliseconds >= 800)
                {
                    await FallbackManualAsync("页面已离开编辑页且未检测到目标商品提交成功证据，请人工核对发布结果");
                    return;
                }
            }
            else
            {
                navAwayFirstUtc = null;
                navAwayPath = null;
            }
        }

        if (!takeoverAutoTriggered && !closing && !releasing && !IsDisposed)
        {
            await FallbackManualAsync("等待抖店提交确认超时（12 秒），请人工查看页面状态");
        }
    }

    async Task CompleteTakeoverSubmittedAuto()
    {
        if (takeoverAutoTriggered || closing || releasing || IsDisposed) return;
        takeoverAutoTriggered = true;
        StopTakeoverPublishWatcher();
        note.ForeColor = Color.MediumSpringGreen;
        note.Text = "已检测到发布完成，正在核验并继续下一条…";
        await Task.Delay(350);
        if (closing || releasing || IsDisposed) return;
        takeoverOutcome = "submitted_by_user";
        result = SerializeTakeoverResult();
        closing = true;
        Close();
    }

    async Task CheckTakeoverPublishCompletionAsync()
    {
        if (!replaceTakeover || !takeoverActive || !takeoverReadyForUser || !takeoverExposedToUser ||
            takeoverAutoChecking || takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
        takeoverAutoChecking = true;
        try
        {
            var src = core.Source ?? "";
            bool isFxg = TryParseFxgUri(src, out var u);
            bool authPath = u != null && IsBlockedAuthOrVerifyPath(u);
            var fastBlock = await SessionBlock(fast: true, strict: true);
            if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;

            if (!isFxg || authPath || fastBlock != null)
            {
                ResetTakeoverPublishCounters();
                note.ForeColor = Color.Khaki;
                note.Text = fastBlock != null
                    ? SessionMessage(fastBlock) + "（完成后再继续发布，不会自动关闭）"
                    : "检测到登录或安全验证页面，请先在当前窗口完成验证，不会自动关闭。";
                return;
            }

            // 每次检测先确保只读发布监听器已安装并刷新本次真实发布点击记录
            await InstallTakeoverPublishObserverAsync(core);
            var probeState = await ProbeTakeoverPublishStateAsync(core, id);
            if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
            if (probeState == null)
            {
                ResetTakeoverPublishCounters();
                return;
            }
            // 检测到切换到其他商品时严禁自动关闭，立即清空计数并提示人工确认
            if (probeState.TargetProductMismatch || TryGetConflictingUrlProductId(u, id, out _))
            {
                ResetTakeoverPublishCounters();
                note.ForeColor = Color.Khaki;
                note.Text = "检测到当前页面已切换到其他商品，不会自动关闭；请确认目标商品发布状态后手动关闭。";
                return;
            }
            if (probeState.Clicked && probeState.ClickedProductId == id && probeState.ClickedAgeMs is >= 0 and <= 120000)
            {
                var clickedUtc = DateTime.UtcNow.AddMilliseconds(-probeState.ClickedAgeMs);
                // 忽略自动发布转人工之前的旧点击态，防止转人工后在列表页误触条件 A 自动关窗
                bool isAfterAutoFallback = !takeoverAutoPublishFallbackUtc.HasValue || clickedUtc > takeoverAutoPublishFallbackUtc.Value;
                if (isAfterAutoFallback && (!takeoverPublishClickObserved || !takeoverPublishClickUtc.HasValue || clickedUtc > takeoverPublishClickUtc.Value))
                {
                    takeoverPublishClickObserved = true;
                    takeoverPublishClickUtc = clickedUtc;
                }
            }

            // 离开编辑页分支：若既未观测到发布点击，又不是完整发布结果页（例如直接点「返回商家后台」到商品列表），严禁自动关闭
            if (IsSafeLeftEditPage(u) && !probeState.StrongResultPage)
            {
                if (!HasRecentPublishClick())
                {
                    ResetTakeoverPublishCounters();
                    note.ForeColor = Color.Khaki;
                    note.Text = "已离开编辑页；如已完成发布或取消操作，直接点右上角 × 关闭窗口即可自动核验。";
                    return;
                }

                // 条件 A：真实点击发布后 120 秒内离开编辑页跳转，800ms 后复核仍在同一非编辑安全页且严格会话校验无异常
                takeoverSpaSuccessStreak = 0;
                takeoverSpaSuccessFirstUtc = null;
                takeoverSpaSuccessUrl = null;
                var navTarget1 = u!.AbsolutePath.TrimEnd('/');
                if (!string.Equals(takeoverNavAwayTargetPath, navTarget1, StringComparison.OrdinalIgnoreCase) || !takeoverNavAwayFirstUtc.HasValue)
                {
                    takeoverNavAwayTargetPath = navTarget1;
                    takeoverNavAwayFirstUtc = DateTime.UtcNow;
                }
                var remainMs = 800 - (int)(DateTime.UtcNow - takeoverNavAwayFirstUtc.Value).TotalMilliseconds;
                if (remainMs > 0) await Task.Delay(remainMs);
                if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;

                var src2 = core.Source ?? "";
                bool isFxg2 = TryParseFxgUri(src2, out var u2);
                var navTarget2 = u2?.AbsolutePath.TrimEnd('/');
                var fullBlock = await SessionBlock(fast: false, strict: true);
                if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
                if (HasRecentPublishClick()
                    && isFxg2
                    && IsSafeLeftEditPage(u2)
                    && string.Equals(navTarget2, navTarget1, StringComparison.OrdinalIgnoreCase)
                    && fullBlock == null)
                {
                    await CompleteTakeoverSubmittedAuto();
                }
                else
                {
                    ResetTakeoverPublishCounters();
                    if (fullBlock != null || !isFxg2 || (u2 != null && IsBlockedAuthOrVerifyPath(u2)))
                    {
                        note.ForeColor = Color.Khaki;
                        note.Text = fullBlock != null
                            ? SessionMessage(fullBlock) + "（完成后再继续发布，不会自动关闭）"
                            : "检测到登录或安全验证页面，请先在当前窗口完成验证，不会自动关闭。";
                    }
                }
                return;
            }

            takeoverNavAwayFirstUtc = null;
            takeoverNavAwayTargetPath = null;
            if (note.ForeColor == Color.Khaki && !string.IsNullOrEmpty(takeoverReadyHint))
            {
                note.ForeColor = Color.White;
                note.Text = takeoverReadyHint;
            }

            // 条件 B：同页 SPA 发布成功结果态或完整结果子页（需满足强结果页组合证据，或真实点击发布+结果提示），连续 2 次（间隔 >= 550ms）停在同一安全 URL 且严格会话校验无异常
            bool matchedSuccessResult = probeState.StrongResultPage || (HasRecentPublishClick() && probeState.SpaSuccess);
            if (matchedSuccessResult)
            {
                if (takeoverSpaSuccessStreak == 0 || !string.Equals(takeoverSpaSuccessUrl, src, StringComparison.Ordinal))
                {
                    takeoverSpaSuccessStreak = 1;
                    takeoverSpaSuccessFirstUtc = DateTime.UtcNow;
                    takeoverSpaSuccessUrl = src;
                }
                else if (takeoverSpaSuccessFirstUtc.HasValue &&
                         (DateTime.UtcNow - takeoverSpaSuccessFirstUtc.Value).TotalMilliseconds >= 550)
                {
                    var fullBlock = await SessionBlock(fast: false, strict: true);
                    if (takeoverAutoTriggered || closing || releasing || IsDisposed || core == null) return;
                    var confirmSrc = core.Source ?? "";
                    if (fullBlock == null
                        && string.Equals(confirmSrc, takeoverSpaSuccessUrl, StringComparison.Ordinal)
                        && TryParseFxgUri(confirmSrc, out var uConfirm)
                        && !IsBlockedAuthOrVerifyPath(uConfirm!))
                    {
                        takeoverSpaSuccessStreak = 2;
                        await CompleteTakeoverSubmittedAuto();
                    }
                    else
                    {
                        takeoverSpaSuccessStreak = 0;
                        takeoverSpaSuccessFirstUtc = null;
                        takeoverSpaSuccessUrl = null;
                    }
                }
            }
            else
            {
                takeoverSpaSuccessStreak = 0;
                takeoverSpaSuccessFirstUtc = null;
                takeoverSpaSuccessUrl = null;
            }
        }
        catch (System.Runtime.InteropServices.COMException)
        {
            ResetTakeoverPublishCounters();
        }
        catch (InvalidOperationException)
        {
            ResetTakeoverPublishCounters();
        }
        catch (JsonException)
        {
            ResetTakeoverPublishCounters();
        }
        finally
        {
            takeoverAutoChecking = false;
        }
    }
    // 后台页和灰度离屏预处理阶段不激活抢焦点；手动查看页或进入模式 A 可见接管后允许正常激活。
    protected override CreateParams CreateParams
    {
        get { var cp = base.CreateParams; if (((!manual || replaceTakeover) && !takeoverActive) || mock) cp.ExStyle |= 0x08000000; return cp; }
    }
    protected override bool ShowWithoutActivation => ((!manual || replaceTakeover) && !takeoverActive) || mock;
    public static void Start(bool managed = false)
    {
        try
        {
            var clock = Stopwatch.StartNew();
            using var input = Console.OpenStandardInput();
            using var lines = new StreamReader(input, Encoding.UTF8, leaveOpen: true);
            using var output = Console.OpenStandardOutput();
            // 隐藏窗的第一行是请求，之后保留管道用来感知主窗退出或主动取消。
            using var request = managed ? JsonDocument.Parse(lines.ReadLine() ?? "") : JsonDocument.Parse(input);
            using var form = new WorkbenchReader(request.RootElement);
            if (managed && form.manual || (form.probe || form.batchId != null) && !managed) throw new ArgumentException("读取器启动模式不匹配");
            if (form.manual) Application.Run(form);
            else
            {
                // 普通装修采用可见性懒加载。屏幕外无激活宿主触发渲染，模拟页仍完全隐藏。
                if (!form.mock || form.lazyFixture)
                {
                    form.ShowInTaskbar = false;
                    form.StartPosition = FormStartPosition.Manual;
                    form.Location = new Point(SystemInformation.VirtualScreen.Left - 4000, SystemInformation.VirtualScreen.Top - 4000);
                    form.Opacity = 0.01;
                    if (form.probe) form.FormBorderStyle = FormBorderStyle.None;
                    form.Show();
                    if (form.probe) form.ApplyProbeSize(Math.Max(1.0, form.DeviceDpi / 96.0));
                }
                else _ = form.Handle;
                if (form.batchId != null)
                    form.BeginInvoke(async () => await form.RunBatch(lines, output, clock));
                else
                {
                    form.BeginInvoke(async () => await form.LoadPage(clock, output));
                    if (managed) form.BeginInvoke(async () =>
                    {
                        try { await Task.Run(() => lines.Read()); }
                        catch (IOException) { }
                        if (!form.IsDisposed && !form.releasing) form.Close();
                    });
                }
                Application.Run();
            }
            if (form.batchId == null && !form.resultWritten)
            {
                form.AddTiming();
                output.Write(Encoding.UTF8.GetBytes((form.result ?? (form.mode == "login" ? "{}" : "{\"error\":\"已关闭手动窗口，未采集\"}")) + "\n"));
                output.Flush();
            }
        }
        catch { Environment.ExitCode = 1; }
    }
    WorkbenchReader(JsonElement job)
    {
        input = job;
        mode = job.GetProperty("action").GetString()!;
        replaceTakeover = mode == "replace-takeover";
        replaceReconcile = mode == "replace-reconcile";
        takeoverAutoPublish = replaceTakeover && job.TryGetProperty("autoPublish", out var ap) && ap.ValueKind == JsonValueKind.True;
        publish = mode is "manual-publish" or "mock-publish";
        manual = publish || replaceTakeover || mode is "manual-maintain" or "login" or "manual" or "mock-manual";
        mock = mode is "mock-publish" or "mock" or "mock-manual";
        probe = mode == "probe-login";
        if (job.TryGetProperty("readerBatchId", out var token))
        {
            if (mode is not ("background" or "mock") || !token.TryGetGuid(out var batch)) throw new ArgumentException();
            batchId = batch;
        }
        lazyFixture = mock && job.TryGetProperty("fixtureLazy", out var lazy) && lazy.ValueKind == JsonValueKind.True;
        shop = job.GetProperty("shopId").GetString()!;
        id = job.TryGetProperty("doudianProductId", out var p) ? p.GetString() ?? "" : "";
        if (shop is not ("intel" or "jonsbo" or "gigabyte") || id.Length>40 || !id.All(char.IsAsciiDigit)) throw new ArgumentException();
        if (replaceTakeover && !IsValidLiveTakeover())
            throw new ArgumentException("真机换图仅允许合法店铺、1..40位数字商品 ID 且须为 manual-takeover（禁止 mock）");
        expectedShop=shop switch {"intel"=>"英特尔官方旗舰店","gigabyte"=>"技嘉旗舰店",_=>"乔思伯官方旗舰店"};
        bool login=mode=="login";
        Icon = WorkbenchIcon;
        Text = "DIY 工作台 · 抖店"+(login?"登录":publish?"商品管理":"查看")+"（"+expectedShop+"） · 隔离测试";
        StartPosition=FormStartPosition.CenterScreen;
        var area=Screen.PrimaryScreen!.WorkingArea;
        Size=new Size(Math.Min(1350,area.Width-60),Math.Min(880,area.Height-60));
        // 仅命令行离线验收窗或 Phase 2 灰度换图预处理阶段先在屏幕外启动，换完图核验通过后再切回主屏可见接管。
        if (manual && mock || replaceTakeover)
        {
            StartPosition=FormStartPosition.Manual;
            Location=new Point(SystemInformation.VirtualScreen.Left-4000,SystemInformation.VirtualScreen.Top-4000);
            ShowInTaskbar=false;
            if (replaceTakeover) Opacity=0.01;
        }
        Font=new Font("Microsoft YaHei UI",9);
        var black=Color.FromArgb(22,22,22);
        var yellow=Color.FromArgb(255,250,0);
        Panel bar(int height,Color color)=>new(){Dock=DockStyle.Top,Height=height,BackColor=color,ForeColor=Color.White,Padding=new Padding(14,8,14,8)};
        var top=bar(48,black);
        top.Paint+=(_,e)=>{
            int x=top.Width-72;
            foreach(var c in new[]{Color.Magenta,yellow,Color.FromArgb(0,255,162)}){
                using var brush=new SolidBrush(c);e.Graphics.FillRectangle(brush,x,0,24,3);x+=24;
            }
        };
        void Style(Button b,string title,int width,bool primary=false){
            b.AutoSize=false;b.Dock=DockStyle.Right;b.Width=width;b.Text=title;b.FlatStyle=FlatStyle.Flat;
            b.FlatAppearance.BorderColor=primary?yellow:Color.FromArgb(76,76,76);
            b.BackColor=primary?yellow:Color.FromArgb(45,45,45);b.ForeColor=primary?black:Color.White;
        }
        var caption=new RoundButton{Pill=true,TabStop=false,Enabled=false,Dock=DockStyle.Left,Width=replaceTakeover?228:publish?216:login?198:152,
            BackColor=ColorTranslator.FromHtml(replaceTakeover?"#3B2A14":login?"#352F29":publish?"#132B21":"#1E293B"),
            ForeColor=ColorTranslator.FromHtml(replaceTakeover?"#FDE68A":login?"#F5DFBE":publish?"#6EE7B7":"#93C5FD"),
            Text=replaceTakeover?"自动换图 · 请核对后手动发布":login?"独立登录 · 不接管扫码验证":publish?"上新 · 可在抖店正常保存发布":"维护 · 抖店只读"};
        caption.FlatAppearance.BorderColor=caption.BackColor;
        const string guide="① 新建并保存发布商品 → ② 点开该商品「编辑」（普通编辑或高级编辑均可）→ ③ 按钮变黄后点采集";
        var collect=publish?"采集并选首图":"采集并返回工作台";
        note.Padding=new Padding(10,0,4,0);
        Style(read,login?"完成登录，返回工作台":collect,215,login);
        read.Enabled=login;
        if(replaceTakeover) top.Controls.AddRange([note,caption]);
        else top.Controls.AddRange([note,caption,read]);
        var warning=bar(56,Color.FromArgb(100,31,32));
        var warningText=new Label{Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleLeft,ForeColor=Color.White};
        warning.Controls.Add(warningText);
        warning.Visible=false;
        string? rejectedId=null;
        var confirm=bar(50,Color.FromArgb(36,36,36));
        // 圆角限定在确认卡，页面不注入样式。
        confirm.Resize+=(_,_)=>{
            if(confirm.Width<22)return;
            using var path=new System.Drawing.Drawing2D.GraphicsPath();
            path.AddArc(0,0,20,20,180,90);path.AddArc(confirm.Width-20,0,20,20,270,90);
            path.AddArc(confirm.Width-20,confirm.Height-20,20,20,0,90);path.AddArc(0,confirm.Height-20,20,20,90,90);
            path.CloseFigure();var old=confirm.Region;confirm.Region=new Region(path);old?.Dispose();
        };
        confirm.Visible=false;
        var yes=new RoundButton();var stay=new RoundButton();Style(yes,"确认无未保存编辑，关闭并返回",238,true);Style(stay,"继续留在当前页",142);
        var question=new Label{Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleLeft,ForeColor=Color.Khaki};
        confirm.Controls.AddRange([question,stay,yes]);
        Controls.AddRange([host,confirm,warning,top]);
        note.Text=login?"独立登录窗口 · 请本人登录并核对店铺全名，完成后关闭返回工作台":publish?guide:"等待详情区加载 · 只读，请勿上传、保存或发布";
        bool scanning=false,checking=false;
        string? pending=null;
        int confirmSeq=0;
        takeoverPublishTimer.Tick+=async(_,_)=>await CheckTakeoverPublishCompletionAsync();
        bool IsCurrentConfirmation(int seq)=>seq==confirmSeq&&confirm.Visible&&!IsDisposed;
        void Ask(string text,string? data){
            confirmSeq++;
            question.Text=text;pending=data;confirm.Visible=true;read.Enabled=false;host.Enabled=false;
        }
        stay.Click+=(_,_)=>{
            // 取消先使正在等待二次采集的确认失效，再恢复页面操作。
            confirmSeq++;pending=null;confirm.Visible=false;read.Enabled=true;host.Enabled=true;
        };
        yes.Click+=async(_,_)=>{
            if(scanning)return;
            int seq=confirmSeq;
            var expected=pending;
            scanning=true;
            try{
                var actual=expected==null?null:await Scan();
                if(!IsCurrentConfirmation(seq))return;
                if(expected!=actual){
                    question.Text="页面已变化，请继续留在当前页重新采集。";return;
                }
                closing=true;result=expected;Close();
            }catch(Exception ex){if(IsCurrentConfirmation(seq))question.Text=ex.Message;}
            finally{scanning=false;}
        };
        if(manual)Shown+=async(_,_)=>await LoadPage();
        read.Click+=async(_,_)=>{
            if(replaceTakeover)return;
            if(login){Close();return;}
            if(scanning||confirm.Visible)return;
            scanning=true;
            try{
                rejectedId=null;warning.Visible=false;
                if (CurrentId() is { } before && core is { } page)
                {
                    // 仅滚动当前详情区，换页或用完预算就停止，不模拟点击或编辑。
                    using var budget=new CancellationTokenSource(TimeSpan.FromSeconds(5));
                    var source=page.Source;
                    bool SamePage()=>!IsDisposed&&!releasing&&page.Source==source&&CurrentId()==before;
                    try
                    {
                        var progress=await Progress(page).WaitAsync(budget.Token);
                        if (SamePage() && progress[0]<progress[1])
                        {
                            note.ForeColor=Color.Khaki;note.Text="正在自动滚动加载详情图…";
                            await FillLazyImages(page,progress,SamePage,async token=>{
                                if(await SessionBlock(fast:true).WaitAsync(token) is { } block) throw new SessionBlocked(block);
                            },budget.Token);
                        }
                    }
                    catch (OperationCanceledException) when (budget.IsCancellationRequested) { }
                    if(!SamePage())throw new Exception("页面商品已切换，请重新采集");
                }
                var value=await Scan();
                if(IsDisposed||releasing||confirm.Visible)return;
                using var doc=JsonDocument.Parse(value);
                var data=doc.RootElement;
                var conflict=AssociationWarning(data);
                if(conflict!=null){
                    rejectedId=data.GetProperty("productId").GetString();
                    note.ForeColor=Color.LightCoral;note.Text=warningText.Text=conflict;warning.Visible=true;
                    return;
                }
                int count=data.GetProperty("detail").GetArrayLength(),loaded=data.GetProperty("loaded").GetInt32();
                Ask(loaded<count?$"只加载了 {loaded}/{count} 张，尚有 {count-loaded} 张占位。返回后禁止保存，建议继续滚动加载。":$"已读取 {count} 张，请确认页面没有待保留的操作。",value);
            }catch(Exception ex){if(!IsDisposed&&!releasing)note.Text=ex.Message;}
            finally{scanning=false;}
        };
        FormClosing+=(_,e)=>{
            if (released || e.CloseReason is CloseReason.WindowsShutDown or CloseReason.TaskManagerClosing) return;
            if (replaceTakeover)
            {
                StopTakeoverPublishWatcher();
                if (result == null)
                {
                    if (takeoverAutoTriggered)
                    {
                        takeoverOutcome = "submitted_by_user";
                        result = SerializeTakeoverResult();
                    }
                    else if (takeoverExposedToUser && e.CloseReason == CloseReason.UserClosing)
                    {
                        takeoverOutcome = "closed_by_user";
                        result = SerializeTakeoverResult();
                    }
                    else if (takeoverExposedToUser)
                    {
                        takeoverOutcome = "unknown_outcome";
                        result = SerializeTakeoverResult();
                    }
                    else
                    {
                        result = JsonSerializer.Serialize(new { status = "failed", exposedToUser = false, stage = "closed", error = "发布页打开前窗口已关闭" });
                    }
                }
                if (releasing) { e.Cancel = true; return; }
                releasing = true;
                closing = true;
                Enabled = false;
                e.Cancel = true;
                BeginInvoke(async () => await CloseReader());
                return;
            }
            if (manual && !login && !closing && !releasing && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                if (!confirm.Visible) Ask("关闭将放弃本次页面操作，确认没有待保留内容？", null);
                return;
            }
            e.Cancel = true;
            if (releasing) return;
            releasing = true;
            watcher.Stop();
            Enabled = false;
            BeginInvoke(async () => await CloseReader());
        };
        FormClosed+=(_,_)=>{
            StopTakeoverPublishWatcher();
            watcher.Dispose();
            takeoverPublishTimer.Dispose();
            if (replaceTakeover) read.Dispose();
            if (!manual) Application.ExitThread();
        };
        // 仅探测当前图组的加载状态，完整身份和图序仍由用户点击后重新读取。
        watcher.Tick+=async(_,_)=>{
            if(checking||scanning||confirm.Visible||core==null||releasing)return;
            checking=true;
            try{
                var block = await SessionBlock();
                if (IsDisposed || releasing || scanning || confirm.Visible) return;
                if (block != null)
                {
                    note.ForeColor = Color.Khaki;
                    note.Text = SessionMessage(block);
                    Style(read,collect,215);read.Enabled=false;return;
                }
                var current=CurrentId();
                if(rejectedId!=null && current!=rejectedId){rejectedId=null;warning.Visible=false;}
                if(current==null){
                    note.Text=publish?guide:"请进入指定商品编辑页";
                    Style(read,collect,215);read.Enabled=false;return;
                }
                var spu=publish?JsonSerializer.Deserialize<string>(await core.ExecuteScriptAsync("document.querySelector('[attr-field-id=\"上市时间\"] input')?.value?.trim() || ''")):"";
                var v=await Progress(core);
                if(IsDisposed||scanning||confirm.Visible)return;
                if(current!=CurrentId()){read.Enabled=false;return;}
                var (loaded,total)=(v[0],v[1]);
                bool ready=total>0&&loaded==total;
                if(rejectedId==null){
                    note.ForeColor=ready?Color.MediumSpringGreen:Color.Khaki;
                    note.Text=(publish?$"ID {current} · SPU {spu} · ":"")+$"加载进度 {loaded}/{total}  ·  已核验 {loaded} 张"+
                        (total>loaded?"  ·  点采集自动补滚":"");
                }
                Style(read,collect+$" ({loaded}/{total})",215,total>0);
                read.Enabled=total>0;
            }catch{if(!IsDisposed&&!releasing)note.Text="等待页面就绪，请核对登录与商品";}
            finally{checking=false;}
        };
    }

    bool IsValidLiveTakeover()
    {
        var submitMode = input.TryGetProperty("submitMode", out var sm) ? sm.GetString() : "";
        return replaceTakeover
            && !mock
            && shop is ("intel" or "jonsbo" or "gigabyte")
            && id.Length is > 0 and <= 40
            && id.All(char.IsAsciiDigit)
            && submitMode == "manual-takeover";
    }

    async Task OpenReader()
    {
        var folder = StoreFolder(shop, mock, existingOnly: probe);
        var env = await CoreWebView2Environment.CreateAsync(null, folder);
        // 系统策略可能覆盖传入目录。目录不匹配时停止，避免在意外的 Profile 上导航。
        var actual = Path.TrimEndingDirectorySeparator(Path.GetFullPath(env.UserDataFolder));
        if (!string.Equals(actual, folder, StringComparison.OrdinalIgnoreCase))
            throw new IOException("WebView2 会话目录与当前店铺不符");
        if (releasing) return;
        environment = env;
        bool allowLiveTakeover = IsValidLiveTakeover();
        view = allowLiveTakeover
            ? await Open(host, env, false, null, mode, allowReplaceTakeover: true, allowedReplaceProductId: id)
            : await Open(host, env, mock, mock ? Fixture : null, mode);
        core = view.CoreWebView2;
    }

    async Task CloseReader()
    {
        var clock = Stopwatch.StartNew();
        try
        {
            if (opening != null) await opening;
            if (view != null && environment != null)
            {
                core = null;
                await Release(environment, view);
            }
        }
        catch { Environment.ExitCode = 1; }
        finally
        {
            exitMs = clock.ElapsedMilliseconds;
            released = true;
            Close();
        }
    }

    // 模拟页使用独立域和存储，所有文字转义，图片由本地拦截器提供。
    string Fixture()
    {
        string TextOf(JsonElement item) => System.Net.WebUtility.HtmlEncode(item.GetString() ?? "");
        var rows = input.GetProperty("skuIds").EnumerateArray().Select((x, i) => $"<tr><td>规格{i + 1}</td><td>{TextOf(x)}</td></tr>");
        var specs = Enumerable.Range(1, rows.Count()).Select(i => $"<div><input type=text value='规格{i}'><picture><img src='/img/{i}'></picture></div>");
        // 离线验收可指定已载入槽位数，模拟 0/34 与部分加载。
        int ready=input.TryGetProperty("ready",out var slots)?slots.GetInt32():34;
        var imgs = Enumerable.Range(1, 34).Select(i => (i<=ready?$"<img width='100' height='125' {(lazyFixture ? "data-deferred" : "src")}='/img/{i}'>":"<img width='100' height='125'>") + (lazyFixture ? "<br>" : ""));
        const string lazy = """
            <script>const reveal=()=>{for(const img of document.querySelectorAll('img[data-deferred]')){
              const r=img.getBoundingClientRect();if(r.bottom>=0&&r.top<innerHeight){img.src=img.dataset.deferred;delete img.dataset.deferred;}
            }};document.addEventListener('scroll',reveal,{passive:true,capture:true});setInterval(reveal,40);reveal();</script>
            <img width='1' height='1' src='/slow-fixture'>
            """;
        return $"<header data-shop-name='{TextOf(input.GetProperty("shop"))}'>模拟</header><div attr-field-id='上市时间'><input value='{TextOf(input.GetProperty("spu"))}'></div>" +
            $"<div id='skuValue-款式'>{string.Concat(specs)}</div><table><thead><tr><th>款式</th><th>SKUID</th></tr></thead><tbody>{string.Concat(rows)}</tbody></table><section data-detail-images>{string.Concat(imgs)}</section>" + (lazyFixture ? lazy : "");
    }

    async Task RunBatch(StreamReader lines, Stream output, Stopwatch firstClock)
    {
        var inbox = Channel.CreateBounded<JsonElement>(1);
        // 后续行由专用读循环接收。采集中收到 EOF 也立即启动本进程的正常关闭。
        _ = Task.Run(async () =>
        {
            try
            {
                while (await lines.ReadLineAsync() is { } line)
                {
                    if (line.Length > 2097152) break;
                    using var request = JsonDocument.Parse(line);
                    if (!inbox.Writer.TryWrite(request.RootElement.Clone())) break;
                }
            }
            catch (IOException) { }
            catch (JsonException) { }
            catch (ObjectDisposedException) { }
            finally
            {
                inbox.Writer.TryComplete();
                try { BeginInvoke(() => { if (!releasing) Close(); }); }
                catch (InvalidOperationException) { }
            }
        });
        try
        {
            for (int sequence = 1; !releasing; sequence++)
            {
                if (input.GetProperty("readerBatchId").GetGuid() != batchId || input.GetProperty("sequence").GetInt32() != sequence ||
                    input.GetProperty("shopId").GetString() != shop || input.GetProperty("action").GetString() != mode)
                    throw new ArgumentException();
                id = input.GetProperty("doudianProductId").GetString() ?? "";
                if (id.Length is <1 or >40 || !id.All(char.IsAsciiDigit)) throw new ArgumentException();
                await LoadPage(sequence == 1 ? firstClock : Stopwatch.StartNew());
                if (releasing || result == null) break;
                AddTiming();
                using var data = JsonDocument.Parse(result);
                var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { sequence, value = data.RootElement }) + "\n");
                await output.WriteAsync(bytes);
                await output.FlushAsync();
                if (data.RootElement.TryGetProperty("error", out _)) break;
                input = await inbox.Reader.ReadAsync();
            }
        }
        catch (Exception) when (releasing) { }
        catch (ChannelClosedException) { }
        catch { Environment.ExitCode = 1; }
        finally { if (!releasing && !IsDisposed) Close(); }
    }

    void AddTiming()
    {
        if (result == null || readClock == null) return;
        var value = JsonNode.Parse(result)!.AsObject();
        var timing = new JsonObject { ["launchMs"] = launchMs, ["navigateMs"] = navigateMs, ["scrollMs"] = scrollMs,
            ["settleMs"] = settleMs, ["totalMs"] = readClock.ElapsedMilliseconds, ["reused"] = reused };
        if (exitMs is long elapsed) timing["exitMs"] = elapsed;
        if (fixturePageLoading is bool loading) timing["fixturePageLoading"] = loading;
        if (usedFastPath) timing["fastPath"] = true;
        value["timing"] = timing;
        result = value.ToJsonString();
    }

    async Task LoadPage(Stopwatch? clock = null, Stream? output = null)
    {
        // 留出 WebView2 关闭刷盘的时间，父进程另有涵盖启动和退出的 20 秒期限。
        using var probeBudget = probe ? new CancellationTokenSource(TimeSpan.FromSeconds(15)) : null;
        var probeToken = probeBudget?.Token ?? CancellationToken.None;
        result = null;
        readClock = !manual && !probe ? clock : null;
        reused = core != null;
        fixturePageLoading = null;
        usedFastPath = false;
        launchMs = navigateMs = scrollMs = settleMs = 0;
        try
        {
            if (releasing) return;
            if (!reused)
            {
                opening = OpenReader();
                await opening.WaitAsync(probeToken);
            }
            if (releasing || core == null) return;
            if (!manual && !reused)
            {
                // 隐藏队列不得弹出网页对话框或系统身份验证窗口。
                core.Settings.AreDefaultScriptDialogsEnabled = false;
                core.BasicAuthenticationRequested += (_, e) => e.Cancel = true;
            }
            if (manual && mode != "login" && !replaceTakeover) watcher.Start();
            var origin = mock ? "https://fixture.invalid" : "https://fxg.jinritemai.com";
            // 续滚只改变入口地址，保留上新窗口的可编辑模式和原有护栏分流。
            var targetId=mode=="mock-publish" && string.IsNullOrEmpty(id)?"9900000000000000901":id;
            var path=mode=="login" || probe || publish && !mock && string.IsNullOrEmpty(id)
                ? "/ffa/g/list" : "/ffa/g/create?product_id="+targetId;
            if (probe)
            {
                await EnsureProbeViewport(probeToken);
                // 不等待所有资源加载；平台重定向时仍只判定当前顶层页面。
                core.Navigate(origin+path);
                await ProbeSession(probeToken);
                return;
            }
            if (replaceReconcile)
            {
                launchMs = reused ? 0 : clock!.ElapsedMilliseconds;
                result = await RunReplaceReconcile(core, origin + path);
                return;
            }
            if (replaceTakeover)
            {
                await RunReplaceTakeover(core, origin + path);
                return;
            }
            if (!manual)
            {
                launchMs = reused ? 0 : clock!.ElapsedMilliseconds;
                result = await CollectBackground(core, origin+path, clock!);
                return;
            }
            await Navigate(core, origin+path);
            if (manual && input.TryGetProperty("locate", out var locate) && locate.ValueKind == JsonValueKind.String)
            {
                // 只按完整路径滚动到唯一图片，不模拟点击。多处相同图由用户核对。
                var target = JsonSerializer.Serialize(locate.GetString());
                for (int i = 0; i < 16 && !IsDisposed && !releasing; i++)
                {
                    var ok = await core.ExecuteScriptAsync("(()=>{const list=Array.from(document.images).filter(x=>x.offsetWidth&&x.src.split(/[?#]/)[0]===" + target + ");if(list.length!==1)return false;list[0].scrollIntoView({block:'center'});return true})()");
                    if (ok == "true") break;
                    await Task.Delay(500);
                }
            }
        }
        catch (Exception ex)
        {
            if (releasing || IsDisposed) return;
            if (probe)
            {
                result = JsonSerializer.Serialize(new { logged = false, hasProfile = true });
                return;
            }
            var block = ex is SessionBlocked stopped ? stopped.Reason : await SessionBlock();
            if (releasing || IsDisposed) return;
            if (replaceTakeover && !takeoverActive)
            {
                result = block != null
                    ? SessionResult(block)
                    : JsonSerializer.Serialize(new { status = "failed", stage = "startup", error = ex.Message });
                Close();
                return;
            }
            if (manual) note.Text = block != null ? SessionMessage(block) : ex.Message;
            else result = block != null ? SessionResult(block) : JsonSerializer.Serialize(new { error = ex is CollectionError or MissingSkuIdentity ? ex.Message : "后台读取失败，请手动核对" });
        }
        finally
        {
            if (!manual && batchId == null && !releasing && !IsDisposed)
            {
                try
                {
                    // 先回传，再有序释放同店 WebView2 会话；父进程在退出前保留目录锁。
                    if (result != null && output != null)
                    {
                        AddTiming();
                        output.Write(Encoding.UTF8.GetBytes(result + "\n"));
                        output.Flush();
                        resultWritten=true;
                    }
                }
                catch (IOException) { }
                finally { if(!releasing&&!IsDisposed)Close(); }
            }
        }
    }

    sealed class CollectionError(string message) : Exception(message);
    // 表单未稳定时仍走原有重读预算。最终缺少 SKU 身份才透传具体原因，不能解释成未开图。
    sealed class MissingSkuIdentity() : Exception("未读到 SKU 身份，请核对抖店规格后重新抓取");

    static async Task<int[]> Progress(CoreWebView2 page, int index = -1)
    {
        var expression = $"((detailScrollIndex)=>(\n{ProgressScript}\n))({index})";
        return JsonSerializer.Deserialize<int[]>(await page.ExecuteScriptAsync(expression)) ?? [0,0,0];
    }

    static async Task<int[]> PendingIndices(CoreWebView2 page)
    {
        var expression = $"((detailScrollIndex)=>(\n{ProgressScript}\n))(-999)";
        return JsonSerializer.Deserialize<int[]>(await page.ExecuteScriptAsync(expression)) ?? [];
    }

    static async Task FillLazyImages(CoreWebView2 page, int[] state, Func<bool> samePage,
        Func<CancellationToken,Task> checkSession, CancellationToken token = default)
    {
        // 首扫保留六格步长快速触发懒加载，回扫只定向滚动未加载槽位，减少重复 DOM/会话检查。
        for (int index=0; samePage() && index<state[1] && state[0]<state[1]; index+=6)
        {
            token.ThrowIfCancellationRequested();
            await checkSession(token);
            if(!samePage())return;
            var position=await Progress(page,index).WaitAsync(token);
            if (position.Length==4 && position[3]==1) await Task.Delay(60,token);
            if(!samePage())return;
            state=await Progress(page).WaitAsync(token);
        }
        if (!samePage() || state[0]>=state[1]) return;
        var pending = await PendingIndices(page).WaitAsync(token);
        foreach (var index in pending)
        {
            if (!samePage()) return;
            token.ThrowIfCancellationRequested();
            await checkSession(token);
            if (!samePage()) return;
            var position = await Progress(page, -index - 2).WaitAsync(token);
            if (position.Length == 4 && position[3] == 1) await Task.Delay(60, token);
            if (!samePage()) return;
            if (position[0] >= position[1]) break;
        }
    }

    // 单条和批量重定位都随本次表单读取规格图开关，避免单条核对永远缺少开关状态。
    string WithSkuImageSwitch(string expression) => mode == "background"
        ? $"(\n{SkuImageSwitchScript}\n)({expression})" : expression;

    async Task<JsonDocument?> ProbeFormDetail(CoreWebView2 page)
    {
        var expression = $"(\n{FormDetailScript}\n)({JsonSerializer.Serialize(id)},{JsonSerializer.Serialize(expectedShop)})";
        var raw = await page.ExecuteScriptAsync(WithSkuImageSwitch(expression));
        if (string.IsNullOrWhiteSpace(raw) || raw == "null") return null;
        return JsonDocument.Parse(raw);
    }

    async Task<string?> CollectBackground(CoreWebView2 page, string target, Stopwatch clock)
    {
        ulong navigation = 0, document = 0;
        long nextFullSessionCheck = 0;
        void Starting(object? s, CoreWebView2NavigationStartingEventArgs e)
        {
            navigation = e.NavigationId;
            document = 0;
            nextFullSessionCheck = 0;
        }
        void Loading(object? s, CoreWebView2ContentLoadingEventArgs e)
        {
            if (e.NavigationId == navigation && !e.IsErrorPage) document = e.NavigationId;
        }
        async Task CheckSession(bool fast)
        {
            if (await SessionBlock(fast, strict: true) is { } reason) throw new SessionBlocked(reason);
        }
        bool Active() => !releasing && !IsDisposed;
        bool Same(ulong observed) => observed != 0 && document == observed && CurrentId() != null;

        page.NavigationStarting += Starting;
        page.ContentLoading += Loading;
        var phaseStart = clock.ElapsedMilliseconds;
        try
        {
            // 等当前导航的文档和详情容器，旧页面或未完成的无关资源都不能决定采集时点。
            page.Navigate(target);
            int[] progress = [0,0,0];
            ulong observed = 0;
            bool formDisabled = mock;
            while (Active() && clock.ElapsedMilliseconds - phaseStart < 18000)
            {
                if (document != 0)
                {
                    // 编辑页可能稍后才显示登录失效提示，导航等待时每秒补做一次完整核查。
                    var now = clock.ElapsedMilliseconds;
                    var fullCheck = now >= nextFullSessionCheck;
                    await CheckSession(fast: !fullCheck);
                    if (fullCheck) nextFullSessionCheck = now + 1000;
                    observed = document;
                    if (Same(observed))
                    {
                        if (!formDisabled)
                        {
                            try
                            {
                                using var formProbe = await ProbeFormDetail(page);
                                if (formProbe != null)
                                {
                                    var root = formProbe.RootElement;
                                    if (root.TryGetProperty("wrongShop", out var ws) && ws.ValueKind == JsonValueKind.True)
                                        throw new SessionBlocked("wrong-shop");
                                    if (root.TryGetProperty("fallback", out _)) formDisabled = true;
                                }
                            }
                            catch (SessionBlocked) { throw; }
                            catch { }
                        }
                        progress = await Progress(page);
                        if (progress[1] > 0 && Same(observed)) break;
                    }
                }
                await Task.Delay(60);
            }
            navigateMs = clock.ElapsedMilliseconds - phaseStart;
            if (!Active()) return null;
            if (progress[1] == 0 || !Same(observed)) throw new CollectionError("未找到指定商品的详情图区，请手动核对");

            // 同页表单直读快路径：仅在商品 ID、店名、真实 SKU、编辑器 DOM 槽位与全量图片可加载均校验通过且连续两次快照一致时提前返回，任何异常立即回退完整滚图。
            if (!formDisabled)
            {
                phaseStart = clock.ElapsedMilliseconds;
                string? previousForm = null;
                while (Active() && Same(observed) && clock.ElapsedMilliseconds - phaseStart < 2500)
                {
                    await CheckSession(fast: true);
                    if (!Same(observed)) break;
                    try
                    {
                        using var formDoc = await ProbeFormDetail(page);
                        if (formDoc == null || !Same(observed)) { formDisabled = true; break; }
                        var root = formDoc.RootElement;
                        if (root.TryGetProperty("wrongShop", out var ws) && ws.ValueKind == JsonValueKind.True)
                            throw new SessionBlocked("wrong-shop");
                        if (root.TryGetProperty("fallback", out _)) { formDisabled = true; break; }
                        if (root.TryGetProperty("ready", out var ready) && ready.ValueKind == JsonValueKind.True &&
                            root.TryGetProperty("preload", out var preload) &&
                            preload.GetProperty("failed").GetInt32() == 0 &&
                            preload.GetProperty("loaded").GetInt32() == preload.GetProperty("total").GetInt32())
                        {
                            var current = root.GetProperty("data").GetRawText();
                            if (previousForm == current)
                            {
                                await CheckSession(fast: false);
                                if (Same(observed))
                                {
                                    settleMs = clock.ElapsedMilliseconds - phaseStart;
                                    usedFastPath = true;
                                    return current;
                                }
                                break;
                            }
                            previousForm = current;
                        }
                        else previousForm = null;
                    }
                    catch (SessionBlocked) { throw; }
                    catch { formDisabled = true; break; }
                    await Task.Delay(80);
                }
            }

            phaseStart = clock.ElapsedMilliseconds;
            if (!mock || lazyFixture)
                await FillLazyImages(page,progress,()=>Active()&&Same(observed),_=>CheckSession(fast:true));
            scrollMs = clock.ElapsedMilliseconds - phaseStart;

            phaseStart = clock.ElapsedMilliseconds;
            try
            {
                string? previous = null;
                // 每次完整快照都核对商品、店铺、图序和规格，连续两次一致才返回完整结果。
                // 完整采集约 80ms 一次，同时保留慢网的等待预算和部分预览。
                while (Active() && Same(observed) && clock.ElapsedMilliseconds - phaseStart < 8000)
                {
                    await CheckSession(fast: true);
                    progress = await Progress(page);
                    if (progress[1] == 0 || progress[0] != progress[1])
                    {
                        previous = null;
                        await Task.Delay(80);
                        continue;
                    }
                    try
                    {
                        var value = await Scan(checkSession: false);
                        if (!Same(observed)) break;
                        using var snapshot = JsonDocument.Parse(value);
                        var data = snapshot.RootElement;
                        if (!data.GetProperty("pending").GetBoolean() &&
                            data.GetProperty("loaded").GetInt32() == data.GetProperty("detail").GetArrayLength())
                        {
                            if (previous == value)
                            {
                                await CheckSession(fast: false);
                                if (lazyFixture) fixturePageLoading = await page.ExecuteScriptAsync("document.readyState !== 'complete'") == "true";
                                if (Same(observed)) return value;
                                break;
                            }
                            previous = value;
                        }
                        else previous = null;
                    }
                    catch (CollectionError) { throw; }
                    catch (SessionBlocked) { throw; }
                    catch (Exception) when (Active()) { previous = null; }
                    await Task.Delay(80);
                }
                if (!Active()) return null;
                await CheckSession(fast: false);
                if (Same(observed))
                {
                    var value = await Scan(checkSession: false);
                    using var snapshot = JsonDocument.Parse(value);
                    await CheckSession(fast: false);
                    if (Same(observed) && snapshot.RootElement.GetProperty("pending").GetBoolean()) return value;
                }
                throw new CollectionError("采集数据未稳定，请手动打开");
            }
            finally { settleMs = clock.ElapsedMilliseconds - phaseStart; }
        }
        finally
        {
            page.NavigationStarting -= Starting;
            page.ContentLoading -= Loading;
        }
    }

    async Task ProbeSession(CancellationToken token)
    {
        string? previous = null;
        while (!releasing && !IsDisposed)
        {
            if (await SessionBlock().WaitAsync(token) is { } reason)
            {
                result = SessionResult(reason, probe: true);
                return;
            }

            // 连续两次读到同一个明确店名才报告；页面变化或来源不符时继续等待。
            if (releasing || IsDisposed) return;
            var current = core!;
            var source = current.Source;
            string? detected = null;
            if (Uri.TryCreate(source, UriKind.Absolute, out var u) && u.Scheme == "https" &&
                u.IsDefaultPort && u.UserInfo == "" && u.IdnHost == "fxg.jinritemai.com" &&
                u.AbsolutePath.TrimEnd('/') == "/ffa/g/list")
            {
                try
                {
                    detected = JsonSerializer.Deserialize<string>(
                        await current.ExecuteScriptAsync(Resource("probe-shop.js")).WaitAsync(token));
                }
                catch (System.Runtime.InteropServices.COMException) { }
                catch (InvalidOperationException) { }
                if (releasing || IsDisposed) return;
                if (source != current.Source) detected = null;
            }
            if (detected != null && detected == previous)
            {
                if (await SessionBlock().WaitAsync(token) is { } afterRead)
                {
                    result = SessionResult(afterRead, probe: true);
                    return;
                }
                if (releasing || IsDisposed) return;
                if (source == current.Source)
                {
                    bool match = detected == expectedShop;
                    result = JsonSerializer.Serialize(new { logged = match, hasProfile = true, shop = detected, wrongShop = !match });
                    return;
                }
                detected = null;
            }
            previous = detected;
            await Task.Delay(350, token);
        }
    }
    // 可见窗允许核验当前商品，错链判定在确认栏出现前完成。
    string? CurrentId()
    {
        if(!Uri.TryCreate(core?.Source,UriKind.Absolute,out var u)||u.Scheme!="https"||!u.IsDefaultPort||u.UserInfo!=""||
           u.IdnHost!=(mock?"fixture.invalid":"fxg.jinritemai.com")||u.AbsolutePath.TrimEnd('/')!="/ffa/g/create")return null;
        var values=System.Web.HttpUtility.ParseQueryString(u.Query).GetValues("product_id");
        return values is [var key] && key.Length is >0 and <=40 && key.All(char.IsAsciiDigit) &&
            (manual || key == id)?key:null;
    }

    string? AssociationWarning(JsonElement value)
    {
        var productId=value.GetProperty("productId").GetString();
        var name=input.TryGetProperty("workbenchName",out var workbench)?workbench.GetString():"";
        name=string.IsNullOrWhiteSpace(name)?"当前商品":name;
        if(input.TryGetProperty("takenProducts",out var taken))
            foreach(var owner in taken.EnumerateArray())
                if(owner.GetProperty("id").GetString()==productId)
                    return $"当前抖店商品（ID {productId}）已归属本店其他链接「{owner.GetProperty("name").GetString()}」，不是当前商品「{name}」，请切换正确商品后重新采集";

        if(input.TryGetProperty("expectedSkuIds",out var expected))
        {
            // 与工作台同口径：完整 SKU 都参与，已跳过的空配置不再占校验名额。
            var wb=expected.EnumerateArray().Select(row=>row.GetString()).Where(key=>!string.IsNullOrEmpty(key)).ToArray();
            var skus=value.GetProperty("skus");
            var live=skus.EnumerateArray().Select(row=>row.GetProperty("skuId").GetString()).Where(key=>!string.IsNullOrEmpty(key)).ToArray();
            int skipped=input.TryGetProperty("skippedBlankCount",out var count)?count.GetInt32():0;
            int expectedTotal=expected.GetArrayLength()-skipped, wbBlank=expectedTotal-wb.Length, liveBlank=skus.GetArrayLength()-live.Length;
            int left=wb.Count(key=>!live.Contains(key)),right=live.Count(key=>!wb.Contains(key));
            if(right>wbBlank || skus.GetArrayLength()>=expectedTotal&&left>liveBlank || left>0&&right>0&&left==wb.Length)
                return $"当前抖店商品（ID {productId}）与工作台「{name}」SKU 不匹配（重合 {wb.Length-left}/{wb.Length}），不是该链接！请切换正确商品后重新采集";
        }
        return id.Length>0&&id!=productId?$"当前抖店商品（ID {productId}）与工作台「{name}」的目标 ID {id} 不符，请切换正确商品后重新采集":null;
    }
    async Task<string?> SessionBlock(bool fast = false, bool strict = false)
    {
        if (mock || core == null || releasing) return null;
        try
        {
            // 只回传判定，不读取 Cookie、凭据、页面 URL 或原文作为诊断结果。
            return JsonSerializer.Deserialize<string>(await core.ExecuteScriptAsync(
                $"((fastSession)=>(\n{SessionScript}\n))({(fast ? "true" : "false")})"));
        }
        catch (System.Runtime.InteropServices.COMException) when (!strict) { return null; }
        catch (InvalidOperationException) when (!strict) { return null; }
    }

    static string SessionMessage(string reason) => reason switch
    {
        "security-verification" => "抖店要求安全验证，请本人在抖店页面完成验证后继续",
        "expired" => "抖店登录已过期，请本人重新登录当前店铺后继续",
        "wrong-shop" => "抖店登录店铺与工作台当前店铺不符，请切换账号",
        _ => "抖店当前未登录，请本人重新登录当前店铺后继续"
    };

    static string SessionResult(string reason, bool probe = false) => probe
        ? JsonSerializer.Serialize(new { logged = false, hasProfile = true, errorCode = "NOT_LOGGED_IN", reason, error = SessionMessage(reason) })
        : JsonSerializer.Serialize(new { errorCode = "NOT_LOGGED_IN", reason, error = SessionMessage(reason) });

    sealed class SessionBlocked(string reason) : Exception(SessionMessage(reason))
    {
        public string Reason { get; } = reason;
    }

    async Task<string> Scan(bool checkSession = true)
    {
        if (checkSession && await SessionBlock() is { } block) throw new SessionBlocked(block);
        var current=CurrentId();
        var u = new Uri(core!.Source);
        if (current==null || u.Scheme != "https" || u.IdnHost != (mock ? "fixture.invalid" : "fxg.jinritemai.com") || u.AbsolutePath.TrimEnd('/') != "/ffa/g/create")
            throw new Exception("请核对登录状态并进入指定商品编辑页");
        var script = Resource("detail.user.js").TrimEnd().TrimEnd(';');
        var data = await core.ExecuteScriptAsync(WithSkuImageSwitch("((detailMapReadOnly,detailMapArea,detailMapPartial)=>(\n" + script + "\n))(true,undefined,true)"));
        if (data.Length > 2097152) throw new Exception("页面数据过大");
        using var doc = JsonDocument.Parse(data);
        var value = doc.RootElement;
        if (value.ValueKind != JsonValueKind.Object) throw new Exception("未能识别商品");
        if (checkSession && await SessionBlock() is { } afterScan) throw new SessionBlocked(afterScan);
        if (value.TryGetProperty("error", out var e)) throw new Exception(e.GetString());
        if (value.GetProperty("productId").GetString() != current || current!=CurrentId()) throw new Exception("页面商品已切换，请返回原商品");
        // 首次上新允许自由选择商品；锁定 ID 的续滚还必须核对页面识别出的完整店名。
        if (publish && !string.IsNullOrEmpty(id) || !manual && !mock)
        {
            if (!value.TryGetProperty("shop", out var store) || store.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(store.GetString()))
                throw new Exception($"当前页面未识别店铺，请核对预期店铺：{expectedShop}");
            if (store.GetString() != expectedShop)
            {
                if (!manual) throw new SessionBlocked("wrong-shop");
                throw new CollectionError($"当前页面店铺与预期不符，请返回：{expectedShop}");
            }
        }
        if (!manual && !mock && (!value.TryGetProperty("skus", out var skus) ||
            skus.ValueKind != JsonValueKind.Array || skus.GetArrayLength() == 0)) throw new MissingSkuIdentity();
        return data;
    }

    string SerializeTakeoverResult() => JsonSerializer.Serialize(new
    {
        status = takeoverOutcome,
        outcome = takeoverOutcome,
        noChange = takeoverOutcome == "already_up_to_date",
        alreadySameDetailCount,
        alreadySameSkuCount,
        exposedToUser = takeoverExposedToUser,
        beforeDetailKeys = takeoverBeforeDetailKeys,
        afterDetailKeys = takeoverAfterDetailKeys,
        detailReplaced = takeoverDetailReplaced,
        skuReplaced = takeoverSkuReplaced,
        expectedSkuIds = takeoverExpectedSkuIds,
        expectedSkus = takeoverExpectedSkus
    });

    string WriteDiagnosticSnapshot(string stage, object payload)
    {
        try
        {
            var safeStage = System.Text.RegularExpressions.Regex.Replace(stage ?? "unknown", @"[^A-Za-z0-9_-]", "_");
            if (safeStage.Length > 48) safeStage = safeStage[..48];
            var diagDir = Path.Combine(AppContext.BaseDirectory, "LabData", "replace-diagnostics");
            Directory.CreateDirectory(diagDir);
            var fileName = $"diag-{DateTime.Now:yyyyMMdd-HHmmss}-{id}-{safeStage}.json";
            var fullPath = Path.Combine(diagDir, fileName);
            var json = JsonSerializer.Serialize(new
            {
                capturedAt = DateTime.UtcNow.ToString("O"),
                shopId = shop,
                expectedShop,
                doudianProductId = id,
                stage = safeStage,
                payload
            }, new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(fullPath, json, Encoding.UTF8);
            return fullPath;
        }
        catch { return ""; }
    }

    static bool PersistCommitIntentAtomically(string intentPath, object intentPayload)
    {
        if (string.IsNullOrWhiteSpace(intentPath)) return false;
        var dir = Path.GetDirectoryName(intentPath);
        if (string.IsNullOrEmpty(dir)) return false;
        Directory.CreateDirectory(dir);
        if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) return false;
        if (File.Exists(intentPath) && (File.GetAttributes(intentPath) & FileAttributes.ReparsePoint) != 0) return false;
        var tmp = intentPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(intentPayload));
            using (var fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(flushToDisk: true);
            }
            File.Move(tmp, intentPath, overwrite: true);
            return true;
        }
        catch
        {
            try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            return false;
        }
    }

    static string PreflightSnapshotDigest(JsonElement root)
    {
        var detailPairs = root.TryGetProperty("detailItems", out var dArr)
            ? dArr.EnumerateArray().Select(x => new[]
            {
                x.TryGetProperty("instanceId", out var ii) ? ii.GetString() ?? "" : "",
                x.TryGetProperty("key", out var kk) ? kk.GetString() ?? "" : ""
            }).ToArray()
            : [];
        var liveDesc = root.TryGetProperty("liveDescKeys", out var ld)
            ? ld.EnumerateArray().Select(x => x.GetString() ?? "").ToArray()
            : [];
        var liveDetailFormSource = root.TryGetProperty("liveDetailFormSource", out var ldfs) ? ldfs.GetString() ?? "" : "";
        var liveDetailFormReadable = root.TryGetProperty("liveDetailFormReadable", out var ldfr) && ldfr.ValueKind == JsonValueKind.True;
        var liveDetailFormIds = root.TryGetProperty("liveDetailFormIds", out var ldfi)
            ? ldfi.EnumerateArray().Select(x => x.GetString() ?? "").ToArray()
            : [];
        var liveDetailFormKeys = root.TryGetProperty("liveDetailFormKeys", out var ldfk)
            ? ldfk.EnumerateArray().Select(x => x.GetString() ?? "").ToArray()
            : [];
        var cleanReadable = root.TryGetProperty("formCleanliness", out var fc) &&
            fc.TryGetProperty("readable", out var cr) && cr.ValueKind == JsonValueKind.True;
        var modFields = root.TryGetProperty("formCleanliness", out var fc2) && fc2.TryGetProperty("modifiedFields", out var mf)
            ? mf.EnumerateArray().Select(x => x.GetString() ?? "").ToArray() : [];
        var errFields = root.TryGetProperty("formCleanliness", out var fc3) && fc3.TryGetProperty("errorFields", out var ef)
            ? ef.GetRawText() : "";
        return JsonSerializer.Serialize(new
        {
            routeId = root.TryGetProperty("routeId", out var r) ? r.GetString() ?? "" : "",
            originProductId = root.TryGetProperty("originProductId", out var o) ? o.GetString() ?? "" : "",
            shop = root.TryGetProperty("shop", out var s) ? s.GetString() ?? "" : "",
            spu = root.TryGetProperty("spu", out var sp) ? sp.GetString() ?? "" : "",
            auditStatus = root.TryGetProperty("auditStatus", out var au) ? au.GetString() ?? "" : "",
            editorSession = root.GetProperty("editorSession").GetString(),
            originDescKeys = root.GetProperty("originDescKeys"),
            hasNormalView = root.GetProperty("hasNormalView").GetBoolean(),
            hasMultiNormalViews = root.TryGetProperty("hasMultiNormalViews", out var hmn) && hmn.ValueKind == JsonValueKind.True,
            hasAdvancedView = root.TryGetProperty("hasAdvancedView", out var hav) && hav.ValueKind == JsonValueKind.True,
            detailDisabled = root.TryGetProperty("detailDisabled", out var dd) && dd.ValueKind == JsonValueKind.True,
            hasDetailFileInput = root.TryGetProperty("hasDetailFileInput", out var hfi) && hfi.ValueKind == JsonValueKind.True,
            detailFileDisabled = root.TryGetProperty("detailFileDisabled", out var dfd) && dfd.ValueKind == JsonValueKind.True,
            detailSourceConflict = root.TryGetProperty("detailSourceConflict", out var dsc) && dsc.ValueKind == JsonValueKind.True,
            liveDescReadable = root.TryGetProperty("liveDescReadable", out var ldr) && ldr.ValueKind == JsonValueKind.True,
            liveDetailFormSource,
            liveDetailFormReadable,
            liveDetailFormIds,
            liveDetailFormKeys,
            detailPairs,
            liveDesc,
            cleanReadable,
            modFields,
            errFields,
            specs = root.TryGetProperty("formSpecGroups", out var fg) ? CanonicalSpecGroupsJson(fg) : "",
            skus = root.TryGetProperty("formSkus", out var fs) ? CanonicalSkusJson(fs) : "",
            domSpecs = root.TryGetProperty("domSpecGroups", out var dg) ? dg.GetRawText() : ""
        });
    }

    static string ImageKeyCs(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return "";
        var raw = url.Trim();
        if (raw.StartsWith("//", StringComparison.Ordinal)) raw = "https:" + raw;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u)) return "";
        if (u.Scheme != "https" || !string.IsNullOrEmpty(u.UserInfo) || !u.IsDefaultPort || u.AbsolutePath == "/") return "";
        var host = u.Host.ToLowerInvariant();
        var normalized = $"https://{host}{u.AbsolutePath}";
        if (!host.Equals("ecombdimg.com", StringComparison.Ordinal) &&
            !host.EndsWith(".ecombdimg.com", StringComparison.Ordinal)) return normalized;
        var path = u.AbsolutePath.StartsWith("/obj/ecom-shop-material/", StringComparison.Ordinal)
            ? "/ecom-shop-material/" + u.AbsolutePath["/obj/ecom-shop-material/".Length..]
            : u.AbsolutePath;
        if (!path.StartsWith("/ecom-shop-material/", StringComparison.Ordinal)) return normalized;
        var tpl = path.IndexOf("~tplv-", StringComparison.Ordinal);
        if (tpl >= 0 && path.IndexOf('/', tpl) < 0) path = path[..tpl];
        var canonHost = System.Text.RegularExpressions.Regex.IsMatch(host, @"^p\d+-aio\.ecombdimg\.com$")
            ? "ecombdimg.com"
            : host;
        return $"https://{canonHost}{path}";
    }

    static string CanonicalSpecGroupsJson(JsonElement groups, bool includeImage = true)
    {
        var norm = groups.EnumerateArray()
            .Where(g => !g.GetProperty("isDefault").GetBoolean() && (g.GetProperty("name").GetString() ?? "") != "默认")
            .Select(g => new
            {
                id = g.GetProperty("id").GetString() ?? "",
                name = g.GetProperty("name").GetString() ?? "",
                values = g.GetProperty("values").EnumerateArray().Select(v => new
                {
                    id = v.GetProperty("id").GetString() ?? "",
                    name = v.GetProperty("name").GetString() ?? "",
                    hasImg = v.GetProperty("hasImg").GetBoolean(),
                    imgKey = includeImage ? v.GetProperty("imgKey").GetString() ?? "" : "",
                    referencedSkuIds = v.GetProperty("referencedSkuIds").EnumerateArray()
                        .Select(x => x.GetString() ?? "").OrderBy(x => x, StringComparer.Ordinal).ToArray()
                }).ToArray()
            }).ToArray();
        return JsonSerializer.Serialize(norm);
    }

    static string CanonicalSkusJson(JsonElement skus)
    {
        var norm = skus.EnumerateArray().Select(s => new
        {
            skuId = s.GetProperty("skuId").GetString() ?? "",
            specDetailIds = s.GetProperty("specDetailIds").EnumerateArray()
                .Select(x => x.GetString() ?? "").ToArray()
        }).ToArray();
        return JsonSerializer.Serialize(norm);
    }

    // 纯只读滚动推进脚本：将底部「商品详情」区域或表单滚动容器滚入视口以触发懒加载，绝不点击任何按钮、不修改表单值。
    const string DetailLazyLoadNudgeScript = """
        (() => {
          const selectors = [
            '[class*="styles_previewInstanceImgSortableList__"]',
            '[attr-field-id="商品详情"]',
            '[attr-field-id="详情描述"]',
            '[data-field="description"]',
            '[data-detail-images]'
          ];
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el && el.isConnected) {
              try { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); } catch {}
              return sel;
            }
          }
          const scrollables = [
            document.scrollingElement || document.documentElement,
            ...document.querySelectorAll('main,[class*="content"],[class*="scroll"],[class*="form"],[class*="layout"]')
          ].filter(el => el && el.isConnected && el.scrollHeight > el.clientHeight + 80);
          let moved = false;
          for (const box of scrollables.slice(0, 6)) {
            const targetTop = Math.max(0, box.scrollHeight - box.clientHeight);
            if (Math.abs((box.scrollTop || 0) - targetTop) > 16) {
              try { box.scrollTop = targetTop; moved = true; } catch {}
            }
          }
          try { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }); } catch {}
          return moved ? 'scroll-container' : 'window-scroll';
        })()
        """;

    async Task<JsonDocument> WaitReplacePreflight(
        CoreWebView2 page,
        string stage,
        int timeoutMs = 22000,
        int lazyLoadGraceMs = ReplacementGuard.DetailLazyLoadGraceMs,
        int? expectedBindings = null)
    {
        var expr = $"(\n{ReplacePreflightScript}\n)({JsonSerializer.Serialize(stage)})";
        // 页面可能在关闭开关后仍残留旧图，预检同步读取明确的关闭状态。
        expr = $"(p => {{ const s = (\n{SkuImageSwitchScript}\n)({{skus:p?.formSkus}}); if(p) {{ p.skuImagesEnabled=s.skuImagesEnabled; p.skuImageSwitchConflict=s.skuImageSwitchConflict; }} return p; }})({expr})";
        var elapsed = Stopwatch.StartNew();
        var excess = new ReplacementGuard.ExcessWindow();
        // 单调时钟贯穿整个预检，恢复或重置规格采样均不延长截止时间。
        int Remaining() => (int)Math.Max(0L, timeoutMs - elapsed.ElapsedMilliseconds);
        long? firstReadyAt = null;
        ReplacementGuard.SpecCounts? lastCounts = null;
        long? lastScrollNudgeAt = null;
        while (Remaining() > 0 && !releasing && !IsDisposed)
        {
            if (await SessionBlock(fast: true) is { } fastBlock) throw new SessionBlocked(fastBlock);
            var raw = await page.ExecuteScriptAsync(expr);
            if (!string.IsNullOrWhiteSpace(raw) && raw != "null")
            {
                using var doc = JsonDocument.Parse(raw);
                var root = doc.RootElement;
                if (root.TryGetProperty("ready", out var r) && r.ValueKind == JsonValueKind.True &&
                    root.TryGetProperty("routeId", out var rid) && rid.GetString() == id)
                {
                    firstReadyAt ??= elapsed.ElapsedMilliseconds;
                    var elapsedReadyMs = (elapsed.ElapsedMilliseconds - firstReadyAt.Value);
                    // 若规格区已先挂载但底部详情区仍在懒加载中，在宽限窗口内做纯只读滚屏推进并继续轮询，防止抢跑返回 0 张。
                    if (ReplacementGuard.ShouldContinueDetailLazyLoadWait(root, stage, elapsedReadyMs, lazyLoadGraceMs))
                    {
                        excess.Reset();
                        if (lastScrollNudgeAt == null || (elapsed.ElapsedMilliseconds - lastScrollNudgeAt.Value) >= 800)
                        {
                            try { await page.ExecuteScriptAsync(DetailLazyLoadNudgeScript); } catch { }
                            lastScrollNudgeAt = elapsed.ElapsedMilliseconds;
                        }
                        await Task.Delay(Math.Min(200, Remaining()));
                        continue;
                    }
                    // 部分规格行也可能连续静止 200ms。只在初检选了规格图时等待，沿用原截止时间。
                    // 最后一秒留给稳定性复核与原有硬校验，真实缺行仍须阻断并报告其他图序问题。
                    if (expectedBindings is int expected)
                    {
                        lastCounts = ReplacementGuard.ReadSpecCounts(root, expected);
                        // 将整个原始快照纳入稳定判断，不删除隐藏行，不把重复项折叠为一项。
                        if (!lastCounts.Excess) excess.Reset();
                        bool rejectEarly = lastCounts.Excess && excess.Stable(raw, elapsed.ElapsedMilliseconds);
                        if (!lastCounts.Complete && !rejectEarly && Remaining() > 1000)
                        {
                            await Task.Delay(Math.Min(200, Remaining()));
                            continue;
                        }
                    }
                    var d1 = PreflightSnapshotDigest(root);
                    await Task.Delay(Math.Min(200, Remaining()));
                    if (Remaining() == 0) break;
                    if (await SessionBlock(fast: false) is { } fullBlock) throw new SessionBlocked(fullBlock);
                    var raw2 = await page.ExecuteScriptAsync(expr);
                    if (!string.IsNullOrWhiteSpace(raw2) && raw2 != "null")
                    {
                        var doc2 = JsonDocument.Parse(raw2);
                        var r2 = doc2.RootElement;
                        if (r2.TryGetProperty("ready", out var ready2) && ready2.ValueKind == JsonValueKind.True &&
                            r2.TryGetProperty("routeId", out var rid2) && rid2.GetString() == id &&
                            Remaining() > 0 && PreflightSnapshotDigest(r2) == d1 &&
                            (lastCounts?.Excess != true || raw2 == raw))
                        {
                            return doc2;
                        }
                        doc2.Dispose();
                    }
                }
            }
            excess.Reset();
            await Task.Delay(Math.Min(100, Remaining()));
        }
        if (await SessionBlock(fast: false) is { } endBlock) throw new SessionBlocked(endBlock);
        if (expectedBindings is int count)
        {
            WriteDiagnosticSnapshot("spec_preflight_timeout", new { expected = count, lastCounts });
            throw new CollectionError("等待编辑页稳定超时，" + (lastCounts?.Describe() ?? $"绑定预期 {count}，未取得有效规格快照"));
        }
        throw new CollectionError("等待抖店编辑页表单稳定就绪超时，请确认已登录并核对商品状态");
    }

    // CoreWebView2.ExecuteScriptAsync 不等待 JS Promise，使用唯一挂载槽轮询异步执行结果。
    async Task<JsonDocument> EvalAsyncScript(CoreWebView2 page, string asyncScript, string argJson, int timeoutMs = 30000)
    {
        var token = "ddOp_" + Guid.NewGuid().ToString("N");
        var launch = $$"""
            (() => {
              window[{{JsonSerializer.Serialize(token)}}] = { done: false, value: null };
              Promise.resolve(({{asyncScript}})({{argJson}}))
                .then(v => { window[{{JsonSerializer.Serialize(token)}}] = { done: true, value: v }; })
                .catch(e => { window[{{JsonSerializer.Serialize(token)}}] = { done: true, value: { ok: false, stage: 'exception', error: String(e?.message || e) } }; });
              return true;
            })()
            """;
        await page.ExecuteScriptAsync(launch);
        var pollExpr = $"(() => {{ const s = window[{JsonSerializer.Serialize(token)}]; if (!s || !s.done) return null; delete window[{JsonSerializer.Serialize(token)}]; return s.value; }})()";
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        try
        {
            while (DateTime.UtcNow < deadline && !releasing && !IsDisposed)
            {
                var raw = await page.ExecuteScriptAsync(pollExpr);
                if (!string.IsNullOrWhiteSpace(raw) && raw != "null")
                {
                    return JsonDocument.Parse(raw);
                }
                await Task.Delay(30);
            }
            return JsonDocument.Parse(JsonSerializer.Serialize(new { ok = false, stage = "host-timeout", error = "脚本执行超时" }));
        }
        finally
        {
            try { await page.ExecuteScriptAsync($"delete window[{JsonSerializer.Serialize(token)}];"); } catch { }
        }
    }

    static string ReadStagedFileBase64(string stagingDir, string fileName, string expectedSha256)
    {
        if (string.IsNullOrWhiteSpace(fileName) || Path.GetFileName(fileName) != fileName)
            throw new CollectionError("暂存图片文件名非法");
        var fullPath = Path.Combine(stagingDir, fileName);
        if (!File.Exists(fullPath)) throw new CollectionError("找不到暂存图片：" + fileName);
        var attrs = File.GetAttributes(fullPath);
        if ((attrs & FileAttributes.ReparsePoint) != 0) throw new CollectionError("暂存图片不能是符号链接");
        var bytes = File.ReadAllBytes(fullPath);
        if (bytes.Length == 0 || bytes.Length >= 5 * 1024 * 1024) throw new CollectionError("暂存图片体积异常");
        var actualSha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        if (!string.Equals(actualSha, expectedSha256, StringComparison.OrdinalIgnoreCase))
            throw new CollectionError("暂存图片 SHA-256 校验不通过，已中止写入");
        return Convert.ToBase64String(bytes);
    }

    async Task<string> RunReplaceReconcile(CoreWebView2 page, string targetUrl)
    {
        // 只读对账：已由 Engine.Open 强制注入 guard.js，仅加载页面并执行 replace-preflight.js('post-submit')。
        page.Navigate(targetUrl);
        using var doc = await WaitReplacePreflight(page, "post-submit", 25000);
        return doc.RootElement.GetRawText();
    }

    async Task RunReplaceTakeover(CoreWebView2 page, string targetUrl)
    {
        void FinishImmediate(object payload)
        {
            result = JsonSerializer.Serialize(payload);
            if (!releasing && !IsDisposed) Close();
        }
        var progressJobId = input.TryGetProperty("jobId", out var jidEl) ? jidEl.GetString() ?? "" : "";
        var progressWbPid = input.TryGetProperty("workbenchProductId", out var wpEl) ? wpEl.GetString() ?? "" : "";
        void EmitProgress(string phase, int detailDone, int detailTotal, int skuDone, int skuTotal, string message)
        {
            if (string.IsNullOrEmpty(progressJobId)) return;
            try
            {
                var line = "@@PROGRESS@@" + JsonSerializer.Serialize(new
                {
                    jobId = progressJobId,
                    shopId = shop,
                    workbenchProductId = progressWbPid,
                    doudianProductId = id,
                    phase,
                    detailDone,
                    detailTotal,
                    skuDone,
                    skuTotal,
                    message
                });
                Console.Error.WriteLine(line);
                Console.Error.Flush();
            }
            catch { }
        }
        try
        {
            var stagingDir = input.GetProperty("stagingDir").GetString() ?? "";
            var commitIntentPath = input.TryGetProperty("commitIntentPath", out var cip) ? cip.GetString() ?? "" : "";
            var workbenchProductId = input.TryGetProperty("workbenchProductId", out var wbPid) ? wbPid.GetString() ?? "" : "";
            var inputRecordVersion = input.TryGetProperty("recordVersion", out var rvEl) ? rvEl.GetString() ?? "" : "";
            var inputFrozenDigest = input.TryGetProperty("frozenDigest", out var fdEl) ? fdEl.GetString() ?? "" : "";
            if (string.IsNullOrWhiteSpace(stagingDir) || !Directory.Exists(stagingDir))
            {
                FinishImmediate(new { status = "failed", exposedToUser = false, stage = "staging", error = "暂存图片目录不存在" });
                return;
            }
            if (string.IsNullOrWhiteSpace(commitIntentPath))
            {
                FinishImmediate(new { status = "failed", exposedToUser = false, stage = "staging", error = "缺少防重复记录保存路径" });
                return;
            }
            var detailOps = input.TryGetProperty("detailOps", out var dArr) ? dArr.EnumerateArray().ToList() : [];
            var skuOps = input.TryGetProperty("skuOps", out var sArr) ? sArr.EnumerateArray().ToList() : [];
            if (detailOps.Count == 0 && skuOps.Count == 0)
            {
                FinishImmediate(new { status = "blocked", stage = "preflight", blockers = new[] { "换图指令为空（未包含详情图或 SKU 图）" } });
                return;
            }
            var expectedDetailKeys = input.TryGetProperty("expectedDetailKeys", out var eArr)
                ? eArr.EnumerateArray().Select(x => ImageKeyCs(x.GetString())).ToList() : [];
            var inputExpectedSkuIds = input.TryGetProperty("expectedSkuIds", out var sIdsArr)
                ? sIdsArr.EnumerateArray().Select(x => x.GetString() ?? "").Where(x => x.Length > 0).Distinct().ToList() : [];
            var expectedSpu = input.TryGetProperty("expectedSpu", out var eSpu) ? eSpu.GetString() ?? "" : "";
            var linkedOriginalSpu = input.TryGetProperty("linkedOriginalSpu", out var lSpu) ? lSpu.GetString() ?? "" : "";

            // 0 写入前统一校验全部暂存详情图与 SKU 图文件可读、非链接且 SHA-256 吻合
            var stagedDetailBase64 = new List<string>();
            var stagedSkuBase64 = new List<string>();
            try
            {
                foreach (var op in detailOps)
                    stagedDetailBase64.Add(ReadStagedFileBase64(stagingDir, op.GetProperty("fileName").GetString() ?? "", op.GetProperty("sha256").GetString() ?? ""));
                foreach (var op in skuOps)
                    stagedSkuBase64.Add(ReadStagedFileBase64(stagingDir, op.GetProperty("fileName").GetString() ?? "", op.GetProperty("sha256").GetString() ?? ""));
            }
            catch (Exception ex)
            {
                var diagFile = WriteDiagnosticSnapshot("staging_validate", new { error = ex.Message });
                FinishImmediate(new { status = "failed", stage = "staging", error = ex.Message, diagnosticsFile = diagFile });
                return;
            }

            EmitProgress("opening", 0, detailOps.Count, 0, skuOps.Count, "正在打开抖店编辑页并核对现状…");
            page.Navigate(targetUrl);
            // 局部换图仍以全链绑定数为准，不能用本次选中套数代替。
            int? expectedBindings = skuOps.Count > 0 && input.TryGetProperty("bindingOwners", out var owners)
                && owners.ValueKind == JsonValueKind.Array
                ? owners.EnumerateArray().Count(owner => owner.ValueKind != JsonValueKind.Null) : null;
            using var initDoc = await WaitReplacePreflight(page, "initial", 28000, expectedBindings: expectedBindings);
            EmitProgress("preflight", 0, detailOps.Count, 0, skuOps.Count, "正在检查商品信息、详情图顺序与规格状态…");
            var probe = initDoc.RootElement;

            // C# 侧纵深二次硬预检（与前端 100% 同口径，任一不通过 0 写入直接退出并留档）
            var blockers = new List<string>();
            int otherBlockersCount = 0;
            bool detailKeyMismatchOnly = false;
            void AddHardBlocker(string msg) { blockers.Add(msg); otherBlockersCount++; }
            void AddDriftBlocker(string msg) { blockers.Add(msg); detailKeyMismatchOnly = true; }

            var specCounts = expectedBindings is int expected ? ReplacementGuard.ReadSpecCounts(probe, expected) : null;
            if (specCounts is { Complete: false })
                AddHardBlocker("规格区未完整就绪，" + specCounts.Describe());
            var liveShop = probe.TryGetProperty("shop", out var sh) ? sh.GetString() ?? "" : "";
            var liveRouteId = probe.TryGetProperty("routeId", out var rid) ? rid.GetString() ?? "" : "";
            var liveOriginId = probe.TryGetProperty("originProductId", out var oid) ? oid.GetString() ?? "" : "";
            // 核心身份核对严格以链接商品 ID（liveRouteId / liveOriginId）与店铺为准；
            // 页面「上市时间」（liveSpu）可能为空或旧值，仅留作终审防误改基线，不作为预检硬阻断。
            var liveSpu = probe.TryGetProperty("spu", out var spuEl) ? spuEl.GetString() ?? "" : "";
            var initAudit = probe.TryGetProperty("auditStatus", out var auEl) ? auEl.GetString() ?? "unknown" : "unknown";
            if (liveShop != expectedShop) AddHardBlocker($"店铺不符：预期「{expectedShop}」，页面为「{liveShop}」");
            if (liveRouteId != id || liveOriginId != id) AddHardBlocker("页面商品 ID 与目标链不符");
            if (initAudit != "normal") AddHardBlocker($"当前商品审核状态为 {initAudit}，禁止叠加自动换图");

            // 初始整表干净度与 origin vs form 值级比对（formCleanliness.readable 不可读按 fail-closed 阻断）
            if (!probe.GetProperty("liveDescEqualsOrigin").GetBoolean())
                AddHardBlocker("页面详情描述存在未保存草稿改动或不可读，禁止叠加自动换图");
            var beforeCanonicalSpecs = CanonicalSpecGroupsJson(probe.GetProperty("formSpecGroups"));
            var beforeCanonicalSkus = CanonicalSkusJson(probe.GetProperty("formSkus"));
            if (CanonicalSpecGroupsJson(probe.GetProperty("originSpecGroups")) != beforeCanonicalSpecs ||
                CanonicalSkusJson(probe.GetProperty("originSkus")) != beforeCanonicalSkus)
            {
                AddHardBlocker("页面原始规格/规格图/SKU 映射与当前表单不一致（存在未保存改动），已阻断");
            }
            if (!probe.TryGetProperty("formCleanliness", out var initClean) ||
                !initClean.TryGetProperty("readable", out var initReadable) || initReadable.ValueKind != JsonValueKind.True)
            {
                var errTxt = probe.TryGetProperty("formCleanliness", out var fcErr) && fcErr.TryGetProperty("error", out var em) ? em.GetString() : "未知";
                AddHardBlocker($"编辑页表单尚未就绪（{errTxt}），已跳过保护，请稍后重试");
            }
            else
            {
                if (initClean.GetProperty("modifiedFields").GetArrayLength() > 0)
                    AddHardBlocker("编辑页打开时已有未保存修改字段，禁止叠加自动换图");
                if (initClean.GetProperty("errorFields").GetArrayLength() > 0)
                    AddHardBlocker("编辑页打开时已有表单校验错误，已阻断");
            }

            var initHasNormalView = probe.GetProperty("hasNormalView").GetBoolean();
            var liveDetails = probe.GetProperty("detailItems").EnumerateArray().ToList();
            // 严格信任三源对齐后的 item.key，不再用 item.url 掩盖 sourceConflict
            takeoverBeforeDetailKeys = liveDetails.Select(x =>
                x.TryGetProperty("key", out var kk) ? kk.GetString() ?? "" : "").ToList();

            // 即使只替换规格图，仍需确认用作序位依据的整链详情图没有漂移。
            if (detailOps.Count > 0 || skuOps.Count > 0)
            {
                if (probe.GetProperty("hasAdvancedView").GetBoolean()) AddHardBlocker("页面处于高级装修画布，首期仅支持普通视图");
                if (probe.GetProperty("hasMultiNormalViews").GetBoolean()) AddHardBlocker("页面存在多个详情图列表视图，已阻断");
                if (!probe.GetProperty("hasNormalView").GetBoolean()) AddHardBlocker("未检测到普通详情图列表");
                if (detailOps.Count > 0 && probe.GetProperty("detailDisabled").GetBoolean()) AddHardBlocker("详情图编辑区处于禁用状态");
                if (detailOps.Count > 0 && (!probe.GetProperty("hasDetailFileInput").GetBoolean() || probe.GetProperty("detailFileDisabled").GetBoolean()))
                    AddHardBlocker("详情图专属上传控件缺失或已禁用");
                if (probe.TryGetProperty("detailSourceConflict", out var dsc) && dsc.ValueKind == JsonValueKind.True)
                    AddHardBlocker("页面数据尚未稳定，已跳过保护，请稍后重试");
                if (probe.GetProperty("hasComplexTag").GetBoolean()) AddHardBlocker("该商品详情页包含文字或装修模块（非纯图片），已跳过");
                int maxUp = probe.TryGetProperty("maxUploadCount", out var mu) && mu.ValueKind == JsonValueKind.Number
                    ? mu.GetInt32() : 50 - liveDetails.Count;
                if (detailOps.Count > 0 && (liveDetails.Count >= 50 || maxUp < 1)) AddHardBlocker($"抖店详情图已满 {liveDetails.Count}/50 张，请先删除 1 张多余图片后再试");
                if (expectedDetailKeys.Count == 0 || liveDetails.Count != expectedDetailKeys.Count)
                {
                    AddHardBlocker($"详情图总数已变更（原 {expectedDetailKeys.Count} 张，现 {liveDetails.Count} 张），请去「详情图定位」重新定位");
                }
                else
                {
                    var seenInst = new HashSet<string>(StringComparer.Ordinal);
                    bool reportedInstErr = false, reportedEmptyKeyErr = false, reportedMismatchErr = false;
                    for (int i = 0; i < liveDetails.Count; i++)
                    {
                        var inst = liveDetails[i].TryGetProperty("instanceId", out var instEl) ? instEl.GetString() ?? "" : "";
                        if (string.IsNullOrEmpty(inst) || !seenInst.Add(inst))
                        {
                            if (!reportedInstErr)
                            {
                                AddHardBlocker($"详情图第 {i + 1} 张缺少唯一 $instance-id$，已阻断");
                                reportedInstErr = true;
                            }
                            continue;
                        }
                        var liveUrl = liveDetails[i].TryGetProperty("url", out var urlEl) ? urlEl.GetString() ?? "" : "";
                        var itemConflict = liveDetails[i].TryGetProperty("sourceConflict", out var scEl) && scEl.ValueKind == JsonValueKind.True;
                        if (itemConflict || string.IsNullOrEmpty(liveUrl) || string.IsNullOrEmpty(takeoverBeforeDetailKeys[i]))
                        {
                            if (!reportedEmptyKeyErr)
                            {
                                AddHardBlocker($"详情图第 {i + 1} 张数据异常或地址缺失，已拦截");
                                reportedEmptyKeyErr = true;
                            }
                            continue;
                        }
                        if (string.IsNullOrEmpty(expectedDetailKeys[i]))
                        {
                            if (!reportedEmptyKeyErr)
                            {
                                AddHardBlocker($"本地定位第 {i + 1} 张图片记录无效，请去「详情图定位」重新定位");
                                reportedEmptyKeyErr = true;
                            }
                            continue;
                        }
                        if (takeoverBeforeDetailKeys[i] != expectedDetailKeys[i])
                        {
                            if (!reportedMismatchErr)
                            {
                                AddDriftBlocker($"详情图第 {i + 1} 张与本地定位不一致（图序已变动），请先重新定位");
                                reportedMismatchErr = true;
                            }
                        }
                    }
                }
                var seenTargetIdx = new HashSet<int>();
                foreach (var op in detailOps)
                {
                    int targetIndex = op.GetProperty("targetIndex").GetInt32();
                    if (targetIndex < 0 || targetIndex >= liveDetails.Count)
                        AddHardBlocker($"换图指令槽位 {targetIndex + 1} 越界（共 {liveDetails.Count} 张）");
                    else if (!seenTargetIdx.Add(targetIndex))
                        AddHardBlocker($"换图指令包含重复详情图槽位 {targetIndex + 1}");
                    else
                    {
                        var expOld = op.TryGetProperty("expectedOldDetailKey", out var ek) ? ImageKeyCs(ek.GetString()) : "";
                        if (!string.IsNullOrEmpty(expOld) && takeoverBeforeDetailKeys[targetIndex] != expOld)
                        {
                            bool sameAsBaseline = targetIndex < expectedDetailKeys.Count
                                && !string.IsNullOrEmpty(takeoverBeforeDetailKeys[targetIndex])
                                && expOld == expectedDetailKeys[targetIndex];
                            if (sameAsBaseline) AddDriftBlocker($"第 {targetIndex + 1} 张详情图与本地定位不一致");
                            else AddHardBlocker($"第 {targetIndex + 1} 张详情图与本地定位不一致");
                        }
                    }
                }
            }

            // 规格组与 SKU 预检（无论是否换 SKU 图，均独立校验全量目标 SKU 归属并记录全量初始图键）
            var formSpecs = probe.GetProperty("formSpecGroups").EnumerateArray()
                .Where(g => !g.GetProperty("isDefault").GetBoolean() && g.GetProperty("name").GetString() != "默认").ToList();
            var formSkus = probe.GetProperty("formSkus").EnumerateArray().ToList();
            takeoverExpectedSkuIds = formSkus.Select(s => s.GetProperty("skuId").GetString() ?? "").Where(s => s.Length > 0).ToList();
            takeoverExpectedSkus = formSkus.Select(s => s.Clone()).ToList();
            var liveSkuSet = new HashSet<string>(takeoverExpectedSkuIds, StringComparer.Ordinal);
            foreach (var expSku in inputExpectedSkuIds)
            {
                if (!liveSkuSet.Contains(expSku))
                    AddHardBlocker($"目标链缺少工作台预期 SKU {expSku}，可能已翻新或主备错绑");
            }

            var beforeSpecImgByValId = new Dictionary<string, string>(StringComparer.Ordinal);
            var valById = new Dictionary<string, (string groupName, JsonElement val)>(StringComparer.Ordinal);
            foreach (var g in formSpecs)
            {
                var gName = g.GetProperty("name").GetString() ?? "";
                foreach (var v in g.GetProperty("values").EnumerateArray())
                {
                    var vId = v.GetProperty("id").GetString() ?? "";
                    if (string.IsNullOrEmpty(vId) || valById.ContainsKey(vId))
                    {
                        AddHardBlocker($"规格组「{gName}」存在空或重复规格值 ID：{vId}，已阻断");
                        continue;
                    }
                    valById[vId] = (gName, v);
                    beforeSpecImgByValId[vId] = v.GetProperty("imgKey").GetString() ?? "";
                }
            }

            var skuExecPlans = new List<(JsonElement op, string base64, string specValueId, string specValueName, string domGroupId, string oldImgKey)>();
            if (skuOps.Count > 0)
            {
                var imgGroups = formSpecs.Where(g => g.GetProperty("values").EnumerateArray().Any(v => v.GetProperty("hasImg").GetBoolean())).ToList();
                // 预检未读到图片不能断定开关关闭。保留原有唯一带图规格组要求，绝不降级为仅替换配置图。
                if (imgGroups.Count == 0) AddHardBlocker("未读到带图规格组，请核对抖店 SKU 图开关及图片，本次换图已阻止");
                else if (imgGroups.Count != 1) AddHardBlocker($"检测到 {imgGroups.Count} 个带图规格组（须严格为 1）");
                var domGroups = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
                foreach (var dg in probe.GetProperty("domSpecGroups").EnumerateArray())
                {
                    var domIdKey = dg.GetProperty("domId").GetString() ?? "";
                    if (string.IsNullOrEmpty(domIdKey) || domGroups.ContainsKey(domIdKey))
                        AddHardBlocker($"DOM 规格容器存在空或重复 ID：{domIdKey}");
                    else domGroups[domIdKey] = dg;
                }
                // 有明确的相反信号时停在规格图预检，避免将开关冲突误当成控件缺失。
                if ((probe.TryGetProperty("skuImageSwitchConflict", out var conflict) && conflict.ValueKind == JsonValueKind.True) ||
                    (probe.TryGetProperty("skuImagesEnabled", out var enabled) && enabled.ValueKind == JsonValueKind.False))
                    AddHardBlocker("抖店未开启规格图，已保留原换图范围");
                if (formSpecs.Count != 1) AddHardBlocker("无法确定唯一实际商品规格组，请核对");
                else if (imgGroups.Count == 1)
                {
                    var group = imgGroups[0];
                    var domId = "skuValue-" + group.GetProperty("name").GetString();
                    if (!domGroups.TryGetValue(domId, out var domG)) AddHardBlocker($"未找到可见规格容器 {domId}");
                    else
                    {
                        var error = SpecImageOrder.Validate(input, group, domG, formSkus, skuOps, expectedDetailKeys.Count);
                        if (error.Length > 0) AddHardBlocker(error);
                        else for (int si = 0; si < skuOps.Count; si++)
                        {
                            var op = skuOps[si];
                            int index = op.GetProperty("specIndex").GetInt32();
                            var val = group.GetProperty("values")[index];
                            var row = domG.GetProperty("rows")[index];
                            var vName = val.GetProperty("name").GetString() ?? "";
                            var vId = val.GetProperty("id").GetString() ?? "";
                            var vImgKey = val.GetProperty("imgKey").GetString() ?? "";
                            if (!row.GetProperty("hasFileInput").GetBoolean() || row.GetProperty("fileDisabled").GetBoolean())
                            { AddHardBlocker($"规格「{vName}」上传控件不可用"); continue; }
                            var owner = row.GetProperty("imageOwner");
                            if (!owner.GetProperty("found").GetBoolean() || owner.GetProperty("disabled").GetBoolean())
                            { AddHardBlocker($"规格「{vName}」已被活动锁定，暂无法替换规格图"); continue; }
                            skuExecPlans.Add((op, stagedSkuBase64[si], vId, vName, domId, vImgKey));
                        }
                    }
                }
            }

            if (blockers.Count > 0)
            {
                var diagFile = WriteDiagnosticSnapshot("preflight_blocked", new { blockers, otherBlockersCount, detailKeyMismatchOnly, initAudit, specCounts, detailCount = liveDetails.Count });
                bool canEmitDriftCandidate = detailOps.Count > 0
                    && detailKeyMismatchOnly
                    && otherBlockersCount == 0
                    && liveDetails.Count > 0
                    && liveDetails.Count == expectedDetailKeys.Count
                    && Enumerable.Range(0, liveDetails.Count).All(i =>
                    {
                        var item = liveDetails[i];
                        var u = item.TryGetProperty("url", out var uEl) ? uEl.GetString() ?? "" : "";
                        var conflict = item.TryGetProperty("sourceConflict", out var cEl) && cEl.ValueKind == JsonValueKind.True;
                        return !conflict && !string.IsNullOrEmpty(u) && !string.IsNullOrEmpty(takeoverBeforeDetailKeys[i]);
                    });
                if (canEmitDriftCandidate)
                {
                    var driftCandidate = new
                    {
                        liveDetailItems = liveDetails.Select((x, i) => new
                        {
                            position = i + 1,
                            url = x.GetProperty("url").GetString() ?? "",
                            key = takeoverBeforeDetailKeys[i],
                            sourceConflict = false
                        }).ToList()
                    };
                    FinishImmediate(new { status = "blocked", stage = "preflight", blockers, driftCandidate, diagnosticsFile = diagFile });
                }
                else
                {
                    FinishImmediate(new { status = "blocked", stage = "preflight", blockers, diagnosticsFile = diagFile });
                }
                return;
            }

            // 完整预检通过才允许跳过；始终用初检槽位和同一份待上传数据判等。
            if (skuExecPlans.Count != skuOps.Count) throw new CollectionError("SKU 计划不完整");
            alreadySameSkuCount = skuExecPlans.RemoveAll(x => ReplacementGuard.Same(x.oldImgKey, x.base64));
            // 1. 串行逐张替换详情配置图（单张滑动窗口 + 每张完成后按已验收最新全序列重锚）
            var currentDetailSeq = liveDetails.Select(x => (
                instanceId: x.GetProperty("instanceId").GetString() ?? "",
                key: x.TryGetProperty("key", out var kk) ? kk.GetString() ?? "" : ""
            )).ToList();

            for (int di = 0; di < detailOps.Count; di++)
            {
                var op = detailOps[di];
                if (await SessionBlock(fast: true) is { } sb) { FinishImmediate(JsonSerializer.Deserialize<JsonElement>(SessionResult(sb))); return; }
                EmitProgress("detail", di, detailOps.Count, 0, skuExecPlans.Count, $"正在替换配置图 {di + 1}/{detailOps.Count}…");
                int targetIndex = op.GetProperty("targetIndex").GetInt32();
                if (targetIndex < 0 || targetIndex >= currentDetailSeq.Count)
                {
                    var diagFile = WriteDiagnosticSnapshot("detail_oob", new { targetIndex, currentCount = currentDetailSeq.Count });
                    FinishImmediate(new { status = "failed", stage = "detail_upload", error = $"目标槽位 {targetIndex + 1} 越界", diagnosticsFile = diagFile });
                    return;
                }
                var oldInstanceId = currentDetailSeq[targetIndex].instanceId;
                var expectedOldKey = currentDetailSeq[targetIndex].key;
                if (expectedOldKey != takeoverBeforeDetailKeys[targetIndex])
                    throw new CollectionError("待换槽位偏移，已停止上传");
                if (ReplacementGuard.Same(expectedOldKey, stagedDetailBase64[di]))
                {
                    alreadySameDetailCount++;
                    continue;
                }
                var fileName = op.GetProperty("fileName").GetString() ?? "";
                var arg = JsonSerializer.Serialize(new
                {
                    targetIndex,
                    oldInstanceId,
                    expectedOldDetailKey = expectedOldKey,
                    base64 = stagedDetailBase64[di],
                    fileName,
                    mime = fileName.EndsWith(".png", StringComparison.OrdinalIgnoreCase) ? "image/png" : "image/jpeg",
                    deadlineMs = 22000,
                    stableGapMs = 95
                });
                using var stepDoc = await EvalAsyncScript(page, ReplaceDetailScript, arg, 30000);
                var step = stepDoc.RootElement;
                if (!step.TryGetProperty("ok", out var okProp) || okProp.ValueKind != JsonValueKind.True)
                {
                    var err = step.TryGetProperty("error", out var ep) ? ep.GetString() : "详情图替换失败";
                    var st = step.TryGetProperty("stage", out var sp) ? sp.GetString() : "detail_upload";
                    var diagFile = WriteDiagnosticSnapshot(st ?? "detail_failed", new { targetIndex, oldInstanceId, expectedOldKey, step });
                    FinishImmediate(new
                    {
                        status = "failed",
                        stage = st,
                        error = err + (string.IsNullOrEmpty(diagFile) ? "" : $"（已留档：{Path.GetFileName(diagFile)}）"),
                        diagnosticsFile = diagFile,
                        trace = step.TryGetProperty("trace", out var tr) ? tr.Clone() : (JsonElement?)null
                    });
                    return;
                }
                if (step.GetProperty("position").GetInt32() != targetIndex + 1 ||
                    step.GetProperty("oldInstanceId").GetString() != oldInstanceId)
                    throw new CollectionError("详情上传回执槽位不符");
                takeoverDetailReplaced.Add(step.Clone());
                // 按本步已验收全序列重锚 currentDetailSeq，缺失或非法时按 fail-closed 立即止损
                if (step.TryGetProperty("finalItems", out var fItems) && fItems.GetArrayLength() == currentDetailSeq.Count)
                {
                    var nextSeq = fItems.EnumerateArray().Select(x => (
                        instanceId: x.GetProperty("instanceId").GetString() ?? "",
                        key: x.GetProperty("key").GetString() ?? ""
                    )).ToList();
                    if (nextSeq.Any(x => string.IsNullOrEmpty(x.instanceId) || string.IsNullOrEmpty(x.key)))
                    {
                        var diagFile = WriteDiagnosticSnapshot("detail_reanchor_invalid", new { di, targetIndex, step });
                        FinishImmediate(new { status = "failed", exposedToUser = false, stage = "detail_reanchor", error = "换图后详情图序列异常，已中止", diagnosticsFile = diagFile });
                        return;
                    }
                    currentDetailSeq = nextSeq;
                }
                else
                {
                    var diagFile = WriteDiagnosticSnapshot("detail_reanchor_missing", new { di, targetIndex, step });
                    FinishImmediate(new { status = "failed", exposedToUser = false, stage = "detail_reanchor", error = "换图后缺少完整详情图序列，已中止", diagnosticsFile = diagFile });
                    return;
                }
                EmitProgress("detail", di + 1, detailOps.Count, 0, skuExecPlans.Count, $"已完成配置图 {di + 1}/{detailOps.Count}");
            }

            // 2. 分批小并发（最多 4 张并行）覆盖替换 SKU 图，保持独立行校验与非本批零偏移硬验
            for (int offset = 0; offset < skuExecPlans.Count; offset += SkuBatchSize)
            {
                if (await SessionBlock(fast: true) is { } sb) { FinishImmediate(JsonSerializer.Deserialize<JsonElement>(SessionResult(sb))); return; }
                var chunk = skuExecPlans.Skip(offset).Take(SkuBatchSize).ToList();
                var batchEnd = offset + chunk.Count;
                EmitProgress("sku", detailOps.Count, detailOps.Count, offset, skuExecPlans.Count,
                    chunk.Count > 1
                        ? $"正在并行替换 SKU 图 {offset + 1}–{batchEnd}/{skuExecPlans.Count}…"
                        : $"正在替换 SKU 图 {batchEnd}/{skuExecPlans.Count}…");
                var opsPayload = chunk.Select(item =>
                {
                    var fileName = item.op.GetProperty("fileName").GetString() ?? "";
                    return new
                    {
                        configId = item.op.GetProperty("configId").GetString() ?? "",
                        specIndex = item.op.GetProperty("specIndex").GetInt32(),
                        specCount = item.op.GetProperty("specCount").GetInt32(),
                        specValueId = item.specValueId,
                        domGroupId = item.domGroupId,
                        specValueName = item.specValueName,
                        expectedOldImgKey = item.oldImgKey,
                        base64 = item.base64,
                        fileName,
                        mime = fileName.EndsWith(".png", StringComparison.OrdinalIgnoreCase) ? "image/png" : "image/jpeg"
                    };
                }).ToList();
                var batchArg = JsonSerializer.Serialize(new
                {
                    ops = opsPayload,
                    deadlineMs = 26000,
                    stableGapMs = 70
                });
                using var stepDoc = await EvalAsyncScript(page, ReplaceSkuBatchScript, batchArg, 34000);
                var step = stepDoc.RootElement;
                if (!step.TryGetProperty("ok", out var okProp) || okProp.ValueKind != JsonValueKind.True ||
                    !step.TryGetProperty("results", out var resArr) || resArr.GetArrayLength() != chunk.Count)
                {
                    var err = step.TryGetProperty("error", out var ep) ? ep.GetString() : "SKU 图替换失败";
                    var st = step.TryGetProperty("stage", out var sp) ? sp.GetString() : "sku_upload";
                    var diagFile = WriteDiagnosticSnapshot(st ?? "sku_failed", new
                    {
                        offset,
                        batchCount = chunk.Count,
                        configIds = chunk.Select(x => x.op.GetProperty("configId").GetString() ?? "").ToList(),
                        step
                    });
                    FinishImmediate(new
                    {
                        status = "failed",
                        stage = st,
                        error = err + (string.IsNullOrEmpty(diagFile) ? "" : $"（已留档：{Path.GetFileName(diagFile)}）"),
                        diagnosticsFile = diagFile,
                        trace = step.TryGetProperty("trace", out var tr) ? tr.Clone() : (JsonElement?)null
                    });
                    return;
                }
                foreach (var rItem in resArr.EnumerateArray())
                {
                    if (!chunk.Any(x => x.specValueId == rItem.GetProperty("specValueId").GetString() &&
                        x.op.GetProperty("configId").GetString() == rItem.GetProperty("configId").GetString() &&
                        x.op.GetProperty("specIndex").GetInt32() == rItem.GetProperty("specIndex").GetInt32() &&
                        x.oldImgKey == rItem.GetProperty("oldImgKey").GetString()))
                        throw new CollectionError("SKU 上传回执与锁定规格不符");
                    takeoverSkuReplaced.Add(rItem.Clone());
                }
                EmitProgress("sku", detailOps.Count, detailOps.Count, batchEnd, skuExecPlans.Count, $"已完成 SKU 图 {batchEnd}/{skuExecPlans.Count}");
            }

            // 3. 弹出可见发布页前的完整终审：核对身份、SPU、审核态、详情全槽位、SKU 全映射、目标新图与非目标旧图、严格字段白名单
            EmitProgress("verify", detailOps.Count, detailOps.Count, skuExecPlans.Count, skuExecPlans.Count, "正在做发布前最后核验…");
            using var editDoc = await WaitReplacePreflight(page, "editing", 14000);
            var editRoot = editDoc.RootElement;
            void FailVerify(string msg)
            {
                msg += $"（换前 {takeoverBeforeDetailKeys.Count}，初始表单 {probe.GetProperty("liveDetailFormKeys").GetArrayLength()}，终审表单 {editRoot.GetProperty("liveDetailFormKeys").GetArrayLength()}）";
                var diagFile = WriteDiagnosticSnapshot("final_verify_failed", new { msg, editRoot });
                FinishImmediate(new
                {
                    status = "failed",
                    stage = "verify",
                    error = msg + (string.IsNullOrEmpty(diagFile) ? "" : $"（已留档：{Path.GetFileName(diagFile)}）"),
                    diagnosticsFile = diagFile
                });
            }

            var editShop = editRoot.TryGetProperty("shop", out var es) ? es.GetString() ?? "" : "";
            var editRouteId = editRoot.TryGetProperty("routeId", out var er) ? er.GetString() ?? "" : "";
            var editOriginId = editRoot.TryGetProperty("originProductId", out var eo) ? eo.GetString() ?? "" : "";
            var editSpu = editRoot.TryGetProperty("spu", out var esp) ? esp.GetString() ?? "" : "";
            var editAudit = editRoot.TryGetProperty("auditStatus", out var ea) ? ea.GetString() ?? "unknown" : "unknown";
            if (editShop != expectedShop || editRouteId != id || editOriginId != id)
            { FailVerify("换图终审失败：页面店铺或商品 ID 发生变化，已停止弹出发布"); return; }
            if (editAudit != "normal")
            { FailVerify($"换图终审失败：商品审核状态变为 {editAudit}，已停止弹出发布"); return; }
            // 换图终审不要求上市时间等于工作台 SPU（原值本就可能为空或旧值），仅严查换图期间未被误改动。
            if (!ReplacementGuard.SpuUnchanged(liveSpu, editSpu))
            { FailVerify($"换图终审失败：页面上市时间异常变为 {(string.IsNullOrEmpty(editSpu) ? "空" : editSpu)}（换图前为 {(string.IsNullOrEmpty(liveSpu) ? "空" : liveSpu)}），已停止弹出发布"); return; }
            // 缺失、重复回执不能当成零操作或全同。
            if (!ReplacementGuard.Complete(detailOps.Count, alreadySameDetailCount, takeoverDetailReplaced.Count) ||
                !ReplacementGuard.Complete(skuOps.Count, alreadySameSkuCount, takeoverSkuReplaced.Count) ||
                takeoverSkuReplaced.Select(x => x.GetProperty("specValueId").GetString()).Distinct().Count() != takeoverSkuReplaced.Count ||
                editRoot.GetProperty("detailSourceConflict").GetBoolean())
            { FailVerify("终审回执不完整或详情来源冲突"); return; }
            var allowDetail = takeoverDetailReplaced.Count > 0;
            var allowSku = takeoverSkuReplaced.Count > 0;
            var editHasNormalView = editRoot.TryGetProperty("hasNormalView", out var ehnv) && ehnv.ValueKind == JsonValueKind.True;
            var editDetailFormSource = editRoot.TryGetProperty("liveDetailFormSource", out var edfs) ? edfs.GetString() ?? "" : "";
            if (!initHasNormalView && editHasNormalView)
            {
                var baseline = ReplacementGuard.LateBaseline(probe, editRoot, detailOps.Count, alreadySameDetailCount, takeoverDetailReplaced.Count);
                if (baseline.Length == 0 || takeoverBeforeDetailKeys.Count != 0)
                { FailVerify("普通详情迟挂载且缺少可信换前序列"); return; }
                takeoverBeforeDetailKeys = baseline.ToList();
            }
            if (allowDetail || editHasNormalView)
            {
                if (editRoot.TryGetProperty("detailSourceConflict", out var edsc) && edsc.ValueKind == JsonValueKind.True)
                { FailVerify("换图校验失败：详情图数据不一致，已中止发布"); return; }
                if (!editRoot.TryGetProperty("liveDetailFormReadable", out var eldr) || eldr.ValueKind != JsonValueKind.True)
                { FailVerify("换图校验失败：详情表单不可读，已中止发布"); return; }
                var editDetailItems = editRoot.GetProperty("detailItems").EnumerateArray().ToList();
                takeoverAfterDetailKeys = editDetailItems
                    .Select(x => x.TryGetProperty("key", out var kk) ? kk.GetString() ?? "" : "").ToList();
                var editAfterDetailIds = editDetailItems
                    .Select(x => x.TryGetProperty("instanceId", out var ii) ? ii.GetString() ?? "" : "").ToList();
                var editLiveFormKeys = editRoot.GetProperty("liveDetailFormKeys").EnumerateArray()
                    .Select(x => x.GetString() ?? "").ToList();
                var editLiveFormIds = editRoot.TryGetProperty("liveDetailFormIds", out var idArr) && idArr.ValueKind == JsonValueKind.Array
                    ? idArr.EnumerateArray().Select(x => x.GetString() ?? "").ToList()
                    : new List<string>();
                var requireInstanceMapIds = !mock || editDetailFormSource == "instance_map";
                if (takeoverAfterDetailKeys.Count != takeoverBeforeDetailKeys.Count ||
                    editLiveFormKeys.Count != takeoverAfterDetailKeys.Count ||
                    (initHasNormalView && !editAfterDetailIds.SequenceEqual(currentDetailSeq.Select(x => x.instanceId))) ||
                    editAfterDetailIds.Distinct().Count() != editAfterDetailIds.Count ||
                    takeoverAfterDetailKeys.Any(string.IsNullOrEmpty) ||
                    !takeoverAfterDetailKeys.SequenceEqual(editLiveFormKeys) ||
                    (requireInstanceMapIds && (editLiveFormIds.Count != takeoverAfterDetailKeys.Count ||
                        editAfterDetailIds.Any(string.IsNullOrEmpty) ||
                        !editAfterDetailIds.SequenceEqual(editLiveFormIds))))
                { FailVerify($"换图后详情图列表与实时详情表单数量、ID 或序列不一致（列表 {takeoverAfterDetailKeys.Count} / 表单 {editLiveFormKeys.Count}），已停止弹出发布"); return; }
                var replacedSlotNewKey = takeoverDetailReplaced.ToDictionary(
                    r => r.GetProperty("position").GetInt32() - 1,
                    r => r.GetProperty("newKey").GetString() ?? "");
                for (int i = 0; i < takeoverBeforeDetailKeys.Count; i++)
                {
                    if (replacedSlotNewKey.TryGetValue(i, out var expectedNew))
                    {
                        if (!ReplacementGuard.Matches(takeoverBeforeDetailKeys[i], takeoverAfterDetailKeys[i], expectedNew))
                        { FailVerify($"换图后第 {i + 1} 张未更新或与预期不符，已中止发布"); return; }
                    }
                    else if (!ReplacementGuard.Matches(takeoverBeforeDetailKeys[i], takeoverAfterDetailKeys[i], null))
                    { FailVerify($"换图后非目标第 {i + 1} 张详情图发生偏移，已中止发布"); return; }
                }
            }
            else
            {
                // 仅换 SKU 图且非普通详情视图（如高级装修）时：核对初始普通列表确实为空，详情零改动由下方 modifiedFields 白名单强制保障
                if (initHasNormalView || takeoverBeforeDetailKeys.Count != 0)
                { FailVerify("换图终审失败：原普通详情图视图在换 SKU 后异常消失，已停止发布"); return; }
                takeoverAfterDetailKeys = new List<string>();
            }

            // 核对全部 SKU→规格关系未变，且目标规格值为新图、非目标规格值保持旧图（含仅换一种图场景）
            if (CanonicalSkusJson(editRoot.GetProperty("formSkus")) != beforeCanonicalSkus ||
                CanonicalSpecGroupsJson(editRoot.GetProperty("formSpecGroups"), false) !=
                CanonicalSpecGroupsJson(probe.GetProperty("formSpecGroups"), false))
            { FailVerify("换图终审失败：SKU 与规格值映射关系发生异常变化，已停止发布"); return; }
            // 批写后重读最终页面，尾部占位如变成真实行或行序变化，发布前仍须停止。
            if (skuOps.Count > 0)
            {
                var groups = editRoot.GetProperty("formSpecGroups").EnumerateArray()
                    .Where(g => !g.GetProperty("isDefault").GetBoolean() && g.GetProperty("name").GetString() != "默认").ToArray();
                var containers = editRoot.GetProperty("domSpecGroups").EnumerateArray()
                    .Where(g => g.GetProperty("domId").GetString() == "skuValue-" + formSpecs[0].GetProperty("name").GetString()).ToArray();
                if (groups.Length != 1 || containers.Length != 1 ||
                    SpecImageOrder.Validate(input, groups[0], containers[0], editRoot.GetProperty("formSkus").EnumerateArray().ToArray(),
                        skuOps, expectedDetailKeys.Count).Length > 0)
                { FailVerify("换图终审失败：规格行、图片或全链归属不一致，已停止发布"); return; }
            }
            var afterSpecImgByValId = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var g in editRoot.GetProperty("formSpecGroups").EnumerateArray()
                .Where(g => !g.GetProperty("isDefault").GetBoolean() && g.GetProperty("name").GetString() != "默认"))
            {
                foreach (var v in g.GetProperty("values").EnumerateArray())
                {
                    var vId = v.GetProperty("id").GetString() ?? "";
                    if (string.IsNullOrEmpty(vId) || afterSpecImgByValId.ContainsKey(vId))
                    { FailVerify("换图终审失败：规格值 ID 出现空值或重复，已停止发布"); return; }
                    afterSpecImgByValId[vId] = v.GetProperty("imgKey").GetString() ?? "";
                }
            }
            if (afterSpecImgByValId.Count != beforeSpecImgByValId.Count)
            { FailVerify("换图终审失败：规格值总数发生变化，已停止发布"); return; }
            var replacedSkuNewKey = takeoverSkuReplaced.ToDictionary(
                r => r.GetProperty("specValueId").GetString() ?? "",
                r => r.GetProperty("newImgKey").GetString() ?? "",
                StringComparer.Ordinal);
            foreach (var (vId, oldKey) in beforeSpecImgByValId)
            {
                if (!afterSpecImgByValId.TryGetValue(vId, out var nowKey))
                { FailVerify($"换图终审失败：规格值 {vId} 丢失，已停止发布"); return; }
                if (replacedSkuNewKey.TryGetValue(vId, out var expNew))
                {
                    if (!ReplacementGuard.Matches(oldKey, nowKey, expNew))
                    { FailVerify($"换图终审失败：目标规格值 {vId} 规格图未变为预期新图，已停止发布"); return; }
                }
                else if (!ReplacementGuard.Matches(oldKey, nowKey, null))
                { FailVerify($"换图终审失败：非目标规格值 {vId} 规格图发生意外变化，已停止发布"); return; }
            }

            if (!editRoot.TryGetProperty("formCleanliness", out var clean) ||
                !clean.TryGetProperty("readable", out var editReadable) || editReadable.ValueKind != JsonValueKind.True)
            { FailVerify("换图后无法校验表单错误状态，已中止发布"); return; }
            if (clean.GetProperty("errorFields").GetArrayLength() > 0)
            { FailVerify("换图后表单存在校验错误，已中止发布，请检查商品页"); return; }
            var allowedDetailFields = new HashSet<string>(StringComparer.Ordinal)
                { "description", "decorate", "decorate_instance_map", "decorate_processed_comp_map", "instance_map", "instance_map_snapshot", "processed_comp_map" };
            var allowedSkuFields = new HashSet<string>(StringComparer.Ordinal)
                { "spec_detail", "sku_detail", "img_url" };
            var unexpectedMod = clean.GetProperty("modifiedFields").EnumerateArray()
                .Select(x => x.GetString() ?? "")
                .Where(f => !string.IsNullOrEmpty(f) &&
                    !(allowDetail && allowedDetailFields.Contains(f)) &&
                    !(allowSku && (allowedSkuFields.Contains(f) || f.StartsWith("spec_detail/", StringComparison.Ordinal))))
                .ToList();
            if (unexpectedMod.Count > 0)
            { FailVerify("检测到非目标字段发生意外改动（" + string.Join("、", unexpectedMod) + "），已停止发布"); return; }

            // 4. 在暴露可见发布窗口之前先原子落盘 commitIntent 完整前后凭据（崩溃/关窗/断线均可从硬盘恢复只读对账）
            // 全同也必须通过完整终审；在写防重记录、展示窗口或自动发布之前结束。
            if (!allowDetail && !allowSku)
            {
                takeoverOutcome = "already_up_to_date";
                FinishImmediate(JsonSerializer.Deserialize<JsonElement>(SerializeTakeoverResult()));
                return;
            }
            var intentRecord = new
            {
                schema = "doudian.replace-intent.v1",
                shopId = shop,
                shop = expectedShop,
                workbenchProductId,
                doudianProductId = id,
                expectedSpu,
                linkedOriginalSpu,
                recordVersion = inputRecordVersion,
                frozenDigest = inputFrozenDigest,
                alreadySameDetailCount,
                alreadySameSkuCount,
                wantDetail = detailOps.Count > 0,
                wantSku = skuOps.Count > 0,
                beforeDetailKeys = takeoverBeforeDetailKeys,
                afterDetailKeys = takeoverAfterDetailKeys,
                detailReplaced = takeoverDetailReplaced,
                skuReplaced = takeoverSkuReplaced,
                expectedSkuIds = takeoverExpectedSkuIds,
                expectedSkus = takeoverExpectedSkus,
                exposedAt = DateTime.UtcNow.ToString("O")
            };
            try
            {
                if (!PersistCommitIntentAtomically(commitIntentPath, intentRecord))
                { FailVerify("打开编辑页前保存本地防重记录失败，已中止"); return; }
            }
            catch (Exception ex)
            {
                FailVerify("打开编辑页前保存本地防重记录失败：" + ex.Message);
                return;
            }

            // 5. 全部终审与凭证落盘通过 → 标记已暴露发布入口（此后任何退出均按只读对账处理），按是否开启受控自动发布分流
            takeoverExposedToUser = true;
            takeoverReadyForUser = true;
            if (takeoverAutoPublish)
            {
                await RunGuardedAutoPublishAsync(detailOps.Count, skuExecPlans.Count, EmitProgress);
            }
            else
            {
                EmitProgress("ready", takeoverDetailReplaced.Count, detailOps.Count, takeoverSkuReplaced.Count, skuExecPlans.Count, "换图核验通过，正在打开抖店编辑页…");
                EnterVisibleTakeover($"已替换 {takeoverDetailReplaced.Count} 张配置图、{takeoverSkuReplaced.Count} 张 SKU 图。确认无误后点击底部「发布商品」，发布完成自动继续下一条；如需中止，点击右上角 × 关闭即可。");
            }
        }
        catch (SessionBlocked sb)
        {
            result = SessionResult(sb.Reason);
            if (!releasing && !IsDisposed) Close();
        }
        catch (Exception ex)
        {
            var diagFile = WriteDiagnosticSnapshot("runtime_exception", new { error = ex.Message, type = ex.GetType().Name, exposed = takeoverExposedToUser });
            FinishImmediate(new
            {
                status = "failed",
                exposedToUser = takeoverExposedToUser,
                stage = "runtime",
                error = ex.Message + (string.IsNullOrEmpty(diagFile) ? "" : $"（已留档：{Path.GetFileName(diagFile)}）"),
                diagnosticsFile = diagFile
            });
        }
    }
}
