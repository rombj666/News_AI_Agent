# M1.2 backend reliability — 2026-11-18

Scope: M1.2.1–M1.2.4, excluding Telegram-specific implementation. This is a
local implementation and offline verification report, not production acceptance.

Subsequent publisher verification and stricter legacy page-age handling are
recorded in [M1.2.6](PUBLISHER_DATES.md). The Approach A notes below describe the
earlier milestone's state.

## Implementation

| Task | Implementation | Verification |
|---|---|---|
| M1.2.1 Brave dates | Preserve `page_age`, `age`, `page_fetched`, fetch timestamp and date status. No timezone assignment, relative-age conversion, crawl-time fallback or freshness relaxation. | Existing retrieval fixtures plus timezone-free/invalid/relative-date regression cases. Publisher corroboration remains Approach B. |
| M1.2.2 Quality | Indexed recent working set, stable newest-first cap, immutable public evidence snapshots and pinned ranking references. Identical public inputs reuse processing. | 2,100 old archive records cannot crowd out fresh news; old ranking evidence survives another refresh; tampered candidates rejected; snapshot write privileges restricted. |
| M1.2.3 Background reliability | Stable collection child IDs, expiring claims, generation recovery with retained unknown holds, cooperative and uncooperative adapter deadlines, channel-neutral orchestration and bounded batches. | Interrupted settlement and batch replay do not refetch; successful children replay; uncertain children never rebill; deadlines stop hung mocks. |
| M1.2.4 Multi-user protection | Nullable channel identity, UUID-owned internal background service, shared public collection/quality, account budget/rate/global and per-user concurrency admission. | Two users including an unlinked user get separate digests with one public retrieval; RLS ownership holds; provider guards reject before network. |

All live provider/resource settings remain unchanged. No new subscriptions,
pricing plans, fees, default account allowances or external infrastructure were
introduced. OpenAI model and prompts remain unchanged.

## Brave date decision

The user approved Approach A. The saved live response contains timezone-free
`page_age` strings, not missing field values. The generic date parser rejects
these as intended. Brave describes `page_age` as publication-or-modification
metadata, `age` as human-readable age, and `page_fetched` as crawl time. See the
[official contract](https://api-dashboard.search.brave.com/api-reference/news/news_search/get).
Metadata is retained for subsequent publisher verification. Default quality
still requires usable publication dates within 24 hours. Existing explicit
page-age options are unchanged; these are never silently enabled for default
ranking. No new Brave/OpenAI request was made for this milestone.

## Job recovery and deadlines

`runBackendNews` accepts an active internal UUID and operation UUID, plus a
trusted server-supplied evaluation time. It has no channel destination or send
operation. Its orchestration claim, deterministic child IDs, private job rows and
saved digest support replay. A live orchestration lease rejects another worker;
an expired orchestration may resume using saved children. A child that was
already attempted but did not succeed cannot be automatically billed again.
Known admission failures before a child exists can be retried safely.

`recoverGeneration` runs under the user's transaction scope. It marks expired
ranking/digest jobs uncertain and terminalizes their running digest records.
It deliberately does not touch Telegram/delivery jobs, user settings or usage
reservations. A failed/uncertain digest may require explicit operator review and
a deliberate new operation/revision; the code does not quietly regenerate it.
Legacy jobs without leases get a conservative 15-minute abandonment boundary.
New model leases include the configured provider timeout plus a settlement grace
period. Late results cannot overwrite a recovered terminal job.

Public collection resumes with the same run IDs, returning settled results or
terminalizing expired unknown runs without refetching them. A fencing token
prevents an expired batch owner from renewing the replacement worker's lease.
Legacy batches whose child IDs cannot be reconstructed are not rebilled.

Collection batches and news work have an eight-minute maximum application
execution deadline. Individual provider calls retain their configured bounded
limits (at most 60 seconds). Deadline races also handle adapters that ignore
abort signals. Database cancellation remains adapter-controlled: the Neon
adapter already sets statement/idle transaction timeouts. These checks do not
prove hard platform CPU/memory/runtime limits under production load.

Long work belongs in Cron or a long-lived background worker. No new HTTP route,
short HTTP `waitUntil` dependency, queue service or public submission endpoint is
introduced. The existing Telegram ingress/drain and delivery scheduling remain
outside scope. The new internal batch caller supplies at most 100 UUID requests
and an absolute deadline; work beyond that boundary is left for a later invocation.

## Rollout and resource policies

1. Review/back up the target database and stop old collector/job processes during
   an explicitly approved maintenance window. No rollout was performed here.
2. Apply additive `0012_backend_reliability.sql` using the privileged migration
   role with full-ledger visibility, then the added grants in `scripts/production-grants.sql`. Request roles
   remain non-owner roles. Never deploy new code before its migration/grants.
3. Separately approve and insert operator policies for the provider accounts in
   `provider_resource_policies`: provider, monthly nanodollar budget, requests per
   minute, global in-flight limit and per-user in-flight limit. The migration
   seeds no values. Do not copy fixture limits into production.
4. Deploy the reviewed backend only after explicit approval. Mixed old/new
   collector binaries are unsupported during cutover. New channel-neutral jobs
   fail closed with `PROVIDER_POLICY_REQUIRED` until relevant policies exist.
5. Verify on an isolated Neon branch with separate real connections before
   production. Paid smoke checks and deployment require separate authorization.

Existing pilot entrypoints retain their existing per-user/scope and Brave
monthly/daily limits when no provider policy exists. Once an account policy is
present, the ledger trigger enforces it for all updated metered entrypoints in
that authoritative database. Policies and account counters are hidden from
request roles; a fixed-search-path security-definer trigger maintains only
coordination state and returns no other user's private data. The presence-check
function reveals no policy amounts or ledger details.

Monthly accounting holds known cost estimates or outstanding reservations.
New accounting timestamps come from the database clock, independently of the
logical news window, so delayed jobs cannot evade current account controls.
Unknown unreserved amounts block further admission under enabled account policy.
Unknown request slots expire without releasing money; known completed attempts
release concurrency slots early. Rejected requests leave no ledger/job charge
or provider call. Ledger deletion does not refund account spend. Attempts made
outside this application/database are not covered, and local estimates are not
provider invoice guarantees. Reconciliation remains an explicit operator task.

## Compatibility and remaining work

- BBC ingestion, URL/title deduplication, RLS, model choice and prompts remain intact.
- Immutable evidence applies to new ranking jobs. Pre-0012 rankings fall back to
  a locked legacy read; evidence already overwritten by old refreshes cannot be
  recovered retroactively. Saved digest documents remain available.
- Images are presentation metadata. Later enrichment/removal remains visible
  without replacing the factual text/date/source version used by ranking.
- SQL-working-set statistics are not archive-wide diagnostics. Archive rows are
  retained; only the selected recent pool is processed. When hot coverage exceeds
  the count cap, deterministic newest records are selected.
- Public snapshots are retained. Storage retention/compaction, production load
  tests and query-plan measurement remain operational follow-up work.
- Production Neon, multi-connection behavior, Cloudflare CPU/memory/runtime and
  live post-change provider behavior are **Not Verified** by local PGlite tests.
- Operator-approved account limits must be configured before public background
  use. No business allowances were selected as part of implementation.
- Website/mobile authentication, job submission API and platform integration are
  future work; the backend services and ownership model can be reused.
- Telegram adapters, user mapping/allowlist limits, webhook behavior, commands,
  delivery timeouts and delivery recovery were not changed.

## Files changed for M1.2

| File | Reason |
|---|---|
| `migrations/0012_backend_reliability.sql` | Add immutable snapshots, leases/deadlines, nullable channel identity and provider resource admission. |
| `src/domain/hash.ts` | Share deterministic hashing and child IDs without coupling quality to AI metering. |
| `src/retrieval/brave.ts` | Preserve weak date/crawl metadata without promoting it. |
| `src/retrieval/collect.ts` | Bound ignored aborts, retain paid holds, fence expired retrieval settlement and recover without refetch. |
| `src/quality/service.ts` | Select relevant bounded records, cache public processing and persist immutable evidence. |
| `src/ai/ranking.ts` | Validate the full stored candidate and pin the quality run; propagate work cancellation. |
| `src/ai/metered.ts` | Reserve admission slots, lease jobs, recover safely and retain accounting on interruption. |
| `src/digest/ranked-stories.ts` | Load pinned evidence, with locked legacy compatibility and current presentation images. |
| `src/digest/service.ts` | Recover abandoned generation and propagate non-delivery cancellation. |
| `src/jobs/deadline.ts` | Bound even uncooperative asynchronous dependencies. |
| `src/jobs/recovery.ts` | Terminalize expired non-delivery generation without rebilling. |
| `src/jobs/news.ts` | Internal UUID-based background orchestration and bounded user batches. |
| `src/usage/admission.ts` | Expose only fixed safe provider admission codes. |
| `src/scheduling/collection.ts` | Stable shared claims, child IDs, leases and batch deadlines. |
| `src/scheduling/pipeline.ts` | Bound retrieval/quality/generation work; retain delivery behavior. |
| `src/services/news-now.ts` | Bound backend retrieval/generation work without changing channel handling. |
| `scripts/local-db.ts` | Add restricted local role grants for new public snapshot/policy-presence reads. |
| `scripts/production-grants.sql` | Document equivalent production-role grants; not executed remotely. |
| `scripts/quality-diagnostic.ts` | Label selected-pool counts accurately. |
| `scripts/quality-demo.ts` | Distinguish the selected working set from all stored articles. |
| `tests/quality.test.ts` | Archive-growth, bounded selection, caching and privilege invariants. |
| `tests/database.test.ts` | Populated legacy-ledger upgrade, historical holds and empty policy defaults. |
| `tests/ranking.test.ts` | Immutable evidence, recovery, account budgets, concurrency, throttle and retained unknown money. |
| `tests/digest.test.ts` | Evidence and link stability after another refresh. |
| `tests/retrieval.test.ts` | Conservative Brave dates, ignored aborts, interrupted settlement and account guard. |
| `tests/scheduler.test.ts` | UUID users, shared processing, replay, recovery and execution deadlines. |
| `tests/quality-diagnostic.test.ts` | Selected working-set diagnostic expectations. |
| `docs/ARCHITECTURE.md` | Channel-neutral background boundary and execution model. |
| `docs/DATABASE.md` | Migration, privileges, cutover and compatibility. |
| `docs/QUALITY_PIPELINE.md` | Working-set selection and immutable evidence contract. |
| `docs/COST_TRACKING.md` | Operator-owned account admission and unknown-reservation behavior. |
| `docs/DECISIONS.md` | Record approved strict dates and reliability/resource decisions. |
| `docs/ROADMAP.md` | Record actual local verification and deferred production acceptance. |
| `docs/M1_2_BACKEND_RELIABILITY.md` | This implementation, rollout and verification report. |

The earlier M1.1 `.nvmrc`, `docs/SETUP.md` and baseline roadmap edits were already
present and were preserved. No new automated test file was created.

## Validation

Final result: **267 tests passed, zero failures, skips or cancellations**.
Seventeen regression cases were added within existing test files. TypeScript
validation and all five demos passed. The scheduler demo completed one mocked
retrieval/ranking/digest flow, emitted three fake messages, and rejected a
duplicate restart without another provider call. The quality demo kept four
fresh candidates after processing its bounded stored working set.

An additional upgrade regression applied the final migration to a populated
pre-0012 ledger and preserved a 5,000,000-nanodollar unknown Brave hold, its
historical accounting month, and empty policy defaults. An isolated upgrade
inspection of the prior real-news test database also retained all 13 articles,
13 provenance rows, the saved ranking, saved digest and three digest items.
No new retrieval or generation was used in that inspection.

Commands ran with Node 22.23.3/npm 10.9.9, no loaded `.env` or inherited credentials,
mocked providers and the existing offline fetch guard:

```sh
npm run check
npm test
npm run demo
npm run demo:quality
npm run demo:digest
npm run demo:scheduler
npm run demo:telegram
```

The `tsx` CLI requires local IPC permission in restricted environments. Only
isolated local PGlite migrations occur in these commands. No production resources,
paid API calls, Telegram account operations or deployments are authorized by them.
