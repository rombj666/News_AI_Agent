# Cost tracking

M1.2 adds database-enforced account controls covering both OpenAI and Brave,
independently of per-user/job budgets. `provider_resource_policies` holds explicit
operator-approved monthly nanodollar ceilings, minute request limits, total
in-flight limits and per-user in-flight limits. No amounts or limits are seeded
or increased. The new channel-neutral entrypoint requires these policies;
existing pilot entrypoints retain their existing limits when no policy is set.
Once set, a policy applies to every metered attempt in the authoritative database.

The ledger trigger atomically accounts for known estimates or retained holds and
checks admission under a provider lock. New account admission uses a database-
stamped accounting time, so delayed jobs cannot bypass current account/month or
minute controls by carrying an older logical news-evaluation timestamp. Existing
ledger rows retain their historical accounting month. Unknown unreserved cost blocks admission
under an enabled policy. Timeouts/expired leases never refund unknown spend.
Concurrency slots expire separately from monetary reservations; known settlements
release slots early. Rejected admission rolls back before a network request.
Control tables are inaccessible to request roles and contain no prompt/query
content. Usage deletion does not refund account capacity. Calls outside this
database/application cannot be accounted for by this mechanism, and estimates
are not invoice guarantees. See [backend reliability](M1_2_BACKEND_RELIABILITY.md).

Milestone 7: scheduled ranking and digest each enforce their configured monthly
job-type budget, including manual usage of that type. Telegram explanation and
preference interpretation use a separate conversation pool. All use the existing
atomic reservation/settlement service and `ai_usage`; shared Brave collection
retains account-wide budget/request limits. Default metering still supports the
conservative all-usage scope used by earlier commands. Unknown charges remain
reserved; no scheduler retry bypasses accounting. See [scheduling](SCHEDULING.md).

Every provider attempt has a stable operation ID and attempt number; retries use new attempts. Duplicate ledger writes for the same attempt are ignored. Store provider/model/job type, user/shared scope, request ID, status, input/cached/output tokens or search calls, rate snapshot, cost, duration, and timestamp. No prompt bodies or secrets in the ledger.

Use integer nanodollars to avoid floating-point accumulation. Cached input is a subset of input; price uncached and cached separately. Reject invalid token counts. Unknown usage produces unknown cost, and totals expose an unknown count. Shared collection spend is not charged once per user. Provider credits and invoices remain distinct from gross estimates.

Verified Luna standard text rates as of 2026-09-17: USD 0.20/M input, 0.02/M cached input, 1.20/M output. Source and caveats in DECISIONS.md. Initial code rejects unsupported large-input pricing rather than silently applying the small-input rate. No Brave pricing is assumed until its selected plan is verified.

Milestone 2 implements atomic Brave collection reservations through retrieval_runs, with write-ahead unknown usage and settlement in the existing ai_usage ledger. Each run makes at most one call. Gross per-request rate/version is mandatory configuration. Failed calls retain their reservation and unknown cost until reconciliation. RSS runs record zero external request fee without a paid-API ledger entry.

Implemented caps are a dedicated account-wide collection budget per UTC month and request count per UTC day, using all Brave runs in this database. They are not a combined AI/search budget or per-user subscription quota. Reservation uses a transaction-level advisory lock. Monthly totals use run start time. Repeated run IDs never create a new request/ledger row. Unknown/running records need review before rerunning under a new ID; automated invoice reconciliation is not implemented.

Local demo rows remain synthetic. Verify live rates against the actual plan; provider credits and infrastructure charges are separate from gross request estimates. Future LLM adapters still need reservation/settlement integration before use.
