# 可选 ERP 辅助进程

公开工程保留 JSONL 协议、只读 SKU/BOM 查询与 SQL 读取功能。默认依赖全部来自公共 PyPI，不安装公司私有包，也不内嵌私有 ERP 程序。未安装可选运行时时，本地工作台仍可使用，ERP 操作返回 `ERP_RUNTIME_UNAVAILABLE`。

本机配置使用应用自己的 `data/integrations.json`，不能提交、打包进公开发行物或构建注入。示例地址仅为保留域名：

```json
{
  "version": 1,
  "cloud": {"envId": "example-env", "endpoint": "https://cloud.example.test"},
  "erp": {"domain": "https://erp.example.test/"}
}
```

缺少 `cloud` 时完全使用本地模式；缺少 `erp` 时 ERP 网页登录返回 `ERP_NOT_CONFIGURED`。两种地址都必须使用无账号、无查询参数的 HTTPS 根地址；页面不能自行替换地址。

Windows 工作台兼容手工安装在 `data/runtime/erp-worker.exe` 的旧组件。使用「一键安装组件」或「一键更新组件」后，主程序从 Gitea 独立组件通道下载签名 ZIP，验证成员白名单、长度和摘要，然后在所有 ERP 任务空闲时将新版本目录与 ERP 域名一并原子切换。工作台下次请求即使用新 worker。开发模式在未安装外部 worker 时可使用本目录 `.venv` 的 Python，执行 `main.py`。

```powershell
uv sync --directory services/erp-worker --locked
uv run --directory services/erp-worker --locked --with httpx==0.28.1 python -B -m unittest -v
pwsh -File tools/build-erp-worker.ps1
```

打包脚本使用每次独立的构建环境，默认输出到 `sandbox/erp-worker-build/<本次目录>/optional-runtime/erp-worker.exe`；不会修改已有私有 `.venv` 或主程序资源。可用 `-OutputPath` 指定本机可选运行时目标。公开构建不需要私有包；生成的通用 worker 中没有私有适配器，必须另行在本机安装。

通用 worker 从宿主选定的本机组件目录动态加载 `erp-adapter.py`。旧版目录为 `data/runtime`。适配器提供两个入口，`create_client(credentials, *, domain)` 与 `api_factories()`。前者返回包含 `user`、`client`、`_check_res` 的兼容会话对象，凭据仅留内存；必须在发送登录之前关闭 HTTP 重定向。后者返回网店商品、商品明细两个只读 API 工厂（兼容旧版第三个工厂但不调用），提供 `base_url`、`url`、`params()`。无 BOM 单品与匹配适配器共用 session.exact_product，按 id 查询 searchBasGoodsList.htm 并校验总数、编号、名称和套餐类型。适配器及其依赖由用户本机维护，禁止进入公开源码、依赖锁文件和发行包。

### 本机套餐匹配协议

价格页只在勾选后由用户触发预览，不在价格主表加载平台 SKU 状态。匹配复用同一内存会话；适配器另提供 `matching_gateway(session, *, domain)`，返回支持 `read(operation, payload, timeout)`、`write(operation, payload, timeout)` 的对象。通用 worker 不包含供应商 SDK、服务地址或供应商 API 参数。缺少此入口或可选包时返回 `PACKAGE_UNAVAILABLE`。

读取操作为 `platform_goods`、`refresh_product`、`find_packages`、`product_info`、`bom`、`package_links`、`search_goods`。平台行含 `shopId/spu/sku/name/onSale/goodsId`；列表含完整 `rows/total`。商品信息含 `goodsId/name/isPackage/code`；BOM 为 `items[{goodsId,qty}]`。适配器须核验全部分页，保留重复和失效 SKU 供通用层阻断；套餐名必须精确筛选。普通读取 20 秒，平台刷新 120 秒，读取和写入均不自动重试，405 或限流停止本批。

适配器可声明 `concurrent_reads = True` 和 `sku_package_search = True`。前者允许同一会话最多六个只读请求并发，后者支持 `find_packages({sku})` 跨分类返回候选（包括同名单品），由 worker 精确核对新旧两个名称。未声明按 SKU 搜索的新版适配器按两个全名查询。每次预览共用同店同 SPU 的完整查询，写前检查和写后回读均重新核验平台 SKU 与套餐。

桌面 `match_preview` 和 `match_execute` 都传 `matchingProtocol:2`，适配器声明 `matching_protocol = 2`。旧组合须先升级。按店铺、SPU、SKU 核对原绑定。未绑定时对店铺前缀和无前缀两种 AUTO 全名按商品编号去重。无候选新建，唯一同料套餐复用，非套餐或多候选阻断。

修改已有套餐前，`package_links({goodsId,code,shopId})` 按 ERP 商品编码反查跨店、全部状态的关联。适配器核对全部分页、权限异常和商品身份后回传 `goodsId/code/rows/total` 及 `complete:true`、`allStatuses:true`。每行包含 `goodsId/shopId/spu/sku/status`。缺权、返回不完整、漏掉已知绑定或接口失败均阻断。

- 有全店权限证据时，适配器返回 `allShops:true`。没有其他关联的已绑定重配只更新 BOM，未绑定的同名异料项为 `updateBind`，先核实保存后的明细再绑定。
- 只能证明当前账号可见数据完整时，适配器返回 `coverage:"visible"` 并省略 `allShops`。未发现其他关联的行标为 `review`，不推断套餐闲置。运营人员独立核对全店全部状态后，才能逐项提交 `scopeReview`，其中包含 `goodsId`、当前行 `confirmation` 和 `result:"allLinksListed"`。发现遗漏或无法核实时取消。
- 已知共用项为 `shared`，需提交该行 `confirmShared` 摘要。若同时需要人工核实，还须独立提交 `scopeReview`。两类行均跳过批量和后台执行，单项提交要求 `confirmRematch:true`。执行前重验账号、预览、目标明细、绑定、候选及影响范围。

预览默认允许更新已关联套餐的 BOM，历史调用可显式传 `mode: "normal"`。快照中有 `update` 或 `updateBind` 时执行必须携带 `confirmRematch: true`。状态支持按动作传入 `filter`，`actionCounts` 统计全批，`filteredTotal` 统计筛选后的总数。

会话声明 `supportsSkipConflicts: true` 时，混合预览可带有 `validationIssue` 的本地异常行，这些行不生成目标 BOM。组件将同店重复 SKU、单个 SPU 刷新失败和巡检发现的冲突按行保留。已知本批多个 SKU 共用同一套餐时，显示所有受影响的店铺和 SKU，反查漏项则阻断。任务状态中的 `conflictIds` 覆盖全批，不受翻页或筛选影响。

有冲突时，只有用户明确确认的 `match_execute` 才携带 `skipConflicts: true`。组件核对原任务、摘要、账号、有效期及原套餐更新确认，只处理冻结快照中的非冲突行。完成后返回 `partial`，`verifiedCount` 为已核验数，`skipped` 行保留原原因并计入 `unfinishedIds`。只读核验不会把跳过的配置算作成功。后台预览不得自动跳过冲突。

写操作仅有 `get_code`、`create_package`、`save_bom`、`set_bom_type`、`link_sku`、`repair_link`、`repair_orders`。每步只发一次，适配器必须禁用 HTTP 自动重试和跨来源重定向。回执为 `{confirmed:true}`，获取编码附带 `code`，创建附带 `goodsId`。创建固定使用编码分类 315、套餐分类 406，单件数量 1 也必须创建套餐。更新只保存原套餐 BOM，均须回读关联与 BOM 验收。

预览返回 `supportsUpdateOnly:true` 时，重新匹配可用 `confirmRematch:true` 和 `updateOnly:true` 限定为只更新原套餐明细。已一致行只读核验，全部未绑定和共用行跳过并保留在未完成列表。有异常仍需显式确认 `skipConflicts:true`。旧组件遇到混合批次时不能自动执行。

桌面端匹配套餐不附带订单修复。普通匹配与重新匹配均忽略旧客户端附带的 `repairOrders:true`。适配器声明 `supports_order_repair` 时，预览返回 `alreadyIds`。单独提交 `repairOnly:true` 仅处理已一致的 SKU，跳过其余配置。`orderRepairCount` 按 ERP 已受理的 SKU 统计。回执不明时停止写入，核验套餐不会确认订单。

`match_preview/status/detail/execute/recover/stop/clear/search` 为固定 JSONL 动作；预览完成后有效 30 分钟。状态按 50 项分页，完整 BOM 可按配置读取，避免大批量超过协议大小。队列冻结已保存配置和默认附加，`pendingStep` 先 fsync 到宿主指定的 `data/runtime/erp-matching` 再写 ERP；结果未知时停止本批写入，用户可只读核验、清空任务或重新预览。取消执行会等当前套写入与回读结束。完成或取消后保留磁盘回执，`match_clear` 只清空内存状态。Worker 启动时进入空态，查询不建目录或锁。宿主只回收修改时间严格超过七天且已确认安全的终态回执，未决任务保留。

同一 `operation.lock` 由操作系统持有，库存/成本读取与匹配互斥；纯 Excel 读取器也使用此锁。密码和 Cookie 不写入队列。退出只关闭本进程 HTTP 客户端，不调用远端 logout。测试使用内存网关：`uv run --locked --with httpx python -m unittest discover -p 'test*.py'`，不登录或写入真实 ERP。

HTTP 只读请求核验配置域名和三个允许的路径，拒绝重定向、歧义、截断分页和超过 500 条结果。关闭会话只清理本机客户端，不调用远端登出。错误响应不透传原始异常、密码或 Cookie。环境检查仅报告适配器能力，不尝试登录或查询。

SQL 入口独立于网页 ERP，保留固定的只读查询及本机预览/确认应用协议。SQL 密码使用 Windows 当前用户 DPAPI，路径由宿主固定为 `data/sql-credentials.dpapi.json`，不会写入业务状态或公开配置；只有读取、规范化和输出大小检查均成功后才保存。公开配置中不要填写账号和密钥。

主程序升级保留本机组件、`integrations.json` 与 DPAPI 凭据。组件可在 Gitea 的 `erp-runtime-updates` 专用通道独立发布，公开客户端发行附件只包含主程序所需文件。

英特尔 NAS 工作台通过专用原生只读动作复用已保存的公司 SQL 连接，没有保存/清除凭据或写 ERP 的动作。原生文件选择器把工作簿交给 worker：含税成本按《主机成本表V2新_修复版.xlsb》「库存数据」M 列商品编号与 Z 列主机含税成本读取；报价仍按英特尔主机维护表「综合表」的 INTEL 文本 SPU/SKU 和 H 列到手价读取，保留摘要及行号。两者都只读取已保存的文件字节，解析后回读摘要，不执行 Excel 重算或回写。
