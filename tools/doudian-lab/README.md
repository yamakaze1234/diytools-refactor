# 抖店浏览器独立测试版

本机需要 Windows x64、.NET 10 Desktop Runtime、WebView2 Runtime。执行 `dotnet publish tools/doudian-lab/DoudianLab.csproj -c Release -o <独立可写目录>` 后双击 DoudianLab.exe。使用 WinForms 独立承载 WebView2，无工作台 IPC、业务数据库或浏览器扩展。请保留程序同级 LabData 目录，其中有各店独立的浏览器数据，勿外发。

1. 选择店铺目录，点「登录 / 首页」，在内嵌官网进入登录并核对实际店名。目录名只决定存储位置。再次启动选择同一目录，检查平台是否仍然认可登录。
2. 在已登录页面查看商品，或粘贴 fxg.jinritemai.com 的商品页面 HTTPS 链接点「查看页面」。进入详情区域并加载图片后点「读取当前页」。只读顶层网页中匹配 CSS 的 img，默认选择器是待验证的候选。懒加载、跨域框架、画布和非图片节点可能导致缺图，需人工核对。
3. 点右侧图片行滚动定位，输入版本一和版本二的图片数，单版本将版本二设为 0。点「选中项设为首图」生成本地编号，双版本之间隔一张原图。标记随重新读取、关闭页面或换店清空。
4. 批量查看时每行填一条商品页面链接，点「后台逐链接读取」。关闭手动页后逐个创建隐藏页，连续两次取得相同非空图片列表后销毁，界面显示最近一次成功的结果。暂停在链接之间生效，出错记录行号并暂停，继续会跳过该条。日志在 LabData/read.log。

真实页面只做登录、查看和读取，禁止上传、保存、发布。程序拦截常见写入按钮，无法保证所有手动操作均被拦截。自动读取不校验实际店铺、商品身份或图片完整性。遇到验证码、跳转受限或页面变化时停止队列并人工核对。

命令行参数每次任选一个。日志在 LabData 下。请勿并发运行同一模式。

- `--layout` 隐藏检查窗口布局、单双版编号及换店清空。
- `--stores` 用模拟同源页面检查两份存储隔离和重新打开后的本地标记。
- `--home` 使用空白测试目录查看官网入口加载结果。
- `--hidden` 和 `--min` 分别使用隐藏、最小化窗口跑 50 个独立模拟链接。仅在内嵌模拟页生成 PNG，走文件输入事件并回读像素，不向服务器传输。记录宿主和 WebView2 相关进程的工作集之和（可能重复计算共享页）、私有字节和前台采样。模拟页负载不能推算真实后台内存，采样可能漏掉瞬时焦点变化。

## 接入完整工作台的隔离测试模式

桌面主窗使用 `detail-lab` 特性（独立测试版不启用 `nas-acceptance`），普通构建不注册定位命令。编译时运行以下命令，`$DetailScript` 指向原仓库的“抖店详情图定位.user.js”，`$Package` 为已备好独立三店验收服务和样本的目录。使用 .NET 10、Windows x64 与 WebView2。不要把正式启动文件、登录目录或正式业务库放入此目录。

```powershell
$env:VITE_DETAIL_LAB='1'
$env:TAURI_CONFIG=Get-Content -Raw apps/desktop/src-tauri/tauri.nas-acceptance.conf.json
$env:CARGO_TARGET_DIR=Join-Path $Package '../target'
$env:CARGO_PROFILE_DEV_DEBUG='0'
pnpm --dir apps/desktop build
cargo build --offline --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --bin desktop --features custom-protocol,detail-lab
Copy-Item "$env:CARGO_TARGET_DIR/debug/desktop.exe" "$Package/DIY详情定位测试.exe"
dotnet publish tools/doudian-lab/DoudianLab.csproj -c Release -o "$Package/reader" "-p:DetailScript=$DetailScript"
# 一次性创建新目录，不能覆盖用户实际使用中的程序、浏览器目录或已有数据库。
New-Item -ItemType Directory -Force "$Package/验收服务/apps/desktop/public/workbench" | Out-Null
Copy-Item services/nas-api/tools/real-samples-acceptance.mjs,services/nas-api/tools/detail-map-acceptance.mjs,services/nas-api/tools/shared-sources-acceptance.mjs "$Package/验收服务/services/nas-api/tools"
Copy-Item apps/desktop/public/workbench/detail-map-model.js "$Package/验收服务/apps/desktop/public/workbench"
node --test apps/desktop/tests/detail-map.test.mjs
```

在工作台选择已保存商品，点击「链接设置」旁的「详情图定位」。首次登录点「去登录」，仅由本人核对登录身份并手动关闭。维护补全按已存 ID、主备关系、编辑链接、数字 SPU 依次选择目标，无定位时自动读取。占位时手动打开只读编辑页滚动加载。上新定位打开商品管理，仅此模式允许本人新建、编辑及保存发布，程序不代点。支持悬停后 Alt+I 选图组，Esc 清除选区。独立读取器仅通过一次性父子进程管道回传。正式平台不提供本工具的写入动作，网页常见写入按钮拦截不能替代只读账号。

「更多 → 隔离模拟」使用本机模拟图，可选择全部、部分或零加载。也可导入或粘贴外部脚本 JSON，或从「更多 → 脚本持久配对码」复制本机配对码，用 v0.3.1 脚本直接传入。所有来源都必须先核对店名、内部键、抖店商品 ID、上市时间 SPU、全部 SKU 和图序。按工作台已保存版本数量预填，改划分时总数须与配置数一致。点首图后实时显示编号。首次绑定、有差异或人工校正时需勾选确认，正常已绑直接保存至本机 PGlite 的 public.detail_maps 表，不回写配置、SKU 或抖店页面。

后台队列每次只创建一个无激活读取器，模拟页隐藏，真实页在虚拟屏幕外滚动触发懒加载。完整结果连续两次一致才接受。占位按原序保留，需补齐后重选首图。暂停在链接边界生效，跳过不计完成。收起后通过原补全按钮展开。后台结果只留在本次队列，进入单品、核对并确认保存后才持久化。

### 目录和核验边界

验收服务目录包含 node.exe、services/nas-api、fixture 和 apps/desktop/public/workbench。最后一项须包含与当前提交一致的工作台公共模块及依赖，不能只复制单个模型文件。首次创建隔离包时从 apps/desktop/public/workbench 复制到空白目标。已有包仅更新受影响代码，不覆盖 acceptance-data、reader/LabData 或 fixture 样本。未提供登录资料时各店需分别登录，浏览器目录为 reader/LabData/shop-店铺键，模拟目录为 fixture-店铺键。

手填只接收纯数字 ID 或抖店商品编辑页，买家页和空 URL 不做导航。可选的本机 fixture/detail-relations.json 为已确认主备关系数组，每项包含 shopId、backupKey、originalKey、productId、originalSpu，全部用字符串。仅当本店两条内部键、实际 SPU、上市时间、抖店 ID 及完整 SKU 均符合时展示关联原 SPU。无清单时不猜测。真实样本文件 detailMapLab 为 true 时仅英特尔上限增至 34 套，适用于两条各 15 套与 4 套双版模拟。

本机持久配对只监听 IPv4 环回。每次握手及提交实时核验账号和写权限。唯一匹配且无差异时，原子写入本机 detail-lab 店铺目录并回读。出现差异请在同店「更多 → 载入脚本待核对项」处理，临时队列随退出清空。重置后旧码立即失效。主窗测试构建仅放行指定图片 CDN；素材地址已去掉查询串，不能保证每张签名图仍可显示。
