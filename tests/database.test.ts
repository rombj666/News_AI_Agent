import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { localDatabase } from '../src/db/local.js';
import { loadMigrations, migrate } from '../src/db/file-migrations.js';
import { asUser,type Database } from '../src/db/database.js';
import { PGlite } from '@electric-sql/pglite';
import { databaseReadiness } from '../src/db/readiness.js';
import { createUser } from '../src/services/identity.js';
import { decideProposal, proposePreferences, readPreferences } from '../src/services/preferences.js';
import { createConversation, saveMessage, searchHistory } from '../src/services/history.js';
import { recordSharedUsage, recordUserUsage, userUsageSummary, type UsageEntry } from '../src/usage/ledger.js';

let db: Awaited<ReturnType<typeof localDatabase>>;
let alice: string;
let bob: string;
const now = new Date('2026-09-17T01:00:00Z');
const clock = { now: () => now };

before(async () => {
  db = await localDatabase();
  alice = await createUser(db.owner);
  bob = await createUser(db.owner);
});
after(async () => { await db?.close(); });

test('migrations are repeatable, checksum protected and atomic on failure', async () => {
  const migrations = await loadMigrations();
  assert.deepEqual(await migrate(db.owner, migrations), []);
  await assert.rejects(() => migrate(db.owner, [{ ...migrations[0]!, sql: migrations[0]!.sql + '\n-- changed' }]), /Applied migration changed/);
  await assert.rejects(() => migrate(db.owner, [{ name: '9999_broken.sql', sql: 'CREATE TABLE must_rollback(id int); SELECT missing_column;' }]));
  const result = await db.owner.query<{ relation: string | null }>("SELECT to_regclass('must_rollback')::text AS relation");
  assert.equal(result.rows[0]!.relation, null);
});

test('each onboarding creates a separate user with default preferences', async () => {
  assert.notEqual(alice, bob);
  assert.equal((await readPreferences(db.runtime, bob)).document.deliveryEnabled, false);
});

test('RLS denies unscoped reads and writes and filters users even without a WHERE clause', async () => {
  assert.equal((await db.runtime.query('SELECT * FROM user_preferences')).rows.length, 0);
  const owned = await asUser(db.runtime, alice, (tx) => tx.query<{ user_id: string }>('SELECT user_id FROM user_preferences'));
  assert.deepEqual(owned.rows.map((row) => row.user_id), [alice]);
  const users = await asUser(db.runtime, alice, (tx) => tx.query<{ id: string }>('SELECT id FROM users'));
  assert.deepEqual(users.rows.map((row) => row.id), [alice]);
  assert.equal((await db.runtime.query('SELECT * FROM user_preferences')).rows.length, 0, 'transaction-local identity must not leak');
  await assert.rejects(() => asUser(db.runtime, alice, (tx) => tx.query('INSERT INTO conversations(user_id) VALUES ($1)', [bob])));
});

test('proposal cannot affect preferences before confirmation; cross-user, replay and stale changes fail', async () => {
  const initial = await readPreferences(db.runtime, alice);
  const proposal = await proposePreferences(db.runtime, alice, { ...initial.document, topics: { AI: 5 } }, clock);
  const stale = await proposePreferences(db.runtime, alice, { ...initial.document, topics: { Technology: 4 } }, clock);
  assert.deepEqual((await readPreferences(db.runtime, alice)).document, initial.document);
  await assert.rejects(() => decideProposal(db.runtime, bob, proposal.id, 'confirm', clock), /NOT_FOUND/);
  const confirmed = await decideProposal(db.runtime, alice, proposal.id, 'confirm', clock);
  assert.equal(confirmed.document.topics.AI, 5);
  assert.equal(confirmed.version, initial.version + 1);
  await assert.rejects(() => decideProposal(db.runtime, alice, proposal.id, 'confirm', clock), /NOT_PENDING/);
  await assert.rejects(() => decideProposal(db.runtime, alice, stale.id, 'confirm', clock), /STALE/);
  assert.equal((await readPreferences(db.runtime, alice)).version, confirmed.version);
  assert.deepEqual((await readPreferences(db.runtime, bob)).document.topics, {});
});

test('expired, cancelled, no-op and invalid proposals never modify profile', async () => {
  const current = await readPreferences(db.runtime, alice);
  const candidate = { ...current.document, language: 'zh' };
  const expired = await proposePreferences(db.runtime, alice, candidate, clock);
  await assert.rejects(() => decideProposal(db.runtime, alice, expired.id, 'confirm', {
    now: () => new Date(now.getTime() + 15 * 60_000),
  }), /EXPIRED/);
  const cancelled = await proposePreferences(db.runtime, alice, candidate, clock);
  await decideProposal(db.runtime, alice, cancelled.id, 'cancel', clock);
  await assert.rejects(() => decideProposal(db.runtime, alice, cancelled.id, 'confirm', clock), /NOT_PENDING/);
  await assert.rejects(() => proposePreferences(db.runtime, alice, current.document, clock), /NO_CHANGE/);
  await assert.rejects(() => proposePreferences(db.runtime, alice, { ...candidate, topics: { AI: 99 } }, clock));
  assert.deepEqual(await readPreferences(db.runtime, alice), current);
});

test('duplicate confirmations only apply once', async () => {
  const profile = await readPreferences(db.runtime, bob);
  const proposal = await proposePreferences(db.runtime, bob, { ...profile.document, writingStyle: 'concise' }, clock);
  const results = await Promise.allSettled([
    decideProposal(db.runtime, bob, proposal.id, 'confirm', clock),
    decideProposal(db.runtime, bob, proposal.id, 'confirm', clock),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await readPreferences(db.runtime, bob)).version, profile.version + 1);
});

test('old conversations remain searchable; ownership, dates, query values and result bounds are enforced', async () => {
  const conversation = await createConversation(db.runtime, alice);
  await saveMessage(db.runtime, alice, { conversationId: conversation, role: 'user', content: 'NVIDIA chips discussion in January', createdAt: new Date('2026-01-20') });
  await asUser(db.runtime, alice, (tx) => tx.query('UPDATE conversations SET archived_at = $2 WHERE id = $1', [conversation, now.toISOString()]));
  await assert.rejects(() => saveMessage(db.runtime, bob, { conversationId: conversation, role: 'user', content: 'foreign write', createdAt: now }));
  const history = await searchHistory(db.runtime, alice, { query: 'NVIDIA', since: new Date('2026-01-01'), until: new Date('2026-02-01') });
  assert.equal(history.length, 1);
  assert.match(history[0]!.content, /January/);
  assert.equal((await searchHistory(db.runtime, bob, { query: 'NVIDIA' })).length, 0);
  assert.equal((await searchHistory(db.runtime, alice, { query: 'NVIDIA', since: new Date('2026-09-01') })).length, 0);
  assert.equal((await searchHistory(db.runtime, alice, { query: "' OR 1=1 --" })).length, 0);
  await assert.rejects(() => searchHistory(db.runtime, alice, { query: 'NVIDIA', limit: 100 }));
  await assert.rejects(() => searchHistory(db.runtime, alice, { query: 'NVIDIA', since: now, until: new Date('2026-01-01') }));
});

function entry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    operationId: randomUUID(), attempt: 1, provider: 'openai', model: 'gpt-5.6-luna', jobType: 'digest',
    requestId: null, status: 'succeeded', inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200,
    searchCalls: 0, estimatedCostNanodollars: 440_000n, rateSnapshot: { version: 'test' },
    executionTimeMs: 10, createdAt: now, ...overrides,
  };
}

test('usage preserves billable retries and unknown costs, deduplicates writes and separates shared/private totals', async () => {
  const first = entry();
  assert.equal(await recordUserUsage(db.runtime, alice, first), true);
  assert.equal(await recordUserUsage(db.runtime, alice, first), false);
  assert.equal(await recordUserUsage(db.runtime, alice, { ...first, attempt: 2, status: 'failed' }), true);
  await recordUserUsage(db.runtime, alice, entry({ status: 'unknown', inputTokens: null, cachedInputTokens: null, outputTokens: null, estimatedCostNanodollars: null }));
  await recordSharedUsage(db.owner, entry({ provider: 'brave', model: null, inputTokens: null, cachedInputTokens: null, outputTokens: null, searchCalls: 1, estimatedCostNanodollars: 5_000_000n }));
  const summary = await userUsageSummary(db.runtime, alice, new Date('2026-09-01'), new Date('2026-10-01'));
  assert.deepEqual(summary, [{ provider: 'openai', knownCostNanodollars: 880_000n, attempts: 3, unknownCostAttempts: 1 }]);
  assert.deepEqual(await userUsageSummary(db.runtime, bob, new Date('2026-09-01'), new Date('2026-10-01')), []);
  const visible = await asUser(db.runtime, alice, (tx) => tx.query('SELECT * FROM ai_usage'));
  assert.equal(visible.rows.length, 3);
  await assert.rejects(() => recordSharedUsage(db.runtime, entry()));
  await assert.rejects(() => recordUserUsage(db.runtime, alice, entry({ inputTokens: null })));
});

test('scheduled occurrences have an owner-scoped uniqueness constraint', async () => {
  const sql = "INSERT INTO job_runs(user_id, job_type, occurrence_key) VALUES ($1, 'digest', '2026-09-17-07:00')";
  await asUser(db.runtime, alice, (tx) => tx.query(sql, [alice]));
  await assert.rejects(() => asUser(db.runtime, alice, (tx) => tx.query(sql, [alice])));
  await asUser(db.runtime, bob, (tx) => tx.query(sql, [bob]));
});

test('0012/0013 upgrade populated legacy data without losing holds, rewriting publication dates or seeding allowances',async()=>{
  const engine=new PGlite();await engine.waitReady;
  const owner:Database={query:<T>(sql:string,params?:unknown[])=>engine.query<T>(sql,params),exec:sql=>engine.exec(sql),
    transaction:work=>engine.transaction(tx=>work({query:<T>(sql:string,params?:unknown[])=>tx.query<T>(sql,params),exec:sql=>tx.exec(sql)}))};
  try {
    const migrations=await loadMigrations();
    await migrate(owner,migrations.filter(m=>m.name<'0012_'));
    const id=crypto.randomUUID();
    await owner.query(`INSERT INTO retrieval_runs(id,provider,query,category,since_at,request_key,item_limit,started_at,reserved_cost_nanodollars,pricing_version)
      VALUES($1,'brave','public fixture','world',$2,'legacy',3,$2,5000000,'fixture')`,[id,now.toISOString()]);
    await recordSharedUsage(owner,entry({operationId:id,provider:'brave',model:null,status:'unknown',inputTokens:null,cachedInputTokens:null,
      outputTokens:null,searchCalls:1,estimatedCostNanodollars:null}));
    await owner.query(`INSERT INTO articles(canonical_url,title,normalized_title,title_hash,source_name,source_domain,description,published_at,fetched_at,date_kind,content_kind)
      VALUES('https://example.com/legacy','Legacy publication','legacy publication',repeat('a',64),'Example','example.com','Public fixture',$1,$1,'published','snippet')`,[now.toISOString()]);
    await migrate(owner,migrations.filter(m=>m.name.startsWith('0012_')));
    const row=(await owner.query('SELECT held_nanodollars,unknown_unreserved,month_start::text FROM provider_usage_months')).rows[0]!;
    assert.equal(Number(row.held_nanodollars),5000000);assert.equal(row.unknown_unreserved,0);assert.equal(row.month_start,'2026-09-01');
    assert.equal(Number((await owner.query('SELECT reserved_cost_nanodollars FROM ai_usage')).rows[0]!.reserved_cost_nanodollars),5000000);
    assert.equal((await owner.query('SELECT count(*)::integer AS n FROM provider_resource_policies')).rows[0]!.n,0);
    assert.equal((await owner.query("SELECT current_setting('row_security') AS setting")).rows[0]!.setting,'on');
    await migrate(owner,migrations.filter(m=>m.name.startsWith('0013_')));
    const article=(await owner.query<{published_at:Date;publication_provenance:unknown}>('SELECT published_at,publication_provenance FROM articles')).rows[0]!;
    assert.equal(article.published_at.toISOString(),now.toISOString());assert.equal(article.publication_provenance,null);
    assert.deepEqual(await migrate(owner,migrations),['0014_web_app.sql','0015_web_search_briefings.sql','0016_news_feed.sql','0017_news_feed_additions.sql','0018_feed_seen.sql']);
    assert.deepEqual(await migrate(owner,migrations),[]);
  }finally{await engine.close();}
});

test('readiness checks current schema, restricted grants, forced RLS and enabled accounting triggers without writes',async()=>{
  await databaseReadiness(db.runtime,'news_runtime');
  await databaseReadiness(db.collector,'news_collector');
  await databaseReadiness(db.quality,'news_quality');
  assert.equal((await db.owner.query('SELECT * FROM publisher_metadata_requests')).rows.length,0);
  await db.owner.exec('ALTER TABLE ai_usage DISABLE TRIGGER provider_resources');
  try{await assert.rejects(()=>databaseReadiness(db.runtime,'news_runtime'),/DATABASE_SECURITY_NOT_READY/);}
  finally{await db.owner.exec('ALTER TABLE ai_usage ENABLE TRIGGER provider_resources');}
  await db.owner.exec('ALTER TABLE user_preferences NO FORCE ROW LEVEL SECURITY');
  try{await assert.rejects(()=>databaseReadiness(db.collector,'news_collector'),/DATABASE_SECURITY_NOT_READY/);}
  finally{await db.owner.exec('ALTER TABLE user_preferences FORCE ROW LEVEL SECURITY');}
  await db.owner.exec('GRANT CREATE ON SCHEMA public TO news_runtime');
  try{await assert.rejects(()=>databaseReadiness(db.runtime,'news_runtime'),/DATABASE_SECURITY_NOT_READY/);}
  finally{await db.owner.exec('REVOKE CREATE ON SCHEMA public FROM news_runtime');}
  await db.owner.exec('REVOKE INSERT ON publication_date_cache FROM news_collector');
  try{await assert.rejects(()=>databaseReadiness(db.collector,'news_collector'),/DATABASE_GRANTS_NOT_READY/);}
  finally{await db.owner.exec('GRANT INSERT ON publication_date_cache TO news_collector');}
});
