import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { localDatabase } from '../src/db/local.js';
import { createUser } from '../src/services/identity.js';
import { collectNews } from '../src/retrieval/collect.js';
import { refreshQuality } from '../src/quality/service.js';
import { upsertFeedPool, generateCard, translateTitles, groundCard, type CardDocument } from '../src/feed/cards.js';
import { readFeed } from '../src/feed/feed.js';
import { consumeQuota, PLAN_LIMITS } from '../src/feed/quota.js';
import { feedLanguage, topicIdOf, guessTopics } from '../src/feed/topics.js';
import { readPreferences, proposePreferences, decideProposal } from '../src/services/preferences.js';
import { asUser } from '../src/db/database.js';
import { webRoute } from '../src/http/web-api.js';
import type { LanguageModel } from '../src/domain/ports.js';

const now = new Date('2026-12-20T02:00:00Z');
let db: Awaited<ReturnType<typeof localDatabase>>;
let calls = 0;

const card = (title: string): CardDocument['zh'] => ({ headline: title.slice(0, 150), points: [title.slice(0, 150)], whyItMatters: '' });
const model: LanguageModel = { model: 'gpt-5.6-luna', async generate(request) {
  calls++;
  const input = JSON.parse(request.context);
  const usage = { inputTokens: 500, cachedInputTokens: 0, outputTokens: 300 };
  if (Array.isArray(input)) {
    return { text: JSON.stringify({ items: input.map((row: { id: string; title: string }) => ({ id: row.id, zh: '中文 ' + row.title, en: row.title, ms: 'BM ' + row.title })) }), usage, requestId: null };
  }
  const title: string = input.articles[0].title;
  return { text: JSON.stringify({ topics: ['economy'], zh: card('中文：' + title), en: card(title), ms: card('BM: ' + title) }), usage, requestId: null };
} };

const SUBJECTS = ['Central bank rate decision','Flood warning centre','Badminton final','Chip factory expansion','Election campaign rally',
  'Hospital vaccine drive','Space telescope image','Film festival opening','Trade export figures','Haze and air quality','Smartphone launch event',
  'Parliament budget debate','Football league derby','Climate summit talks','Startup funding round','Museum reopening','Rail line upgrade','Music concert tour'];

async function seed(country: 'malaysia' | 'world', count: number) {
  const source = { id: 'feed-' + country, name: country === 'malaysia' ? 'Fixture MY' : 'Fixture World', url: `https://${country}.example.test/feed`, category: country, enabled: true };
  const items = Array.from({ length: count }, (_, i) => {
    const published = new Date(+now - (i + 1) * 3600000).toISOString();
    const subject = SUBJECTS[(i + (country === 'world' ? 12 : 0)) % SUBJECTS.length]!;
    return { url: `https://${country}.example.test/story-${i}`, title: `${subject} ${country === 'malaysia' ? 'in Kuala Lumpur' : 'overseas'} draws attention`,
      source: source.name, publishedAt: published, fetchedAt: now.toISOString(), dateKind: 'published' as const,
      excerpt: `A fictional report about ${subject}.`, contentKind: 'feed_excerpt' as const, rawMetadata: { published } };
  });
  await collectNews(db.collector, { provider: 'rss', source, collect: async () => ({ items, fetched: items.length, failures: [], notModified: false, etag: null, lastModified: null }) },
    { source, runId: crypto.randomUUID(), since: new Date(+now - 3 * 86400000), category: country }, { clock: { now: () => now } });
}

before(async () => {
  db = await localDatabase();
  await seed('malaysia', 12);
  await seed('world', 6);
  const quality = await refreshQuality(db.quality, now, { windowHours: 48 });
  await upsertFeedPool(db.collector, quality.candidates, now);
});
after(async () => { await db?.close(); });

test('topics, languages and grounding helpers', () => {
  assert.equal(feedLanguage('zh-CN'), 'zh'); assert.equal(feedLanguage('Bahasa Melayu'), 'ms'); assert.equal(feedLanguage('en'), 'en');
  assert.equal(topicIdOf('人工智能'), 'ai'); assert.equal(topicIdOf('AI'), 'ai'); assert.equal(topicIdOf('unknown thing'), null);
  assert.deepEqual(guessTopics('Central bank raises interest rate amid inflation'), ['economy']);
  const doc = { topics: [], zh: card('利率 3%'), en: card('Rate 3%'), ms: card('Kadar 3%') };
  assert.equal(groundCard(doc, ['rate up 3%']) !== null, true);
  assert.equal(groundCard(doc, ['no numbers here']), null);
});

test('news pool splits Malaysia and world sources and never duplicates a story', async () => {
  const rows = await db.owner.query<{ country: string; n: number }>('SELECT country,count(*)::integer AS n FROM feed_cards GROUP BY country ORDER BY country');
  assert.deepEqual(rows.rows, [{ country: 'MY', n: 12 }, { country: 'WORLD', n: 6 }]);
  const quality = await refreshQuality(db.quality, new Date(+now + 60000), { windowHours: 48 });
  await upsertFeedPool(db.collector, quality.candidates, new Date(+now + 60000));
  assert.equal((await db.owner.query('SELECT id FROM feed_cards')).rows.length, 18);
});

test('a card is generated once, in three languages, as shared metered usage', async () => {
  const id = (await db.owner.query<{ id: string }>("SELECT id FROM feed_cards WHERE country='WORLD' ORDER BY hot_score DESC LIMIT 1")).rows[0]!.id;
  const before = calls;
  assert.equal(await generateCard(db.collector, model, id, now), 'ready');
  assert.equal(await generateCard(db.collector, model, id, now), 'ready');
  assert.equal(calls - before, 1);
  const row = (await db.owner.query<{ ai_document: CardDocument; title_translations: Record<string, string> }>('SELECT ai_document,title_translations FROM feed_cards WHERE id=$1', [id])).rows[0]!;
  assert.match(row.ai_document.zh.headline, /^中文：/); assert.match(row.ai_document.ms.headline, /^BM: /);
  assert.ok(row.title_translations.zh);
  const usage = await db.owner.query<{ scope: string; user_id: string | null; status: string; estimated_cost_nanodollars: string }>(
    "SELECT scope,user_id,status,estimated_cost_nanodollars::text FROM ai_usage WHERE job_type='feed_card'");
  assert.deepEqual(usage.rows, [{ scope: 'shared', user_id: null, status: 'succeeded', estimated_cost_nanodollars: '460000' }]);
});

test('site-wide budget stops shared generation and leaves the card pending', async () => {
  await db.owner.query("INSERT INTO provider_resource_policies VALUES('openai',1000,60,4,2)");
  try {
    const id = (await db.owner.query<{ id: string }>("SELECT id FROM feed_cards WHERE ai_status='pending' LIMIT 1")).rows[0]!.id;
    const before = calls;
    assert.equal(await generateCard(db.collector, model, id, now), 'budget');
    assert.equal(calls, before);
    assert.equal((await db.owner.query<{ ai_status: string }>('SELECT ai_status FROM feed_cards WHERE id=$1', [id])).rows[0]!.ai_status, 'pending');
  } finally { await db.owner.query("DELETE FROM provider_resource_policies WHERE provider='openai'"); }
});

test('titles for plain cards are translated in one cheap batch', async () => {
  const saved = await translateTitles(db.collector, model, now);
  assert.ok(saved >= 10);
  const row = (await db.owner.query<{ t: Record<string, string> }>("SELECT title_translations AS t FROM feed_cards WHERE country='MY' LIMIT 1")).rows[0]!;
  assert.match(row.t.zh!, /^中文 /);
});

test('free users get 8 AI cards a day, then plain cards; members get AI cards only', async () => {
  const free = await createUser(db.owner);
  const profile = await readPreferences(db.runtime, free);
  const proposal = await proposePreferences(db.runtime, free, { ...profile.document, language: 'zh-CN', topics: { economy: 5 } }, { now: () => now });
  await decideProposal(db.runtime, free, proposal.id, 'confirm', { now: () => now });
  // 先把马来西亚的卡片都生成好，免得测试依赖按需生成。
  for (const { id } of (await db.owner.query<{ id: string }>("SELECT id FROM feed_cards WHERE country='MY'")).rows) await generateCard(db.collector, model, id, now);
  const first = await readFeed(db.runtime, free, now);
  assert.equal(first.items.length, 10);
  assert.equal(first.items.filter((i) => i.kind === 'ai').length, 8);
  assert.equal(first.aiRemaining, 0);
  assert.ok(first.items.some((i) => i.reason === '你关注「经济」'));
  assert.match(first.items[0]!.headline, /^中文：/);
  const plain = first.items.find((i) => i.kind === 'plain')!;
  assert.match(plain.headline, /^中文/); assert.ok(plain.snippet);
  const second = await readFeed(db.runtime, free, now, { exclude: first.items.map((i) => i.id) });
  assert.ok(second.items.every((i) => i.kind === 'plain'));
  assert.ok(second.items.every((i) => !first.items.some((f) => f.id === i.id)), 'no repeats');
  assert.equal(second.exhausted, true, 'Malaysia pool used up, so the world pool fills in');

  const pro = await createUser(db.owner);
  await db.owner.query("INSERT INTO user_entitlements(user_id,plan,source) VALUES($1,'pro','test')", [pro]);
  const member = await readFeed(db.runtime, pro, now);
  assert.equal(member.plan, 'pro'); assert.equal(member.aiRemaining, null);
  assert.equal(member.items.filter((i) => i.kind === 'ai').length, 10);
});

test('pending cards are generated on demand, at most two per page', async () => {
  const user = await createUser(db.owner);
  const profile = await readPreferences(db.runtime, user);
  const p = await proposePreferences(db.runtime, user, { ...profile.document, feedCountry: 'WORLD' }, { now: () => now });
  await decideProposal(db.runtime, user, p.id, 'confirm', { now: () => now });
  const asked: string[] = [];
  const feed = await readFeed(db.runtime, user, now, { generate: async (id) => { asked.push(id); return generateCard(db.collector, model, id, now); } });
  assert.equal(asked.length, 2);
  assert.ok(feed.items.filter((i) => i.kind === 'ai').length >= 3);
  assert.equal(feed.country, 'WORLD');
});

test('daily quotas follow the plan and other users are unaffected', async () => {
  const user = await createUser(db.owner), other = await createUser(db.owner);
  assert.equal(PLAN_LIMITS.free.search, 1);
  assert.equal(await consumeQuota(db.runtime, user, 'search', 'free', '2026-12-20'), true);
  assert.equal(await consumeQuota(db.runtime, user, 'search', 'free', '2026-12-20'), false);
  assert.equal(await consumeQuota(db.runtime, user, 'search', 'free', '2026-12-21'), true);
  assert.equal(await consumeQuota(db.runtime, other, 'search', 'free', '2026-12-20'), true);
  for (let i = 0; i < 5; i++) assert.equal(await consumeQuota(db.runtime, user, 'ask', 'pro', '2026-12-20'), true);
  assert.equal(await consumeQuota(db.runtime, user, 'ask', 'pro', '2026-12-20'), false);
  const rows = await asUser(db.runtime, other, (tx) => tx.query('SELECT * FROM daily_quota_usage'));
  assert.equal(rows.rows.length, 1);
});

test('web API serves the feed and enforces the free search limit', async () => {
  const user = await createUser(db.owner);
  const call = (path: string, body?: unknown) => webRoute(new Request('https://app.test/api/web' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), path, db.runtime, { userId: user, admin: false }, {},
  async () => null, undefined, {});
  const session = await call('/session');
  assert.equal(session[0], 200);
  assert.deepEqual((session[1] as { plan: string; limits: unknown }).plan, 'free');
  assert.equal((await call('/feed'))[0], 200);
  assert.equal((await call('/news/search', { query: 'trade', requestId: crypto.randomUUID() }))[0], 200);
  const blocked = await call('/news/search', { query: 'trade', requestId: crypto.randomUUID() });
  assert.equal(blocked[0], 429);
  assert.equal((blocked[1] as { error: string }).error, 'DAILY_LIMIT_SEARCH');
});

test('background cycle collects RSS, updates the pool and pre-generates within limits', async () => {
  const { runFeedCycle } = await import('../src/feed/job.js');
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Cycle</title>
    <item><title>Monsoon flood relief centre opens in Kelantan</title><link>https://cycle.example.test/a</link>
    <description>A fictional relief centre opened.</description><pubDate>${new Date(+now - 1800000).toUTCString()}</pubDate></item></channel></rss>`;
  const lines: string[] = [];
  const summary = await runFeedCycle({ collector: db.collector, quality: db.quality, model, log: (l) => lines.push(l),
    sources: [{ id: 'cycle-my', name: 'Cycle MY', url: 'https://cycle.example.test/rss', category: 'malaysia', enabled: true }],
    fetcher: async () => new Response(xml, { headers: { 'Content-Type': 'application/rss+xml' } }) }, now);
  assert.equal(summary.feeds, 1);
  assert.ok(summary.inserted >= 1);
  assert.match(lines.at(-1)!, /^FEED_CYCLE /);
  const card = (await db.owner.query<{ country: string }>("SELECT f.country FROM feed_cards f JOIN articles a ON a.id=f.representative_article_id WHERE a.canonical_url='https://cycle.example.test/a'")).rows[0];
  assert.equal(card?.country, 'MY');
});

test('card detail, save, feedback and saved list respect the AI allowance', async () => {
  const user = await createUser(db.owner);
  const card = (await db.owner.query<{ id: string }>("SELECT id FROM feed_cards WHERE ai_status='ready' ORDER BY hot_score DESC LIMIT 1")).rows[0]!.id;
  const { cardDetail, setSaved, setFeedback, savedCards } = await import('../src/feed/detail.js');
  const detail = await cardDetail(db.runtime, user, card, now);
  assert.equal(detail.item.kind, 'ai'); assert.equal(detail.aiLocked, false);
  assert.ok(detail.item.sources[0]?.preview); assert.equal(detail.presets.length, 3);
  // 再打开同一张不再扣额度
  await cardDetail(db.runtime, user, card, now);
  const used = await db.owner.query<{ used: number }>("SELECT used FROM daily_quota_usage WHERE user_id=$1 AND kind='ai_card'", [user]);
  assert.equal(used.rows[0]!.used, 1);
  await setSaved(db.runtime, user, card, true, now);
  await setFeedback(db.runtime, user, card, 'more', now);
  const saved = await savedCards(db.runtime, user, now);
  assert.equal(saved.length, 1); assert.equal(saved[0]!.kind, 'ai'); assert.equal(saved[0]!.feedback, 'more');
  await setSaved(db.runtime, user, card, false, now);
  assert.equal((await savedCards(db.runtime, user, now)).length, 0);
  // 用完 8 张后，新的卡片详情只给普通版并提示开通会员
  await db.owner.query("UPDATE daily_quota_usage SET used=8 WHERE user_id=$1 AND kind='ai_card'", [user]);
  const other = (await db.owner.query<{ id: string }>("SELECT id FROM feed_cards WHERE ai_status='ready' AND id<>$1 LIMIT 1", [card])).rows[0]!.id;
  const locked = await cardDetail(db.runtime, user, other, now);
  assert.equal(locked.item.kind, 'plain'); assert.equal(locked.aiLocked, true);
});

test('preset answers are cached for everyone; free questions use the ask quota', async () => {
  const { askCard } = await import('../src/feed/detail.js');
  const card = (await db.owner.query<{ id: string; title: string }>("SELECT id,original_title AS title FROM feed_cards WHERE ai_status='ready' LIMIT 1")).rows[0]!;
  let asked = 0;
  const answerModel: LanguageModel = { model: 'gpt-5.6-luna', async generate() {
    asked++;
    return { text: JSON.stringify({ answer: 'It is a fictional report.', citations: [1, 9], notCovered: '' }), usage: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 60 }, requestId: null };
  } };
  const a = await createUser(db.owner), b = await createUser(db.owner);
  const ask = (user: string, extra: { preset?: 'simple'; question?: string }) => askCard(db.runtime, answerModel, user,
    { cardId: card.id, requestId: crypto.randomUUID(), monthlyBudgetNanodollars: 200000000n, now, ...extra });
  const first = await ask(a, { preset: 'simple' });
  assert.deepEqual(first.citations.map((c) => c.n), [1]);
  const second = await ask(b, { preset: 'simple' });
  assert.equal(second.cached, true); assert.equal(asked, 1);
  for (let i = 0; i < 3; i++) await ask(a, { question: 'What happened next?' });
  await assert.rejects(() => ask(a, { question: 'One more?' }), /DAILY_LIMIT_ASK/);
  assert.equal(asked, 4);
});

test('search uses the shared cache, then the news pool, before any paid live search', async () => {
  const user = await createUser(db.owner);
  let live = 0;
  const freshNews = async () => { live++; return null; };
  const call = (query: string) => webRoute(new Request('https://app.test/api/web/news/search', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, requestId: crypto.randomUUID() }) }), '/news/search', db.runtime, { userId: user, admin: false }, {}, freshNews, undefined, {});
  const [, pool] = await call('Kuala Lumpur draws attention');
  assert.equal((pool as { source: string }).source, 'pool');
  assert.ok((pool as { cards: unknown[] }).cards.length >= 3);
  assert.equal(live, 0);
  const { searchKey, writeSearchCache } = await import('../src/feed/search.js');
  await writeSearchCache(db.runtime, user, await searchKey('unique cached topic', 'en', 'MY'), 'en', 'MY', { briefing: { id: 'x', sections: [] }, warning: null }, new Date());
  const [, cached] = await call('Unique cached topic!');
  assert.equal((cached as { source: string }).source, 'cache');
  const [, fresh] = await call('something nobody has written about');
  assert.equal((fresh as { source: string }).source, 'live');
  assert.equal(live, 1);
});

test('a slow AI provider never holds up the feed; the reader gets plain cards instead', async () => {
  const user = await createUser(db.owner);
  await db.owner.query("UPDATE feed_cards SET ai_status='pending',ai_document=NULL");
  const started = Date.now();
  const page = await readFeed(db.runtime, user, now, { generate: () => new Promise((resolve) => setTimeout(() => resolve('ready'), 3000)), onDemandMs: 100 });
  assert.ok(Date.now() - started < 2500);
  assert.ok(page.items.length > 0 && page.items.every((item) => item.kind === 'plain'));
});

test('failed requests log a code but never the error text', async () => {
  const { safeErrorLog } = await import('../src/http/web-api.js');
  const line = safeErrorLog('/api/web/feed/cards/00000000-0000-4000-8000-000000000001', Object.assign(new Error('permission denied: secret text'), { code: '42501' }));
  assert.match(line, /42501/); assert.match(line, /:id/); assert.doesNotMatch(line, /secret/);
});

test('only cards the reader actually saw are retired, and the feed never goes blank', async () => {
  const { markSeen } = await import('../src/feed/feed.js');
  const user = await createUser(db.owner);
  const first = await readFeed(db.runtime, user, now);
  const again = await readFeed(db.runtime, user, now);
  assert.deepEqual(again.items.map((i) => i.id), first.items.map((i) => i.id)); // 重新整理不会丢掉没看过的
  const next = await readFeed(db.runtime, user, now, { exclude: first.items.map((i) => i.id) });
  assert.ok(next.items.length && next.items.every((i) => !first.items.some((f) => f.id === i.id)));
  await markSeen(db.runtime, user, [first.items[0]!.id], now);
  assert.ok(!(await readFeed(db.runtime, user, now)).items.some((i) => i.id === first.items[0]!.id));
  for (let page = await readFeed(db.runtime, user, now); !page.replay; page = await readFeed(db.runtime, user, now)) await markSeen(db.runtime, user, page.items.map((i) => i.id), now);
  const replay = await readFeed(db.runtime, user, now);
  assert.equal(replay.replay, true); assert.ok(replay.items.length > 0);
});

test('reloading does not charge the AI allowance twice', async () => {
  await db.owner.query(`UPDATE feed_cards SET ai_status='ready',ai_document=$1::jsonb`, [JSON.stringify({ topics: ['economy'], zh: card('中文标题'), en: card('English title'), ms: card('Tajuk BM') })]);
  const user = await createUser(db.owner);
  const first = await readFeed(db.runtime, user, now);
  const again = await readFeed(db.runtime, user, now);
  const ai = (page: typeof first) => page.items.filter((i) => i.kind === 'ai').map((i) => i.id);
  assert.equal(ai(first).length, 8); assert.deepEqual(ai(again), ai(first));
});

test('searching a topic name finds cards on that topic', async () => {
  const { searchPool } = await import('../src/feed/search.js');
  const { readerContext } = await import('../src/feed/feed.js');
  const user = await createUser(db.owner);
  await db.owner.query("UPDATE feed_cards SET topics='{technology}' WHERE id IN (SELECT id FROM feed_cards ORDER BY id LIMIT 4)");
  const reader = await readerContext(db.runtime, user, now);
  for (const q of ['Technology', '科技', 'Teknologi']) assert.equal((await searchPool(db.runtime, user, q, reader, now)).filter((c) => c.topics.includes('technology')).length, 4);
});
