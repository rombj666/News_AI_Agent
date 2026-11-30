# Decisions and verified references

## M1.2.5 — local verification and staging gates (2026-11-18)

- Use a closed independent staging Wrangler config; do not inherit production
  secrets, routes, cron, provider approvals or paid allowances. Cloud creation,
  secret writes and deployment require explicit resource/cost authorization.
- Probe schema/grants/forced RLS/accounting triggers at readiness; revoke PUBLIC
  schema CREATE in grant scripts. Existing migration SQL remains unchanged.
- Actual installed workerd plus offline fixtures supplements Node TypeScript/
  PGlite checks. It does not establish real Neon concurrency or cloud capacity.
- Keep Worker HTML date verification disabled: equivalent DNS pinning with
  original-host TLS has not been established with reviewed Worker APIs. RSS
  evidence remains supported; freshness/model/prompt decisions are unchanged.
- Whole pilot inbox/tick lifetime can exceed Cron bounds across users. Fixing
  that deferred channel path needs separate scope approval before multi-user
  rollout. No Telegram-specific implementation changed.
- See [results, references, blockers and staging runbook](M1_2_5_PRODUCTION_READINESS.md).

## Milestone 7 local scheduling decisions

- User explicitly reassigned Milestone 7 to local scheduled pipeline and Telegram
  delivery. Cloudflare/production Neon/webhooks remain deferred.
- Reuse confirmed preferences as delivery settings via a view, avoiding competing
  copies and preserving existing ownership/expiry/version/confirmation rules.
- Collection is shared per UTC-hour/public-configuration batch. Private ranking
  and digest work remains per user. No automatic AI or send retries; interrupted
  claims require review because an external outcome may be unknown.
- Ranking/digest budgets use their respective job-type totals; Telegram AI uses
  explanation plus preference-interpretation totals. All retain the same ledger,
  unknown reservations and integer money accounting.
- Local scheduler owns PGlite and Telegram polling together. Directory-level lock
  prevents other local DB entrypoints opening it concurrently. Crash-stale locks
  require manual verification before removal.
- DST gaps run at the next valid local minute; repeated times at their first
  occurrence. Same-day catch-up only. One manual test consumes that day's key.

## 2026-09-17 — foundation

- Follow the approved spec; implement documentation and foundation first. Application files live in this subdirectory, separate from synced ChatGPT references.
- Verified official model ID: `gpt-5.6-luna`. Responses API and structured outputs are supported. Standard text prices are USD 0.20/M input, 0.02/M cached input, 1.20/M output. Inputs above 272K have different pricing, and cache writes have an additional rate; the foundation estimator is limited to ordinary text input below that threshold. Account-level access is not verified. [OpenAI model documentation](https://developers.openai.com/api/docs/models/gpt-5.6-luna).
- PostgreSQL migrations with a small typed database boundary; PGlite for offline integration tests/demo. It is a local test tool, not a change from Neon production. [PGlite getting started](https://pglite.dev/docs/).
- Node built-in test runner + tsx, TypeScript strict mode, Zod input validation. Pin direct dependencies and commit the lockfile. No ORM needed for this first small schema.
- Start with a validated compact preference document and profile version. Normalize topic/region/source data during the relevant milestone; explicitly recorded refinement of the logical schema, not duplicated state.
- Foundation Worker is health-only. Cron schedules are UTC; later scheduling must resolve each user's timezone and persisted due state. Do not assume Cron itself accepts user-local times. [Cloudflare Cron documentation](https://developers.cloudflare.com/workers/configuration/cron-triggers/).
- No embedding provider selected, no fallback model, no live spend, no deployment, no source/feed choices implied by sample data.

## 2026-09-17 — Milestone 2

- Extend NewsRetriever/Database ports. RSS/Atom uses pinned fast-xml-parser; fetch is injected. No model dependency or call added.
- Migration 0002 leaves 0001 unchanged. Shared articles and owner-scoped run provenance; a restricted collector service role cannot read private chats/settings.
- Deduplicate canonical URLs and publisher/day-scoped title SHA-256 hashes; preserve aliases. Keep separate publishers/days distinct.
- Use Brave News Search, one request/page per run, no retries. page_age can be a modification date. [Official contract](https://api-dashboard.search.brave.com/api-reference/news/news_search/get).
- Reserve run costs and reuse ai_usage. Operator rates and dedicated collection caps are explicit; a combined product budget remains future work.
- Fetch guard keeps tests/demo offline. Exactly one env-gated live test uses persistent local PostgreSQL. No CI, Worker route, cron, or normal-demo live retrieval.
- Starter feeds disabled; feed availability, Brave account access and Neon connectivity remain unverified by the offline suite.

## 2026-09-17 — Milestone 3 scope revision

The user explicitly inserted deterministic article quality and clustering before the originally planned preferences/digest work. Use publication-based freshness, conservative title matching and additive migration 0003. Preserve article/provenance rows and source links; rebuild bounded derived cluster state transactionally. Missing/invalid/uncertain dates are excluded by default. No LLM, delivery, scheduler or frontend is added. See QUALITY_PIPELINE.md for configuration and limitations.

## 2026-09-23 — Milestone 5 personalized daily digests

The user assigned Milestone 4 to Luna ranking (reported live-verified) and
Milestone 5 to daily digest generation, superseding original numbering. Reuse
persisted ranking jobs, structured DB preferences and the existing Luna adapter.
Select stories in code; use the model only for bounded structured summaries and
analysis. Attach stored attribution in code and validate supporting evidence IDs
and quotes. Preserve strict 24-hour freshness; no retrieval inside digest jobs.

Extract common model metering from ranking instead of duplicating provider/budget
services. Add migration 0005 with RLS, composite ownership keys and retained
period/type revisions. Completed digests replay; deliberate regeneration requires
force and a new operation ID. Unknown running attempts block even force pending
billing reconciliation. Zero-story requests make no model call and save no digest.
Offline mocks cover failures and produce a $0 demo. A separate live gate permits
one small NORMAL digest; it has not been run. No Telegram/Milestone 6 work.

## 2026-11-18 — M1.2 backend reliability

- User approved Approach A: retain Brave date/crawl hints but do not assign a
  timezone, turn relative age into a timestamp, use crawl time as publication, or
  weaken the default 24-hour publication rule. Publisher corroboration is deferred.
  [Brave field semantics](https://api-dashboard.search.brave.com/api-reference/news/news_search/get).
- Bound database quality selection to recent eligible records and stable newest
  ordering. Retain archive data, and preserve immutable evidence for new ranking
  and digest jobs using additive migration 0012. Legacy jobs cannot retroactively
  recover evidence versions that the old implementation overwrote.
- Resume only safe orchestration with stable child IDs. Expired attempted
  generation becomes uncertain and is never automatically billed again. Deadline
  expiry is separate from monetary reconciliation; unknown holds are retained.
- Add database-enforced provider admission with operator-owned policies. Seed no
  spending allowances, request rates or commercial quotas. New channel-neutral
  background processing requires policy configuration; existing pilot budgets
  remain compatible. No policy was configured on a live account/database.
- Keep Telegram adapters, allowlists, user mappings, delivery and webhook recovery
  outside scope. Future web/mobile callers use internal UUIDs and the new internal
  background service; no authentication, frontend, queue or public route is added.

## 2026-11-18 — M1.2.6 publisher dates (Approach B)

- Publisher/feed `datePublished` or Open Graph publication evidence must match
  the exact canonical article and have a usable explicit timezone within 24 hours.
  Modification, crawl, relative and timezone-free hints never become publication
  dates. Legacy page-age opt-in remains parseable but no longer admits weak dates.
- Use existing saved enabled public RSS evidence before any publisher request.
  HTML access requires explicit, expiring commercial/cache permission and robots
  allowance. No publisher is approved by default; robots alone is not a license.
- Use bounded head-only metadata, no rendering or full-article extraction,
  DNS-checked public IP pinning, original-host TLS and no redirects/cookies/keys.
  Node has a concrete adapter; Workers skip HTML until an equivalent safe adapter
  is certified. Do not replace that boundary with ordinary fetch.
- Use additive migration 0013, shared fenced proofs and conservative application-
  wide metadata request caps. Preserve date provenance and existing paid-provider
  accounting. Do not persist HTML or copy feed query tokens into public proof.
- Verify with existing test files, mocks and isolated databases. Real publishers
  without supplied approval stay excluded. See PUBLISHER_DATES.md for exact limits
  and the distinction between mocked recovery and unchanged real-data coverage.
