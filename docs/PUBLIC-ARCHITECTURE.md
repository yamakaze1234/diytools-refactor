# 项目结构与系统架构

当前正式构建启用 `formal-nas-client,agent-tools`，并内置同一源码构建的 Agent CLI。React 与原工作台页面共享业务操作，Rust 提供网络、凭据、文件和更新能力。配置业务数据集中在 NAS PostgreSQL，原图保存在 NAS 文件目录。

## 运行结构图

ERP 匹配由独立签名组件执行。预览冻结每个 SKU 的匹配动作，桌面端按全批配置编号核对执行范围。订单修复按店铺和 SKU 发送，受理回执与套餐明细核验分开记录。未知写入结果不会自动重发。

```mermaid
flowchart TB
  subgraph Desktop[Windows 工作台]
    Setup[首次连接 / 更多连接设置] --> Native[Rust HTTPS 与会话]
    Login[原账号登录] --> Native
    Editor[React 宿主与配置编辑器] --> Bridge[Tauri IPC 桥接]
    Bridge --> Native
    Editor --> Draft[本机草稿与恢复队列]
    Editor --> Preview[受限预览 / 高清导出]
    Native --> Settings[连接文件 / 系统凭据管理器]
  end

  Native -->|HTTPS / 账号认证 / 操作回执| API[NAS 工作台 API]
  API --> Auth[密码校验与会话]
  API --> Roles[成员与店铺权限]
  API --> PG[(PostgreSQL 配置 / 价格 / 历史)]
  API --> Images[原图文件]
  ERP[本机 ERP 查询组件] --> Native
  Releases[Gitea / GitHub 签名发行] --> Update[Rust 更新器]
  Update -->|仅替换 EXE| Desktop
```

## 源码结构图

```mermaid
flowchart LR
  Root[仓库] --> Desktop[apps/desktop]
  Desktop --> React[src: App / ConnectionSettings / StartupLogin / legacy]
  Desktop --> Business[public/workbench: NAS / 草稿 / 价格 / 绘图 / 主题]
  Desktop --> Native[src-tauri: nas_launch / nas_connection / cloud_native / updater]
  Root --> Services[services]
  Services --> NAS[nas-api: src / sql / deploy / test / tools]
  Services --> Workers[erp-worker / cost-reader]
  Root --> Packages[packages: 共享与兼容模块]
  Root --> Tools[tools: 构建 / 公开审计 / 签名 / 发布]
  Root --> Docs[docs: 使用 / 开发 / 架构 / 发布]
```

配置草稿与跨批恢复队列分别使用 IndexedDB。工作台进入当前店铺时，将当前端点、账号和店铺的旧 `localStorage` 配置草稿迁入 `diy-nas-drafts`，待事务提交后清除旧键。编辑可即时读取本店内存镜像；提交请求、关闭、切店与退出前等待本机落盘。草稿保存由 `nas-draft-controller.js` 管理。仅明确拒绝的依赖版本冲突可读取最新基线并有限重试；同配置版本变化和未知回执继续拦截。`nas-conflict-view.js` 按稳定配件行号展示开始编辑时、本机草稿和服务器最新值，不执行隐式合并。

## 关键边界

| 模块 | 当前职责与入口 |
| --- | --- |
| 连接设置 | `nas_launch.rs` 在线程启动前读配置；`nas_connection.rs` 匿名 TLS 检查和原子落盘；重启切换 |
| 身份与权限 | `cloud_transport.rs` 处理原生会话，`nas-api/src/local-auth.mjs` 验证 NAS 凭据，店铺作用域沿用原授权 |
| 编辑与恢复 | `nas-main-workspace.js`、`nas-draft-controller.js`、`nas-operation-plan.js` 按端点、部署、成员隔离草稿和回执 |
| 配置清单与定价 | 价格表沿用摘要索引的配置顺序，完整详情用于利润计算。批量按利润定价按所选范围补齐详情 |
| 配置索引与实际货号 | NAS 索引按同一快照分页返回配置及实际配件货号摘要。旧协议仍可读取完整索引。侧栏通过摘要按完整 GoodsID 筛选配置 |
| 输出源维护 | `shared-source-editor.js` 投影各店生效字段，`source-editor.js` 暂存字段恢复并沿用原共用目录提交机制 |
| PostgreSQL | `services/nas-api/src` 通过受限角色操作各店数据；SQL 与部署模板不带生产密码 |
| 图片 | 预览分辨率受限，旧画布释放，原图缓存有数量和体积上限，导出生成高清图。跨链接导出先补齐目标配置详情，保留已应用的草稿。详情缺失或店铺、链接不匹配时，在绘制第一张图前中止 |
| 更新 | `workbench-updates` / `workbench-vX.Y.Z`，Ed25519 验签后检查长度和 SHA-256，保留 data |
| 旧版兼容 | 本机 SQLite、迁移及旧同步代码仍被兼容构建/测试引用；正式 NAS 启动不进入这些路径 |

## 数据位置

| 内容 | 位置 |
| --- | --- |
| 服务端配置、成本、价格与利润历史、回收站 | NAS PostgreSQL。回收站配置保留 7 天，已删除且无引用的店铺专属输出源保留 30 天 |
| 上传的原图 | NAS 文件存储及数据库元信息 |
| 本机草稿、恢复队列、WebView 缓存 | 程序目录 `data/webview2`，作用域隔离 |
| 服务端地址、部署标识、公开 CA | 程序旁 `workbench-connection.json`；兼容旧 `nas-launch.json` 与 `data/nas-ca.pem` |
| 原账号认证接入 | 由当前 NAS 连接确定认证入口，本机系统凭据管理器保护登录会话 |
| 登录续期信息 | Windows 凭据管理器；不保存明文密码 |
| ERP 查询运行时 | 本机 data 内，凭据由本机加密存储 |
| 三店成本同步 | 读取 ERP 或 Excel 保存值，由 NAS 在同批事务内投影三店，保留单店手动核算价 |
| 输出源建源与改名 | 033 迁移区分成本表默认价、ERP 暂代价和手改价，并维护 ERP 原名。三店默认价在同一事务逐店核对，旧客户端省略价格模式时沿用原行为 |
| 配件导出公式、三店输出源验收 | 按店铺或账号所在工作区隔离的本机 WebView 存储 |
| 导出图片 | 用户自行选择的目录 |

NAS API 启动 60 秒后首次巡检，此后每小时按店铺调用清理函数。配置与模板引用在来源删除前重新核对，永久删除保留审计记录与原图。公司库存按货号匹配三店共用配件，保留原分类与人工核算价，缺失或无法确认的记录保留原值，总表使用同一同步成本源展示 ERP 单价、计算利润和读取库存。

本文 Mermaid 与模块边界用于维护架构说明。[仓库首页运行架构图](assets/architecture.svg) 概览同一套 NAS 架构。通用域名、自部署认证发现仍需后续开发。

三店扫码登录后，空闲时保留工作界面，取消每 30 秒的权限轮询。启动和业务操作仍校验身份与权限。续期临时失败后，在下一次操作时重新核验，不自动重发写入。

公司商品同步按环境、工作区、店铺和 SPU 保存本机已核验的内容摘要。首次分组比对，变动项提交前检查归属和结构，提交后核验整件内容。摘要不反映其他终端直接修改公司库的情况。

换件任务按店铺、完整 SPU 和原配置范围筛选。桌面通过 supportsBindingScan 探测组件能力，逐页核对只读结果后才允许更新原套餐。新票合并身份核验，仅只读验票允许瞬断恢复。

主机模板单套编辑在独立大弹窗内复用总表模型、撤销重做与独立预览，编辑期间隔离主页面保存与刷新，按原模板版本校验回写并保留同槽未编辑配件；库存 ERP 原批续跑核对快照完整性，明确取消后仅恢复未执行项勾选并保持历史回执与未决保护。

商品链接分类使用独立的 writeLinkCategories 权限。预览固定店铺、链接成员、原分类与版本，复用配置整链保存，按回执逐套核对详情。原生 ERP 预览支持单货号精确过滤，读前读后检查权限。商品身份与库存时效分别判断，建源前仍检查完整目录中的编码唯一性。

三店 ERP 库存同步按完整快照预览，允许公司同步时间距今超过 24 小时。查货和建源仍执行原有时效检查。公司时间取库存源字段，工作台时间取三店同一事务写入的 erp_sync 末批审计时间。串行提交的 ERP 操作使用 UUIDv8，第三段以 8e0 开头表示中间批，8e1 表示末批。旧 UUIDv4 仅在不足 100 条时能确认末批，整百批次继续向前查。审计过期或无法确认时显示暂无记录。

## 详情图接管与回传

接管按实际图位校验配置和 SKU，显式间隔参与批准与核销。脚本桥按账号和店铺提供内存中的待核对快照，桥重启后清空。正式保存结果以工作台回读为准。
