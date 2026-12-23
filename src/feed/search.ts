// 搜索的省钱顺序：① 共享搜索缓存 → ② 新闻池里已有的卡片 → ③ 才用 Brave + AI 实时搜索（扣额度）。
// ①② 都不花钱也不扣额度；③ 的结果写进共享缓存，2 小时内别人搜同样的词（同语言、同国家）直接用。
import { asUser, type Database } from '../db/database.js';
import { requestHash } from '../domain/hash.js';
import { searchText } from '../retrieval/search-articles.js';
import { CARD_COLUMNS, buildItems, type CardRow, type FeedItem, type ReaderContext } from './feed.js';
import { TOPICS, type FeedLanguage } from './topics.js';

export const SEARCH_CACHE_HOURS = 2;
/** 新闻池里找到这么多张相关卡片，就不做实时搜索。 */
export const POOL_ENOUGH = 3;

export async function searchKey(query: string, lang: FeedLanguage, country: 'MY' | 'WORLD') {
  const [phrase] = searchText(query);
  return requestHash({ v: 1, q: phrase, lang, country });
}

export async function readSearchCache(db: Database, userId: string, key: string, now: Date): Promise<Record<string, unknown> | null> {
  return (await asUser(db, userId, (tx) => tx.query<{ result: Record<string, unknown> }>(
    'SELECT result FROM search_cache WHERE cache_key=$1 AND expires_at > $2', [key, now.toISOString()]))).rows[0]?.result ?? null;
}

export async function writeSearchCache(db: Database, userId: string, key: string, lang: FeedLanguage, country: 'MY' | 'WORLD',
  result: Record<string, unknown>, now: Date) {
  await asUser(db, userId, async (tx) => {
    await tx.query('DELETE FROM search_cache WHERE expires_at < $1', [new Date(+now - 86400000).toISOString()]);
    await tx.query(`INSERT INTO search_cache(cache_key,lang,country,result,created_at,expires_at) VALUES($1,$2,$3,$4::jsonb,$5,$6)
      ON CONFLICT(cache_key) DO UPDATE SET result=EXCLUDED.result,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at`,
    [key, lang, country, JSON.stringify(result), now.toISOString(), new Date(+now + SEARCH_CACHE_HOURS * 3600000).toISOString()]);
  });
}

/**
 * 在新闻池（7 天内、两个国家）里找相关卡片。比对原标题、三种语言的翻译标题和 AI 标题。
 * AI 版只给会员或之前看过 AI 版的人；其余给普通版（不额外扣 AI 卡片额度）。
 */
export async function searchPool(db: Database, userId: string, query: string, reader: ReaderContext, now: Date, limit = 8): Promise<FeedItem[]> {
  const [phrase, words, unsegmented] = searchText(query);
  if (!phrase) return [];
  const name = query.trim().toLowerCase();
  const topic = TOPICS.find((t) => [t.id, t.zh, t.en.toLowerCase(), t.ms.toLowerCase()].includes(name))?.id; // 搜「科技 / Technology」这类主题名时，直接给该主题的卡片。
  const rows = (await asUser(db, userId, (tx) => tx.query<CardRow & { ai_served: boolean | null }>(`SELECT ${CARD_COLUMNS},v.ai_served FROM feed_cards c
    LEFT JOIN feed_views v ON v.user_id=$1 AND v.card_id=c.id WHERE c.published_at > $2 ORDER BY c.published_at DESC LIMIT 800`,
  [userId, new Date(+now - 7 * 86400000).toISOString()]))).rows;
  const normalize = (text: string) => ` ${text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? ''} `;
  const scored = rows.map((row) => {
    const texts = [row.original_title, ...Object.values(row.title_translations ?? {}),
      ...(row.ai_document ? [row.ai_document.zh.headline, row.ai_document.en.headline, row.ai_document.ms.headline] : [])].map(normalize);
    const phraseHit = texts.some((t) => t.includes(` ${phrase} `) || (unsegmented && t.includes(phrase)));
    const wordHits = words.filter((w) => texts.some((t) => t.includes(` ${w} `) || (unsegmented && t.includes(w)))).length;
    return { row, score: (phraseHit ? 100 : 0) + (topic && row.topics.includes(topic) ? 200 : 0) + wordHits * 10 + (row.country === reader.home ? 3 : 0) };
  }).filter((s) => s.score >= Math.max(10, Math.ceil(words.length * 0.6) * 10))
    .sort((a, b) => b.score - a.score || +b.row.published_at - +a.row.published_at).slice(0, limit);
  const cards = scored.map((s) => s.row);
  const aiIds = new Set(scored.filter((s) => s.row.ai_status === 'ready' && (reader.plan === 'pro' || s.row.ai_served)).map((s) => s.row.id));
  return buildItems(db, userId, cards, aiIds, reader);
}
