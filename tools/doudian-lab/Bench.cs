using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using static DoudianLab.Engine;
namespace DoudianLab;

class Bench : Form
{
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int mode);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    protected override bool ShowWithoutActivation => true;
    readonly HashSet<int> ids = [Environment.ProcessId];
    int samples, focus, changes;
    IntPtr last = GetForegroundWindow();
    readonly string file;
    readonly bool mini;
    public Bench(bool minimized)
    {
        mini = minimized;
        Text = "抖店测试 · 隔离模拟";
        Size = new Size(1100, 760);
        Directory.CreateDirectory(Root);
        file = Path.Combine(Root, Environment.GetCommandLineArgs()[1].TrimStart('-') + DateTime.Now.ToString("-yyyyMMdd-HHmmss") + ".log");
    }
    void Log(string line) => File.AppendAllText(file, DateTime.Now.ToString("HH:mm:ss.fff") + " " + line + Environment.NewLine);
    void Sample()
    {
        var h = GetForegroundWindow();
        GetWindowThreadProcessId(h, out var pid);
        samples++;
        if (ids.Contains(pid)) focus++;
        if (h != last) changes++;
        last = h;
    }
    // 仅统计当前宿主和独立 WebView2 环境返回的进程，保留退出前的 PID 用于回落采样。
    void Measure(string stage, CoreWebView2Environment? env = null)
    {
        if (env != null) foreach (var p in env.GetProcessInfos()) ids.Add(p.ProcessId);
        Sample();
        long ws = 0, priv = 0;
        var alive = new List<int>();
        foreach (var id in ids)
        {
            try
            {
                using var p = Process.GetProcessById(id);
                if (id != Environment.ProcessId && p.ProcessName != "msedgewebview2") continue;
                ws += p.WorkingSet64; priv += p.PrivateMemorySize64; alive.Add(id);
            }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
        }
        Log($"{stage} WS={ws / 1048576d:F1} private={priv / 1048576d:F1} MiB pid={string.Join(',', alive)} foreground={focus}/{samples} switches={changes} visible={IsWindowVisible(Handle)} minimized={IsIconic(Handle)}");
    }

    // 两个模拟店铺仅存储随机标志，检查浏览器退出后能否恢复。
    async Task CheckStores()
    {
        var marker = Guid.NewGuid().ToString("N");
        bool wrote = false;
        foreach (var key in new[] { "a", "b", "a" })
        {
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Root, "probe-" + key));
            var exited = new TaskCompletionSource();
            env.BrowserProcessExited += (_, _) => exited.TrySetResult();
            using (var view = await Open(this, env, true))
            {
                var c = view.CoreWebView2;
                await Navigate(c, "https://fixture.invalid/1");
                if (!wrote)
                {
                    await c.ExecuteScriptAsync($"localStorage.lab='{marker}'");
                    wrote = true;
                }
                else
                {
                    var state = await c.ExecuteScriptAsync($"localStorage.lab==='{marker}'");
                    Log(key + " storage=" + state);
                    if (state != (key == "a" ? "true" : "false")) throw new Exception("隔离验证失败");
                }
            }
            await exited.Task.WaitAsync(TimeSpan.FromSeconds(15));
        }
    }
    public async Task Run()
    {
        using var timer = new System.Windows.Forms.Timer { Interval = 25 };
        timer.Tick += (_, _) => Sample();
        timer.Start();
        try
        {
            if (Environment.GetCommandLineArgs().Contains("--stores")) { await CheckStores(); Log("PASS"); return; }
            if (Environment.GetCommandLineArgs().Contains("--home"))
            {
                // 仅确认公开入口能否显示登录提示，不读取账号信息。
                var probe = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Root, "probe-home"));
                using var home = await Open(this, probe, false);
                var page = home.CoreWebView2;
                await Navigate(page, "https://fxg.jinritemai.com/");
                await Task.Delay(6000);
                Log(new Uri(page.Source).Host + " " + await page.ExecuteScriptAsync("[document.title,document.readyState,/登录|扫码/.test(document.body.innerText)]"));
                return;
            }
            if (mini) ShowWindow(Handle, 7);
            Measure("before");
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Root, mini ? "mock-min" : "mock-hidden"));
            Log(env.BrowserVersionString);
            for (int i = 1; i <= 50; i++)
            {
                using var view = await Open(this, env, true);
                var c = view.CoreWebView2;
                foreach (var p in env.GetProcessInfos()) ids.Add(p.ProcessId);
                await Navigate(c, "https://fixture.invalid/" + i);
                var before = await Images(c, "#detail img");
                int b = i % 2 == 0 ? 3 : 0;
                if (i == 1)
                {
                    try { Plan(before.Length, 1, 99, 0); throw new Exception("未拦截越界"); }
                    catch (Exception ex) when (ex.Message.Contains("图片不足")) { Log("expected " + ex.Message); }
                    if (await c.ExecuteScriptAsync("detail.querySelector('input').remove(); true") != "true" ||
                       await c.ExecuteScriptAsync("(" + Resource("replace.js") + ")(4,1)") != "false") throw new Exception("异常未检出");
                    Log("expected missing input");
                    await Navigate(c, "https://fixture.invalid/1");
                }
                var plan = Plan(before.Length, 1, 3, b);
                foreach (var (index, n) in plan)
                {
                    if (await c.ExecuteScriptAsync("(" + Resource("replace.js") + ")(" + index + "," + n + ")") != "true") throw new Exception("模拟上传失败");
                    var watch = Stopwatch.StartNew();
                    while (await c.ExecuteScriptAsync("(" + Resource("verify.js") + ")(" + index + "," + n + ")") != "true")
                    {
                        if (watch.ElapsedMilliseconds > 2500) throw new Exception($"回读超时 {i}/{n} " + await c.ExecuteScriptAsync("Array.from(document.images,x=>[x.src.slice(0,10),x.naturalHeight,x.dataset.checked])"));
                        await Task.Delay(12);
                    }
                }
                var after = await Images(c, "#detail img");
                if (after.Length != before.Length || after.Where((s, j) => plan.ContainsKey(j) ? !s.StartsWith("blob:") : s != before[j]).Any())
                    throw new Exception("图片序列不一致");
                if (i is 1 or 10 or 30 or 50) Measure($"link={i}", env);
                await c.ExecuteScriptAsync("release()");
                Log($"ok {i} count={plan.Count} fixed={(b > 0 ? 5 : 0)}");
            }
            Measure("disposed");
            await Task.Delay(6000);
            Measure("after6s");
            Log("PASS");
        }
        catch (Exception ex) { Log("FAIL " + ex); Environment.ExitCode = 1; }
        finally { Dispose(); Application.ExitThread(); }
    }
}
static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        if (args.SequenceEqual(["--workbench"])) { WorkbenchReader.Start(); return; }
        if (args.SequenceEqual(["--workbench-managed"])) { WorkbenchReader.Start(managed: true); return; }
        if (args.SequenceEqual(["--layout"]))
        {
            using var ui = new MainWindow();
            try { ui.CheckLayout(); }
            catch (Exception ex) { File.WriteAllText(Path.Combine(Root, "layout.log"), ex.ToString()); Environment.ExitCode = 1; }
            return;
        }
        if (args.Length == 1 && args[0] is "--hidden" or "--min" or "--stores" or "--home")
        {
            var form = new Bench(args[0] == "--min");
            form.BeginInvokeAfterHandle();
            Application.Run();
        }
        else Application.Run(new MainWindow());
    }
    static void BeginInvokeAfterHandle(this Bench form)
    {
        _ = form.Handle;
        form.BeginInvoke(async () => await form.Run());
    }
}
