# 本机接入与新版认证

## NAS 正式版

正式客户端通过 NAS HTTPS 登录、读取和提交业务数据。首次设置页配置 NAS 地址和 TLS 信任。

NAS 地址和 CA 按内部交付说明配对。已有本地会话通过 NAS 续期，启用公司权限映射的客户端使用钉钉扫码。旧配置文件的 cloud 字段不参与认证，保留原文件及 ERP 设置。

## 可选 ERP 接入

工作台从数据目录的 `integrations.json` 读取 ERP 配置，见 [示例](integrations.example.json)。使用版本 1，`erp.domain` 仅允许无账号、参数和片段的 HTTPS 根地址。真实配置不得提交。未配置时不启用相应 ERP 接口。

## ERP 操作入口

日常读取与确认应用从工作台“ERP 同步”进入，同窗提供 ERP 库存/成本和核算成本来源。旧“更多 → ERP 环境”入口已移除；运行时、只读接口和本机凭据仍保留。首次旧数据迁移从登录接入流程执行，不再从“更多”菜单进入。

## ERP 可选运行时

Windows 正式版仅从本机 `data/runtime/erp-worker.exe` 启动可选运行时，不内嵌私有公司包，不从页面指定路径，不自动下载安装。开发模式可回退到 `services/erp-worker/.venv` 的 Python，运行公开的通用 JSONL 服务。

通用 worker 的本机适配器放在 `data/runtime/erp-adapter.py`，提供 `create_client(credentials, *, domain)` 与 `api_factories()`。详细协议与通用构建命令见 [ERP worker 说明](../services/erp-worker/README.md)。私有适配器及其依赖只由使用者在本机安装；公共锁文件不引用私有 Git 仓库。

ERP 与 SQL 凭据分别走内存会话与本机 Windows DPAPI。账号、密码、Cookie、业务数据都不属于 `integrations.json`。保留既有 `data/sql-credentials.dpapi.json` 封套即可继续本机自动填入，不解密写入公开文件。

## 既有本机升级

升级前，在用户明确选择的便携目录中准备对应版本的可选 worker 与本机 `integrations.json`，确认复制摘要一致，再替换主程序。既有冻结 worker 可以作为本机外部运行时继续使用；它的私有代码和配置不进入公开发行资产。当前使用 EXE、SQL 封套、SQLite 与原图不得因源码公开被覆盖或移走。

公开发布资产只包含通用主程序和公共资源。准备现有公司接入的文件、脚本和报告应始终留在私有沙箱与用户本机数据目录，不复制到上传工作树。

## 输出源与店铺同步范围

所有店铺的输出源均全局同步，包含展示名称、加购说明和选配资料。同步店铺选择仅控制配置、模板和店铺设置，不需要为了更新输出源勾选其他店铺。升级后会补拉此前遗漏的输出源；服务端未支持该范围时会提示更新服务，不会跳过数据。
