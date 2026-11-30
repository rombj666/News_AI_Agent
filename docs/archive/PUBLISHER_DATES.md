# M1.2.6 — publisher publication-date verification

Implemented locally on 2026-11-18. No live publisher approval is inferred, no
publisher is enabled by default, and no paid Brave/OpenAI request was made.
Production validation remains separate M1.2.5 work.

## Cause and supported evidence

Saved Brave responses used timezone-free `page_age` values. These are weaker
publication/modification hints, not usable publication instants. `age` is relative
and `page_fetched` is crawl time. No timestamp is fabricated from these fields.

Supported publisher declarations:

- JSON-LD `NewsArticle.datePublished` and `Article.datePublished`, including arrays
  and `@graph`, with a Schema.org context. Explicit `url`, `mainEntityOfPage` or a
  matching article `@id` binds the entity to the requested canonical article.
- Open Graph `article:published_time` on an exactly matched canonical/`og:url` page.
- The explicit publication field of an already-ingested, enabled public RSS/Atom
  source whose entry URL matches the article after existing canonicalization.

References: [Schema.org publication](https://schema.org/datePublished),
[article identity](https://schema.org/mainEntityOfPage),
[Open Graph](https://ogp.me/), and the
[Brave contract](https://api-dashboard.search.brave.com/api-reference/news/news_search/get).

Only timestamps with explicit timezones and publication instants within the
inclusive last 24 hours are accepted. Future times, date-only values, relative
ages, malformed calendar dates, conflicting declarations, `dateModified`, crawl
metadata and unrelated article entities are rejected. Publisher declarations
are provenance, not independent factual verification of the publisher's honesty.
The legacy `allowPageAge` field remains parseable for compatibility but can no
longer admit unverified hints through Quality, Ranking or Digest.

HTML parsing is limited to a complete, bounded page head. No JavaScript,
external JSON-LD context, linked resources, article body or browser is executed
or used as evidence. Unsupported/malformed head structures fail closed. Dates
only present in the body or behind redirects are intentionally unsupported.

## Access, transport and bounds

HTML verification requires an exact HTTPS-origin policy in
`PUBLISHER_DATE_POLICIES_JSON`. Each entry has `origin`, `approvalReference`,
`approvedUntil` (timezone-qualified), and `cacheAllowed=true`. A reference is an
operator-reviewed commercial/metadata retention permission record, not a license
the application can validate automatically. No real publisher policies were
created in this task. Robots permission alone is not commercial authorization.

The Node retrieval runner supports the implemented DNS-pinned transport. It:

- Rejects credentials, query-bearing article targets, literal IPs, alternate ports
  and non-HTTPS URLs; resolves all addresses and rejects private, special,
  loopback, link-local, multicast and unsafe IPv4/IPv6 answers.
- Pins the checked address to the HTTPS connection, preserving TLS hostname and
  certificate validation. It never follows redirects or forwards credentials,
  cookies, Brave tokens, OpenAI keys or authorization headers.
- Uses truthful `PersonalNewsAgent` identification, checks same-origin robots
  first, and refuses denied, unavailable, oversized or ambiguous robots policies.
  Encoded/non-ASCII robot rules and unsupported crawl-delay/request-rate
  directives cause a conservative skip rather than a guessed interpretation.
- Requests a bounded HTML prefix with Range, accepts partial responses only from
  offset zero, and stops at the closing head tag. A body tail arriving in the
  same network chunk is discarded. No full-page/full-article fetch, rendering,
  text extraction or permanent body storage is added.
- Caps the head at 64 KiB, robots at 32 KiB, header bytes at 16 KiB, and rejects
  compressed/unsupported encodings and access/retention restrictions.

Each candidate has a 2.5-second verification deadline, and the Node adapter also
has an independent 2.5-second network/DNS deadline. A collection admits at most
2 new publisher candidates / 4 HTTP attempts. Database admission limits the app
in this database to 20 attempts/minute globally, 6/minute per origin, 2 concurrent
attempts globally and 1 per origin. Contention returns immediately; there are no
sleeps, retries, secondary IP attempts, proxy services or publisher fallback loops.
Timeout slots expire without permitting duplicate in-flight article claims.
These conservative technical limits introduce no additional billable API plan.

Workers use portable matching/parsing/cache services but **skip HTML access**
without a transport that supplies the same DNS-pinning and TLS guarantees. No
ordinary `fetch` fallback or unverified Node-compatibility assumption is used.
Certifying a Worker transport is a production-readiness gate, not an implemented
production capability. RSS matching works without that transport.

Robots behavior is deliberately more conservative than a full permissive RFC
implementation; see [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html).
Publisher restrictions, commercial terms and live behavior require source review.

## Pipeline, provenance and caching

`collectNews` invokes verification only for missing/unreliable Brave publication
values, after URL normalization and blocked-domain filtering. Saved RSS evidence
is checked first, without another request. An optional publisher transport checks
approved sources only. Failed verification retains the article as undated, with a
fixed exclusion reason; it cannot become eligible through a page-age option.

Successful proof sets `dateKind=published` and preserves the original Brave
metadata. The title/day identity is recomputed from the verified date before
persistence. Article source attribution, snippets and URL canonicalization remain
unchanged. Known publication times never move forward on re-fetch. Title-only
matches cannot attach a new URL's proof to a different canonical article.

Migration 0013 adds `articles.publication_provenance`, a shared date-proof cache,
and metadata-request admission rows. It does not rewrite old articles or dates.
Proof contains method, field/value, matched article URL, source reference,
publication time and verification time. RSS proof also records its source ID and
omits feed query strings from public provenance. Bodies, scripts, full pages,
private search queries and permissions documents are not stored.

Only the collector role gets cache/admission access; request roles keep existing
article access and cannot inspect the coordination tables. Existing user-scoped
retrieval provenance and paid-provider accounting remain unchanged. All network
work happens outside database transactions.

A fenced per-article claim prevents duplicate publisher work across users.
Positive proof is rechecked for current source permission and freshness, with TTL
at most one hour, publisher max-age, permission expiry or publication + 24 hours,
whichever is earlier. `no-cache`, `no-store`, private responses, zero max-age,
robots/meta noindex/noarchive/nosnippet/noai restrictions are not used. Definitive
negative results cache for five minutes; capacity deferrals and missing safe
transport do not poison a shared article with a five-minute exclusion.

Before rollout: separately review/apply migration 0013 and the added grants in
`scripts/production-grants.sql`, then approve exact publisher permissions. No
remote migration, deployment, production data or policy update was performed.
Do not copy the fixture permissions or budgets into a real environment.

## Before and after

| Data | Before | After | Remaining exclusion |
|---|---:|---:|---|
| Mocked publisher integration: 3 weak Brave articles | 0 eligible | 2 eligible | Third publisher timestamp lacks a timezone; first batch also demonstrates the two-candidate cap |
| Saved real Brave dataset | 0/3 eligible | 0/3 eligible | No commercial/access policy approved for `abc7.com`, `content-technology.com`, or `thehill.com` |

The mocked case passes actual ingestion, normalization, deduplication, quality,
metered ranking and digest service code, with mocked providers and HTTP. Cached
positive and negative results suppress redundant requests. The saved real data
was read from the previous isolated PGlite database without running migrations
there; verification used a fresh isolated database and empty policy, and admitted
zero publisher requests. This is not a live publisher success claim.

## Files changed for M1.2.6

| File | Purpose |
|---|---|
| `src/domain/publication.ts` | Small typed publication-evidence record. |
| `src/retrieval/publication-metadata.ts` | Bounded metadata parsing, identity matching and strict publication times. |
| `src/retrieval/publisher-access.ts` | Source approval validation, transport contract and conservative robots rules. |
| `src/retrieval/publisher-node.ts` | Public-address/DNS-pinned, TLS-validated, bounded Node transport. |
| `src/retrieval/publication-verification.ts` | Feed fallback, cache, claims, resource admission, provenance and exclusion reasons. |
| `src/retrieval/collect.ts` | Verify unreliable Brave dates before filtering/persistence and recompute date-dependent identity. |
| `src/retrieval/normalize.ts` | Optional typed date provenance. |
| `src/retrieval/repository.ts` | Persist proof without moving known dates or attaching proof by title alone. |
| `src/quality/freshness.ts` | Prevent legacy page-age opt-in from admitting unverified news. |
| `src/quality/service.ts` | Select verified/explicitly published records only. |
| `src/services/news-now.ts` | Publisher-verification injection and strict quality options. |
| `src/scheduling/collection.ts` | Pass optional verification dependencies into shared ingestion. |
| `src/production/news.ts` | Validate publisher policies and pass portable options to retrieval. |
| `src/production/runtime.ts` | Carry options to scheduled retrieval without enabling unsafe Worker HTTP. |
| `migrations/0013_publication_verification.sql` | Add public provenance/cache/admission storage. |
| `scripts/local-db.ts` | Restricted local collector grants. |
| `scripts/production-grants.sql` | Equivalent grants for a separately approved rollout. |
| `scripts/offline-guard.mjs` | Mark offline execution so default Node publisher HTTP/DNS is blocked too. |
| `scripts/retrieval-live.ts` | Node opt-in policies and count-only verification diagnostics; not run live here. |
| `.env.example` | Disabled policy default and permission/transport boundaries. |
| `tests/retrieval.test.ts` | Metadata, SSRF, pinning, restrictions, cache, concurrency and end-to-end mock checks. |
| `tests/quality.test.ts` | Require verification even with the legacy page-age flag. |
| `tests/news-now.test.ts` | Replace the weak-date admission expectation with verified-only admission. |
| `docs/PUBLISHER_DATES.md` | Implementation, source approvals, limits and verification report. |
| `docs/QUALITY_PIPELINE.md`, `docs/DATABASE.md`, `docs/DECISIONS.md`, `docs/ROADMAP.md` | Current behavior, migration and milestone status. |

Earlier M1.1/M1.2 changes already present in the working tree are preserved.
No new automated test file, dependency, AI model/prompt or Telegram implementation
was introduced.

## Validation and remaining production gates

Final validation: `npm run check` passed; **279 tests passed**, zero failures,
skips or cancellations. Twelve cases were added in the existing retrieval test
file, and existing quality/news-flow expectations now require verified dates.
Foundation, quality, digest, scheduler and Telegram offline demos all passed.
The old weak-date-only flow expectation was replaced deliberately; Telegram
implementation code and real delivery behavior were not changed.

Tests/demos use
Node 22.23.3/npm 10.9.9, a credential-free environment, mocks and isolated PGlite.
The default Node transport is blocked offline; transport tests inject mock DNS and
HTTPS implementations and assert pinning/TLS/redirect/head-only behavior.

Required command set:

```sh
npm run check
npm test
npm run demo
npm run demo:quality
npm run demo:digest
npm run demo:scheduler
npm run demo:telegram
```

There is no separate offline retrieval-demo package script; retrieval/persistence
coverage comes from the existing `tests/retrieval.test.ts`. Do not substitute the
billable live retrieval command without approval.

Remaining gates: publisher-specific commercial/robots approvals, live TLS/DNS and
publisher smoke tests, a certified Worker egress adapter, multi-connection Neon
admission/claim tests, and Cloudflare CPU/memory/network validation. No claim of
live recovery or production capacity is made by local tests.

Recommended next scope: M1.2.5 Cloudflare/Neon readiness verification on isolated
resources, starting with migration/grant review and the Worker transport gate.
It was not started and no deployment was performed.
