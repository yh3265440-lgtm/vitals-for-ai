# Vitals for AI 服务端

[English](README.md) | 简体中文

[Vitals for AI](https://health.nagakaze.com/) iPhone App 背后的服务端。App 把 Apple 健康数据的每日汇总加密后发到这里，服务端再通过带登录（OAuth）的远程 MCP 接口回答 ChatGPT、Claude 等 AI 应用的请求。

大多数人直接用官方托管的服务，用不到这个仓库。如果你希望健康数据留在自己掌控的基础设施上，可以自己部署一份。

## 需要准备

- 一个 Cloudflare 账号。
- 一个 GitHub 账号（用部署按钮时需要，它会把这个仓库复制到你的账号下）。
- App Store 里的 Vitals for AI App。

包含 App 端操作的分步教程：<https://health.nagakaze.com/self-host>

## 部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mengchangfeng/vitals-for-ai-server)

按钮会把这个仓库复制到你的 GitHub 账号，创建数据库和键值存储，然后部署。设置页上的名称保持默认即可，不需要填任何密钥。完成后，你的服务器地址类似 `https://vitals-for-ai.<你的子域名>.workers.dev`。

地址在哪里看：在 Cloudflare 控制台打开 **Workers & Pages › vitals-for-ai › Domains**，**Worker URL** 下 **Production** 那一行就是你的地址，前面加上 `https://`。右边的开关要保持打开，关掉后这个地址就不能访问了。部署日志末尾也会打印这个地址。

也可以用终端：

```bash
git clone https://github.com/mengchangfeng/vitals-for-ai-server && cd vitals-for-ai-server
npm install
npx wrangler login
npm run deploy
```

需要 Node.js 22.12 或更高版本。`wrangler.official.jsonc` 和 `npm run deploy:official` 是给官方服务 health.nagakaze.com 用的，不用管。

检查是否成功：在浏览器里打开 `<你的地址>/v1/meta`，应该看到：

```json
{"service":"vitals-for-ai","api_version":1,"single_user":false}
```

## 让 App 连到你的服务器

1. 在 App 里打开 **设置 › 服务器**，选择 **你自己的服务器**。
2. 填入服务器地址，例如 `https://vitals-for-ai.example.workers.dev`，然后确认。
3. 通过 Apple 登录。
4. 像平常一样添加连接。给 AI 应用填的地址是你的服务器地址后面加上 `/mcp`。

切换服务器不会迁移任何东西。原服务器上的数据和连接会留在那里，直到你切回去或删除那个账号。

## 设置项

设置项在 `wrangler.jsonc` 的 `vars` 里。请在你自己那份仓库的这个文件里修改，然后重新部署；只在控制台里改的值会被下一次部署覆盖。

| 名称 | 默认值 | 含义 |
|---|---|---|
| `SINGLE_USER` | `"false"` | 任何装了 App 并且知道你服务器地址的人都能在上面建账号。各账号互相独立，看不到彼此的数据。改成 `"true"` 可以把服务器锁定给第一个登录的人。 |
| `APPLE_BUNDLE_ID` | `com.nagakaze.health` | 登录令牌必须来自 App Store 版 App。保持不变。 |
| `PUBLIC_HOST` | 未设置 | 如果绑定了自定义域名，把它设成不带协议的域名，例如 `health.example.com`，其他地址就不再响应。删掉并重新部署即可恢复。 |

## 更新

把最新改动拉到你的副本里，再部署一次：

```bash
git remote add upstream https://github.com/mengchangfeng/vitals-for-ai-server   # 只需一次
git pull upstream main
git push          # 按钮部署：GitHub 副本有变化时 Cloudflare 会自动重新部署
npm run deploy    # 终端部署
```

数据库会在第一次使用时自动升级。

App 会检查服务器版本（`GET /v1/meta`），服务器太旧时会提示你。

## 这台服务器能看到什么

自己部署前请清楚这意味着什么：

- 汇总数据加密存储。密钥在 iPhone 上生成，不保存在服务器上。
- 批准一个连接时，这个连接会得到一份密钥副本，它被再次加密，只有持有该连接令牌的一方才能打开。回答请求时，服务器会在内存里解密你共享的那些类别。这不是端到端加密。
- 谁控制 Cloudflare 账号，谁就控制这台服务器。请给这个账号开启两步验证。
- 不要设置 `DEV_AUTH_SECRET`。它会开启一个只用于本地测试的登录入口。

## 开发

```bash
npm run dev                      # 本地服务，http://localhost:8787
node scripts/e2e.mjs             # 模拟手机、浏览器和 AI 客户端跑一遍完整流程
npm run typecheck
```

本地测试需要一个 `.dev.vars` 文件：

```
DEV_AUTH_SECRET=local-dev-secret
SINGLE_USER=false
```

## 许可证

MIT。Vitals for AI 由个人开发者李东风（Nagakaze）开发。安全问题请私下发到 support@nagakaze.com。
