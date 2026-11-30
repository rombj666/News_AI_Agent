# 架构说明

## 三个平台各自负责什么

| 平台 | 放什么 | 说明 |
| --- | --- | --- |
| **Vercel** | `web/` 静态网页 | 没有服务器代码。`web/vercel.json` 把所有 `/api/*` 请求转发到 Railway，浏览器始终只看到 Vercel 的网址 |
| **Railway** | Node 后端（仓库根目录） | 一个常驻进程，`npm start` 启动 `dist/server.js`，监听 Railway 提供的 `PORT` |
| **Neon** | Postgres 数据库 + Neon Auth | 数据库存业务数据；Neon Auth 存账号和密码，后端通过 `@neon/auth` 调用 |

### 为什么前端要经过 Vercel 转发，而不是直接请求 Railway？

登录状态保存在 HTTP-only Cookie 里。如果网页在 `xxx.vercel.app`、接口在 `xxx.up.railway.app`，这个 Cookie 对浏览器来说是「第三方 Cookie」，Safari 和新版 Chrome 会拦截，用户会一直登不进去。经过 Vercel 转发后，网页和接口在同一个网址，Cookie 就是第一方的，也不需要处理跨域（CORS）。

Vercel 等待后端开始回应的上限是 120 秒。搜索接口一开始就会先送出「已收录的相关报道」，再逐步送出进度和最终简报，所以不会碰到这个上限。

## 一次请求的流程

```
浏览器 POST /api/auth/signin
  → Vercel 转发 → Railway src/server.ts
  → src/http/auth.ts：检查 Origin = NEON_AUTH_ORIGIN（防跨站）→ 调用 Neon Auth → 写入登录 Cookie

浏览器 GET /api/web/latest
  → src/http/auth.ts：用 Cookie 向 Neon Auth 取当前用户
  → src/http/web-api.ts：
      provisionWebUser()  Neon 用户 → 本应用的用户 UUID（首次登录自动建档）
      以 news_runtime 角色连接 Neon，并在事务里设定 app.user_id
      → 数据库的行级安全（RLS）保证只能读写自己的数据

浏览器 POST /api/web/news/search（流式返回）
  → src/services/news-now.ts
      1. 先返回站内已收录的相关报道
      2. RSS + Brave 抓新报道（news_collector 角色）
      3. 去重、判断新鲜度、归成新闻组（news_quality 角色）
      4. OpenAI 排序 + 写简报，每次调用前先预留预算、结束后记账
      5. 返回简报
```

## 数据库角色

| 角色 | 谁用 | 能做什么 |
| --- | --- | --- |
| `neondb_owner` | 只在你电脑上跑 `npm run db:setup` 时用 | 建表、授权、设置用量上限。**不要放到 Railway** |
| `news_runtime` | Railway：`DATABASE_URL` | 读写用户自己的数据（受 RLS 限制） |
| `news_collector` | Railway：`COLLECTOR_DATABASE_URL` | 写入公共新闻与检索记录 |
| `news_quality` | Railway：`QUALITY_DATABASE_URL` | 去重与归类 |

后端每次连接都会检查自己不是超级用户、不拥有任何表，否则拒绝工作。

## 费用控制

- **每个用户的月预算**：`OPENAI_RANKING_…`、`OPENAI_DIGEST_…`、`RETRIEVAL_…`、`WEB_AI_…`（Railway 变量）。
- **全站月度上限**：存在数据库 `provider_resource_policies` 表，由 `npm run db:setup` 写入。没有这一项，即时搜索不会启动。
- 每次付费调用都会先写一条「预留」记录；结果不确定的调用会保留预留，不会被当成 0 元。

## 目前没有的功能

- 每日定时简报（原来依赖 Telegram，已移除；以后可改成给网页用户生成并推送）
- 找回密码、邮箱验证
- Flutter 原生应用、付费订阅
