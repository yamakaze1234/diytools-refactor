# DIY 配置工作台 Web Lite

复用桌面工作台的配置、价格、输出源、加购、库存和操作记录界面。用 NAS 本地账号登录，可访问的店铺出现在店铺选择器中。运营成员可按权限编辑，浏览成员可查看已授权店铺的配置、价格、库存和操作记录。浏览器以同源 Cookie 访问 Web 服务，NAS 令牌由服务端内存持有。

登录后直接进入配置总表。点击标题栏可编辑简称，回车或失焦保存至草稿，按 Escape 取消。Windows 用 Ctrl，macOS 用 Command 执行表格快捷键。顶部“更多”提供自动保存和编辑器缓存清理。

主机模板同时列出当前店铺的索引模板和 NAS 模板目录中的已保存模板。可在左栏打开、编辑、复制、导入或导出模板，在“维护 → 配置模板”恢复归档模板。机箱图库和图片导出使用桌面端。标准商品 JSON 和 WPS 功能在原链接入口。带图片引用的旧备份请在桌面端核对图片登记后导入；网页版支持无原图引用的旧备份。

## 构建和本地验证

```sh
pnpm install --frozen-lockfile
pnpm --filter @diytools/web-lite build
pnpm --filter @diytools/web-lite test
npm ci --prefix services/nas-api
pnpm --filter @diytools/web-lite test:browser
```

测试证书通过 OpenSSL 生成。Windows 可使用 Git for Windows 自带的 OpenSSL，也可用 `OPENSSL` 指定可执行文件。浏览器测试使用本地合成三店数据库，需要 Python 3 和 Playwright 浏览器。Windows 默认用已安装的 Edge，可设置 `PLAYWRIGHT_CHANNEL` 指定浏览器，设为空字符串时使用 `pnpm --filter @diytools/web-lite exec playwright install chromium` 安装的 Chromium。

## DPanel 部署

在已构建前端的仓库根目录执行以下命令生成独立镜像。将镜像导入目标 DPanel 所在主机，并创建 `diy-workbench-web` 项目，使用这里的 `compose.yaml`。

```sh
docker build -t diy-workbench-web:0.2.67 apps/web-lite
```

| 变量 | 示例 | 用途 |
| --- | --- | --- |
| `WEB_ORIGIN` | `https://workbench.example.com:19444` | 用户打开的固定 HTTPS 地址，端口也用于监听 |
| `WEB_LISTEN_HOST` | `127.0.0.1` | 该主机上的监听 IP，默认 `127.0.0.1` |
| `NAS_API_ORIGIN` | `https://nas-api.example.com:19443` | 现有 NAS API 的 HTTPS 地址 |
| `NAS_DEPLOYMENT_ID` | `workbench-example` | 现有 NAS API 对外声明的部署号 |

在 Compose 项目目录的 `tls/` 放入以下三个文件，通过模板以只读方式挂载。

- `web-cert.pem` 是 Web 地址的 TLS 证书及必要的中间证书。证书 SAN 须覆盖 `WEB_ORIGIN` 中的域名或 IP。
- `web-key.pem` 是该 Web 证书对应的私钥，授予容器运行用户读取权限。
- `nas-ca.pem` 是用于校验 NAS API 证书的 CA。浏览器访问 Web 使用不同 CA 时，客户端还需信任 Web CA。

在 DPanel 启动后访问固定地址的 `/healthz`，确认返回 `"mode":"web-lite"`，再用运营账号核对授权店铺和配置总表。容器采用 host 网络和只读根目录。进程重启后，浏览器需重新登录，已持久化的草稿可由同一成员和店铺恢复。

## 家用电脑连接

1. 先连接公司提供的 VPN 或局域网代理，在其配置中启用公司网段路由。浏览器使用系统代理时，按公司给定的代理地址设置。若公司网段已通过 VPN 直连，在系统代理中将 Web 主机加入绕过列表。浏览器地址使用完整的 `WEB_ORIGIN`，包括端口。
2. Windows 双击经管理员核对指纹的 `nas-ca.pem`（证书查看器无法识别扩展名时可将证书副本另存为 `.cer`）。在当前用户证书存储中导入到“受信任的根证书颁发机构”，重新打开浏览器。
3. macOS 打开“钥匙串访问”，将核对过的 CA 导入“登录”钥匙串。打开证书的“信任”，按公司证书要求将 SSL 设为“始终信任”，重新打开浏览器。
4. 使用该 CA 签发 Web 证书时，打开固定地址应显示受信任的 HTTPS 页面。若 Web 使用另一 CA，对该 CA 重复证书导入。
