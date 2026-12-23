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

## 推荐流（核心功能，FEED_ENABLED=YES）

```
后台每 30 分钟（src/feed/job.ts）
  RSS 抓取（免费，Brave 不用于后台）→ 去重归类 → 写进新闻池 feed_cards
  → 翻译普通卡片标题（一次最多 40 条）→ 预先生成最热门的 AI 卡片（每国每天 30 张）

用户打开推荐流 GET /api/web/feed（src/feed/feed.ts）
  按用户的推荐国家（MY / WORLD）、主题和排除词排序，跳过看过的，一次 10 张
  免费版每天前 8 张给 AI 卡片，之后给普通卡片（翻译标题 + 原文摘要）；会员全部 AI
  还没生成的 AI 卡片：每页最多当场生成 2 张，其余这次先给普通卡片
  自己国家的新内容看完 → exhausted=true，并从两个新闻池、7 天内补满
```

- **每条新闻只生成一次 AI 卡片**（中文 / English / BM 一起），所有用户共用。每多一个用户，AI 成本是 0。
- **每国每天最多生成 200 张**（`DAILY_CARD_CAP`），预先生成 30 张（`DAILY_PREGENERATE`），都在 `src/feed/cards.ts`。
- 新闻池国家：RSS 来源的 `category` 是 `malaysia` 的归马来西亚，其余归全世界。要增加马来西亚新闻，就在 `config/rss-sources.json` 加 category 为 `malaysia` 的来源。
- 卡片生成和标题翻译记为「共享」用量（不属于任何用户），一样受数据库全站上限约束。
- 每张 AI 卡片里的数字都必须在原文里出现过，否则删掉那一点；标题有对不上的数字就整张作废。

## 方案与每日额度（src/feed/quota.ts）

| | 免费版 | 会员 |
| --- | --- | --- |
| 推荐流 AI 卡片 | 每天 8 张 | 不限 |
| 搜索 | 每天 1 次 | 每天 5 次 |
| 问 AI | 每天 3 次 | 每天 5 次 |

- 日期按用户时区算。同一个 requestId 重发不重复扣；Brave / OpenAI 出错会退回额度。
- 会员资格存在 `user_entitlements`，只由付款回调写入（订阅功能做好后接上）。
- 搜索时 Brave 按用户的推荐国家：马来西亚 = `country=MY`，全世界 = `country=ALL`。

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

- 推荐流的前端页面（后端 API 已有）、卡片详情页的收藏与问 AI
- 搜索先查新闻池、跨用户共享搜索结果
- 每日推送通知、找回密码、邮箱验证
- 手机 App、付费订阅与广告
