# M1.2.5 — Cloudflare and Neon readiness, 2026-11-18

Safe local preparation is complete. **Production readiness is not established.**
No remote Worker/database, production secret, paid API or publisher was accessed.
No deployment, cloud resource creation or actual Telegram operation occurred.
No staging resources were supplied and explicitly authorized for this task.

## Results

| Component | Status | Changes / evidence | Remaining gate |
| --- | --- | --- | --- |
| Cloudflare compatibility | Verified locally | Both configs bundle; actual workerd starts; HTTP gates and fixture processing pass | Deployed runtime, resource measurements, Neon protocol |
| Neon database | Reviewed / locally exercised | One-client transactions, restricted roles, RLS/grant probes | Approved empty staging database; simultaneous independent connections |
| Migrations 0012/0013 | Passed in PGlite | Populated upgrade, unchanged dates/holds, checksum replay and rollback | Identical SQL on real PostgreSQL |
| Background reliability | Passed offline | Lease, cancellation, replay, snapshot and admission regressions | Real contention, process termination, ambiguous network settlement |
| Multi-user concurrency | Partial | PGlite and mocked-pool isolation/admission tests | PGlite serializes transactions; no Neon concurrency claim |
| Publisher verification | Safe fallback retained | Portable metadata/RSS works in workerd; Node transport absent from bundle | Worker HTML disabled pending equivalent egress/security and access approvals |
| Staging preparation | Prepared, undeployed | Separate closed config, no routes/cron/secrets/AI/publisher policies | Account/resource/cost approval and staging credentials |
| Monitoring / diagnostics | Prepared locally | New schema/grant/RLS/trigger readiness checks; runbook below | Remote metrics, alerting, retention and rollback drill |

Node **22.23.3**, npm **10.9.9**: `npm run check` passed; **283 tests passed**,
zero failures/skips/cancellations (~73 seconds). Foundation, quality, digest,
scheduler and Telegram demos passed using mocks. Four cases were added to
existing test files; the existing upgrade case was expanded. No automated test
file, dependency or migration was added/changed. `git diff --check` passed.

## Worker compatibility and local execution

The entrypoint's application closure includes configuration, Neon, retrieval,
quality, ranking, digest, scheduling and existing channel adapters. It uses Web
Crypto, fetch/streams, AbortSignal.any/timeout, URL, Intl and timers. Neon supplies
bundled browser-compatible helpers. Both bundles work without `nodejs_compat`.
Node-only publisher DNS/net/HTTPS/Buffer code and local DB/migration/operator
scripts are outside the Worker import graph. No compatibility date was changed.
TypeScript's Node types alone do not prove Worker support; actual bundling and
workerd execution supplement that check.

Final production and staging bundles: **1,371,288 bytes**, gzip **275,960 bytes**,
Wrangler 4.141.0, workerd 1.20260925.1, compatibility date 2026-09-17. This checks
the installed runtime, not every future deployed runtime. In workerd, `/health`
returned 200, unauthenticated `/ready` 403, and an unknown route 404. An in-memory
wrapper invoked the existing scheduled handler with an injected tick (one call).
It processed existing RSS (7 valid fixture items), Brave (3 fixture items),
normalization, quality fixtures (4 candidates), publication metadata, stable IDs,
and an OpenAI adapter with a mock structured response. Neon Pool construction
and closure worked without connecting. External Worker egress was blocked;
observed external requests: **zero**. Real Cron timing, Neon wire traffic and
provider connectivity remain unverified.

A direct Miniflare scheduled-RPC probe stalled and was terminated. The bounded
wrapper checked the scheduled-handler implementation instead; no live scheduled
event success is claimed. Probe source was an in-memory stdin module, not a new
test file. Artifacts are under `/private/tmp/news-ai-m125-*` and are untracked.

## Database review and readiness

`productionReady` now checks all three roles against 0012/0013 columns/tables,
individual required grants, forced RLS on private tables, absence of public-schema
CREATE, restricted account-policy visibility, enabled accounting/admission
triggers and the fixed definer-function search path. These are catalog/zero-row
probes: no settings, identities, reservations or provider work are created.
Missing objects fail readiness with the existing sanitized HTTP 503 behavior.
This is not a complete schema-checksum or security certification.

Grant scripts now revoke public-schema CREATE from PUBLIC. Existing direct or
inherited CREATE grants are not silently removed: readiness rejects them for
operator investigation. This protects privileged SQL search paths. **No deployed
or undeployed migration SQL was edited** in M1.2.5.

The migrations use standard PostgreSQL transactional DDL, jsonb, timestamptz,
partial/unique indexes, row/advisory transaction locks and PL/pgSQL triggers.
0012 needs a privileged migration identity with full ledger visibility under
forced RLS; `SET LOCAL row_security=off` fails restricted migration rather than
bypassing RLS. Account allowances are not seeded. 0013 adds public evidence/cache
and request coordination without backfilling publication dates. UUID ownership,
composite references and transaction-local `app.user_id` remain intact.

Neon pools remain per invocation/role, max 3, 15-second connection timeout,
30-second statement and idle-transaction timeouts. Interactive transactions stay
on one WebSocket client; Worker transactions discard it, and invocation pools
close in `finally`. Ambiguous COMMIT is never retried. Tests verify rollback and
discard plus rejection of superuser/BYPASSRLS/CREATEROLE/CREATEDB/table ownership
and elevated memberships before application work. Real cold starts, proxy
behavior, cancellation and fleet-wide connection capacity are not verified.
Per-pool size is not an account-wide connection cap. See
[Neon connection lifetime guidance](https://neon.com/docs/serverless/serverless-driver).

Existing locks coordinate admission, exact article persistence, immutable quality
snapshots and shared collection leases. Provider network work remains outside
admission transactions. PGlite regressions preserve unknown holds, stable child
IDs, fenced settlement, replay and isolation; they cannot prove real multi-session
lock ordering/deadlocks or Neon proxy semantics. The extended populated upgrade
keeps old article publication dates/provenance and unknown Brave holds unchanged.
No local PostgreSQL server executable was available; none was installed.

## Resource and lifetime gates

Cloudflare documents 128 MB isolate memory, six simultaneous outbound connections,
30 seconds of HTTP `waitUntil` extension and 15-minute Cron wall time. A minute
Cron on Workers Paid has a documented 30-second CPU limit. Network waiting is
different from CPU time; Free-tier limits must not be assumed sufficient. No
account plan or limits were changed. Recheck
[platform limits](https://developers.cloudflare.com/workers/platform/limits/)
for the approved account before rollout.

The neutral runner bounds batches to eight minutes/100 caller-selected UUIDs,
retrieval and model work are cancellable, and quality selects at most 2,000 recent
articles. These are application bounds, not proof of CPU/memory/SQL round-trip
capacity. Snapshot persistence uses multiple SQL statements and shared locks.
Measure worst-case CPU, memory, SQL latency, connection usage and backlog in
staging; do not raise budgets or limits merely to pass a load test.

The existing pilot tick allows up to ten mapped users and drains their inboxes
sequentially before scheduled work. Its ten-minute deadline is checked only before
each scheduled user. Inbox drain windows are four minutes each, checked between
items; an already-running item can exceed that window. Generation is bounded per
pipeline, and delivery has separate behavior. **The entire tick is not hard-bounded
within Cron wall time across all users.** Minute invocations can overlap. Existing
leases/idempotency reduce duplicate effects but do not prove fleet capacity.
Changing inbox/delivery lifetime would touch explicitly deferred Telegram work;
that implementation remains unchanged and needs separate authorization.

The neutral backend requires operator account-policy presence. Legacy pilot
entrypoints retain optional-policy behavior; readiness does not imply policies
or approved account allowances exist. No policy, budget or paid quota was selected
or increased. Install only expressly approved policy values before live scaling.

## Worker publisher HTML decision

HTML stays disabled. Policy/robots parsing, metadata, exact URL identity,
timezone/freshness, cache and request admission are portable. Node transport
pins a checked public DNS answer into TLS and validates the original certificate
hostname. Generic Worker fetch does not establish that same binding. DoH followed
by hostname fetch would perform a second DNS decision, leaving rebinding unproven.

Worker `resolveOverride` is zone/hostname restricted, not arbitrary public-IP
pinning for publisher origins. TCP sockets have network restrictions, but the
reviewed contract does not establish the required arbitrary publisher pin plus
original-host TLS validation. No weaker fetch transport, custom TLS implementation,
new proxy, paid service or infrastructure was introduced. This is a finding about
the reviewed solution, not proof that every possible Worker design is impossible.
See [request routing](https://developers.cloudflare.com/workers/runtime-apis/request/)
and [TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/).

Workers retain exact-URL proof from configured RSS. Unverified Brave articles stay
excluded under the unchanged 24-hour rule. Enabling HTML requires a separately
approved equivalent audited egress transport or secure Node verification service,
and source-specific expiring commercial/cache permissions. Those are separate
decisions. No real publisher was accessed.

## Reproduction — offline

Use `.nvmrc` / Node >=22.12 and installed lockfile dependencies (`npm ci` if
absent). Do not load credential files. These use mocks and disposable PGlite:

```sh
npm run check
npm test
npm run demo
npm run demo:quality
npm run demo:digest
npm run demo:scheduler
npm run demo:telegram
```

This session used a cleared environment with installed Node 22.23.3 on PATH;
tsx/workerd needed local IPC/loopback permission. No original live-verification
PGlite data was opened. **Do not use** `production:check-live` or `test:live:*` as
readiness-only checks: they can write data, call paid APIs or interact with Telegram.

Wrangler can read local credential files, so run a dry build in a clean temporary
copy using the locked CLI (no network-installing npx):

```sh
node --input-type=module <<'JS'
import {mkdtemp,cp,symlink} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
const directory=await mkdtemp('/private/tmp/news-ai-worker-check-');
for(const file of ['src','package.json','package-lock.json','tsconfig.json','wrangler.jsonc','wrangler.staging.jsonc'])
  await cp(file,`${directory}/${file}`,{recursive:true});
await symlink(`${process.cwd()}/node_modules`,`${directory}/node_modules`);
for(const config of ['wrangler.jsonc','wrangler.staging.jsonc']) {
  const result=spawnSync(process.execPath,['node_modules/wrangler/bin/wrangler.js','deploy',
    '--dry-run','--config',config,'--outdir',`dist-${config}`],{cwd:directory,
    env:{PATH:process.env.PATH,WRANGLER_SEND_METRICS:'false',CI:'true',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',WRANGLER_LOG_PATH:`${directory}/wrangler.log`},stdio:'inherit'});
  if(result.status!==0)process.exit(1);
}
console.log(directory);
JS
```

`deploy --dry-run` builds and exits without upload or account authentication.
To reproduce the local runtime routing probe, set CHECK_DIRECTORY to the printed
directory, then use installed Miniflare (Wrangler dependency):

```sh
node --input-type=module <<'JS'
import {Miniflare} from 'miniflare';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const directory=process.env.CHECK_DIRECTORY;
if(!directory?.startsWith('/private/tmp/news-ai-worker-check-'))throw Error('CHECK_DIRECTORY_REQUIRED');
const contents=await readFile(`${directory}/dist-wrangler.jsonc/worker.js`,'utf8');
let requests=0;
const mf=new Miniflare({port:0,cf:false,telemetry:{enabled:false},workers:[{
  config:{name:'offline-news',compatibilityDate:'2026-09-17',manifest:{
    mainModule:'worker.js',modulesRoot:directory,modules:{'worker.js':{type:'esm',contents}}}},
  dev:{rootPath:directory,outboundService:{type:'fetcher',handler:()=>{
    requests++;throw Error('OFFLINE_EGRESS_BLOCKED');}}}}]});
const watchdog=setTimeout(()=>process.exit(1),20000);
try {
  for(const [path,status] of [['/health',200],['/ready',403],['/unknown',404]])
    assert.equal((await mf.dispatchFetch(`https://offline.test${path}`)).status,status);
  assert.equal(requests,0);console.log('workerd routing passed; external requests: 0');
}finally{clearTimeout(watchdog);await mf.dispose();}
JS
```

## Staging setup and approvals — not executed

Approve the exact Cloudflare account/staging Worker, a **fresh empty Neon staging
project/database**, expected endpoint/PostgreSQL version, permitted resource costs,
staging secret writes/deployment and restricted route. Do not branch production
data into staging. A branch of an already empty staging parent is acceptable.
Supply credentials securely in ignored files/operator environment, never chat.
Local preparation authorization does not authorize cloud resource creation.

1. Record approved project/branch/database IDs and verify the endpoint in the
   Neon console. Use a direct endpoint and privileged migration identity with
   full ledger visibility. Never bind it to a Worker. Record a staging snapshot
   before upgrade. Use the existing transactional/checksum migration runner,
   then reviewed grants, before updated code. Never concatenate SQL or modify
   applied checksums. A populated upgrade must be measured for lock duration.
2. Provision exact `news_runtime`, `news_collector`, `news_quality` LOGIN roles,
   NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB, with no schema/table ownership
   or elevated memberships. The grant script initially creates NOLOGIN roles;
   enable only staging logins and set passwords interactively (e.g. psql
   `\password news_runtime`). Neon owner credentials are migration-only.
3. Supply separate staging runtime/collector/quality URLs and health secret.
   The existing Worker still requires pilot identity configuration. Readiness-only
   checks can use synthetic staged users and a nonfunctional fixture bot token:
   no real bot, webhook registration, paid API keys or provider policies. Keep
   cron, AI and publisher approvals disabled. A neutral public API is later work.
4. `wrangler.staging.jsonc` is independent: no routes, workers.dev, previews, cron,
   provider keys or inherited production secrets. Existing preflight scripts read
   **wrangler.jsonc**; their env-file-loading npm commands do not select staging.
   Use explicit isolated staging environment with `productionReady(stagingEnv)`,
   or protected `/ready` after an approved restricted route is installed.
5. Only with explicit remote-write/deployment authorization use this staging
   config and account. `wrangler secret put` mutates deployed state; it is not a
   read-only preparation command. Do not run an unqualified production deploy.

After those approvals, the explicit staging-only CLI targets are below. These
were **not executed**. Run in an isolated operator checkout/environment containing
only the approved staging Cloudflare account/token. Each secret is entered at
the prompt, never as a command-line argument. Identity/health fixture bindings
must also be reviewed as described above before readiness is expected to pass.

```sh
node node_modules/wrangler/bin/wrangler.js secret put DATABASE_URL --config wrangler.staging.jsonc --name personalized-news-ai-agent-staging
node node_modules/wrangler/bin/wrangler.js secret put COLLECTOR_DATABASE_URL --config wrangler.staging.jsonc --name personalized-news-ai-agent-staging
node node_modules/wrangler/bin/wrangler.js secret put QUALITY_DATABASE_URL --config wrangler.staging.jsonc --name personalized-news-ai-agent-staging
node node_modules/wrangler/bin/wrangler.js secret put PRODUCTION_HEALTH_SECRET --config wrangler.staging.jsonc --name personalized-news-ai-agent-staging
node node_modules/wrangler/bin/wrangler.js deploy --config wrangler.staging.jsonc --name personalized-news-ai-agent-staging
```

The closed config intentionally provides no public readiness URL. A restricted
staging route or other authorized invocation facility is an additional explicit
setup decision; do not enable workers.dev/previews as an implicit workaround.

Guarded staging migration example, **only after approval**, with values securely
loaded and checked against the approved console resource:

```sh
node --import tsx --input-type=module <<'JS'
import {Pool,neonConfig} from '@neondatabase/serverless';
import WebSocket from 'ws';
import {readFile} from 'node:fs/promises';
import {validateNeonUrl,pooledDatabase} from './src/db/neon.ts';
import {loadMigrations,migrate} from './scripts/migrations.ts';
const env=process.env;
if(env.RUN_APPROVED_STAGING_MIGRATIONS!=='YES'||!env.STAGING_EXPECTED_HOST||!env.STAGING_EXPECTED_DATABASE)
  throw Error('STAGING_APPROVAL_REQUIRED');
const url=new URL(validateNeonUrl(env.STAGING_MIGRATION_DATABASE_URL));
if(url.hostname!==env.STAGING_EXPECTED_HOST||decodeURIComponent(url.pathname.slice(1))!==env.STAGING_EXPECTED_DATABASE
  ||['news_runtime','news_collector','news_quality'].includes(decodeURIComponent(url.username)))
  throw Error('STAGING_TARGET_MISMATCH');
neonConfig.webSocketConstructor=WebSocket;
const pool=new Pool({connectionString:url.href,max:1,connectionTimeoutMillis:15000});
pool.on('error',()=>{});
try {
  const applied=await migrate(pooledDatabase(pool),await loadMigrations());
  await pooledDatabase(pool).exec(await readFile('scripts/production-grants.sql','utf8'));
  console.log('STAGING_MIGRATIONS_APPLIED',applied.length);
}catch{console.error('STAGING_MIGRATION_OR_GRANTS_FAILED');process.exitCode=1;}
finally{await pool.end();}
JS
```

Endpoint-string matching does not prove staging identity; console verification
and approval remain required. Existing statement timeout is 30 seconds; failed
migration transactions roll back. Measure staging backfill/lock behavior before
seeking any limit adjustment. Grants run after migration commit: failure leaves
new code gated. Preserve the earlier live-verification PGlite directory, whose
local 0012 checksum predates the final file; use fresh DBs, never rewrite checksums.

## Required real staging acceptance

Run bounded synthetic/mocked-provider exercises on distinct simultaneous
WebSocket connections under actual restricted roles. No paid API/delivery is
needed. Default npm tests must remain local, not reconfigured to production.

| Exercise | Required result |
| --- | --- |
| Fresh install and populated 0011→0012→0013 | Checksums stable; dates, UUID ownership and unknown holds preserved; readiness passes |
| Two migration runners | Advisory lock serializes; second applies zero; errors roll back |
| Two users / independent connections | Transaction-local scope cannot leak; foreign rows/references denied |
| Duplicate operation and expired lease | One admitted attempt; stable child IDs; stale settlement fenced; unknown work not rebilled |
| Shared collection | One claim across users, safe completed-source reuse and owner recovery |
| Provider budget/rate/global/user concurrency | Exactly allowed admissions; rejected transaction has no partial counters; known settles free slots; unknown holds persist |
| Quality/ingestion/ranking contention | Stable lock order; exact dedup and immutable pinned evidence; no mixed snapshot |
| Deadline/crash/ambiguous COMMIT | Recovery records uncertainty without retry/refund; no connection outlives invocation |
| Publisher cache/slots | Shared exact-URL claim; no unsafe/source access; RSS fallback works |
| Deployed Worker with mocked providers | Protected HTTP/synthetic scheduling within approved CPU/memory/connection/subrequest/wall limits; zero paid/delivery operations |

Capture UTC times, branch/version/role identifiers, sanitized counts and latency,
never keys, connection strings, queries or private bodies. None of these real
multi-session/cloud measurements has been performed in this session.

## Monitoring and rollback to approve in staging

`/health` is liveness only; its static `liveIntegrations:false` is not a provider
test. Protect `/ready` bearer access; no secrets in URLs. Monitor readiness/tick
failures, uncertain jobs, old leases, unknown held cost, account rejection counts,
collection backlog, DB connections/lock waits/timeouts, CPU/wall time, memory
errors and subrequests. Account-wide totals are operator-only, not user endpoints.

Choose sampling, redaction, retention, alert destination and approved costs before
enabling logs. The staging candidate leaves observability disabled. Reviewed
backend logs emit fixed codes/statuses; remote retention and the wider deferred
channel logging path are not certified. No paid monitoring or external alerts
were created. See [Cloudflare logging](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).

In an approved staging rollback drill: stop ingress/triggers, record failing
version and safe diagnostics, redeploy the last compatible version. Avoid mixed
collector/accounting versions. Preserve unknown holds for reconciliation. Never
drop columns, edit applied SQL/checksums or refund unknown usage. Prefer additive
forward migration; if restoration is necessary, restore to another approved
staging branch, revalidate roles/data and switch staging-only bindings. Snapshot,
secret/route/version changes require staging authorization. No rollback was run.

## Incremental files changed

Prior working-tree changes from M1.1/M1.2/M1.2.6 were preserved. This is the M1.2.5
incremental file list, not the whole pre-existing uncommitted diff.

| File | Reason |
| --- | --- |
| `src/production/readiness.ts` (new) | Read-only schema/grant/RLS/trigger probes |
| `src/production/runtime.ts` | Run probes before existing readiness checks |
| `scripts/production-grants.sql` | Revoke PUBLIC public-schema CREATE |
| `scripts/local-db.ts` | Mirror hardened grants in isolated engines |
| `wrangler.staging.jsonc` (new) | Closed independent staging candidate |
| `tests/database.test.ts` | Populated 0013 upgrade and readiness failure coverage |
| `tests/production-telegram.test.ts` | Readiness mocks, ambiguous commit, unsafe roles, staging guard; existing channel behavior unchanged |
| `docs/M1_2_5_PRODUCTION_READINESS.md` (new) | Results, commands, setup, acceptance and operational gates |
| `docs/ROADMAP.md` | Actual milestone state and remaining blockers |
| `docs/DATABASE.md` | Current readiness and staging requirements |
| `docs/DECISIONS.md` | Record staged rollout and fail-closed transport decision |

## Completion and next decision

Safe local work is complete; real Neon migrations/concurrency and deployed Worker
capacity await explicit isolated-resource approval. Worker HTML and whole-pilot-
tick lifetime have separate security/deferred-channel gates. The backend supports
further local development, but has **not passed production acceptance**. Complete
staging acceptance and resolve rollout blockers before treating shared Website/
Mobile API and Authentication as production-backed. That milestone was not started.
No production resource was modified.
