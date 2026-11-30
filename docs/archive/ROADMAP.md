# Roadmap and current status

## Application front end

The Node app and static build now expose the functional UI without the archived
prototype. Routes support reload and browser history. AI and push controls
reflect API capabilities. Account and data access errors appear in the UI.
Online access still depends on the runtime database, verified account mapping,
and the configured AI and push services.

## Managed Better Auth email signup (2026-11-29)

Neon Auth is enabled on the selected production branch. The Node app verified
real signup, current-user session, sign-out, and sign-in. News data access uses
explicitly linked identities and a restricted application role. See
[Neon Auth setup](NEON_AUTH.md).

## Railway Node entry point

Railway can run the existing API through the Node HTTP adapter. Build with
`npm run build`, start with `npm start`, and configure `/health` in Railway.
The optional Node timer reuses the existing production scheduler. See
[Railway setup](RAILWAY_DEPLOYMENT.md) for deployment and environment settings.

## Web pilot and Firebase delivery (2026-11-26)

The responsive Web app, pilot account linking, user-scoped API and Firebase
notification adapter are in the local checkout. See [Web and Firebase setup](WEB_APP_AND_FIREBASE.md).
Live Worker deployment, the Neon migration, Firebase project setup and receipt
on a physical phone require an authorized target environment.

## M1.2.5 — Cloudflare and Neon readiness (2026-11-18)

Safe local preparation completed; production readiness remains **not established**.
Node 22.23.3: TypeScript, **283 offline tests**, foundation, quality, digest,
scheduler and Telegram demos passed. Both configs passed Wrangler dry-run builds;
the installed Cloudflare workerd processed HTTP gates and RSS/Brave/metadata/
quality/AI fixtures with zero external requests. Scheduled-handler injection was
tested; live Cron and Neon WebSocket traffic were not. No test file/dependency added.

Readiness checks 0012/0013 schema, grants, forced RLS and accounting triggers.
Grant scripts revoke PUBLIC schema CREATE. Populated upgrade coverage now includes
0013 without changing old dates or holds. No migration file was modified. An
independent staging candidate has no routes, cron, AI, publisher approvals or
secrets; nothing was deployed.

Real Neon migrations, multi-session concurrency, cloud CPU/memory/connections,
monitoring and rollback remain unverified without approved isolated resources.
Worker HTML stays disabled without equivalent DNS/TLS protections. Pilot inbox/
tick lifetime is not hard-bounded across all configured users; changes to that
deferred Telegram path need separate authorization. No production/secret access,
paid calls, publisher fetches or actual Telegram operations occurred. See
[results, changed files and staging prerequisites](M1_2_5_PRODUCTION_READINESS.md).
Website/Mobile API and Authentication work has not started.

## M1.2.6 — publisher publication dates (2026-11-18)

Approach B implemented and verified locally. Publisher/feed publication evidence
is bound to the exact article URL and requires an explicit timezone within the
unchanged 24-hour window. Unverified page-age hints cannot use the legacy opt-in
to enter quality/ranking/digest. Valid verification preserves provenance and
deduplication; no full article bodies are stored.

HTML access is opt-in with an expiring commercial/cache approval per exact
origin, robots checks, DNS-pinned public addresses/TLS, no redirects, byte/time
limits and shared request admission. No real origin was approved or fetched in
this task. Workers skip HTML unless an equivalent safe transport is supplied;
saved configured RSS matches remain available without it.

Validation: `npm run check`, all **279 tests** (zero failures/skips), foundation,
quality, digest, scheduler and Telegram offline demos passed. No new automated
test file was created. Mocked Brave eligibility improved from 0/3 to 2/3; the
third publication value is timezone-free. The saved real dataset remains 0/3
eligible: `abc7.com`, `content-technology.com` and `thehill.com` had no source
approval supplied and were skipped without network requests.

Migration 0013 and grants were exercised only in isolated local databases.
No paid API requests, production access, deployment or actual Telegram operation
occurred. Live publisher coverage, commercial terms and Worker egress require
separate review. Subsequent M1.2.5 results are recorded above. See [implementation and limits](PUBLISHER_DATES.md).

## M1.2 — backend reliability (2026-11-18)

M1.2.1–M1.2.4 implemented and verified locally, excluding Telegram-specific work.
User-approved Approach A preserved strict Brave publication-date filtering and
retained weak/crawl metadata. Subsequent Approach B work is recorded under
M1.2.6 above.

Changes include a bounded recent quality working set, immutable evidence pinned
to ranking/digest jobs, interrupted-work recovery without paid retries,
channel-neutral UUID background services, and operator-configured provider-wide
budget, rate and concurrency admission. Migration 0012 is additive and was run
only in isolated local databases. No account policy or spending allowance was
selected for live use; the new background service fails closed without policies.

Final validation: `npm run check`, all **267 tests** (zero failures/skips),
`npm run demo`, `demo:quality`, `demo:digest`, `demo:scheduler` and `demo:telegram`
passed on Node 22.23.3/npm 10.9.9. Seventeen regression cases were added to
existing test files; no new automated test file was created. Populated legacy
ledger upgrade, preserved reservations, 2,100-article archive growth, evidence
versioning, UUID isolation, admission concurrency and safe replay were checked.

No new paid provider requests, real Telegram operations, production data access,
remote migrations or deployments occurred. Production Neon/multi-connection
concurrency, Cloudflare capacity and live post-change provider behavior remain
**Not Verified**. Legacy rankings cannot retroactively recover overwritten
evidence; snapshot retention and approved operator policies need rollout review.
See the [complete implementation and file-by-file report](M1_2_BACKEND_RELIABILITY.md).

## M1.1 — reproducible build and testing baseline (2026-11-18)

Complete locally on macOS arm64 with Node 22.23.3 and npm 10.9.9. The declared
minimum remains Node 22.12.0; `.nvmrc` selects the verified runtime. See the
[offline baseline commands](SETUP.md#reproducible-offline-baseline-m11).

- `npm ci`: passed using the existing version-3 lockfile; package manifests and
  locked dependency versions were unchanged. All declared dependencies resolved.
  npm also listed `@img/sharp-wasm32`, `@emnapi/runtime`, and `tslib` as extraneous
  transitive artifacts; these did not block installation, checking, or tests.
- `npm run check`: passed (`tsc --noEmit`); no separate build script exists.
- `npm test`: 250 passed, zero failures, skips, or cancellations.
- `npm run demo`: passed; preference confirmation, owner-scoped archived history,
  and synthetic USD 0.000440 cost output were verified with mocks.

The initial shell selected unsupported Node 18.20.8. Validation explicitly used
the installed Node 22 runtime in a cleared environment. Sandbox npm-registry DNS
and `tsx` IPC restrictions required permission to install/run the existing
commands. Neither restriction required application changes. No source-code
fixes or new automated test files were needed.

Tests used isolated PGlite databases, including local-only migration checks,
mocked providers, and the existing fetch guard. No `.env` credentials were
loaded, production resources or databases modified, remote migrations run,
provider calls made, or deployment performed. This establishes the local
baseline only; production readiness is not established by these checks.
The subsequently authorized M1.2 implementation is recorded above.

## Earlier implementation status
2026-09-30 Brave HTTP diagnosis: added safe stage/status/type/byte/category
diagnostics and a temporary protected, budgeted, single-attempt probe available
only through an alternate entrypoint. The existing production arrow fetch wrapper
was confirmed. Bounded UTF-8 stream reading passed a local workerd check; no live
redirect or provider root cause has been established. See
[Brave diagnostic procedure](BRAVE_HTTP_DIAGNOSTICS.md). No deployment or live call.
Validation: `npm run check`, all 272 offline tests, `npm run demo`, local workerd
Unicode/invalid-UTF-8/oversize checks, and alternate Worker bundling passed.

2026-09-30 NEWS-NOW production follow-up: explicit `telegram:set-commands` operator
script, new-inbox-only transport acknowledgement, and field-only scheduling/Brave
configuration diagnostics implemented locally. Heavy work remains on minute cron;
no migrations, production settings, or saved preferences changed. See
[operator and diagnostic procedure](NEWS_NOW.md#production-uxruntime-follow-up).
Deployment and production root-cause diagnosis remain unperformed.
Validation: `npm run check`, all 250 offline tests, `npm run demo:telegram`, and
`npm run demo` passed. No real provider calls, menu update, or deployment performed.

Implementation authorized on 2026-09-17. Work proceeds milestone by milestone from NEWS_AI_PROJECT_SPEC.md.

News-now milestone (2026-09-30): implemented fresh `/news`, saved `/latest`,
deterministic current-news/preference/schedule routing, `/schedule` proposals,
Brave-first interactive retrieval plus RSS/dedup/quality, persisted paid-work claims,
safe preflight and an explicit opt-in live integration check. See
[NEWS_NOW.md](NEWS_NOW.md). No live checks or deployment were performed.

Production audit follow-up (2026-09-29): shared readiness/execution validation now
covers optional Brave configuration; production tick and preference diagnostics
have added offline regression coverage. See [audit and deployment runbook](PRODUCTION_CONFIG_AUDIT.md).
No deployment or memory/context work performed. Schedule enablement remains gated
on validating approved ranking/digest budgets and production bindings; Cloudflare
authentication was unavailable in this workspace.

| Milestone | Status / acceptance |
|---|---|
| 0 Documentation | Architecture, data, news, memory, Telegram, costs, decisions, and setup docs written; Luna API ID verified. Account access, source list and personal settings still need setup before live work. |
| 1 Foundation | Complete for local development: typed config/ports, migration runner, user ownership/RLS, preference confirmation, usage ledger, private history, local fixtures/demo and tests. Live identity/account integration remains milestone 4/7 work. |
| 2 Retrieval | Implemented: configurable RSS/Atom + Brave News, migration 0002, shared articles/aliases, private run provenance, filters/deduplication, feed validators, reservations/ledger, fixtures and explicit env-gated live test. Verification below. |
| 3 Article quality | Complete locally: additive migration 0003, canonical URLs, deterministic duplicate/story matching, strict freshness, persisted clusters, source links and offline demo. |
| 4 Luna ranking | Implemented locally; user reports successful live verification. Structured classification/ranking, user-scoped jobs and usage accounting. |
| 5 Personalized daily digest | Implemented; user reports live verification through the Telegram-linked manual pipeline. Persisted ranked inputs, preference selection, Luna summaries and attributed digests. |
| 6 Telegram | Implemented and user-reported live verified: local polling, commands, stored-story explanations, feedback, confirmed preferences, usage and update deduplication. |
| Later context/memory and local acceptance | Not started: bounded context, archival summaries, temporary interests, full pipeline and scheduling validation. |
| 7 Local scheduled pipeline | Implemented locally; verification recorded below. Shared retrieval, timezone-aware daily claims, ranking/digest, direct Telegram delivery and opt-in one-run test. Live scheduled run remains to be verified. |
| Later personal deployment | Deferred explicitly: Neon production, Cloudflare Worker/Cron, webhook, monitoring and pilot. |

Milestone 7 follows the user's revised scope: local scheduling before production.
Provider calls retain explicit live gates. Cloudflare Cron/deployment, registration,
commercial billing and frontend remain deferred. Worker remains health-only.

## Milestone 7 local implementation

Image follow-up: live BBC feed metadata verified; duplicate NULL-image enrichment,
count-only diagnostics, explicit manual `--force` regeneration and bounded
Telegram command-menu startup recovery implemented. See [image workflow](TELEGRAM_IMAGES.md).
Deployment remains deferred.

Live Telegram diagnosis: intermittent connection reset reproduced by read-only
probes. The failed `/news` stopped on a plain-text header, not a photo. Migration
0009 preserves safe error codes; sends are serialized and render failures handled.
All 162 offline tests passed. Live retest remains required; see
[diagnostics](TELEGRAM_DIAGNOSTICS.md). No deployment started.

Pre-deployment Telegram UX polish: implemented saved-setting overview, detailed
preferences, natural-language schedule proposals, concise generation/Explain,
optional source-provided RSS images and a three-command menu. Migration 0008 adds
image URLs and last-story context. All 152 tests passed; see [UX details](TELEGRAM_UX.md).

See [SCHEDULING.md](SCHEDULING.md) for settings confirmation, commands, schema,
timezones, budgets, shared retrieval, duplicate prevention and recovery limits.
No real scheduled provider calls or Telegram sends were performed during implementation.
The user's earlier live verification covers Milestone 6, not this new scheduler.

Local validation: `npm run check`, all 144 offline tests, `npm run demo:scheduler`,
foundation demo and Telegram demo passed. The scheduler demo used a fake 07:00
Kuala Lumpur clock, one mocked retrieval, one ranking, one digest, three Telegram
messages, and a duplicate restart with no further calls. Actual provider cost $0.

## Milestone 5 verification — 2026-09-23

`npm run check`, all 86 tests (19 new digest tests), `npm run demo:digest`,
`npm run demo`, and `npm run demo:quality` passed. The digest demo saved/rendered
four fictional stories using mocks, at $0 actual provider cost. The gated live
digest command was not run. No provider generation, retrieval, deployment or
Milestone 6 work occurred. See [digest implementation and limits](DIGEST_GENERATION.md).

## Verification

Verified on 2026-09-17 with Node 22.23.2:

- `npm run check`: passed, strict TypeScript.
- `npm test`: 16 tests passed, 0 failed. Includes PostgreSQL migration rollback/checksum, non-owner RLS, cross-user access, proposal confirmation/expiry/cancellation/replay/staleness, history retrieval, ledger duplication/retries/unknown costs, and job uniqueness.
- `npm run demo`: passed. Preference unchanged before confirmation and updated after; archived match visible to its owner only; synthetic cost correctly calculated as USD 0.000440.
- No live API calls, paid usage, Telegram sends, account provisioning, or deployment performed.

Limits of this verification: PGlite is a single local PostgreSQL engine and serializes its transactions. These checks do not prove concurrency behavior across multiple Neon connections, live Telegram delivery, Worker deployment, or account-level model access. Those have explicit later acceptance gates. The Windows sandbox blocked the test runner's user-information lookup; tests/demo passed when allowed to run outside that sandbox.

## Milestone 2 verification

Verified on 2026-09-17: `npm run check` passed; `npm test` passed all 38 tests (16 foundation + 22 retrieval); `npm run demo` passed with its network guard enabled. Fixture coverage includes RSS/Atom and Brave contracts, malformed/oversize/timeout handling, date/domain filters, URL/title/alias deduplication, validators, run replay, budgets and unknown costs, private provenance RLS and settlement rollback. No model or live provider calls occurred.

No live provider test was run. Neon connection behavior and multi-connection concurrency remain unverified; migrations are tested with PGlite's PostgreSQL engine. Both migrations initialize fresh databases, and checksum protection remains active.

## Next setup dependencies

Manual Telegram digest bridge: `npm run digest:telegram-user` resolves the existing
allowlisted Telegram identity, reuses eligible owned rankings or ranks fresh stored
articles, and saves a NORMAL digest in the polling database. No retrieval or
scheduling is added. See [manual setup](TELEGRAM_MANUAL_DIGEST.md).

Use local ignored environment files / cloud secrets for OpenAI, Brave, Telegram, and Neon credentials. Confirm personal timezone/time/language/topics during onboarding; spec examples are not actual preferences. Verify account-level Luna access with a bounded live check only once configured. Embeddings remain deferred; no blocker for full-text history.

## Milestone 3 verification

Verified on 2026-09-17: `npm run check`, all 52 tests, `npm run demo:quality` and `npm run demo` passed. The quality fixture contains 14 raw articles, 3 exact duplicates, 2 near duplicates, 2 stale articles, 5 clusters and 4 fresh candidates; statistics overlap. All three migrations initialize the local database. No live provider/model calls or remote migrations ran. See [quality rules and limitations](QUALITY_PIPELINE.md). The user's revised Milestone 3 precedes the original preferences/digest phase, which remains unimplemented.
