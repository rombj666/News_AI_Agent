# 上线步骤：GitHub → Neon → Railway → Vercel

按顺序做一遍即可。每一步做完都有「检查」，确认通过再往下走。

先决定两个名字，后面会反复用到：

- **Vercel 项目名**，例如 `ai-news-agent`。网站网址通常就是 `https://ai-news-agent.vercel.app`（名字被占用时 Vercel 会给你别的网址，以 Vercel 显示的为准）。
- **Railway 后端网域**，在第 3 步生成，形如 `news-ai-agent-production.up.railway.app`。

---

## 1. 推送代码到 GitHub

在项目文件夹打开终端：

```bash
npm install          # 更新依赖锁文件（这次移除了几个不用的依赖）
npm run check        # 类型检查
npm test             # 离线测试，应全部通过
git checkout -b web-launch
git add -A
git status           # 确认列表里没有 .env、.local/、dist/
git commit -m "Restructure for Vercel + Railway + Neon; remove Telegram and Cloudflare"
git push -u origin web-launch
```

确认推送成功后，可以在 GitHub 上开 Pull Request 合并到 `main`；也可以先让 Railway / Vercel 部署 `web-launch` 分支试运行。

**检查**：GitHub 上能看到 `src/server.ts`、`web/vercel.json`、`docs/DEPLOYMENT.md`，看不到 `.env`。

---

## 2. Neon：数据库和登录

### 2.1 登录服务（Neon Auth）

1. Neon 控制台 → 你的项目 → 选择要上线的分支（目前是 `production`）→ **Auth**。
2. 确认 Auth 已启用，复制 **Auth URL** → 这就是 `NEON_AUTH_BASE_URL`。
3. 在 Auth 的可信网域设置（Trusted domains）里加入你的 Vercel 网址，例如 `https://ai-news-agent.vercel.app`。

### 2.2 初始化数据库（在你自己电脑上做）

1. Neon 控制台 → **Connect** → 角色选 `neondb_owner` → 复制连接串。
2. 打开项目里的 `.env`，在【G】填：
   - `MIGRATION_DATABASE_URL` = 上一步的连接串
   - `DB_RUNTIME_PASSWORD`、`DB_COLLECTOR_PASSWORD`、`DB_QUALITY_PASSWORD`：各运行一次下面的命令生成
     `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`
   - 如果要开即时搜索：`OPENAI_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS`、`BRAVE_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS`（全站每月上限，1 美元 = 1000000000）
3. 运行：

   ```bash
   npm run db:setup
   ```

4. 它会打印三条连接串的格式。把 `<密码>` 换成你刚才生成的密码，填回 `.env` 的 `DATABASE_URL`、`COLLECTOR_DATABASE_URL`、`QUALITY_DATABASE_URL`，**再运行一次** `npm run db:setup`。

**检查**：第二次运行最后出现三行 `✓ … 检查通过`。

> 以后再运行 `npm run db:setup`（例如有新的数据库迁移）**不会换密码**，Railway 里的连接串不用改。要换某个密码时，才在 `.env` 填对应的 `DB_*_PASSWORD`。

### 2.3 设置全站开销上限（推荐流和搜索都需要）

Neon → SQL Editor 运行（目前：OpenAI 每月 $20、Brave 每月 $15）：

```sql
INSERT INTO provider_resource_policies VALUES
  ('openai', 20000000000, 60, 4, 2),
  ('brave',  15000000000, 50, 2, 1)
ON CONFLICT (provider) DO UPDATE SET monthly_budget_nanodollars = EXCLUDED.monthly_budget_nanodollars;
```

到了上限，系统会自动停止付费调用：推荐流改给普通卡片，搜索会提示暂时不可用。

> 如果出现「数据库里已有 users 表，但没有迁移记录」：说明这个数据库被别的方式建过表。为避免覆盖，请在 Neon 新建一个分支或数据库，用它的 owner 连接串重来。

---

## 3. Railway：后端

1. Railway → **New Project** → **Deploy from GitHub repo** → 选这个仓库，分支选 `web-launch`（或合并后的 `main`）。
2. 服务 → **Settings**：
   - Root Directory：留空（仓库根目录）
   - Build Command：`npm run build`
   - Start Command：`npm start`
   - Healthcheck Path：`/health`
   - Networking → **Generate Domain**，记下网域（例如 `news-ai-agent-production.up.railway.app`）
3. 服务 → **Variables**，照 `.env.example` 填：
   - 必填【A】：`NEON_AUTH_BASE_URL`、`NEON_AUTH_COOKIE_SECRET`、`NEON_AUTH_ORIGIN`（= Vercel 网址，例如 `https://ai-news-agent.vercel.app`）
   - 必填【B】：`DATABASE_URL`
   - **推荐流（核心）**：加 `FEED_ENABLED=YES`、`OPENAI_API_KEY`，以及【B】的另外两条连接串 `COLLECTOR_DATABASE_URL`、`QUALITY_DATABASE_URL`
   - 要 AI 问答再加【C】；要即时搜索再加【D】；要推送再加【E】
   - **不要**把【G】（owner 连接串、角色密码）放到 Railway
4. 重新部署（Deploy）。

**检查**：
- Deploy Logs 出现 `News AI Agent API 已启动` 和一行功能开关状态。
- 浏览器打开 `https://<Railway 网域>/health`，看到 `{"status":"ok",...}`。
- 如果日志是 `启动失败：以下环境变量缺少或无效 → …`，照着列出的变量名补上即可。

---

## 4. Vercel：前端

1. 打开 `web/vercel.json`，把 `YOUR-RAILWAY-DOMAIN.up.railway.app` 换成第 3 步的 Railway 网域，提交并推送：

   ```bash
   git add web/vercel.json
   git commit -m "Point Vercel /api rewrite to Railway"
   git push
   ```

2. Vercel → **Add New… → Project** → 导入这个仓库：
   - Project Name：你在开头决定的名字
   - **Root Directory：`web`**
   - Framework Preset：Other（`vercel.json` 已写好构建命令，不需要改）
   - Environment Variables：只有要手机推送才填【F】的两项
3. Deploy。

**检查**：
- 打开 Vercel 给的网址，能看到首页。
- 打开 `https://<Vercel 网址>/api/auth/config`，看到 `{"enabled":true}` —— 说明转发到 Railway 成功。
- 如果 Vercel 实际网址和你填在 Railway `NEON_AUTH_ORIGIN`、Neon 可信网域里的不一样，把那两处改成实际网址，Railway 重新部署。

> 构建失败并提示「请把 web/vercel.json 里的 YOUR-RAILWAY-DOMAIN 换成…」：第 1 小步还没改或还没推送。

---

## 5. 上线验收

用两个不同邮箱各走一遍：

1. 注册 → 登录 → 刷新页面仍是登录状态 → 退出 → 重新登录
2. （开了即时搜索）搜索一条真实新闻，先看到相关报道，再看到带来源的 AI 简报
3. 收藏一条 → 刷新 → 「收藏」里还在
4. 用另一个账号登录，看不到第一个账号的收藏和历史
5. 手机浏览器打开同一网址，重复 1 和 3

---

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 登录时提示「请从应用的登录网址打开此页」 | 浏览器网址和 Railway 的 `NEON_AUTH_ORIGIN` 不一致。改成完全相同的网址（https、无结尾斜线），重新部署 |
| Vercel 预览网址（带随机字符的）登录不了 | 正常：登录只对 `NEON_AUTH_ORIGIN` 这一个网址开放。请用正式网址测试 |
| 登录提示「Neon 登录服务暂时不可用」 | 检查 `NEON_AUTH_BASE_URL`；确认 Neon 可信网域里有 Vercel 网址 |
| 页面提示「暂时无法连接新闻服务」 | 看 Railway 日志；多半是 `DATABASE_URL` 密码不对或 `db:setup` 没跑完 |
| Railway 日志「数据库里还没有 OpenAI/Brave 的用量上限」 | 开了即时搜索但没设全站上限：在【G】填两个 `*_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS` 后再跑 `npm run db:setup` |
| 搜索提示「Brave API 达到套餐配额」 | Brave 套餐的额度或频率上限，需要在 Brave 控制台升级或等待重置 |
