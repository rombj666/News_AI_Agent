// 启动前检查环境变量：缺什么就在日志里列出变量名（不打印值），然后停止启动。
// 这样在 Railway 上配置漏填时，部署日志会直接告诉你要补哪一项。
import { authSettings } from '../http/auth.js';
import { NewsConfigError, newsNowConfig } from '../http/news-setup.js';
import { validateNeonUrl } from '../db/neon.js';

type Env = Record<string, string | undefined>;

export type ServerFeatures = {liveNews:boolean;ai:boolean;push:boolean};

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
  if (!problems.length && !authSettings(env)) {
    problems.push('NEON_AUTH_BASE_URL / NEON_AUTH_COOKIE_SECRET(至少32位) / NEON_AUTH_ORIGIN(正式环境须为 https，且不带结尾斜线)');
  }
  if (useNeonDatabase) neonUrl(env,'DATABASE_URL',problems);

  const liveNews = env.WEB_LIVE_NEWS_ENABLED === 'YES';
  if (liveNews) {
    if (useNeonDatabase) { neonUrl(env,'COLLECTOR_DATABASE_URL',problems); neonUrl(env,'QUALITY_DATABASE_URL',problems); }
    try { newsNowConfig(env); } catch (error) {
      if (error instanceof NewsConfigError) problems.push(...error.fields); else problems.push('PUBLISHER_DATE_POLICIES_JSON');
    }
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
  return {problems:[...new Set(problems)],warnings,features:{liveNews,ai,push:pushSet.length === pushFields.length}};
}
