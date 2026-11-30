# AI 助手工作守则（News AI Agent）

项目目录：`C:\Users\rombj\Downloads\News_AI_Agent`。开始前先读 `README.md`、`docs/ARCHITECTURE.md`。

## 架构（2026-11-30 起）

- 前端：`web/` 静态网页，部署到 **Vercel**；`/api/*` 经 `web/vercel.json` 转发到后端。
- 后端：仓库根目录的 Node + TypeScript，入口 `src/server.ts`，部署到 **Railway**。
- 数据库与登录：**Neon** Postgres + Neon Auth。
- Telegram、Cloudflare Workers、ChatGPT Sites、每日定时简报已移除；旧文档在 `docs/archive/`，只作历史参考。

## 规则

- 生成模型只用 OpenAI `gpt-5.6-luna`，不得悄悄换模型。新闻检索用 RSS 优先、Brave 补充；不用 OpenAI 网页搜索。
- 私人数据按用户隔离：所有用户数据查询都通过 `asUser()`；线上请求只能用受限角色（`news_runtime` 等），不能用表拥有者或超级用户。
- 每次付费调用都要记账；「用量未知」与「0」要区分；金额用整数（nanodollar）。默认测试不得调用真实付费接口。
- 永久性设置修改必须先预览、再确认，并校验归属、过期和版本。
- 校验所有配置和外部输入；日志里不得出现密钥、连接串、私人消息或第三方接口的响应正文。
- 数据库结构只能新增编号迁移（`migrations/`），不得修改已执行过的迁移。
- 新环境变量要同时更新 `.env.example`（写清楚放在哪个平台、去哪里拿）和 `src/config/server-env.ts` 的启动检查。
- 改完运行 `npm run check` 和 `npm test`；改前端时用 `npm run dev` 实际打开页面检查。
- 报告实际测试过的状态，不要把计划中的功能说成已完成。
- 不得提交 `.env`、凭据、本地数据库（`.local/`）或构建产物（`dist/`）。
