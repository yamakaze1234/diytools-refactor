using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using static DoudianLab.Engine;
namespace DoudianLab;

class MainWindow : Form
{
    const string Home = "https://fxg.jinritemai.com/";
    readonly ComboBox shop = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 108 };
    readonly TextBox link = new() { Width = 410, PlaceholderText = "粘贴商品页面 HTTPS 链接" };
    readonly TextBox selector = new() { Width = 280, Text = "[contenteditable=true] img, [class*=description] img, [class*=richText] img" };
    readonly NumericUpDown a = new() { Minimum = 1, Value = 3, Width = 52 }, b = new() { Width = 52 };
    readonly Panel host = new() { Dock = DockStyle.Fill, BackColor = Color.White };
    readonly FlowLayoutPanel nav = new() { Dock = DockStyle.Top, Height = 44 }, tools = new() { Dock = DockStyle.Top, Height = 44 };
    readonly TextBox queue = new() { Dock = DockStyle.Top, Multiline = true, Height = 105, ScrollBars = ScrollBars.Vertical, PlaceholderText = "后台只读队列，每行一个商品页面链接" };
    readonly ListBox images = new() { Dock = DockStyle.Fill, HorizontalScrollbar = true, IntegralHeight = false };
    readonly Label status = new() { Dock = DockStyle.Bottom, Height = 35, TextAlign = ContentAlignment.MiddleLeft };
    readonly Button pause = new() { Text = "暂停", Enabled = false, Dock = DockStyle.Right, Width = 90 };
    readonly TextBox history = new() { ReadOnly = true, Multiline = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Bottom, Height = 130 };
    WebView2? current;
    string[] sources = [];
    bool busy, paused;
    int first = -1;
    string Store => new[] { "intel", "gigabyte", "jonsbo" }[shop.SelectedIndex];
    static Label Caption(string title) => new() { Text = title, AutoSize = true, Padding = new Padding(0, 6, 0, 0) };

    public MainWindow()
    {
        Icon = WorkbenchIcon;
        Text = "DIY 工作台  /  抖店浏览器 · 独立测试版";
        Font = new Font("Microsoft YaHei UI", 9.5f);
        BackColor = Color.FromArgb(240, 245, 248);
        ForeColor = Color.FromArgb(25, 49, 67);
        MinimumSize = new Size(1140, 680);
        Size = new Size(1470, 920);
        StartPosition = FormStartPosition.CenterScreen;
        Padding = new Padding(12);
        shop.Items.AddRange(["英特尔", "技嘉", "乔思伯"]);
        shop.SelectedIndex = 0;
        shop.SelectedIndexChanged += (_, _) => { ResetPage(); queue.Clear(); link.Clear(); history.Clear(); status.Text = "已切换测试目录，请核对实际登录店铺"; };
        nav.Controls.AddRange([Caption("测试店铺"),shop,ActionButton("登录 / 首页",()=>Visit(Home)),link,
            ActionButton("查看页面",()=>Visit(link.Text.Trim())),ActionButton("关闭页面",()=>{ResetPage();return Task.CompletedTask;})]);
        tools.Controls.AddRange([Caption("详情图 CSS"),selector,ActionButton("读取当前页",Read),
            Caption("版本一"),a,Caption("版本二（无则 0）"),b,ActionButton("选中项设为首图",Mark)]);
        var right = new Panel { Dock = DockStyle.Right, Width = 375, Padding = new Padding(10, 0, 0, 0) };
        var row = new Panel { Dock = DockStyle.Top, Height = 40 };
        var batch = ActionButton("后台逐链接读取", Batch);
        row.Controls.AddRange([batch, pause]);
        pause.Click += (_, _) => { paused = !paused; pause.Text = paused ? "继续" : "暂停"; status.Text = paused ? "当前链接结束后暂停" : "继续读取"; };
        right.Controls.AddRange([images, history, new Label { Text = "详情图顺序   ·   点选后设为首图", Height = 31, Dock = DockStyle.Top }, row, queue]);
        Controls.AddRange([host,right,status,tools,nav,new Label{Dock=DockStyle.Top,Height=38,
            BackColor=Color.FromArgb(255,220,137),TextAlign=ContentAlignment.MiddleLeft,
            Text="   独立测试版    /    仅登录与查看    ·    禁止上传、保存、发布    ·    目录名称不代表已登录的实际店铺"}]);
        status.Text = "选择测试店铺，点击登录 / 首页。详情图范围可按实际页面调整。";
        a.ValueChanged += (_, _) => Render(); b.ValueChanged += (_, _) => Render();
        images.SelectedIndexChanged += async (_, _) =>
        {
            // 只滚动到当前读出的图片，便于定位首张配置图。
            if (current == null || images.SelectedIndex < 0 || busy) return;
            var css = System.Text.Json.JsonSerializer.Serialize(selector.Text);
            try
            {
                await current.CoreWebView2.ExecuteScriptAsync($"Array.from(document.querySelectorAll({css})).filter(x=>x.tagName==='IMG')[{images.SelectedIndex}]?.scrollIntoView({{block:'center'}})");
            }
            catch (Exception) { status.Text = "页面已变更，请重新读取"; }
        };
        Directory.CreateDirectory(Root);
    }

    // 不显示窗口，使用实际控件和模拟数据验证首图、数量变化与换店清空。
    internal void CheckLayout()
    {
        using var screen = new Bitmap(Width, Height);
        DrawToBitmap(screen, ClientRectangle);
        sources = Enumerable.Range(1, 9).Select(n => "图" + n).ToArray();
        b.Value = 3;
        images.SelectedIndex = 1;
        Mark().GetAwaiter().GetResult();
        if (!images.Items[1].ToString()!.Contains("首图 1") ||
           !images.Items[4].ToString()!.Contains("固定保留") ||
           !images.Items[7].ToString()!.Contains("配置 6")) throw new Exception("双版本编号异常");
        b.Value = 0;
        if (!images.Items[4].ToString()!.Contains("原样")) throw new Exception("单版本编号异常");
        shop.SelectedIndex = 1;
        if (images.Items.Count != 0) throw new Exception("换店未清空");
        File.WriteAllText(Path.Combine(Root, "layout.log"), $"PASS host={host.Bounds} list={images.Bounds} nav={nav.Controls[^1].Bounds} tools={tools.Controls[^1].Bounds}");
    }

    Button ActionButton(string name, Func<Task> run)
    {
        var button = new Button
        {
            Text = name,
            AutoSize = true,
            Height = 32,
            FlatStyle = FlatStyle.Flat,
            BackColor = Color.FromArgb(20, 87, 107),
            ForeColor = Color.White
        };
        button.Click += async (_, _) =>
        {
            if (busy) return;
            busy = true;
            nav.Enabled = tools.Enabled = queue.Enabled = false;
            try { await run(); }
            catch (Exception ex) { if (!IsDisposed) Record("异常 " + ex.Message); }
            finally { if (!IsDisposed) { busy = false; nav.Enabled = tools.Enabled = queue.Enabled = true; pause.Enabled = false; } }
        };
        return button;
    }

    void Record(string message)
    {
        status.Text = message;
        var line = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {Store} {message}" + Environment.NewLine;
        history.AppendText(line);
        try { File.AppendAllText(Path.Combine(Root, "read.log"), line); }
        catch (IOException) { status.Text += "（日志写入失败）"; }
    }
    void ResetPage()
    {
        current?.Dispose(); current = null;
        sources = []; first = -1; images.Items.Clear();
    }
    Task<CoreWebView2Environment> EnvironmentForStore() => CoreWebView2Environment.CreateAsync(null, Path.Combine(Root, "shop-" + Store));

    static void Validate(string url)
    {
        if (!Allowed(url) || new Uri(url).IdnHost != "fxg.jinritemai.com")
            throw new Exception("请使用 fxg.jinritemai.com 的 HTTPS 页面链接");
    }
    async Task Visit(string url)
    {
        Validate(url);
        ResetPage();
        status.Text = "正在打开测试浏览器…";
        current = await Open(host, await EnvironmentForStore(), false);
        var c = current.CoreWebView2;
        c.NavigationStarting += (_, _) => { sources = []; images.Items.Clear(); first = -1; };
        await Navigate(c, url);
        status.Text = "请在页面内登录并核对店铺。进入详情区域，待图片加载后读取。";
    }
    async Task Read()
    {
        if (current == null) throw new Exception("请先打开商品页");
        sources = await Images(current.CoreWebView2, selector.Text);
        first = -1; Render();
        status.Text = sources.Length == 0 ? "没有匹配的图片，请检查登录、详情区域和 CSS" : "已读取 " + sources.Length + " 张，请核对图片顺序";
    }
    Task Mark()
    {
        if (images.SelectedIndex < 0) throw new Exception("请先在右侧选中首图");
        first = images.SelectedIndex;
        Render();
        return Task.CompletedTask;
    }
    void Render()
    {
        images.Items.Clear();
        Dictionary<int, int> plan = [];
        if (first >= 0)
        {
            try { plan = Plan(sources.Length, first, (int)a.Value, (int)b.Value); status.Text = "仅本地标记，共 " + plan.Count + " 张配置图"; }
            catch (Exception ex) { first = -1; status.Text = ex.Message; }
        }
        for (int i = 0; i < sources.Length; i++)
        {
            string label = plan.TryGetValue(i, out int n) ? (n == 1 ? "首图 " : "配置 ") + n :
                first >= 0 && b.Value > 0 && i == first + a.Value ? "固定保留" : "原样";
            images.Items.Add($"{i + 1:D2}   {label}   {sources[i]}");
        }
    }

    // 后台队列与手动页面互斥，异常停在链接边界，继续时跳过已记录的异常。
    async Task Batch()
    {
        var links = queue.Lines.Select(x => x.Trim()).Where(x => x != "").ToArray();
        if (links.Length == 0) throw new Exception("队列为空");
        foreach (var url in links) Validate(url);
        ResetPage();
        pause.Enabled = true; paused = false; pause.Text = "暂停";
        using var hidden = new Form();
        _ = hidden.Handle;
        var env = await EnvironmentForStore();
        int errors = 0;
        for (int i = 0; i < links.Length; i++)
        {
            while (paused && !IsDisposed) await Task.Delay(150);
            if (IsDisposed) return;
            status.Text = $"正在读取 {i + 1}/{links.Length}";
            try
            {
                using var view = await Open(hidden, env, false);
                var c = view.CoreWebView2;
                await Navigate(c, links[i]);
                string[] previous = [];
                bool stable = false;
                for (int attempt = 0; attempt < 24; attempt++)
                {
                    await Task.Delay(500);
                    if (IsDisposed) return;
                    var found = await Images(c, selector.Text);
                    if (found.Length > 0 && !found.Contains("") && previous.SequenceEqual(found)) { stable = true; break; }
                    previous = found;
                }
                if (!stable) throw new Exception("未读到稳定图片，请核对登录和选择器");
                sources = previous; first = -1; Render();
                Record($"第 {i + 1} 条读取 {sources.Length} 张");
            }
            catch (Exception ex)
            {
                if (IsDisposed) return;
                errors++; Record($"第 {i + 1} 条异常 {ex.Message}");
                if (i + 1 < links.Length) { paused = true; pause.Text = "继续"; }
            }
        }
        Record($"结束，共 {links.Length} 条，异常 {errors} 条");
    }
}
