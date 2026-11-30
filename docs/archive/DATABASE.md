# Database

## M1.2.5 readiness and rollout

Readiness checks 0012/0013 schema, required grants, forced RLS, restricted schema
creation and enabled accounting triggers without data mutation. Grant scripts
revoke CREATE on public from PUBLIC; request roles must also lack direct/inherited
CREATE and elevated ownership. No migration was edited/run remotely. Populated
0011→0012→0013 and checksum replay passed in PGlite; real Neon multi-session
verification remains gated. See [staging procedure](M1_2_5_PRODUCTION_READINESS.md).

## Migration 0013: publisher date verification

Adds optional publication provenance on shared articles, a fenced shared date-
proof cache and bounded metadata-request admission. Stores date/source evidence
and fixed exclusion codes only; no HTML, article bodies or private queries.
Only the collector can read/write the new coordination tables. Existing private
run provenance, RLS and model/account budgets remain intact. No old date is
backfilled or moved forward by the migration. Apply grants separately before
updated ingestion code in any future approved rollout. See
[publisher verification](PUBLISHER_DATES.md); no remote migration was run.

## Migration 0012: backend reliability

Adds immutable public quality snapshots, ranking-to-quality references and an
index for bounded publication-window scans. Adds generation/retrieval deadlines
and shared collection lease tokens. Telegram identity becomes nullable for future
channel-neutral users; UUID ownership and existing composite foreign keys/RLS
remain unchanged.

Provider account counters, request slots and operator-only policy rows enforce
admission across all users of the same database. A narrowly scoped security
definer ledger trigger updates only these coordination tables, with a fixed
search path and no public execute grant. Request roles cannot read or change
policies/counters/slots. `provider_policy_enabled(text)` reveals presence only.
Policy amounts are not seeded. Private ledger visibility still uses its original
forced RLS; no request runs as a table owner. Historical Brave holds are copied
from retrieval runs into matching ledger rows before counters are initialized.
Usage deletion does not refund account spend. See
[rollout and controls](M1_2_BACKEND_RELIABILITY.md#rollout-and-resource-policies).

Only disposable local migrations were run for M1.2. Apply the migration using a
privileged migration role with full-ledger visibility, then updated runtime grants,
before updated code. `SET LOCAL row_security=off` makes a restricted migration
fail rather than silently initialize filtered account totals; it does not bypass RLS.
Do not run mixed old/new collector versions during rollout. Pre-migration unknown
collection outcomes are not automatically rebilled; legacy ranking evidence has
the compatibility limitation documented in the report.

## Migration 0007: local scheduling

Adds a security-invoker `delivery_settings` view over confirmed preferences,
shared `scheduled_collection_batches`, and private `scheduled_pipeline_runs`.
The latter has unique user/local-date/type and user/digest claims, stage outcomes,
timestamps and safe failure codes. Existing `telegram_deliveries` now accepts
either an update origin or a scheduled-run origin, with composite owner foreign
keys and unique scheduled parts. RLS protects all private pipeline state.
No deployed migration was edited. See [scheduling](SCHEDULING.md).

The full target schema is specification section 6. Migration 0001 implements foundation tables and remains unchanged. Migration 0002 adds retrieval; digests/delivery/memory tables remain later work.

## Migration 0002 — retrieval

| Table | Role |
|---|---|
| `sources` | RSS configuration, validators, opaque selection cache key, last successful fetch |
| `articles` | Shared canonical URL, source name/domain, title/hash, snippet, publication/fetch times, content/date kind |
| `article_urls` | Unique aliases linked to articles after title deduplication |
| `retrieval_runs` | Provider, optional user/source, query/category/window, replay key, status/timestamps, outcome counts, failures, reserved/estimated cost and rate version |
| `article_retrievals` | Run/article association, item index, original URL/source, fetch time, duplicate flag and bounded raw metadata |

Query/category are stored through the run relation instead of leaking private queries into shared articles. Provenance ownership is inherited from the required run_id foreign key; RLS checks the owning run. Normal user runtime can only read shared articles/sources and its own runs/provenance. The trusted news_collector role writes retrieval tables and only Brave news_collection ledger rows; it cannot read chats/preferences. Provision that exact role separately for Neon; the local helper provisions NOLOGIN test roles only. No public collection endpoint exists.

Collector reservation and ledger write-ahead insertion are one transaction; final article/provenance/run/ledger settlement is another. Locks cover reservation and article identity resolution, with no network calls inside transactions. Unique URL/title/alias constraints add duplicate protection.

## Foundation invariants

- UUID internal identity; Telegram identity stored separately and uniquely as a decimal string.
- Preferences are a validated compact JSON document plus version in this first milestone. Domain-specific preference tables remain a later normalization step before retrieval; no separate source of truth is created in memory.
- Composite (user_id, id) keys enforce conversation/message ownership. Every private query is scoped explicitly and additionally protected by RLS.
- All private tables enable and force RLS using transaction-local app.user_id. Tests execute requests under a non-owner role. Migration tooling/bootstrap remains privileged and is not exposed to public HTTP.
- Confirmation locks the proposal and profile, checks pending status/expiry/version, updates preferences and version, and marks the proposal confirmed in one transaction. Cancellation is owner-scoped. Expired proposals cannot be applied even if their stored status has not yet been swept.
- Money is integer USD nanodollars (1 USD = 1,000,000,000), transported as bigint/string. NULL means unknown cost/usage, not free.
- UTC timestamptz fields; user timezone stored as an IANA identifier. No destructive archive expiry in this migration.
- Message search uses PostgreSQL full-text search with explicit user/time scope. Original text and timestamps are returned for citations; no embeddings model is configured.

Migrations run transactionally with a version/checksum ledger. Reapplying an unchanged migration is a no-op; a changed applied migration is rejected. Local tests use real PostgreSQL semantics via PGlite. Neon-specific connection behavior and live deployment remain untested until a Neon branch is configured.

## Migration 0003 — article quality

Adds articles.last_seen_at (backfilled from fetched_at), quality_runs (evaluation time, algorithm/config/statistics), story_clusters (representative, title/topic, observation times, source/article counts, active state and run) and article_cluster_members (unique article membership, match reason and similarity). Existing migrations are unchanged. No raw articles or private provenance are deleted.

A refresh atomically replaces derived memberships, deactivates old clusters and upserts current clusters under quality/article-write locks. Local news_quality can read articles/aliases and write quality state but cannot read chats or private retrieval runs. Runtime can read clusters/members. Equivalent Neon roles remain deployment work. See [quality pipeline](QUALITY_PIPELINE.md) for snapshot semantics and limits.

## Migrations 0004 and 0005 — metered ranking and digests

Migration 0004 extends existing jobs/usage with result/request keys, reservations
and safe error codes. Migration 0005 adds owner-scoped `digests` and
`digest_items`, a composite user/job key, retained digest revisions, period/type
uniqueness, and one-running-digest protection. Forced RLS and composite foreign
keys protect both new tables. User runtime gets SELECT/INSERT/UPDATE locally;
production must use a separately provisioned non-owner role. No older migration
was edited or applied remotely. See [digest generation](DIGEST_GENERATION.md).
