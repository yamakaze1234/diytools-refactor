# 可选 ERP 辅助进程

公开工程保留 JSONL 协议、只读 SKU/BOM 查询与 SQL 读取功能。默认依赖全部来自公共 PyPI，不安装公司私有包，也不内嵌私有 ERP 程序。未安装可选运行时时，本地工作台仍可使用，ERP 操作返回 `ERP_RUNTIME_UNAVAILABLE`。

本机配置使用应用自己的 `data/integrations.json`，不能提交、打包进公开发行物或构建注入。示例地址仅为保留域名：

```json
{
  "version": 1,
  "erp": {"domain": "https://erp.example.test/"}
}
```

缺少 `erp` 时 ERP 网页登录返回 `ERP_NOT_CONFIGURED`。ERP 地址必须使用无账号、无查询参数的 HTTPS 根地址；页面不能自行替换地址。

Windows 工作台兼容手工安装在 `data/runtime/erp-worker.exe` 的旧组件。使用「一键安装组件」或「一键更新组件」后，主程序从 Gitea 独立组件通道下载签名 ZIP，验证成员白名单、长度和摘要，然后在所有 ERP 任务空闲时将新版本目录与 ERP 域名一并原子切换。工作台下次请求即使用新 worker。开发模式在未安装外部 worker 时可使用本目录 `.venv` 的 Python，执行 `main.py`。

```powershell
uv sync --directory services/erp-worker --locked
uv run --directory services/erp-worker --locked --with httpx==0.28.1 python -B -m unittest -v
pwsh -File tools/build-erp-worker.ps1
```

打包脚本使用每次独立的构建环境，默认输出到 `sandbox/erp-worker-build/<本次目录>/optional-runtime/erp-worker.exe`；不会修改已有私有 `.venv` 或主程序资源。可用 `-OutputPath` 指定本机可选运行时目标。公开构建不需要私有包；生成的通用 worker 中没有私有适配器，必须另行在本机安装。

通用 worker 从宿主选定的本机组件目录动态加载 `erp-adapter.py`。旧版目录为 `data/runtime`。适配器提供两个入口，`create_client(credentials, *, domain)` 与 `api_factories()`。前者返回包含 `user`、`client`、`_check_res` 的兼容会话对象，凭据仅留内存；必须在发送登录之前关闭 HTTP 重定向。后者返回网店商品、商品明细两个只读 API 工厂（兼容旧版第三个工厂但不调用），提供 `base_url`、`url`、`params()`。无 BOM 单品与匹配适配器共用 session.exact_product，按 id 查询 searchBasGoodsList.htm 并校验总数、编号、名称和套餐类型。适配器及其依赖由用户本机维护，禁止进入公开源码、依赖锁文件和发行包。

### 本机套餐匹配协议

价格页只在勾选后由用户触发直接匹配或只读预览，不在价格主表加载平台 SKU 状态。匹配复用同一内存会话；适配器另提供 `matching_gateway(session, *, domain)`，返回支持 `read(operation, payload, timeout)`、`write(operation, payload, timeout)` 的对象。通用 worker 不包含供应商 SDK、服务地址或供应商 API 参数。缺少此入口或可选包时返回 `PACKAGE_UNAVAILABLE`。

读取操作为 `platform_goods`、`refresh_product`、`find_packages`、`product_info`、`bom`、`shop_package_links`、`search_goods`。平台行含 `shopId/spu/sku/name/onSale/goodsId`，平台列表另返回 `shopId/complete/allStatuses/bindingRowsPreserved` 和完整 `rows/total`。商品信息含 `goodsId/name/isPackage/code`；BOM 为 `items[{goodsId,qty}]`。适配器须核验全部分页，保留重复和失效 SKU 供通用层阻断；套餐名必须精确筛选。普通读取 20 秒，平台刷新 120 秒，读取和写入均不自动重试，405 或限流停止本批。

套餐明细适配器在转换行之前调用 `validate_extent(response, rows, raw=True, detail=True)`。成功的套餐明细响应若省略 `total` 或返回空字符串 `""`，且没有分页或截断信号，直接读取明细行，不生成总数。`null`、纯空白及其他无效值仍阻断。有效总数须与未合并行数一致，核实后以整数传给匹配服务。明示截断、分页未完或分页信息无法核实时均阻断。服务无法还原旧适配器丢弃的原始字段。

### 直接匹配

库存换件记录先用 `match_status(probeBindings:true)` 确认 `supportsBindingScan`。用户点击查询后直接更新时，桌面将本次勾选的身份交给 `match_preview(bindingOnly:true)`，按同店 SPU 只读查询平台绑定，终态 `bindings` 不可用于 `match_execute`。未绑定、未上架、缺失及冲突项跳过。桌面收齐分页后最多提交 500 个候选，超限需缩小范围再查。提交的 `match_direct` 携带原 `bindingJobId` 和 `recordId`，核对账号、身份、原货号与套餐类型，写前及回读反查同店关联，共用套餐阻断。未选项独立保留，不并入未知回执。

价格页勾选入口还需确认 `supportsDirectCreate:true`，使用 `updateOnly:false`、`allowCreate:true` 和随机 `jobId`。已绑定时按原规则更新。仅同店 SPU、精确 SKU 都确认未绑定且有效、无同名候选和未确认创建回执时新建并绑定。复用、改料再绑定需另行预览，直接匹配不修复订单。重试固定原任务模式。

库存、换件记录和旧版入口继续仅更新原套餐。

桌面确认 `supportsDirectUpdate` 和 `supportsShopMatching` 后才能发送 `match_direct`，传入 `matchingProtocol:2`、`mode:"rematch"`、`updateOnly:true` 和已保存的 `items`。记录入口提交前保存 `recordId`、随机 32 位小写十六进制 `jobId` 与待核验范围。响应丢失只用原编号核对 `match_status`，回执未知先 `match_recover`。勾选页重试传 `retryJobId`，限定原账号和未完成的配置身份。旧组件不自动回退执行。

每次任务单独按货号核验配件、按 SPU 串行刷新并读取平台商品。每套精确查 SKU，未绑定标为 `unbound`，不搜同名，不反查共用套餐。目标已一致直接核验通过。写前重读绑定、商品身份和 BOM，变化则阻断。只允许串行 `save_bom`，写后再次核验绑定与明细。声明并发安全的适配器从两路只读开始，连续六次正常读取可升到三路，慢响应或失败降回两路，405/429 停发。取消后完成已提交项的回读。运行 `python test_direct.py` 可比较离线合成批次的请求数与模拟耗时，比较时不计回执落盘。

### 旧版只读预览和独立确认操作

适配器可声明 `concurrent_reads = True` 和 `sku_package_search = True`。前者允许同一会话最多六个只读请求并发，后者支持 `find_packages({sku})` 跨分类返回候选（包括同名单品），由 worker 精确核对新旧两个名称。未声明按 SKU 搜索的新版适配器按两个全名查询。预览共用同店同 SPU 的完整列表，并为每套执行精确 SKU 查询。写前重新比对同店 SPU、精确 SKU 与套餐反查，同批任务中其他已知同店绑定也须一致。适配器在转换 SPU 和 SKU 的原始回执前逐页核对页号、行数、总数及状态。Worker 在同一批内累计 SPU、SKU 和套餐反查的绑定。可见的下架绑定与矛盾回执一律保留，后续正常回包不能解除该批的阻断。同一 SKU 只允许由本次已落盘的绑定操作从未绑定变更为指定套餐。

桌面 `match_preview` 和 `match_execute` 都传 `matchingProtocol:2`，适配器声明 `matching_protocol = 2` 与 `supports_shop_matching = True`。桌面读取 `supportsShopMatching` 确认组件支持单店匹配。按店铺、SPU、SKU 核对原绑定。未绑定时对店铺前缀和无前缀两种 AUTO 全名按商品编号去重。无候选新建，唯一同料套餐复用，非套餐或多候选阻断。

英特尔 76、技嘉 32 和乔思伯 33 各按任务所属店铺处理。每批只接收一个店铺。适配器必须为 `shop_package_links({goodsId,code,shopId})` 的 ERP 请求传入该店铺条件，并校验明细行的店铺及套餐。适配器返回 `shopId/goodsId/code/rows/total` 与 `complete:true`、`allStatuses:true`，每行包含 `goodsId/shopId/spu/sku/status`。服务再次校验店铺、页完整性及目标关联。缺少同店条件、缺权、分页未完、未知分页状态、归属冲突或同店套餐已被其他 SKU 使用时阻断。

已绑定套餐须唯一命中当前上架 SKU，重新匹配只更新原套餐 BOM。未绑定且同名的候选套餐须在同店无现存绑定，异料预览为 `updateBind`，保存目标 BOM 并回读后再复核同店关联、绑定原目标 SKU。写前重新执行单店反查。写后回读也重新反查套餐；发现共用或绑定矛盾则停止后续写入，受影响已写项保持 `needs_review`。 `recover` 仅执行只读核验，已发现的批内绑定冲突继续保留。

批量记录调用端先检查会话能力 `supportsRecordBindingHold:true`，预览、执行和恢复均携带同一个 `recordId`。回执同时携带记录编号、累积的 `bindingBlocks.goodsIds/skus`，以及受影响行的 `blockCode:"BINDING_CONFLICT"`。未发出写入的冲突保留 `not_run` 和阻断码，已发出的冲突保留 `needs_review`。Worker 在本机运行目录按店铺和记录编号保存阻断证据，重建会话也会读回。同一记录的其他独立行可继续；共用关系解除后以新记录发起新预览。

预览默认允许更新已关联套餐的 BOM，历史调用可显式传 `mode: "normal"`。快照中有 `update` 或 `updateBind` 时执行必须携带 `confirmRematch: true`。状态支持按动作传入 `filter`，`actionCounts` 统计全批，`filteredTotal` 统计筛选后的总数。

会话声明 `supportsSkipConflicts: true` 时，混合预览可带有 `validationIssue` 的本地异常行，这些行不生成目标 BOM。组件将同店重复 SKU、单个 SPU 刷新失败和巡检发现的冲突按行保留。同店共用转换为异常行，平台快照与反查结果不一致时阻断。任务状态中的 `conflictIds` 覆盖全批，不受翻页或筛选影响。

有冲突时，只有用户明确确认的 `match_execute` 才携带 `skipConflicts: true`。组件核对原任务、摘要、账号、有效期及原套餐更新确认，只处理冻结快照中的非冲突行。完成后返回 `partial`，`verifiedCount` 为已核验数，`skipped` 行保留原原因并计入 `unfinishedIds`。只读核验不会把跳过的配置算作成功。后台预览不得自动跳过冲突。

写操作仅有 `get_code`、`create_package`、`save_bom`、`set_bom_type`、`link_sku`、`repair_link`、`repair_orders`。每步只发一次，适配器必须禁用 HTTP 自动重试和跨来源重定向。回执为 `{confirmed:true}`，获取编码附带 `code`，创建附带 `goodsId`。创建固定使用编码分类 315、套餐分类 406，单件数量 1 也必须创建套餐。更新只保存原套餐 BOM，均须回读关联与 BOM 验收。

预览返回 `supportsUpdateOnly:true` 时，重新匹配可用 `confirmRematch:true` 和 `updateOnly:true` 限定为只更新原套餐明细。已一致行只读核验，未绑定行和已阻断行跳过并保留在未完成列表。有异常仍需显式确认 `skipConflicts:true`。旧组件遇到混合批次时不能自动执行。

桌面端匹配套餐不附带订单修复。普通匹配与重新匹配均忽略旧客户端附带的 `repairOrders:true`。适配器声明 `supports_order_repair` 时，预览返回 `alreadyIds`。单独提交 `repairOnly:true` 仅处理已一致的 SKU，跳过其余配置。`orderRepairCount` 按 ERP 已受理的 SKU 统计。回执不明时停止写入，核验套餐不会确认订单。

`match_direct/preview/status/detail/execute/recover/stop/clear/search` 为固定 JSONL 动作；预览完成后有效 30 分钟。状态按 50 项分页，完整 BOM 可按配置读取，避免大批量超过协议大小。队列冻结已保存配置和默认附加，`pendingStep` 先 fsync 到宿主指定的 `data/runtime/erp-matching` 再写 ERP；套餐写入结果未知时按店铺和 SKU、跨店套餐编号拦截冲突项，其他独立项可继续。限流、回执持久化失败和订单修复回执未知仍停止后续写入。取消执行会等当前套写入与回读结束。完成或取消后保留磁盘回执，`match_clear` 只清空内存状态。Worker 启动时进入空态，查询不建目录或锁。宿主只回收修改时间严格超过七天且已确认安全的终态回执，未决任务保留。

通过 `match_status(probeReviews:true)` 确认 `supportsReviewQueue` 后，原账号可用 `match_recover` 的 `reviewCommand` 列出待核验记录（`list`）、按原任务号、记录号和回执版本查看（`open`）。无子命令时仅回读远端，逐行核验成功后解除对应限制。仅当回执提供全批 `reviewTargets` 时可逐项选择，跨页全选限当前筛选，切换筛选清空选择。人工核对后用 `close_selected` 传原回执版本、任务号、记录号、`filter`、非空唯一 `selectedIds`（配置编号）及 `confirmed:true`，拒绝旧 `close` 和范围不符的请求，未选项继续保护。所选行记录原账号摘要、时间与原状态，保留提交证据，标记 `manual_closed`，不计入核验成功。清空面板、退出程序或切换账号都不会解除磁盘回执保护。

原直接匹配中断后，`recoveryProgress` 单列本轮只读核验结果，`remainingCount` 和 `filter:remaining` 只包含原批未触达行。原账号在“待核验 / 待继续记录”中打开任务，明确确认“继续剩余任务”后，桌面重新读取当前已保存配置并通过 `match_direct` 提交原编号、`resumeRevision` 及全部未处理快照。组件在锁内复核回执版本，沿用原店、原模式、原记录，反查绑定及共用套餐。没有保存版本的旧批不能直接续跑。只读核验不会提交续跑请求。

同一 `operation.lock` 由操作系统持有，库存/成本读取与匹配互斥；纯 Excel 读取器也使用此锁。密码和 Cookie 不写入队列。退出只关闭本进程 HTTP 客户端，不调用远端 logout。测试使用内存网关：`uv run --locked --with httpx python -m unittest discover -p 'test*.py'`，不登录或写入真实 ERP。

HTTP 只读请求核验配置域名和三个允许的路径，拒绝重定向、歧义、截断分页和超过 500 条结果。关闭会话只清理本机客户端，不调用远端登出。错误响应不透传原始异常、密码或 Cookie。环境检查仅报告适配器能力，不尝试登录或查询。

SQL 入口独立于网页 ERP，保留固定的只读查询及本机预览/确认应用协议。SQL 密码使用 Windows 当前用户 DPAPI，路径由宿主固定为 `data/sql-credentials.dpapi.json`，不会写入业务状态或公开配置；只有读取、规范化和输出大小检查均成功后才保存。公开配置中不要填写账号和密钥。

主程序升级保留本机组件、`integrations.json` 与 DPAPI 凭据。组件可在 Gitea 的 `erp-runtime-updates` 专用通道独立发布，公开客户端发行附件只包含主程序所需文件。

英特尔 NAS 工作台通过专用原生只读动作复用已保存的公司 SQL 连接，没有保存/清除凭据或写 ERP 的动作。原生文件选择器把工作簿交给 worker：含税成本按《主机成本表V2新_修复版.xlsb》「库存数据」M 列商品编号与 Z 列主机含税成本读取；报价仍按英特尔主机维护表「综合表」的 INTEL 文本 SPU/SKU 和 H 列到手价读取，保留摘要及行号。两者都只读取已保存的文件字节，解析后回读摘要，不执行 Excel 重算或回写。
