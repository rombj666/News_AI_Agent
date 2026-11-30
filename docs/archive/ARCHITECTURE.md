# Architecture

M1.2 adds [channel-neutral background processing](M1_2_BACKEND_RELIABILITY.md)
through `runBackendNews` and a bounded `runBackendBatch`. These internal services
take user UUIDs and do retrieval, immutable quality, metered ranking and persisted
digest generation without delivery. They introduce no public endpoint or auth
system. A nullable Telegram identity permits future unlinked users while UUID
ownership and existing Telegram checks remain intact. Existing production
Telegram mappings and feed limits are unchanged.

Run long news operations in a Cron/long-lived background context, not a short HTTP
`waitUntil` window. The channel-neutral service enforces an eight-minute maximum
deadline, stable child operation IDs, expiring orchestration leases and safe
replay. It requires explicit operator provider-resource policies before network
work; no new allowance is seeded. See the report for rollout and compatibility
limits. The historical milestone notes below describe the original architecture.

Milestone 7 adds one local [scheduled pipeline](SCHEDULING.md): shared collection
batch -> existing quality -> existing metered ranking -> saved digest -> existing
Telegram renderer/adapter. A persisted user/date/type claim precedes external
work. Confirmed preferences remain the delivery-settings authority. Production
scheduling/deployment is deferred.

Specification sections 1–3 and 9 are authoritative. Local code uses TypeScript with dependency injection; runtime-neutral services depend on typed ports. Node is the development runtime, Workers/Cron the later production runtime, and Neon PostgreSQL the persistent state authority.

```text
RSS + Brave -> normalize/filter/deduplicate -> shared public articles
  -> deterministic freshness/quality -> story clusters + candidate representatives
  -> future Luna classify/rank -> Luna digest -> saved digest
  -> DeliveryEngine -> Telegram

Telegram -> authenticate/deduplicate -> commands or intent classification
  -> preference proposal | existing article Q&A | cache/fresh search
  -> bounded Context Builder -> Luna when necessary
```

No model tools search or mutate permanent settings. Existing-news Q&A must not automatically search. Shared collection is separate from private queries, preferences, conversations, and usage. Confirmation is a backend transaction, not an LLM instruction.

PostgreSQL access uses the existing query/transaction interface, implemented locally by PGlite. A later Neon adapter must maintain single-transaction connection and local user context. Milestone 2 extends NewsRetriever and ai_usage, without creating another database/accounting system. Worker still exposes only GET /health with no schedule or webhook.

Use a least-privilege runtime role and transaction-local app.user_id for private RLS policies. Migration owner is never the request role. Collection uses a restricted news_collector service role. Public articles are shared; private query/provenance are scoped through runs. Only trusted internal code can supply a private run's user identity.

External actions require persistent run state, bounded attempts, and idempotency keys before live adapters are enabled. Model output is validated as data. Provider calls must pass through metering and allowances; failures with unknown usage remain visible.

