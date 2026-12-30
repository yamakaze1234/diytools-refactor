using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace DoudianLab;

static class Engine
{
    public static readonly string Root = Path.Combine(AppContext.BaseDirectory, "LabData");
    // 同一进程的窗体共用原始多尺寸图标，大小由 Windows 选择。
    static readonly Lazy<Icon> WindowIcon = new(() =>
    {
        using var stream = typeof(Engine).Assembly.GetManifestResourceStream("DoudianLab.workbench.ico")
            ?? throw new InvalidOperationException("缺少工作台图标资源");
        return new Icon(stream);
    });
    public static Icon WorkbenchIcon => WindowIcon.Value;

    public static string StoreFolder(string shop, bool fixture, bool existingOnly = false)
    {
        // 店铺键只用于常量目录；拒绝现有的目录链接，避免两个店铺共享同一个配置目录。
        if (shop is not ("intel" or "gigabyte" or "jonsbo")) throw new ArgumentException("店铺无效");
        var path = Path.Combine(Root, (fixture ? "fixture-" : "shop-") + shop);
        if (existingOnly)
        {
            // 登录探测只能打开现有会话，启动前再检查 Rust 已核验的三层固定目录。
            foreach (var folder in new[] { AppContext.BaseDirectory, Root, path })
            {
                var attributes = File.GetAttributes(Path.TrimEndingDirectorySeparator(folder));
                if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                    throw new IOException("店铺会话目录无效");
            }
            return path;
        }
        if ((Directory.CreateDirectory(path).Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("店铺会话目录不能是目录链接");
        return path;
    }

    public static async Task Release(CoreWebView2Environment env, WebView2 view)
    {
        var pid = view.CoreWebView2.BrowserProcessId;
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void OnExit(object? sender, CoreWebView2BrowserProcessExitedEventArgs e)
        {
            if (e.BrowserProcessId == pid) exited.TrySetResult();
        }
        env.BrowserProcessExited += OnExit;
        try
        {
            // 关闭控制器后给运行时留出刷盘时间。其他窗口共用浏览器时由运行时继续管理。
            view.Dispose();
            await Task.WhenAny(exited.Task, Task.Delay(TimeSpan.FromSeconds(5)));
        }
        finally { env.BrowserProcessExited -= OnExit; }
    }
    public static string Resource(string name)
    {
        using var reader = new StreamReader(typeof(Engine).Assembly.GetManifestResourceStream("DoudianLab." + name)!);
        return reader.ReadToEnd();
    }

    // 下标从零开始，编号从一开始，第二版跳过一张固定图。
    public static Dictionary<int, int> Plan(int size, int start, int a, int b)
    {
        if (start < 0 || a < 1 || b < 0 || start + a + (b > 0 ? 1 + b : 0) > size)
            throw new Exception("图片不足或首图无效，请核对数量");
        return Enumerable.Range(1, a + b).ToDictionary(n => start + n - 1 + (n > a ? 1 : 0), n => n);
    }

    public static async Task<WebView2> Open(Control host, CoreWebView2Environment env, bool mock, Func<string>? fixture = null, string mode = "manual", bool allowReplaceTakeover = false, string? allowedReplaceProductId = null)
    {
        var view = new WebView2 { Dock = DockStyle.Fill };
        host.Controls.Add(view);
        try
        {
            await view.EnsureCoreWebView2Async(env);
            var c = view.CoreWebView2;
            c.Settings.AreHostObjectsAllowed = false;
            c.Settings.IsWebMessageEnabled = false;
            c.Settings.AreDevToolsEnabled = false;
            c.Settings.AreDefaultContextMenusEnabled = false;
            c.Settings.IsPasswordAutosaveEnabled = false;
            c.Settings.IsGeneralAutofillEnabled = false;
            c.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
            c.DownloadStarting += (_, e) => e.Cancel = true;
            c.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (!mock && Allowed(e.Uri)) c.Navigate(e.Uri);
            };
            bool validTakeoverTarget = allowReplaceTakeover
                && !mock
                && mode == "replace-takeover"
                && !string.IsNullOrEmpty(allowedReplaceProductId)
                && allowedReplaceProductId.Length <= 40
                && allowedReplaceProductId.All(char.IsAsciiDigit);
            c.NavigationStarting += (_, e) =>
            {
                if (mock)
                {
                    e.Cancel = !e.Uri.StartsWith("https://fixture.invalid/");
                    return;
                }
                if (!Allowed(e.Uri)) { e.Cancel = true; return; }
                // 模式 A 可见接管窗免注入 guard.js，额外硬拦截任何跳往其他商品编辑页的导航防串链。
                if (validTakeoverTarget && Uri.TryCreate(e.Uri, UriKind.Absolute, out var navUri)
                    && navUri.IdnHost.Equals("fxg.jinritemai.com", StringComparison.OrdinalIgnoreCase)
                    && navUri.AbsolutePath.TrimEnd('/').Equals("/ffa/g/create", StringComparison.OrdinalIgnoreCase))
                {
                    var pids = System.Web.HttpUtility.ParseQueryString(navUri.Query).GetValues("product_id");
                    if (pids == null || pids.Length != 1 || pids[0] != allowedReplaceProductId) e.Cancel = true;
                }
            };
#if TRIAL509
            // 登录会话只用于扫码和读取，禁止借登录窗口进入商品编辑页。
            if (mode=="login") c.NavigationStarting+=(_,e)=>{
                if(Uri.TryCreate(e.Uri,UriKind.Absolute,out var u) && u.AbsolutePath.StartsWith("/ffa/g/create",StringComparison.OrdinalIgnoreCase)) e.Cancel=true;
            };
#endif
            // 仅用户主动打开的上新、独立登录及显式合法模式 A 可见接管允许原生操作，其他调用默认强制注入只读防线。
            if (!mock && !validTakeoverTarget && mode is not ("manual-publish" or "login")) await c.AddScriptToExecuteOnDocumentCreatedAsync(Resource("guard.js"));
            if (mock)
            {
                c.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
                c.WebResourceRequested += async (_, e) =>
                {
                    if (!e.Request.Uri.StartsWith("https://fixture.invalid/")) return;
                    var slow = e.Request.Uri == "https://fixture.invalid/slow-fixture";
                    var image = slow || e.Request.Uri.StartsWith("https://fixture.invalid/img/");
                    var bytes = System.Text.Encoding.UTF8.GetBytes(image ? "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='150'><rect width='120' height='150' fill='#527290'/></svg>" : fixture?.Invoke() ?? Resource("fixture.html"));
                    e.Response = env.CreateWebResourceResponse(new MemoryStream(bytes), 200, "OK",
                        "Content-Type: " + (image ? "image/svg+xml" : "text/html") + "; charset=utf-8\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; img-src 'self' blob: data:");
                    if (slow)
                    {
                        // 离线夹具用一个无关慢资源验证采集无需等整页加载。
                        var deferral = e.GetDeferral();
                        await Task.Delay(3000);
                        try { deferral.Complete(); }
                        catch (COMException) { }
                        catch (InvalidOperationException) { }
                    }
                };
            }
            return view;
        }
        catch { view.Dispose(); throw; }
    }

    public static bool Allowed(string url) => Uri.TryCreate(url, UriKind.Absolute, out var u)
        && u.Scheme == "https" && u.IsDefaultPort && u.UserInfo == ""
        && new[] { "jinritemai.com", "douyin.com", "bytedance.com" }.Any(d => u.IdnHost == d || u.IdnHost.EndsWith("." + d, StringComparison.Ordinal));

    public static async Task Navigate(CoreWebView2 c, string url)
    {
        var done = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        // 登录页可能在当前导航完成前再次跳转，只采纳最后一次导航的结果。
        ulong last = 0;
        string host = "";
        void Start(object? s, CoreWebView2NavigationStartingEventArgs e)
        {
            last = e.NavigationId;
            host = Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) ? uri.IdnHost : "";
        }
        void Finish(object? s, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (last == e.NavigationId) done.TrySetResult(e.IsSuccess ? null : $"{host} · {e.WebErrorStatus} · HTTP {e.HttpStatusCode}");
        }
        c.NavigationStarting += Start;
        c.NavigationCompleted += Finish;
        try
        {
            c.Navigate(url);
            var error = await done.Task.WaitAsync(TimeSpan.FromSeconds(45));
            if (error != null) throw new Exception("导航失败，请核对登录状态 " + error);
        }
        finally { c.NavigationStarting -= Start; c.NavigationCompleted -= Finish; }
    }

    public static async Task<string[]> Images(CoreWebView2 c, string selector)
    {
        var js = "Array.from(document.querySelectorAll(" + JsonSerializer.Serialize(selector) + ")).filter(x=>x.tagName==='IMG').map(x=>x.currentSrc||x.src||x.dataset.src||'')";
        return JsonSerializer.Deserialize<string[]>(await c.ExecuteScriptAsync(js)) ?? throw new Exception("图片选择器无效");
    }
}
