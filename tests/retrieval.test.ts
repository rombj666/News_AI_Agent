import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, after, test } from 'node:test';
import { localDatabase } from '../src/db/local.js';
import { asUser,type Database } from '../src/db/database.js';
import { createUser } from '../src/services/identity.js';
import { RssRetriever } from '../src/retrieval/rss.js';
import { BraveRetriever } from '../src/retrieval/brave.js';
import { collectNews, type CollectionLimits, type CollectionRequest } from '../src/retrieval/collect.js';
import { canonicalUrl, normalizeArticle, parseDate, plainText } from '../src/retrieval/normalize.js';
import { parseRssSources, type RssSource } from '../src/retrieval/sources.js';
import { fetchText, type Fetcher } from '../src/retrieval/http.js';
import { liveRetrievalConfig } from '../src/retrieval/live-config.js';
import type { NewsCandidate, NewsRetriever, RetrievalRequest } from '../src/domain/ports.js';
import { publisherMetadata,publicationTime,publisherArticleUrl } from '../src/retrieval/publication-metadata.js';
import { publicationVerifier } from '../src/retrieval/publication-verification.js';
import { robotsPermits,publicationPolicies,type PublicationVerificationOptions,type PublisherTransport } from '../src/retrieval/publisher-access.js';
import { publicAddress,resolvePublisher,nodePublisherTransport } from '../src/retrieval/publisher-node.js';
import { refreshQuality } from '../src/quality/service.js';
import { rankStories } from '../src/ai/ranking.js';
import { generateDigest } from '../src/digest/service.js';
import { createUser as createFixtureUser } from '../src/services/identity.js';
import { digestFixtureModel,digestTestLimits } from './fixtures/digest.js';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { request as httpsRequest,RequestOptions } from 'node:https';
import type { IncomingMessage } from 'node:http';

const clock = { now: () => new Date('2026-09-17T01:00:00Z') };
const since = new Date('2026-09-16T01:00:00Z');
const source: RssSource = { id: 'example-science', name: 'Example Science', url: 'https://example.com/feed.xml', category: 'science', enabled: true };
const limits: CollectionLimits = { braveCostPerRequest: 5_000_000n, pricingVersion: 'test-fixture-rate', monthlyBudget: 1_000_000_000n, dailyRequests: 100 };
let rss: string;
let atom: string;
let brave: string;
let db: Awaited<ReturnType<typeof localDatabase>>;

before(async () => {
  [rss, atom, brave] = await Promise.all(['rss.xml', 'atom.xml', 'brave.json'].map((name) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))) as [string, string, string];
  db = await localDatabase();
});
after(async () => { await db?.close(); });

const response = (text: string, status = 200, headers: Record<string, string> = {}): Fetcher => async () => new Response(text, { status, headers });
const request = (): RetrievalRequest => ({ query: 'AI news', since, limit: 20, signal: new AbortController().signal });
const rssRun = (extra: Partial<CollectionRequest> = {}): CollectionRequest => ({ runId: crypto.randomUUID(), source, since, category: 'science', blockedDomains: ['blocked.example.com'], ...extra });
const braveRun = (extra: Partial<CollectionRequest> = {}): CollectionRequest => ({ runId: crypto.randomUUID(), query: 'AI news', since, category: 'ai', limit: 20, ...extra });

test('normal test entrypoint blocks network even if API keys exist', async () => {
  await assert.rejects(() => fetch('https://example.com'), /Network disabled/);
});

test('RSS configuration requires explicit enablement, unique sources and public credential-free URLs', () => {
  // Isolated inputs: the developer's live feed choices are not test defaults.
  const config = parseRssSources([source, { ...source, id: 'example-world', url: 'https://example.com/world.xml', enabled: false }]);
  assert.deepEqual(config.map((entry) => entry.enabled), [true, false]);
  const { enabled: _enabled, ...withoutEnablement } = source;
  assert.throws(() => parseRssSources([withoutEnablement]));
  assert.throws(() => parseRssSources([source, source]));
  for (const url of ['http://example.com/feed', 'https://127.0.0.1/rss', 'https://localhost/rss', 'https://user:password@example.com/rss']) {
    assert.throws(() => parseRssSources([{ ...source, url }]));
  }
});

test('RSS parses bounded items, descriptions, dates and bad-item failures', async () => {
  const batch = await new RssRetriever(source, response(rss), clock).collect(request());
  assert.equal(batch.fetched, 8);
  assert.equal(batch.items.length, 7);
  assert.deepEqual(batch.failures, [{ code: 'INVALID_FEED_ITEM', index: 5 }]);
  assert.equal(batch.items[0]!.publishedAt, '2026-09-17T00:00:00.000Z');
  assert.match(batch.items[0]!.excerpt, /<b>new chips<\/b>/);
  assert.equal(batch.items[4]!.publishedAt, null);
  assert.equal(batch.items[4]!.dateKind, 'unknown');
  assert.equal((await new RssRetriever(source, response(rss), clock).collect({ ...request(), limit: 2 })).fetched, 2);
});

test('Atom resolves alternate/relative links and does not treat updated as published', async () => {
  const batch = await new RssRetriever(source, response(atom), clock).collect(request());
  assert.equal(batch.items[0]!.url, 'https://example.com/story/2');
  assert.equal(batch.items[1]!.url, 'https://example.com/story/3');
  assert.equal(batch.items[1]!.publishedAt, null);
  assert.equal(plainText(batch.items[0]!.excerpt), 'Atom summary');
});

test('feed fetch sends validators and handles 304 without parsing or duplicate insertion', async () => {
  const mock: Fetcher = async (url, init) => {
    assert.equal(url, source.url);
    assert.equal(new Headers(init.headers).get('if-none-match'), 'abc');
    assert.equal(new Headers(init.headers).get('if-modified-since'), 'yesterday');
    assert.equal(init.redirect, 'error');
    return new Response(null, { status: 304 });
  };
  const batch = await new RssRetriever(source, mock, clock).collect({ ...request(), etag: 'abc', lastModified: 'yesterday' });
  assert.equal(batch.notModified, true);
  assert.equal(batch.fetched, 0);
});

test('malformed XML, unsupported feeds, DTD/entity declarations and disabled feeds fail safely', async () => {
  for (const text of ['<rss><broken></rss>', '<html>not a feed</html>', '<!DOCTYPE rss [<!ENTITY leak SYSTEM "file:///secret">]><rss/>']) {
    await assert.rejects(() => new RssRetriever(source, response(text), clock).collect(request()));
  }
  let calls = 0;
  await assert.rejects(() => new RssRetriever({ ...source, enabled: false }, async () => { calls++; return new Response(rss); }, clock).collect(request()), /SOURCE_DISABLED/);
  assert.equal(calls, 0);
});

test('Brave uses one News API call, authentication header and bounded parameters', async () => {
  let calls = 0;
  const mock: Fetcher = async (url, init) => {
    calls++;
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://api.search.brave.com/res/v1/news/search');
    assert.equal(parsed.searchParams.get('q'), 'AI news');
    assert.equal(parsed.searchParams.get('count'), '20');
    assert.equal(parsed.searchParams.get('freshness'), '2026-09-16to2026-09-17');
    assert.equal(new Headers(init.headers).get('x-subscription-token'), 'test-key');
    assert.equal(init.redirect, 'error');
    return new Response(brave);
  };
  const batch = await new BraveRetriever('test-key', mock, clock).collect(request());
  assert.equal(calls, 1);
  assert.equal(batch.fetched, 4);
  assert.equal(batch.items.length, 3);
  assert.equal(batch.failures.length, 1);
  assert.equal(batch.items[0]!.dateKind, 'page_age');
  assert.equal(batch.items[2]!.publishedAt, null, 'relative age must not become an invented timestamp');
});

test('Brave retains weak date and crawl metadata without inventing publication or timezone',async()=>{
  const results=[
    {page_age:'2026-09-17T00:30:00',age:'30 minutes ago',page_fetched:'2026-09-17T00:50:00Z',fetched_content_timestamp:1790000000},
    {page_age:'2026-09-17T00:30:00Z',age:'30 minutes ago'},
    {page_age:'2026-02-30T00:30:00Z',age:'today'},
    {age:'5 minutes ago',page_fetched:'2026-09-17T00:50:00Z'},
  ].map((h,i)=>({title:'Provider article '+i,url:'https://dates.example.com/'+i,...h}));
  const batch=await new BraveRetriever('fixture',response(JSON.stringify({results})),clock).collect(request());
  assert.equal(batch.items[0]!.publishedAt,null);assert.equal(batch.items[0]!.dateKind,'unknown');
  assert.equal(batch.items[0]!.rawMetadata.page_age,results[0]!.page_age);
  assert.equal(batch.items[0]!.rawMetadata.page_fetched,results[0]!.page_fetched);
  assert.equal(batch.items[0]!.rawMetadata.fetched_content_timestamp,1790000000);
  assert.equal(batch.items[1]!.dateKind,'page_age');
  assert.equal(batch.items[2]!.publishedAt,null);assert.equal(batch.items[3]!.publishedAt,null);
});

test('retrieval timeout bounds adapters ignoring abort and never retries an expired paid run',async()=>{
  const id=crypto.randomUUID();let calls=0;
  const retriever:NewsRetriever={provider:'brave',collect:async()=>{calls++;return new Promise(()=>{});}};
  const run=await collectNews(db.collector,retriever,braveRun({runId:id}),{limits,clock,timeoutMs:5});
  assert.equal(run.status,'failed');assert.equal(run.failures[0]?.code,'ABORTED_OR_TIMEOUT');
  const replay=await collectNews(db.collector,retriever,braveRun({runId:id}),{limits,clock});
  assert.equal(replay.status,'failed');assert.equal(calls,1);
  const usage=(await db.owner.query('SELECT estimated_cost_nanodollars,reserved_cost_nanodollars FROM ai_usage WHERE operation_id=$1',[id])).rows[0]!;
  assert.equal(usage.estimated_cost_nanodollars,null);assert.ok(BigInt(String(usage.reserved_cost_nanodollars))>0n);
});

test('bad Brave responses, rate limits, timeouts and oversize bodies fail without exposing provider text', async () => {
  await assert.rejects(() => new BraveRetriever('key', response('{bad json'), clock).collect(request()), /INVALID_BRAVE_RESPONSE/);
  await assert.rejects(() => new BraveRetriever('key', response('{}'), clock).collect(request()), /INVALID_BRAVE_RESPONSE/);
  await assert.rejects(() => new BraveRetriever('key', response('secret-provider-body', 429), clock).collect(request()), /^RetrievalError: HTTP_429$/);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(() => fetchText(response(''), 'https://example.com', {}, aborted.signal), /ABORTED_OR_TIMEOUT/);
  await assert.rejects(() => fetchText(response('too large'), 'https://example.com', {}, request().signal, 3), /RESPONSE_TOO_LARGE/);
  await assert.rejects(() => new BraveRetriever('key', async () => { throw new Error('secret-key and private-query'); }, clock).collect(request()), /^RetrievalError: FETCH_FAILED$/);
});

test('canonical URLs strip tracking/fragments while preserving content queries and path semantics', () => {
  assert.equal(canonicalUrl('https://EXAMPLE.com:443/news?id=2&utm_source=x&b=1#fragment'), 'https://example.com/news?b=1&id=2');
  assert.notEqual(canonicalUrl('https://example.com/news?id=2'), canonicalUrl('https://example.com/news?id=3'));
  assert.notEqual(canonicalUrl('https://example.com/A'), canonicalUrl('https://example.com/a'));
  assert.notEqual(canonicalUrl('https://example.com/news'), canonicalUrl('https://example.com/news/'));
  assert.throws(() => canonicalUrl('javascript:alert(1)'));
  assert.throws(() => canonicalUrl('https://a:b@example.com/news'));
  assert.equal(parseDate('2 days ago'), null);
  assert.equal(parseDate('2026-09-17T00:00:00'), null);
});

test('title hashes normalize punctuation/case but separate publishers and publication days', async () => {
  const candidate: NewsCandidate = { url: 'https://example.com/a', title: 'New AI chips!', source: 'Example', excerpt: '<p>Hello &amp; goodbye</p>',
    publishedAt: '2026-09-17T00:00:00Z', fetchedAt: clock.now().toISOString(), contentKind: 'snippet', dateKind: 'published', rawMetadata: {} };
  const a = await normalizeArticle(candidate);
  assert.equal(a.description, 'Hello & goodbye');
  assert.equal(a.titleHash, (await normalizeArticle({ ...candidate, title: 'NEW  AI CHIPS', url: 'https://www.example.com/b' })).titleHash);
  assert.notEqual(a.titleHash, (await normalizeArticle({ ...candidate, url: 'https://other.example.com/a' })).titleHash);
  assert.notEqual(a.titleHash, (await normalizeArticle({ ...candidate, publishedAt: '2026-09-16T00:00:00Z' })).titleHash);
});

test('RSS persistence counts fetched/inserted/duplicate/filtered/failures and records source metadata', async () => {
  const run = await collectNews(db.collector, new RssRetriever(source, response(rss, 200, { etag: 'v1' }), clock), rssRun(), { clock });
  assert.equal(run.status, 'partial');
  assert.equal(run.number_fetched, 8);
  assert.equal(run.number_inserted, 2);
  assert.equal(run.number_duplicates, 2);
  assert.equal(run.number_filtered, 3);
  assert.equal(run.number_failures, 1);
  assert.equal(run.estimated_cost_nanodollars, '0');
  const articles = await db.owner.query<{ canonical_url: string; description: string; published_at: Date | null }>('SELECT * FROM articles ORDER BY canonical_url');
  assert.equal(articles.rows.length, 2);
  assert.equal(articles.rows[0]!.description, 'Scientists announce new chips.');
  assert.equal(articles.rows[1]!.published_at, null);
  const storedSource = await db.owner.query<{ etag: string }>('SELECT etag FROM sources WHERE id=$1', [source.id]);
  assert.equal(storedSource.rows[0]!.etag, 'v1');
  const provenance = await db.owner.query('SELECT * FROM article_retrievals WHERE run_id=$1', [run.id]);
  assert.equal(provenance.rows.length, 4);
});

test('repeat collection deduplicates and same run ID never re-fetches; mismatched reuse is rejected', async () => {
  let calls = 0;
  const provider = new RssRetriever(source, async () => { calls++; return new Response(rss); }, clock);
  const input = rssRun();
  const first = await collectNews(db.collector, provider, input, { clock });
  assert.equal(first.number_inserted, 0);
  assert.equal(first.number_duplicates, 4);
  const same = await collectNews(db.collector, provider, input, { clock });
  assert.equal(same.id, first.id);
  assert.equal(calls, 1);
  await assert.rejects(() => collectNews(db.collector, provider, { ...input, limit: 1 }, { clock }), /Run ID reused/);
});

test('URL alias remains deduplicated after the alias title changes', async () => {
  const xml = '<rss><channel><item><title>Revised headline</title><link>https://example.com/news/alias</link><pubDate>Thu, 17 Sep 2026 00:00:00 GMT</pubDate></item></channel></rss>';
  const run = await collectNews(db.collector, new RssRetriever(source, response(xml), clock), rssRun(), { clock });
  assert.equal(run.number_inserted, 0);
  assert.equal(run.number_duplicates, 1);
});

test('stored feed validators are reused and a 304 run has zero new/duplicate articles', async () => {
  await collectNews(db.collector, new RssRetriever(source, response('<rss><channel/></rss>', 200, { etag: 'cached' }), clock), rssRun(), { clock });
  const mock: Fetcher = async (_url, init) => {
    assert.equal(new Headers(init.headers).get('if-none-match'), 'cached');
    return new Response(null, { status: 304 });
  };
  const run = await collectNews(db.collector, new RssRetriever(source, mock, clock), rssRun(), { clock });
  assert.equal(run.number_fetched, 0);
  assert.equal(run.number_duplicates, 0);
  assert.equal(run.status, 'succeeded');
});

test('changing collection filters invalidates feed validators and cache keys do not expose selection details', async () => {
  const mock: Fetcher = async (_url, init) => {
    assert.equal(new Headers(init.headers).get('if-none-match'), null);
    return new Response('<rss><channel/></rss>', { headers: { etag: 'new-filter' } });
  };
  await collectNews(db.collector, new RssRetriever(source, mock, clock), rssRun({ blockedDomains: ['private-filter.example.com'] }), { clock });
  const stored = await db.owner.query<{ cache_key: string }>('SELECT cache_key FROM sources WHERE id=$1', [source.id]);
  assert.match(stored.rows[0]!.cache_key, /^[0-9a-f]{64}$/);
  await assert.rejects(() => collectNews(db.collector, new RssRetriever(source, mock, clock), rssRun({ source: { ...source, id: 'different' } }), { clock }), /does not match/);
});

test('network timeout finishes the run with one failure and does not retry', async () => {
  let calls = 0;
  const mock: Fetcher = async (_url, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mock deadline exceeded')), 1000);
      init.signal!.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    });
  };
  const run = await collectNews(db.collector, new RssRetriever(source, mock, clock), rssRun(), { clock, timeoutMs: 10 });
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.failures, [{ code: 'ABORTED_OR_TIMEOUT' }]);
  assert.equal(calls, 1);
});

test('Brave settlement reuses ai_usage and does not duplicate shared spend', async () => {
  let calls = 0;
  const provider = new BraveRetriever('key', async () => { calls++; return new Response(brave); }, clock);
  const input = braveRun();
  const run = await collectNews(db.collector, provider, input, { limits, clock });
  assert.equal(run.number_inserted, 2);
  assert.equal(run.number_duplicates, 1);
  assert.equal(run.number_failures, 1);
  assert.equal(run.estimated_cost_nanodollars, '5000000');
  await collectNews(db.collector, provider, input, { limits, clock });
  assert.equal(calls, 1);
  const ledger = await db.owner.query<{ status: string; estimated_cost_nanodollars: string; scope: string }>('SELECT status, estimated_cost_nanodollars::text, scope FROM ai_usage WHERE operation_id=$1', [run.id]);
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0]!.status, 'succeeded');
  assert.equal(ledger.rows[0]!.scope, 'shared');
  assert.equal(ledger.rows[0]!.estimated_cost_nanodollars, '5000000');
});

test('failed request retains reserved cost, safe failure code and unknown ledger usage', async () => {
  const run = await collectNews(db.collector, new BraveRetriever('secret', response('private body', 500), clock), braveRun(), { limits, clock });
  assert.equal(run.status, 'failed');
  assert.equal(run.estimated_cost_nanodollars, null);
  assert.equal(run.reserved_cost_nanodollars, '5000000');
  assert.deepEqual(run.failures, [{ code: 'HTTP_500' }]);
  const ledger = await db.owner.query<{ status: string; cost: string | null }>('SELECT status, estimated_cost_nanodollars::text AS cost FROM ai_usage WHERE operation_id=$1', [run.id]);
  assert.equal(ledger.rows[0]!.status, 'unknown');
  assert.equal(ledger.rows[0]!.cost, null);
});

test('account budget and daily request limits block fetching before spending', async () => {
  let calls = 0;
  const provider = new BraveRetriever('key', async () => { calls++; return new Response(brave); }, clock);
  await assert.rejects(() => collectNews(db.collector, provider, braveRun(), { clock, limits: { ...limits, monthlyBudget: 5_000_000n } }), /ALLOWANCE_EXCEEDED/);
  await assert.rejects(() => collectNews(db.collector, provider, braveRun(), { clock, limits: { ...limits, dailyRequests: 1 } }), /ALLOWANCE_EXCEEDED/);
  assert.equal(calls, 0);
});

test('private query/provenance is isolated while public articles are shared read-only', async () => {
  const alice = await createUser(db.owner);
  const bob = await createUser(db.owner);
  const run = await collectNews(db.collector, new BraveRetriever('key', response(brave), clock), braveRun({ userId: alice, query: 'private research topic' }), { limits, clock });
  const aliceRows = await asUser(db.runtime, alice, (tx) => tx.query('SELECT * FROM retrieval_runs WHERE id=$1', [run.id]));
  const bobRows = await asUser(db.runtime, bob, (tx) => tx.query('SELECT * FROM retrieval_runs WHERE id=$1', [run.id]));
  assert.equal(aliceRows.rows.length, 1);
  assert.equal(bobRows.rows.length, 0);
  assert.equal((await asUser(db.runtime, bob, (tx) => tx.query('SELECT * FROM article_retrievals WHERE run_id=$1', [run.id]))).rows.length, 0);
  assert.ok((await db.runtime.query('SELECT * FROM articles')).rows.length > 0);
  await assert.rejects(() => db.runtime.query("UPDATE articles SET title='bad'"));
  await assert.rejects(() => db.collector.query('SELECT * FROM messages'));
});

test('database failure rolls back settlement but leaves write-ahead run and ledger for reconciliation', async () => {
  const broken: NewsRetriever = {
    provider: 'brave',
    collect: async () => {
      await db.owner.exec("CREATE FUNCTION fail_article_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$; CREATE TRIGGER fail_article BEFORE INSERT ON articles FOR EACH ROW EXECUTE FUNCTION fail_article_test();");
      return { items: [{ url: 'https://failure.example.com/new', title: 'Must roll back', source: 'Fail', excerpt: '', publishedAt: null, fetchedAt: clock.now().toISOString(), dateKind: 'unknown', contentKind: 'snippet', rawMetadata: {} }], fetched: 1, failures: [], notModified: false, etag: null, lastModified: null };
    },
  };
  const input = braveRun();
  try {
    await assert.rejects(() => collectNews(db.collector, broken, input, { clock, limits }), /test failure/);
  } finally { await db.owner.exec('DROP TRIGGER fail_article ON articles; DROP FUNCTION fail_article_test();'); }
  const run = await db.owner.query<{ status: string }>('SELECT status FROM retrieval_runs WHERE id=$1', [input.runId]);
  assert.equal(run.rows[0]!.status, 'running');
  assert.equal((await db.owner.query('SELECT * FROM article_retrievals WHERE run_id=$1', [input.runId])).rows.length, 0);
  assert.equal((await db.owner.query<{ status: string }>('SELECT status FROM ai_usage WHERE operation_id=$1', [input.runId])).rows[0]!.status, 'unknown');
});

test('live-test guard requires explicit consent, source, key and configured price/budget', () => {
  assert.throws(() => liveRetrievalConfig({}), /Live retrieval disabled/);
  assert.throws(() => liveRetrievalConfig({ RUN_LIVE_RETRIEVAL: 'YES', BRAVE_API_KEY: 'secret-value' }), (error: Error) => {
    assert.doesNotMatch(error.message, /secret-value/); return true;
  });
  const env = { RUN_LIVE_RETRIEVAL: 'YES', LIVE_RSS_SOURCE_ID: source.id, BRAVE_API_KEY: 'fixture-key', LIVE_BRAVE_QUERY: 'AI', BRAVE_COST_PER_REQUEST_NANODOLLARS: '5000000', BRAVE_PRICING_VERSION: 'test', RETRIEVAL_MONTHLY_BUDGET_NANODOLLARS: '10000000' };
  assert.equal(liveRetrievalConfig(env).limits.monthlyBudget, 10_000_000n);
  assert.throws(() => liveRetrievalConfig({ ...env, RETRIEVAL_MONTHLY_BUDGET_NANODOLLARS: '1' }), /exceeds/);
});

test('account-wide Brave policy rejects before network and private collectors cannot change it',async()=>{
  const f=await localDatabase();try {
    await f.owner.query("INSERT INTO provider_resource_policies VALUES('brave',5000000,1,1,1)");
    await assert.rejects(()=>f.collector.query('UPDATE provider_resource_policies SET monthly_budget_nanodollars=999999999'));
    let calls=0;
    const provider:NewsRetriever={provider:'brave',collect:async()=>{calls++;return {items:[],fetched:0,failures:[],notModified:false,etag:null,lastModified:null};}};
    await collectNews(f.collector,provider,braveRun(),{limits,clock});
    await assert.rejects(()=>collectNews(f.collector,provider,braveRun(),{limits,clock}),/PROVIDER_ACCOUNT_BUDGET_EXCEEDED/);
    assert.equal(calls,1);
    assert.equal((await f.owner.query("SELECT count(*)::integer AS n FROM ai_usage WHERE provider='brave'")).rows[0]!.n,1);
  }finally{await f.close();}
});

test('a crash after a paid retrieval preserves the reservation and expired replay cannot fetch again',async()=>{
  const f=await localDatabase();try {
    let calls=0;
    const provider:NewsRetriever={provider:'brave',collect:async()=>{calls++;return {items:[],fetched:0,failures:[],notModified:false,etag:null,lastModified:null};}};
    const request=braveRun();
    const failing:Database={...f.collector,transaction:work=>f.collector.transaction(tx=>work({...tx,query:async<T>(sql:string,params?:unknown[])=>{
      if(sql.includes('UPDATE retrieval_runs SET status=$2'))throw Error('fixture interrupted settlement');
      return tx.query<T>(sql,params);
    }}))};
    await assert.rejects(()=>collectNews(failing,provider,request,{limits,clock}),/fixture interrupted/);
    const recovered=await collectNews(f.collector,provider,request,{limits,clock:{now:()=>new Date(+clock.now()+180000)}});
    assert.equal(recovered.status,'failed');assert.equal(recovered.failures[0]?.code,'INTERRUPTED_COLLECTION');assert.equal(calls,1);
    const row=(await f.owner.query('SELECT status,estimated_cost_nanodollars,reserved_cost_nanodollars FROM ai_usage WHERE operation_id=$1',[request.runId])).rows[0]!;
    assert.equal(row.status,'unknown');assert.equal(row.estimated_cost_nanodollars,null);assert.equal(Number(row.reserved_cost_nanodollars),5000000);
  }finally{await f.close();}
});

const publisherOrigin='https://publisher.example.com';
const published='2026-09-17T00:30:00Z';
const metadataHead=(url:string,value=published,type='NewsArticle')=>`<html><head><link rel="canonical" href="${url}"><script type="application/ld+json">${JSON.stringify({'@context':'https://schema.org','@type':type,url,datePublished:value,dateModified:'2026-09-17T00:55:00Z'})}</script></head>`;
const publisherOptions=(transport?:PublisherTransport):PublicationVerificationOptions=>({policies:[{origin:publisherOrigin,
  approvalReference:'fixture-only permission; not a real publisher approval',approvedUntil:'2027-01-01T00:00:00Z',cacheAllowed:true}],...(transport?{transport}:{})});
const metadataResponse=(text:string,kind:'robots'|'head')=>({status:200,contentType:kind==='head'?'text/html; charset=utf-8':'text/plain',cacheControl:'public, max-age=3600',robotsTag:'',text});
const weakArticle=async(path='/one')=>normalizeArticle({url:publisherOrigin+path,title:'Fictional metadata article '+path,source:'Publisher',excerpt:'Fictional source snippet for metadata verification.',
  publishedAt:null,fetchedAt:clock.now().toISOString(),dateKind:'unknown',contentKind:'snippet',rawMetadata:{page_age:'2026-09-17T00:30:00'}});

test('publisher metadata accepts article-bound NewsArticle, Article graph and Open Graph dates with explicit zones',()=>{
  const url=publisherOrigin+'/one';
  assert.equal(publisherMetadata(metadataHead(url),url,clock.now())?.publishedAt,'2026-09-17T00:30:00.000Z');
  assert.equal(publisherMetadata(metadataHead(url,'2026-09-17T08:30:00+08:00','Article'),url,clock.now())?.method,'jsonld');
  const graph={ '@context':'https://schema.org','@graph':[{'@type':'Article',mainEntityOfPage:{'@id':url},datePublished:published}]};
  assert.equal(publisherMetadata(`<head><link rel=canonical href="${url}"><script type="application/ld+json">${JSON.stringify(graph)}</script></head>`,url,clock.now())?.method,'jsonld');
  assert.equal(publisherMetadata(`<head><meta content="${url}" property="og:url"><meta content="${published}" property="article:published_time"></head>`,url,clock.now())?.method,'open_graph');
});

test('publication verification rejects ambiguous, invalid, future, stale and conflicting dates',()=>{
  const url=publisherOrigin+'/one';
  for(const value of ['2026-09-17','2026-09-17T00:30:00','30 minutes ago','2026-02-30T00:30:00Z','2026-09-17T02:00:00Z','2026-09-15T00:30:00Z']){
    assert.equal(publicationTime(value,clock.now()),null);
    assert.throws(()=>publisherMetadata(metadataHead(url,value),url,clock.now()),/PUBLISHER_DATE_UNUSABLE/);
  }
  assert.equal(publicationTime('2026-09-16T01:00:00Z',clock.now()),'2026-09-16T01:00:00.000Z');
  assert.throws(()=>publisherMetadata(metadataHead(url).replace('</head>','<meta property="article:published_time" content="2026-09-17T00:31:00Z"></head>'),url,clock.now()),/PUBLISHER_DATE_CONFLICT/);
});

test('modified/crawled dates, unrelated JSON-LD, body metadata and mismatched article identities cannot establish publication',()=>{
  const url=publisherOrigin+'/one';
  const onlyModified=`<head><link rel="canonical" href="${url}"><meta property="article:modified_time" content="${published}"><script type="application/ld+json">${JSON.stringify({'@type':'NewsArticle',url,dateModified:published,page_fetched:published})}</script></head>`;
  assert.equal(publisherMetadata(onlyModified+`<body><meta property="article:published_time" content="${published}"></body>`,url,clock.now()),null);
  assert.equal(publisherMetadata(metadataHead(publisherOrigin+'/other').replace(`href="${publisherOrigin}/other"`,`href="${url}"`),url,clock.now()),null);
  assert.equal(publisherMetadata(metadataHead(url).replace('https://schema.org','https://untrusted.example/vocabulary'),url,clock.now()),null);
  assert.throws(()=>publisherMetadata(metadataHead(publisherOrigin+'/other'),url,clock.now()),/PUBLISHER_ARTICLE_MISMATCH/);
  assert.throws(()=>publisherMetadata(metadataHead(url).replace('</head>','<meta name="robots" content="noai, noarchive"></head>'),url,clock.now()),/ACCESS_RESTRICTED/);
  assert.throws(()=>publisherMetadata(metadataHead(url).replace('</head>',''),url,clock.now()),/HEAD_INCOMPLETE/);
});

test('publisher network guards reject literal/private/special addresses and mixed public/private DNS without connecting',async()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','100.64.0.1','169.254.169.254','172.16.0.1','192.168.0.1','198.18.0.1','224.0.0.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1','2002:7f00:1::'])assert.equal(publicAddress(ip),false,ip);
  assert.equal(publicAddress('93.184.216.34'),true);assert.equal(publicAddress('2606:4700:4700::1111'),true);
  for(const url of ['http://publisher.example.com/a','https://127.1/a','https://2130706433/a','https://user:pass@publisher.example.com/a','https://publisher.example.com:8443/a','https://publisher.example.com/a?token=secret'])assert.throws(()=>publisherArticleUrl(url));
  const signal=new AbortController().signal;
  await assert.rejects(()=>resolvePublisher('publisher.example.com',signal,async()=>[{address:'93.184.216.34',family:4},{address:'10.0.0.1',family:4}]),/DNS_UNSAFE/);
  assert.equal((await resolvePublisher('publisher.example.com',signal,async()=>[{address:'93.184.216.34',family:4}])).address,'93.184.216.34');
  await assert.rejects(()=>nodePublisherTransport().read(publisherOrigin+'/one','head',signal),/NETWORK_DISABLED/);
});

test('robots restrictions, explicit source approvals and cache permissions are enforced without bypass',()=>{
  const url=new URL(publisherOrigin+'/news/one');
  assert.equal(robotsPermits('User-agent: *\nDisallow: /',url),false);
  assert.equal(robotsPermits('User-agent: *\nDisallow: /news\nAllow: /news/one$',url),true);
  assert.equal(robotsPermits('User-agent: PersonalNewsAgent\nDisallow: /\nUser-agent: *\nAllow: /',url),false);
  assert.equal(robotsPermits('User-agent: *\nCrawl-delay: 10',url),false);
  assert.throws(()=>publicationPolicies({PUBLISHER_DATE_POLICIES_JSON:'[{"origin":"https://127.0.0.1"}]'}),/POLICIES_INVALID/);
  assert.deepEqual(publicationPolicies({}),[]);
});

test('three weak Brave inputs recover two eligible stories, cache proofs and preserve quality/ranking/digest attribution',async()=>{
  const f=await localDatabase();try {
    const results=['one','two','three'].map(path=>({title:'Fictional metadata article '+path,url:publisherOrigin+'/'+path,description:'Fictional source snippet for metadata verification.',page_age:'2026-09-17T00:30:00',age:'30 minutes ago'}));
    const provider=new BraveRetriever('fixture',async()=>Response.json({results}),clock);
    await collectNews(f.collector,provider,braveRun(),{limits,clock});
    assert.equal((await refreshQuality(f.quality,clock.now())).candidates.length,0);
    let reads=0;
    const transport:PublisherTransport={read:async(url,kind)=>{reads++;return metadataResponse(kind==='robots'?'User-agent: *\nAllow: /':metadataHead(url,url.endsWith('/three')?'2026-09-17T00:30:00':published),kind);}};
    await collectNews(f.collector,provider,braveRun(),{limits,clock,publicationVerification:publisherOptions(transport)});
    const quality=await refreshQuality(f.quality,clock.now());assert.equal(quality.candidates.length,2);assert.equal(reads,4);
    const rows=(await f.owner.query('SELECT publication_provenance,date_kind FROM articles ORDER BY canonical_url')).rows;
    assert.equal(rows.filter(r=>r.date_kind==='published').length,2);assert.equal(rows.filter(r=>r.date_kind==='unknown').length,1);
    await collectNews(f.collector,provider,braveRun(),{limits,clock,publicationVerification:publisherOptions(transport)});
    assert.equal(reads,6,'a deferred third candidate gets its first attempt in a later bounded batch');
    await collectNews(f.collector,provider,braveRun(),{limits,clock,publicationVerification:publisherOptions(transport)});
    assert.equal(reads,6,'verified and definitive-negative caches prevent redundant publisher requests');
    assert.equal((await f.owner.query('SELECT count(*)::integer AS n FROM articles')).rows[0]!.n,3);
    const uid=await createFixtureUser(f.owner),rankingId=crypto.randomUUID();
    await rankStories(f.runtime,{model:'gpt-5.6-luna',generate:async req=>({text:JSON.stringify({stories:JSON.parse(req.context).stories.map((s:{clusterId:string})=>({clusterId:s.clusterId,
      primaryCategory:'technology',secondaryCategories:[],region:null,countries:[],importanceScore:50,userRelevanceScore:50,confidence:0.8,importanceReason:'Fictional fixture.',entities:[],topics:[]}))}),
      usage:{inputTokens:100,cachedInputTokens:0,outputTokens:100},requestId:null})},uid,rankingId,quality,digestTestLimits,clock.now());
    const digest=await generateDigest(f.runtime,digestFixtureModel,{userId:uid,operationId:crypto.randomUUID(),rankingOperationIds:[rankingId],periodStart:since,periodEnd:clock.now()},digestTestLimits,{},clock.now());
    assert.equal(digest.digest!.outputStoryCount,2);assert.ok(digest.digest!.sections.flatMap(s=>s.items).every(i=>i.sources[0]!.url.startsWith(publisherOrigin)));
    const excluded=(await f.owner.query("SELECT raw_metadata->'publication_verification' AS verdict FROM article_retrievals WHERE raw_metadata->'publication_verification'->>'reason'='PUBLISHER_COLLECTION_LIMIT' LIMIT 1")).rows;
    assert.equal(excluded.length,1);
  }finally{await f.close();}
});

test('concurrent verification of a shared URL does not duplicate requests or wait for the first user',async()=>{
  const f=await localDatabase();try {
    let reads=0,enter!:()=>void,release!:()=>void;
    const entered=new Promise<void>(r=>{enter=r;}),gate=new Promise<void>(r=>{release=r;});
    const transport:PublisherTransport={read:async(url,kind)=>{reads++;if(kind==='head'){enter();await gate;}return metadataResponse(kind==='robots'?'User-agent: *\nAllow: /':metadataHead(url),kind);}};
    const article=await weakArticle();
    const first=publicationVerifier(f.collector,publisherOptions(transport),clock)(article,new AbortController().signal);
    await entered;
    try {
      const second=await publicationVerifier(f.collector,publisherOptions(transport),clock)(article,new AbortController().signal);
      assert.equal(second.dateKind,'unknown');assert.equal(reads,2);
    }finally{release();}
    assert.equal((await first).dateKind,'published');
    assert.equal((await publicationVerifier(f.collector,publisherOptions(transport),clock)(article,new AbortController().signal)).dateKind,'published');
    assert.equal(reads,2);
    assert.equal((await publicationVerifier(f.collector,undefined,clock)(article,new AbortController().signal)).dateKind,'unknown','cached HTML dates require current source approval');
  }finally{await f.close();}
});

test('matching enabled public RSS entries recover Brave dates with no publisher request and no duplicate article',async()=>{
  const f=await localDatabase();try {
    const url=publisherOrigin+'/feed-story';
    const xml=`<rss><channel><item><title>Feed-backed article</title><link>${url}?utm_source=feed</link><description>Fictional shared evidence.</description><pubDate>Thu, 17 Sep 2026 00:30:00 GMT</pubDate></item></channel></rss>`;
    const feed={...source,url:source.url+'?token=fixture-secret'};
    await collectNews(f.collector,new RssRetriever(feed,response(xml),clock),rssRun({source:feed,blockedDomains:[]}),{clock});
    const provider=new BraveRetriever('fixture',async()=>Response.json({results:[{title:'Feed-backed article',url,page_age:'2026-09-17T00:30:00'}]}),clock);
    const run=await collectNews(f.collector,provider,braveRun(),{limits,clock});assert.equal(run.number_duplicates,1);
    const metadata=(await f.owner.query("SELECT ar.raw_metadata->'publication_verification' AS proof FROM article_retrievals ar JOIN retrieval_runs r ON r.id=ar.run_id WHERE r.provider='brave'")).rows[0]!.proof as {method:string};
    assert.equal(metadata.method,'rss');assert.ok(!JSON.stringify(metadata).includes('fixture-secret'));
    assert.equal((await refreshQuality(f.quality,clock.now())).candidates.length,1);
    assert.equal((await f.owner.query('SELECT count(*)::integer AS n FROM publisher_metadata_requests')).rows[0]!.n,0);
  }finally{await f.close();}
});

test('publisher denials, redirects, no-store, oversized responses and missing permissions leave dates unknown',async()=>{
  for(const mode of ['unapproved','expired','no-cache-permission','robots','redirect','forbidden','no-store','noai','oversize','missing']) {
    const f=await localDatabase();try {
      let reads=0;
      const transport:PublisherTransport={read:async(url,kind)=>{
        reads++;
        if(mode==='redirect'||mode==='forbidden')return {...metadataResponse('',kind),status:mode==='redirect'?302:403};
        if(kind==='robots')return metadataResponse(mode==='robots'?'User-agent: *\nDisallow: /':'User-agent: *\nAllow: /',kind);
        return {...metadataResponse(mode==='oversize'?'x'.repeat(65537):mode==='missing'?`<head><link rel=canonical href="${url}"></head>`:metadataHead(url),kind),
          cacheControl:mode==='no-store'?'no-store':'public',robotsTag:mode==='noai'?'noai':''};
      }};
      const options=publisherOptions(transport);
      if(mode==='unapproved')options.policies=[];
      if(mode==='expired')options.policies[0]!.approvedUntil='2026-01-01T00:00:00Z';
      if(mode==='no-cache-permission')options.policies[0]!.cacheAllowed=false;
      const result=await publicationVerifier(f.collector,options,clock)(await weakArticle(),new AbortController().signal);
      assert.equal(result.publishedAt,null,mode);assert.equal(result.dateKind,'unknown',mode);
      if(['unapproved','expired','no-cache-permission'].includes(mode))assert.equal(reads,0,mode);
      else if(['robots','redirect','forbidden'].includes(mode))assert.equal(reads,1,mode);
      else assert.equal(reads,2,mode);
      const cached=(await f.owner.query("SELECT evidence FROM publication_date_cache WHERE status='verified'")).rows;
      assert.equal(cached.length,0,mode);
    }finally{await f.close();}
  }
});

test('publisher request concurrency is globally bounded across distinct articles and errors do not expose response text',async()=>{
  const f=await localDatabase();try {
    const transport:PublisherTransport={read:async()=>{throw Error('private provider response must never be persisted');}};
    await f.owner.query(`INSERT INTO publisher_metadata_requests(origin,expires_at)
      VALUES($1,clock_timestamp()+interval '3 seconds')`,[publisherOrigin]);
    const result=await publicationVerifier(f.collector,publisherOptions(transport),clock)(await weakArticle(),new AbortController().signal);
    assert.equal((result.rawMetadata.publication_verification as {reason:string}).reason,'PUBLISHER_ADMISSION_LIMIT');
    await f.owner.query('UPDATE publisher_metadata_requests SET finished=true');
    const failed=await publicationVerifier(f.collector,publisherOptions(transport),clock)(await weakArticle('/failed'),new AbortController().signal);
    assert.ok(!JSON.stringify(failed.rawMetadata).includes('private provider'));
    const rows=await f.owner.query('SELECT evidence,reason FROM publication_date_cache');
    assert.ok(!JSON.stringify(rows.rows).includes('private provider'));
  }finally{await f.close();}
});

test('Node metadata transport pins DNS and TLS, rejects redirects and exposes only the bounded head',async()=>{
  let dns=0,requests=0;
  const url=publisherOrigin+'/one',head=metadataHead(url);
  const requester=((actual:URL,options:RequestOptions,callback:(response:IncomingMessage)=>void)=>{
    requests++;
    assert.equal(actual.href,url);assert.equal(options.servername,'publisher.example.com');assert.equal(options.rejectUnauthorized,true);
    assert.equal(options.agent,false);assert.equal(options.family,4);
    assert.ok(String((options.headers as Record<string,string>).Range).startsWith('bytes=0-'));
    const lookup=options.lookup!;
    for(let i=0;i<2;i++)lookup('publisher.example.com',{},(error,address)=>{assert.equal(error,null);assert.equal(address,'93.184.216.34');});
    const req=new EventEmitter() as EventEmitter&{end:()=>void};
    req.end=()=>{const response=Readable.from([Buffer.from(head+'<body>FULL_ARTICLE_MUST_NOT_BE_RETAINED</body>')]);
      Object.assign(response,{statusCode:200,headers:{'content-type':'text/html; charset=utf-8','cache-control':'public'}});callback(response as IncomingMessage);};
    return req;
  }) as unknown as typeof httpsRequest;
  const transport=nodePublisherTransport({resolver:async()=>{dns++;return [{address:'93.184.216.34',family:4}];},requester});
  const result=await transport.read(url,'head',new AbortController().signal);
  assert.equal(dns,1);assert.equal(requests,1);assert.equal(result.text,head);assert.ok(!result.text.includes('FULL_ARTICLE'));
  const unsafe=nodePublisherTransport({resolver:async()=>[{address:'127.0.0.1',family:4}],requester});
  await assert.rejects(()=>unsafe.read(url,'head',new AbortController().signal),/DNS_UNSAFE/);assert.equal(requests,1);
  const redirect=((_url:URL,_options:RequestOptions,callback:(response:IncomingMessage)=>void)=>{
    requests++;const req=new EventEmitter() as EventEmitter&{end:()=>void};
    req.end=()=>{const response=Readable.from([]);Object.assign(response,{statusCode:302,headers:{location:'https://127.0.0.1/private','content-type':'text/html'}});callback(response as IncomingMessage);};return req;
  }) as unknown as typeof httpsRequest;
  await assert.rejects(()=>nodePublisherTransport({resolver:async()=>[{address:'93.184.216.34',family:4}],requester:redirect}).read(url,'head',new AbortController().signal),/REDIRECT_REJECTED/);
  assert.equal(requests,2,'redirect target is never requested');
});

test('publisher cache honors restrictive max-age and contains only date provenance',async()=>{
  const f=await localDatabase();try {
    let reads=0;
    const transport:PublisherTransport={read:async(url,kind)=>{reads++;return {...metadataResponse(kind==='robots'?'User-agent: *\nAllow: /':metadataHead(url),kind),cacheControl:'public, max-age=30'};}};
    const article=await weakArticle();
    assert.equal((await publicationVerifier(f.collector,publisherOptions(transport),clock)(article,new AbortController().signal)).dateKind,'published');
    const row=(await f.owner.query('SELECT evidence,expires_at FROM publication_date_cache')).rows[0]!;
    assert.equal(+(row.expires_at as Date),+clock.now()+30000);
    assert.deepEqual(Object.keys(row.evidence as object).sort(),['articleUrl','field','method','publishedAt','sourceUrl','value','verifiedAt']);
    await publicationVerifier(f.collector,publisherOptions(transport),{now:()=>new Date(+clock.now()+31000)})(article,new AbortController().signal);
    assert.equal(reads,4,'expired proof is refreshed with a new bounded metadata read');
    await assert.rejects(()=>f.runtime.query('SELECT * FROM publication_date_cache'));
  }finally{await f.close();}
});
