// 即时新闻搜索的组装：读取预算/Brave 配置，把 RSS、Brave、OpenAI 和三个数据库角色接到 createNewsNow。
import { z } from 'zod';
import { LUNA_MODEL } from '../config/index.js';
import { modelLimitsSchema } from '../ai/metered.js';
import { braveConfig, BraveConfigError } from '../retrieval/brave-config.js';
import { BraveRetriever } from '../retrieval/brave.js';
import { RssRetriever } from '../retrieval/rss.js';
import { createNewsNow } from '../services/news-now.js';
import type { Database } from '../db/database.js';
import type { LanguageModel } from '../domain/ports.js';
import type { RssSource } from '../retrieval/sources.js';
import { logBraveHttpDiagnostic, type Fetcher } from '../retrieval/http.js';
import { publicationPolicies } from '../retrieval/publisher-access.js';

type Env = Record<string, string | undefined>;

/** 缺少或填错的变量名（只报名字，不报值）。 */
export class NewsConfigError extends Error {
  constructor(public readonly fields: string[]) { super(`Required/invalid news fields: ${fields.join(', ')}`); }
}

/** OpenAI 排序与简报生成各自的月预算和单次 token 上限。 */
export function newsLimits(env: Env) {
  const money = z.string().regex(/^[1-9]\d{0,12}$/);
  const parsed = z.object({
    OPENAI_API_KEY: z.string().trim().min(1),
    OPENAI_MODEL: z.literal(LUNA_MODEL).default(LUNA_MODEL),
    OPENAI_RANKING_MONTHLY_BUDGET_NANODOLLARS: money,
    OPENAI_DIGEST_MONTHLY_BUDGET_NANODOLLARS: money,
    MAX_INPUT_TOKENS: z.coerce.number().int().min(1024).max(100000).default(12000),
    MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(16000).default(2000),
  }).safeParse(env);
  if (!parsed.success) throw new NewsConfigError([...new Set(parsed.error.issues.map(issue => String(issue.path[0])))]);
  const p = parsed.data;
  const limits = (budget: string) => modelLimitsSchema.parse({
    monthlyBudgetNanodollars: BigInt(budget), maxInputTokens: p.MAX_INPUT_TOKENS,
    maxOutputTokens: p.MAX_OUTPUT_TOKENS, budgetScope: 'job_type',
  });
  return {
    rankingLimits: limits(p.OPENAI_RANKING_MONTHLY_BUDGET_NANODOLLARS),
    digestLimits: limits(p.OPENAI_DIGEST_MONTHLY_BUDGET_NANODOLLARS),
  };
}

/** 即时搜索需要的全部配置；任何一项缺失都抛出 NewsConfigError，列出变量名。 */
export function newsNowConfig(env: Env) {
  const missing: string[] = [];
  let limits: ReturnType<typeof newsLimits> | undefined;
  let brave: ReturnType<typeof braveConfig> | undefined;
  try { limits = newsLimits(env); } catch (error) { if (error instanceof NewsConfigError) missing.push(...error.fields); else throw error; }
  try { brave = braveConfig(env); } catch (error) { if (error instanceof BraveConfigError) missing.push(...error.fields); else throw error; }
  if (!limits || !brave) throw new NewsConfigError(missing);
  return { ...limits, brave, publicationVerification: { policies: publicationPolicies(env) } };
}

export function configuredNewsNow(env: Env, db: { runtime: Database; collector: Database; quality: Database },
  model: LanguageModel, sources: RssSource[], fetcher: Fetcher = (url, init) => globalThis.fetch(url, init), unlimitedWebBrave = false) {
  const config = newsNowConfig(env);
  return createNewsNow({
    db: db.runtime, collector: db.collector, quality: db.quality, model, unlimitedWebBrave,
    brave: new BraveRetriever(config.brave.key, fetcher, undefined, logBraveHttpDiagnostic), braveLimits: config.brave.limits,
    rss: sources.map(source => ({ retriever: new RssRetriever(source, fetcher), request: { source, category: source.category, limit: 30 } })),
    rankingLimits: config.rankingLimits, digestLimits: config.digestLimits, publicationVerification: config.publicationVerification,
  });
}
