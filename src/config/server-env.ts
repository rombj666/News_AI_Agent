// 启动前检查环境变量：缺什么就在日志里列出变量名（不打印值），然后停止启动。
// 这样在 Railway 上配置漏填时，部署日志会直接告诉你要补哪一项。
import { authSettings } from '../http/auth.js';
import { NewsConfigError, newsNowConfig } from '../http/news-setup.js';
import { validateNeonUrl } from '../db/neon.js';

type Env = Record<string, string | undefined>;

/** 逐项说明 Neon Auth 三个变量哪里不对（只描述格式，不打印值）。 */
function authProblems(env:Env):string[] {
  const out:string[] = [];
  const raw = (name:string) => env[name] ?? '';
  const quoted = (name:string) => /^\s*["']|["']\s*$/.test(raw(name));
  try {
    const url = new URL(raw('NEON_AUTH_BASE_URL').trim());
    if (quoted('NEON_AUTH_BASE_URL')) out.push('NEON_AUTH_BASE_URL(去掉前后的引号)');
    else if (url.protocol !== 'https:') out.push('NEON_AUTH_BASE_URL(须以 https:// 开头)');
    else if (!url.hostname.includes('.neonauth.') || !url.hostname.endsWith('.neon.tech')) out.push('NEON_AUTH_BASE_URL(须为 Neon 控制台 Auth 页的 Auth URL，网域含 .neonauth. 并以 .neon.tech 结尾)');
    else if (url.search || url.hash || url.username || url.password) out.push('NEON_AUTH_BASE_URL(不要带 ? 或 # 后面的部分)');
  } catch { out.push('NEON_AUTH_BASE_URL(不是有效网址)'); }
  if (quoted('NEON_AUTH_COOKIE_SECRET')) out.push('NEON_AUTH_COOKIE_SECRET(去掉前后的引号)');
  else if (raw('NEON_AUTH_COOKIE_SECRET').trim().length < 32) out.push('NEON_AUTH_COOKIE_SECRET(至少 32 位)');
  try {
    const value = raw('NEON_AUTH_ORIGIN').trim();
    const url = new URL(value);
    if (quoted('NEON_AUTH_ORIGIN')) out.push('NEON_AUTH_ORIGIN(去掉前后的引号)');
    else if (url.protocol !== 'https:' && url.hostname !== 'localhost') out.push('NEON_AUTH_ORIGIN(须以 https:// 开头)');
    else if (url.origin !== value) out.push(`NEON_AUTH_ORIGIN(只填网址本身，结尾不要 / 或路径，应为 ${url.origin})`);
  } catch { out.push('NEON_AUTH_ORIGIN(不是有效网址，例：https://news-ai-agent-web.vercel.app)'); }
  return out.length ? out : ['NEON_AUTH_BASE_URL / NEON_AUTH_COOKIE_SECRET / NEON_AUTH_ORIGIN(格式不符)'];
}

export type ServerFeatures = {feed:boolean;liveNews:boolean;ai:boolean;push:boolean};

const neonUrl = (env:Env, name:string, problems:string[]) => {
  try { validateNeonUrl(env[name]); } catch { problems.push(name); }
};

/**
 * local=true：本地开发（npm run dev）。数据库默认用项目里的本地 PGlite，
 * 登录网址自动设为 http://localhost:端口。
 * local=false：正式环境（Railway）。所有必填项都要齐全。
 */
export function checkServerEnv(env:Env, local:boolean):{problems:string[];warnings:string[];features:ServerFeatures} {
  const problems:string[] = [];
  const warnings:string[] = [];
  const useNeonDatabase = !local || env.WEB_LOCAL_DATABASE === 'NO';

  for (const name of ['NEON_AUTH_BASE_URL','NEON_AUTH_COOKIE_SECRET','NEON_AUTH_ORIGIN']) if (!env[name]?.trim()) problems.push(name);
  if (!problems.length && !authSettings(env)) problems.push(...authProblems(env));
  if (useNeonDatabase) neonUrl(env,'DATABASE_URL',problems);

  const liveNews = env.WEB_LIVE_NEWS_ENABLED === 'YES';
  if (liveNews) {
    if (useNeonDatabase) { neonUrl(env,'COLLECTOR_DATABASE_URL',problems); neonUrl(env,'QUALITY_DATABASE_URL',problems); }
    try { newsNowConfig(env); } catch (error) {
      if (error instanceof NewsConfigError) problems.push(...error.fields); else problems.push('PUBLISHER_DATE_POLICIES_JSON');
    }
  }
  // 推荐流是核心功能：需要两条后台数据库连接和 OpenAI key（生成卡片、翻译标题）。
  const feed = env.FEED_ENABLED === 'YES';
  if (feed) {
    if (useNeonDatabase && !liveNews) { neonUrl(env,'COLLECTOR_DATABASE_URL',problems); neonUrl(env,'QUALITY_DATABASE_URL',problems); }
    if (!env.OPENAI_API_KEY?.trim()) problems.push('OPENAI_API_KEY');
    if (env.FEED_INTERVAL_MINUTES && !/^\d{2,3}$/.test(env.FEED_INTERVAL_MINUTES)) problems.push('FEED_INTERVAL_MINUTES(10–180 的整数)');
  }
  const ai = env.WEB_AI_ENABLED === 'YES';
  if (ai) {
    if (!env.OPENAI_API_KEY?.trim()) problems.push('OPENAI_API_KEY');
    if (!/^[1-9]\d{0,12}$/.test(env.WEB_AI_MONTHLY_BUDGET_NANODOLLARS ?? '')) problems.push('WEB_AI_MONTHLY_BUDGET_NANODOLLARS');
  }
  const pushFields = ['FIREBASE_PROJECT_ID','FIREBASE_SERVICE_ACCOUNT_EMAIL','FIREBASE_PRIVATE_KEY'];
  const pushSet = pushFields.filter(name => env[name]?.trim());
  if (pushSet.length && pushSet.length < pushFields.length) {
    warnings.push(`手机推送未启用：还缺 ${pushFields.filter(name => !pushSet.includes(name)).join(', ')}`);
  }
  if (env.WEB_ADMIN_USER_IDS?.trim()) {
    try { if (!Array.isArray(JSON.parse(env.WEB_ADMIN_USER_IDS))) throw Error(); }
    catch { problems.push('WEB_ADMIN_USER_IDS(须为 JSON 数组，例如 ["uid"])'); }
  }
  return {problems:[...new Set(problems)],warnings,features:{feed,liveNews,ai,push:pushSet.length === pushFields.length}};
}
