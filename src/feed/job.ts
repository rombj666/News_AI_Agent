// 后台定时任务（每 30 分钟）：抓 RSS → 去重归类 → 写进新闻池 → 翻译标题 → 预先生成最热门的 AI 卡片。
// 只用 RSS（免费）；Brave 只在用户搜索时使用。
import type { Database } from '../db/database.js';
import type { LanguageModel } from '../domain/ports.js';
import { RssRetriever } from '../retrieval/rss.js';
import { sharedCollection } from '../retrieval/shared-collection.js';
import { refreshQuality } from '../quality/service.js';
import type { RssSource } from '../retrieval/sources.js';
import type { Fetcher } from '../retrieval/http.js';
import { upsertFeedPool, translateTitles, pregenerateCards } from './cards.js';

export type FeedJobDeps = {
  collector: Database; quality: Database; model: LanguageModel | null; sources: RssSource[];
  fetcher?: Fetcher; log?: (line: string) => void;
};

export async function runFeedCycle(deps: FeedJobDeps, now: Date) {
  const log = deps.log ?? (() => {});
  const sources = deps.sources.filter((s) => s.enabled).slice(0, 30);
  const collected = await sharedCollection(deps.collector, sources.map((source) => ({
    retriever: new RssRetriever(source, deps.fetcher), request: { source, category: source.category, limit: 30 },
  })), now);
  const quality = await refreshQuality(deps.quality, now, { windowHours: 48 });
  const pool = await upsertFeedPool(deps.collector, quality.candidates, now);
  let translated = 0, generated = 0;
  if (deps.model) {
    try { translated = await translateTitles(deps.collector, deps.model, now); } catch { log('FEED_TRANSLATION_FAILED'); }
    try { generated = await pregenerateCards(deps.collector, deps.model, now); } catch { log('FEED_PREGENERATION_FAILED'); }
  }
  const summary = { feeds: collected.length, candidates: quality.candidates.length, ...pool, translated, generated };
  log(`FEED_CYCLE ${JSON.stringify(summary)}`);
  return summary;
}
