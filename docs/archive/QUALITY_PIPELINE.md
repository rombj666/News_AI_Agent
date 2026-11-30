# Article quality — Milestone 3

Implemented locally, with deterministic rules only. No OpenAI calls, digest generation, delivery, scheduling or frontend. GPT-5.6 Luna remains the only future model boundary.

## Entry points

`prepareStories(articles, now, options)` is the pure quality pipeline. `refreshQuality(database, now, options)` reads the existing shared article pool and persists its derived clusters atomically. Both return fresh representative candidates with all retained cluster source links. The caller supplies evaluation time; refresh before using candidates rather than treating an old snapshot as permanently fresh.

`npm run demo:quality` uses fictional fixtures and an isolated PostgreSQL database with network access blocked. It prints raw/exact/near/stale counts, cluster counts and final candidates, then demonstrates ingestion and persisted clustering. Ingestion already removes some exact duplicates, so stored-pool counts differ from raw-fixture counts. Duplicate and stale counts overlap; they are not an additive partition.

## Identity and matching

- Canonicalization removes fragments and common tracking parameters, sorts remaining query parameters, normalizes unreserved percent encoding and host spelling. Original URLs remain in retrieval provenance and aliases. HTTP/HTTPS, www/apex, path case, trailing slash and content query parameters remain distinct unless another identity rule matches them; no redirects are fetched.
- Existing ingestion URL/alias and publisher/day title-hash constraints remain. Quality additionally groups canonical aliases, normalized exact titles across publishers, and similar titles without deleting original articles or provenance.
- Similarity uses normalized Unicode title tokens, a small English synonym map and Jaccard overlap. Guards reject conflicting numbers, negation, opposing actions and incompatible named tokens. All distinct cluster identities must match, limiting chains of loosely related headlines. Canonical duplicates represent one resource and do not impose contradictory title constraints.
- Except for canonical URL identity, matches must fit the configured publication-time span. Recurring identical headlines on distant dates remain separate.
- Choose a fresh representative first, then prefer explicit publication dates, configured source priority, richer content, longer descriptions and newer publication dates, with stable tie-breaking. Keep every eligible member's links, including stale members explicitly marked stale. Source count means distinct publisher hostnames, not independently verified reporting.

## Configuration and freshness

Pass options to either entry point; defaults are validated by `src/quality/config.ts`.

| Option | Default | Meaning |
|---|---|---|
| windowHours | 24 | Freshness window, 1–168 hours; 48 and 168 support two days and one week |
| allowPageAge | false | Legacy compatibility field; cannot admit unverified page-age hints after M1.2.6 |
| maxStorySpanHours | 48 | Maximum publication span for title-based clustering |
| titleThreshold | 0.65 | Minimum Jaccard similarity, configurable 0.5–1 |
| minimumSharedTokens | 3 | Minimum shared tokens for near-title matching |
| maxArticles | 2000 | Maximum selected database working set; pure `prepareStories` still rejects oversized caller inputs; hard maximum 5000 |
| sourcePriority | {} | Explicit hostname priorities, 0–100; no default publisher preference |

Use publication time, never fetch time, for freshness. The lower window boundary is inclusive. Missing dates, invalid calendar dates, future timestamps and uncertain dates are excluded from candidates and clustering; stale articles can remain historical cluster members. Re-fetching an old article updates last_seen_at but does not move its known publication time forward. A newly supplied explicit publication date may replace unknown/page_age metadata.

M1.2.6 adds [publisher/feed date verification](PUBLISHER_DATES.md) before Brave
ingestion. Only URL-matched, timezone-qualified publication evidence can recover
weak dates. The legacy page-age flag cannot bypass this rule in quality, ranking
or digest generation. Default freshness remains 24 hours; no crawl/modification
time is promoted. Publisher HTML access requires reviewed source permission and
a safe transport; unavailable sources remain excluded.

## Persistence and operational limits

Additive migration 0003 adds articles.last_seen_at, quality_runs, story_clusters and article_cluster_members; migrations 0001/0002 remain unchanged. Runs record evaluation time, algorithm version, validated configuration and statistics. Clusters store representative, title/topic label, first/latest observation, source/article counts and active state. Members store matching reason and similarity.

A transaction takes quality and article-write locks and selects recent dated content
within `windowHours + maxStorySpanHours`, ordered by publication descending and
article UUID. The query excludes future, undated and disallowed page-age records,
and selects at most `maxArticles`. Old archive growth cannot block fresh
processing. Freshness remains the original `windowHours` (24 by default); the
additional matching context does not make stale stories eligible. Database
statistics describe the selected working set, not the historical archive. When
more relevant articles fit the window than the cap, the newest records win.
Archive articles and aliases are not deleted.

Migration 0012 adds immutable `quality_snapshot_clusters` rows per quality run.
Each contains the cluster membership, evidence and candidate used in that run.
Identical evaluation time, configuration and working-set content reuse the same
run, including across users. The existing mutable cluster view remains for older
readers. New ranking jobs pin `job_runs.quality_run_id` and validate the complete
candidate against its stored snapshot. Digests read that same immutable evidence,
even if another refresh changes the current clusters. Presentation images retain
their existing enrichment behavior; they are not factual model evidence.
Pre-0012 rankings use a locked compatibility read of the current legacy view;
lost historical evidence cannot be reconstructed retroactively.

Failures roll back refreshes. Runtime cannot mutate snapshots and the quality
role cannot update/delete them. Cluster IDs still derive from the earliest
selected member; backfills, working-set changes, configuration or algorithm
changes can regroup stories. No private query or chat data enters clustering.
Snapshot retention/compaction is future operator work; active evidence is never
expired implicitly.

The local news_quality role reads public articles/aliases and writes quality tables; it cannot read private retrieval queries or chats. Provision equivalent privileges separately for Neon. No remote migration or deployment was performed.

Headline heuristics are conservative and English-oriented, not semantic understanding or factual verification. They may split paraphrases or merge ambiguous headlines. Complete-link comparisons remain quadratic in the bounded working set. Local PGlite tests do not establish multi-connection Neon concurrency or production capacity.

## Verification

The original Milestone 3 acceptance covered 52 offline tests. Current M1.2
verification, including the 2,100-article archive and snapshot regressions, is
recorded in [the backend reliability report](M1_2_BACKEND_RELIABILITY.md).
