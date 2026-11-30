# AI News Agent

个人 AI 新闻简报网站：用户登录后搜索新闻，系统从 RSS 和 Brave 找报道，去重归类后由 OpenAI（gpt-5.6-luna）写成带来源的简报；可以收藏、看历史、针对某条新闻提问。

## 架构

```
浏览器 ──► Vercel（web/ 静态网页）
              │  /api/*  原样转发（同一个网址，所以登录 Cookie 是第一方的）
              ▼
           Railway（本仓库根目录，Node 后端 src/server.ts）
              │
              ├─► Neon Auth   注册 / 登录 / 会话
              ├─► Neon Postgres   用户数据、新闻、简报、用量记账
              └─► 外部服务   RSS、Brave Search、OpenAI、Firebase 推送（可选）
```

详细说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，上线步骤见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## 文件夹地图

| 位置 | 作用 |
| --- | --- |
| `web/` | 前端（部署到 Vercel）。`app.js` 是整个网页的逻辑，`vercel.json` 设置把 `/api` 转发到 Railway |
| `src/server.ts` | 后端入口（部署到 Railway）：启动检查 → 连接数据库 → 处理 `/health`、`/api/auth/*`、`/api/web/*` |
| `src/http/` | 接口层：`auth.ts` 登录，`web-api.ts` 网页功能，`news-setup.ts` 组装即时搜索 |
| `src/services/` | 业务逻辑：`news-now.ts` 搜索→简报总流程，`news-assistant.ts` 详情与问答，`preferences.ts` 偏好，`identity.ts` 账号 |
| `src/retrieval/` | 抓新闻：RSS、Brave、发布日期核实、站内搜索 |
| `src/quality/` | 新鲜度判断、去重、把同一事件的报道归成一组 |
| `src/ai/`、`src/digest/` | 调用 OpenAI 排序和写简报；每次调用先预留预算再记账 |
| `src/db/` | 数据库连接（Neon / 本地 PGlite）、迁移执行、权限自检 |
| `src/adapters/firebase-push.ts` | Firebase 手机推送（可选） |
| `migrations/` | 数据库表结构（按编号执行，已执行过的不能修改） |
| `config/rss-sources.json` | RSS 来源清单 |
| `scripts/` | `db-setup.ts` 初始化数据库；`*-demo.ts` 离线演示；`*-live.ts` 手动实测 |
| `tests/` | 离线自动测试（不会调用真实付费接口） |
| `docs/archive/` | 旧阶段的文档（含已移除的 Telegram / Cloudflare 时期），仅供查阅 |

## 本机运行

需要 Node.js 22.12 以上。

```bash
npm install
cp .env.example .env      # Windows PowerShell：Copy-Item .env.example .env
# 至少填 NEON_AUTH_BASE_URL 和 NEON_AUTH_COOKIE_SECRET（见 .env.example【A】）
npm run dev
```

打开 http://localhost:3001 。本机默认使用项目里的本地数据库 `.local/news-web`，不会动到线上数据。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 本机开发（编译后启动，同时托管网页） |
| `npm run build` / `npm start` | Railway 用的编译与启动 |
| `npm run db:setup` | 初始化 / 升级 Neon 数据库（迁移、角色、用量上限、自检） |
| `npm run check` | TypeScript 类型检查 |
| `npm test` | 离线自动测试 |
| `npm run web:build` | 本机试构建前端到 `web/dist/` |
| `npm run demo` | 离线演示 |
| `npm run test:live:retrieval` 等 | 手动实测真实接口（会产生费用，需在 `.env` 里打开开关） |

## 环境变量

全部列在 [.env.example](.env.example)，按「Railway / Vercel / 本机」分组，每项都写了去哪里拿。后端启动时会检查，缺了什么会直接在日志里列出变量名。
