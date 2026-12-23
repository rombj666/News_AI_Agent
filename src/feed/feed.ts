// 推荐流：从共享新闻池里按用户的主题、国家和反馈排序，每次给 10 张。
// 免费版每天前 8 张是 AI 卡片，之后是普通卡片（翻译过的标题 + 原文摘要）；会员全部是 AI 卡片。
import { asUser, type Database } from '../db/database.js';
import { readPreferences } from '../services/preferences.js';
import { safeImageUrl } from '../retrieval/images.js';
import type { Preferences } from '../domain/preferences.js';
import { feedLanguage, topicIdOf, topicName, TOPIC_IDS, type FeedLanguage } from './topics.js';
import { PLAN_LIMITS, consumeQuota, localDay, quotaUsage, userPlan, type Plan } from './quota.js';
import type { CardDocument } from './cards.js';

/** 按需生成卡片（由后端注入，背后是 collector 数据库 + OpenAI）。 */
export type CardGenerator = (cardId: string) => Promise<string>;

export type CardRow = {
  id: string; country: 'MY' | 'WORLD'; article_ids: string[]; original_title: string; published_at: Date; source_count: number;
  hot_score: number; topics: string[]; title_translations: Record<string, string>; ai_status: string; ai_document: CardDocument | null;
};
type ArticleRow = { id: string; title: string; source_name: string; canonical_url: string; published_at: Date | null; description: string; image_url: string | null };

export const CARD_COLUMNS = `c.id,c.country,c.article_ids,c.original_title,c.published_at,c.source_count,c.hot_score,c.topics,
  c.title_translations,c.ai_status,c.ai_document`;

export type FeedSource = { name: string; url: string; publishedAt: string | null; preview?: string };
export type FeedItem = {
  id: string; kind: 'ai' | 'plain'; country: 'MY' | 'WORLD'; section: string | null; topics: string[]; reason: string; publishedAt: string;
  headline: string; originalTitle: string; imageUrl: string | null; sources: FeedSource[];
  points?: string[]; whyItMatters?: string; snippet?: string; saved?: boolean; feedback?: 'more' | 'less' | null;
};

const reasons: Record<FeedLanguage, { follow: (t: string) => string; hot: string; country: string }> = {
  zh: { follow: (t) => `你关注「${t}」`, hot: '今日热门', country: '马来西亚新闻' },
  en: { follow: (t) => `You follow ${t}`, hot: 'Trending today', country: 'Malaysia news' },
  ms: { follow: (t) => `Anda ikuti ${t}`, hot: 'Popular hari ini', country: 'Berita Malaysia' },
};

/** 用户的阅读环境：语言、国家、主题权重（含最近的「多看/少看」反馈）、方案与今天剩下的 AI 卡片数。 */
export async function readerContext(db: Database, userId: string, now: Date) {
  const profile: Preferences = (await readPreferences(db, userId)).document;
  const weights = new Map<string, number>();
  for (const [key, priority] of Object.entries(profile.topics)) { const id = topicIdOf(key); if (id) weights.set(id, priority); }
  // 最近 30 天的反馈：多看 +1、少看 -2（只调整排序，不改用户的设置）。
  const feedback = await asUser(db, userId, (tx) => tx.query<{ topic: string; delta: number }>(`SELECT t AS topic,
      sum(CASE v.feedback WHEN 'more' THEN 1 ELSE -2 END)::integer AS delta
    FROM feed_views v JOIN feed_cards c ON c.id=v.card_id, unnest(c.topics) AS t
    WHERE v.user_id=$1 AND v.feedback IS NOT NULL AND v.served_at > $2 GROUP BY t`, [userId, new Date(+now - 30 * 86400000).toISOString()]));
  const boosts = new Map<string, number>();
  for (const row of feedback.rows) boosts.set(row.topic, Math.max(-6, Math.min(4, row.delta)));
  const plan: Plan = await userPlan(db, userId, now);
  const day = localDay(now, profile.timezone);
  const aiLimit = PLAN_LIMITS[plan].ai_card;
  const aiRemaining = aiLimit === null ? Infinity : Math.max(0, aiLimit - (await quotaUsage(db, userId, day)).ai_card);
  return { profile, lang: feedLanguage(profile.language), home: profile.feedCountry, weights, boosts, plan, day, aiRemaining,
    excluded: profile.exclusions.map((e) => e.toLowerCase()).filter(Boolean) };
}
export type ReaderContext = Awaited<ReturnType<typeof readerContext>>;

function rank(card: CardRow, reader: ReaderContext, now: Date) {
  const hours = Math.max(0, (+now - +card.published_at) / 3600000);
  const topicBoost = card.topics.reduce((sum, t) => sum + (reader.weights.get(t) ?? 0) * 15 + (reader.boosts.get(t) ?? 0) * 10, 0);
  return card.hot_score + topicBoost + (card.country === reader.home ? 30 : 0) - hours * 1.5;
}

/** 把卡片行变成前端要的格式。aiIds 里的卡片给 AI 版，其余给普通版。 */
export async function buildItems(db: Database, userId: string, cards: CardRow[], aiIds: Set<string>, reader: ReaderContext,
  extra: Map<string, { saved?: boolean; feedback?: 'more' | 'less' | null }> = new Map(), previews = false): Promise<FeedItem[]> {
  const { lang, weights, home } = reader;
  const articleIds = [...new Set(cards.flatMap((c) => c.article_ids))];
  const articles = new Map((await asUser(db, userId, (tx) => tx.query<ArticleRow>(`SELECT id,title,source_name,canonical_url,published_at,
    left(description,600) AS description,image_url FROM articles WHERE id = ANY($1::uuid[])`, [articleIds]))).rows.map((a) => [a.id, a]));
  return cards.map((card) => {
    const sources = card.article_ids.map((id) => articles.get(id)).filter((a): a is ArticleRow => Boolean(a)).slice(0, 4);
    const lead = sources[0];
    const followed = card.topics.find((t) => (weights.get(t) ?? 0) > 0);
    const base = {
      id: card.id, country: card.country, publishedAt: card.published_at.toISOString(), originalTitle: card.original_title, topics: card.topics,
      section: card.topics[0] ? topicName(card.topics[0], lang) : null,
      reason: followed ? reasons[lang].follow(topicName(followed, lang)) : card.country === 'MY' && home === 'MY' ? reasons[lang].country : reasons[lang].hot,
      imageUrl: sources.map((s) => safeImageUrl(s.image_url)).find(Boolean) ?? null,
      sources: sources.map((s) => ({ name: s.source_name, url: s.canonical_url, publishedAt: s.published_at?.toISOString() ?? null,
        ...(previews ? { preview: s.description.slice(0, 400) } : {}) })),
      ...(extra.get(card.id) ?? {}),
    };
    if (aiIds.has(card.id) && card.ai_document) {
      const doc = card.ai_document[lang];
      return { ...base, kind: 'ai' as const, headline: doc.headline, points: doc.points, whyItMatters: doc.whyItMatters };
    }
    return { ...base, kind: 'plain' as const, headline: card.title_translations[lang] || card.original_title, snippet: lead?.description.slice(0, 220) ?? '' };
  });
}

export async function readFeed(db: Database, userId: string, now: Date,
  options: { limit?: number; generate?: CardGenerator; maxOnDemand?: number; onDemandMs?: number; topic?: string; exclude?: string[] } = {}) {
  const limit = Math.min(20, Math.max(1, options.limit ?? 10));
  const topic = options.topic && (TOPIC_IDS as string[]).includes(options.topic) ? options.topic : null;
  const reader = await readerContext(db, userId, now);
  let aiRemaining = reader.aiRemaining;

  // 先看自己国家近 72 小时；不够再放宽到两个新闻池、7 天内。
  // 「看过」= 用户真的滑到那张卡片（seen_at）；只是预先送到手机的不算。exclude 是这次打开已经在手机上的卡片。
  type Candidate = CardRow & { ai_served: boolean | null; saved_at: Date | null; feedback: 'more' | 'less' | null };
  const exclude = options.exclude ?? [];
  const load = (countries: string[], hours: number, seen: boolean) => asUser(db, userId, (tx) => tx.query<Candidate>(`SELECT ${CARD_COLUMNS},
      v.ai_served,v.saved_at,v.feedback FROM feed_cards c LEFT JOIN feed_views v ON v.user_id=$1 AND v.card_id=c.id
    WHERE c.country = ANY($2::text[]) AND c.published_at > $3 AND c.published_at <= $4 AND ($5::text IS NULL OR $5 = ANY(c.topics))
      AND (v.seen_at IS NOT NULL) = $6::boolean AND NOT (c.id = ANY($7::uuid[]))
    ORDER BY c.published_at DESC LIMIT 300`, [userId, countries, new Date(+now - hours * 3600000).toISOString(), now.toISOString(), topic, seen, exclude]));
  const usable = (rows: Candidate[]) => rows.filter((c) => !c.topics.some((t) => reader.weights.get(t) === 0)
    && !reader.excluded.some((e) => c.original_title.toLowerCase().includes(e) || c.topics.includes(e)))
    .sort((a, b) => rank(b, reader, now) - rank(a, reader, now));
  let picked = usable((await load([reader.home], 72, false)).rows).slice(0, limit);
  const exhausted = picked.length < limit;
  if (exhausted) {
    const more = usable((await load(['MY', 'WORLD'], 24 * 7, false)).rows).filter((c) => !picked.some((p) => p.id === c.id));
    picked = [...picked, ...more.slice(0, limit - picked.length)];
  }
  // 没看过的都看完了：重新给看过的，推荐流不会变成空白。
  const replay = !picked.length;
  if (replay) picked = usable((await load(['MY', 'WORLD'], 24 * 7, true)).rows).slice(0, limit);

  // AI 卡片：还有额度才给；还没生成的，最多当场生成 maxOnDemand 张（等几秒），其余这次先给普通卡片。
  let onDemand = options.generate ? Math.max(0, options.maxOnDemand ?? 2) : 0;
  // 当场生成总共最多等 onDemandMs；超时就先给普通卡片，生成会在后台继续，之后的人直接用。
  const deadline = Date.now() + (options.onDemandMs ?? 8000);
  const aiIds = new Set<string>();
  const paid = new Set<string>(); // 以前已经给过 AI 版的卡片，不再扣额度。
  for (const card of picked) {
    if (card.ai_served && card.ai_status === 'ready' && card.ai_document) { aiIds.add(card.id); paid.add(card.id); continue; }
    if (aiRemaining <= 0) continue;
    if (card.ai_status === 'ready' && card.ai_document) { aiIds.add(card.id); aiRemaining--; continue; }
    if (card.ai_status === 'pending' && onDemand > 0 && options.generate && Date.now() < deadline) {
      onDemand--;
      if (await refreshIfGenerated(db, userId, card, options.generate, deadline - Date.now())) { aiIds.add(card.id); aiRemaining--; }
    }
  }
  const charge = [...aiIds].filter((id) => !paid.has(id));
  if (charge.length && !(await consumeQuota(db, userId, 'ai_card', reader.plan, reader.day, charge.length))) {
    charge.forEach((id) => aiIds.delete(id)); // 并发请求刚好用完额度：这次给普通卡片。
    aiRemaining = 0;
  }
  if (picked.length) await asUser(db, userId, (tx) => tx.query(`INSERT INTO feed_views(user_id,card_id,served_at,ai_served)
    SELECT $1,x.id,$3,x.ai FROM unnest($2::uuid[],$4::boolean[]) AS x(id,ai)
    ON CONFLICT(user_id,card_id) DO UPDATE SET ai_served=feed_views.ai_served OR EXCLUDED.ai_served`,
  [userId, picked.map((c) => c.id), now.toISOString(), picked.map((c) => aiIds.has(c.id))]));
  const items = await buildItems(db, userId, picked, aiIds, reader,
    new Map(picked.map((c) => [c.id, { saved: Boolean(c.saved_at), feedback: c.feedback ?? null }])));
  return { items, plan: reader.plan, language: reader.lang, country: reader.home, topic, exhausted, replay,
    aiRemaining: aiRemaining === Infinity ? null : aiRemaining };
}

/** 当场生成一张卡片；成功就把新内容放回 card。 */
export async function refreshIfGenerated(db: Database, userId: string, card: CardRow, generate: CardGenerator, waitMs?: number): Promise<boolean> {
  const work = generate(card.id).catch(() => 'failed');
  let timer: NodeJS.Timeout | undefined;
  const outcome = waitMs === undefined ? await work
    : await Promise.race([work, new Promise<string>((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); })]);
  clearTimeout(timer);
  if (outcome !== 'ready') return false;
  const fresh = (await asUser(db, userId, (tx) => tx.query<{ ai_document: CardDocument | null; title_translations: Record<string, string> }>(
    "SELECT ai_document,title_translations FROM feed_cards WHERE id=$1 AND ai_status='ready'", [card.id]))).rows[0];
  if (!fresh?.ai_document) return false;
  card.ai_document = fresh.ai_document; card.ai_status = 'ready'; card.title_translations = fresh.title_translations;
  return true;
}

/** 用户真的滑到了这些卡片：以后不再推荐。只更新已经送给这位用户的卡片。 */
export async function markSeen(db: Database, userId: string, cardIds: string[], now: Date): Promise<void> {
  await asUser(db, userId, (tx) => tx.query('UPDATE feed_views SET seen_at=$3 WHERE user_id=$1 AND card_id = ANY($2::uuid[]) AND seen_at IS NULL',
    [userId, cardIds, now.toISOString()]));
}
