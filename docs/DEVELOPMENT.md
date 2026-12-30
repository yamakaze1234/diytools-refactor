# 源码开发

## 环境与运行

Windows 开发需要 PowerShell 7、Node.js 24+、pnpm 11、Rust stable、Windows C++ 构建工具与 WebView2 Runtime。

```powershell
git clone https://gitea.cq360.top/CoreStudio/diy-tools-refactor.git
Set-Location diy-tools-refactor
pnpm install --frozen-lockfile
pnpm --dir apps/desktop tauri dev --features formal-nas-client --config src-tauri/tauri.nas-intel-production.conf.json
```

`pnpm dev:web` 仅运行前端。保存、同步、ERP 和软件更新需要 Tauri 宿主。开发数据与发行版数据独立；可选 ERP 环境见 [ERP worker](../services/erp-worker/README.md)。

## 正式账号版

使用生产配置 `tauri.nas-intel-production.conf.json` 和 Cargo 特性 `local-erp-sql`。它包含 `formal-nas-client`、`detail-lab`、`agent-tools`。构建前从本版源码准备 CLI 和读取器，设置 `VITE_DETAIL_LAB=1`、`DIYTOOLS_DETAIL_READER`、`DIYTOOLS_AGENT_CLI_PATH` 和 `DIYTOOLS_COST_READER_PATH`。

库存查询在核权后调用签名 ERP v2 组件。已安装的 0.2.87 通过完整校验后可复用，未安装时从原通道验签和校验压缩包，仅在独立缓存保留 worker 与签名记录。缓存按内容摘要隔离，使用时再次核验。当前版本固定了已验程序摘要，后续切换 ERP 组件前需复验只读查询并适配工作台。匹配组件指针、接入配置和更新通道保持独立。

## 测试与构建

```powershell
node --test apps/desktop/tests/*.test.mjs apps/desktop/tests/legacy/*.test.mjs packages/*/tests/*.test.mjs tools/*.test.mjs
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib --features formal-nas-client
pnpm build:web
pwsh -NoProfile -File packages/agent-cli/build-local.ps1
```

按改动范围运行必要测试。集成服务、原生窗口与实际数据流程需要各自验收，不能由构建成功代替。可分发程序按[发布流程](PUBLIC-RELEASE.md)打包。

价格浏览器用例使用隔离的真实 Rust 存储，运行前先构建验收宿主：

```powershell
cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --bin workbench-review-host --features review-host
```

用例沿用 `CARGO_TARGET_DIR` 查找该宿主，也可通过 `WORKBENCH_REVIEW_HOST` 指定完整路径。缺失宿主会立即报错；不要连接现用程序或用户数据库代替。连续总表用例的截图与回执目录可通过 `CONTINUOUS_REGRESSION_OUTPUT` 或 `WORKBENCH_SCREENSHOTS` 指定，默认写入源码 `sandbox`。

## 目录

| 路径 | 内容 |
| --- | --- |
| `apps/desktop/src/` | React 宿主与桌面桥接 |
| `apps/desktop/public/workbench/` | 工作台页面、业务规则、绘图 |
| `apps/desktop/src-tauri/` | Rust 存储、同步、历史、更新 |
| `services/erp-worker/` | 可选 Python ERP 协议与服务 |
| `packages/` | 共享模块 |
| `tools/` | 检查、构建、打包与发布工具 |
| `docs/` | 当前有效的使用与维护文档 |

## 文档约定

README 面向首次使用者，保留下载入口与产品简介。docs 只维护当前有效的使用、接入、架构、开发和发布说明；版本变化放在 Releases。阶段计划、会话记录、验收日志、私人截图和临时报告保存在仓库外，不加入源码提交或发行附件。公开产品例图仅允许合成数据，保存在 docs/screenshots，并由 docs/UI-GUIDE.md 解释。

业务库、素材、账号、集成配置、私有适配器与签名私钥只保留本机。提交前运行 `py -3 -X utf8 tools/audit-public-tree.py --root .`。

本机 Agent 入口的使用与协议见 [Agent 工具入口](AGENT-TOOLS.md)。

正式 Windows 构建使用 `formal-nas-client,agent-tools`。上方脚本先构建并嵌入同一源码的 CLI，再构建桌面程序。请先准备下述 Excel 只读组件。`-Acceptance` 用于独立的合成三店验收包。完整结构与模块边界见 [项目结构与架构图](PUBLIC-ARCHITECTURE.md)。

## 内置 Excel 只读组件

Windows release 构建前执行 `pwsh -File tools/build-cost-reader.ps1`，设置 `DIYTOOLS_COST_READER_PATH` 为生成的 `sandbox/cost-reader-build/dist/cost-reader.exe`。依赖通过 `services/cost-reader/uv.lock` 固定；独立组件复用 `services/erp-worker/cost_file.py`，不导入 ERP 会话或私有适配器。主 EXE 内置该组件，NAS 功能不要求另行更新 ERP worker。

## 界面开发与示例

连续配置表位于 src/legacy/continuous-workbench.tsx，配件领域操作位于 public/workbench/continuous-parts.js。UI 写入仍走工作台原有保存、撤销和冲突检测，不另建业务状态。主题层位于 public/workbench/endfield-workbench.css，界面主题与图片主题分别维护。

启动 Vite 前端后，运行 `node apps/desktop/tests/docs-screenshots.browser.mjs` 可重建四张公开界面例图，统一使用浅色主题。脚本默认连接 `http://127.0.0.1:5230`，可通过 `REACT_TEST_URL` 指定其他本机开发端口，使用无头 Microsoft Edge 和合成 NAS 接口。连续表、输入、自由编辑和外围弹窗的其他浏览器检查位于 `apps/desktop/tests/*.browser.mjs`。

## 组织默认认证构建

正式特性使用 NAS 登录接口，无需为构建注入账号服务地址。正式联调使用启用本地认证的 NAS HTTPS 环境和测试成员。

直接匹配沿用协议 2，先按会话能力 supportsDirectUpdate 和 supportsDirectCreate 区分更新和新建。发布时先升级 ERP 独立组件，再发布工作台。逐项人工结束要求回执提供 reviewTargets，仅发送 close_selected，旧命令 close 不再受理。AI 对原套餐的更新权限与配件编辑分开校验。

## 商品草稿

本链勾选范围由 link-batch-scope.js 在预览和入队前核对。批量手动保存由 nas-operation-plan.js 核对原操作号和版本，nas-main-workspace.js 仅接续与提交快照一致的草稿。全部确认后按活动记录和依赖变化刷新索引或目录，读取重试不重放写请求。联验入口为 draft-link-batch.browser.mjs 和 nas-confirmed-save.browser.mjs。

轻量表在替换前核验同目录候选文件，Windows 按已锁定句柄原子改名，销售回执沿用该句柄，异常恢复重新校验指纹。商品草稿识别见 product-drafts.js。销售补写通过 xlsb_reader.rs 从同一指纹副本回读草稿主行和明细，lite-maintenance-workbook.js 按新位置生成受控公式。ERP 回读未知结果必须使用原任务范围。

主机模板在 Canvas 绘制前按配置所属店铺读取服务承诺，缺省沿用店铺设置的默认规则，历史默认文字只在绘图副本中替换。

## 保存与配图

本次保存选择由 `image-choice.js` 消费，确认回执后才允许 `detail-replace-batch-link.js` 关联任务。补导沿用历史快照和原范围，不重新提交保存。正式服务先执行 043 和 044，再启动新版 API。旧客户端未传来源时仍可保存。
