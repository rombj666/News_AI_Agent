# Brave HTTP diagnosis (temporary probe: 2026-09-30)

The reported `BRAVE_NETWORK_OR_ENCODING_ERROR` does **not** identify a root cause.
The old helper mapped fetch exceptions, reader/cleanup exceptions and UTF-8 decode
exceptions to that same code. No deployed redirect or response-reading failure has
been observed during this implementation. Credentials and endpoint were not changed.

## Inspection and evidence

`configuredNewsNow -> BraveRetriever -> collectNews -> collect -> fetchText` uses
`(url, init) => globalThis.fetch(url, init)` in production. `fetchText` invokes its
function argument without a receiver. The Brave constructor default now also uses
that arrow wrapper, protecting callers outside `configuredNewsNow`.

The endpoint and `X-Subscription-Token` header match the
[Brave News reference](https://api-dashboard.search.brave.com/api-reference/news/news_search/get).
Cloudflare documents both [stream readers](https://developers.cloudflare.com/workers/runtime-apis/streams/readablestream/)
and [UTF-8 TextDecoder](https://developers.cloudflare.com/workers/runtime-apis/encoding/).
An offline local workerd/Miniflare check at compatibility date `2026-09-17` passed
valid Unicode JSON, rejected invalid UTF-8, and rejected 2,000,001 actual bytes.
This verifies the reader in the local Workers runtime, not Brave's live response.
There is no evidence justifying replacement with an unbounded `arrayBuffer()` read.
The 2 MB declared and actual byte limits remain in place.

## Safe diagnostics

Production live-news calls now log only:

```text
BRAVE_HTTP_DIAGNOSTIC: stage=fetch status=0 content_type=none bytes=0 category=FETCH_FAILED
BRAVE_HTTP_DIAGNOSTIC: stage=response status=200 content_type=json bytes=12345 category=SUCCESS
```

Stages are `fetch`, `response`, `read`, `decode`, `json`. Content types are reduced
to `none`, `json`, `html`, `other`; raw header values are never logged. Bytes mean
bytes actually read, so a rejected HTTP status or Content-Length has zero bytes.
`SUCCESS` means HTTP/body/UTF-8 success, not successful news generation; a subsequent
`JSON_INVALID` distinguishes malformed JSON or Brave response shape.

| Category | Interpretation |
|---|---|
| FETCH_FAILED | Fetch rejected before returning a Response; no HTTP status observed. Does not prove DNS, TLS, redirect, or another underlying cause. |
| RESPONSE_BODY_MISSING | Successful status had no body; existing `EMPTY_RESPONSE` code is retained. |
| RESPONSE_BODY_READ_FAILED | Reader creation/read failed after a Response was received. |
| UTF8_DECODE_FAILED | Bounded bytes could not be decoded as strict UTF-8. |
| REDIRECT_FAILED | A 3xx response was observed (excluding normal conditional 304 handling); no redirect followed. |
| TIMEOUT | Request signal aborted; existing `ABORTED_OR_TIMEOUT` code is retained. |
| HTTP_STATUS | Observed non-success HTTP status; `HTTP_401`, `HTTP_403`, etc. are retained. |
| RESPONSE_TOO_LARGE | Declared or actual size exceeded the unchanged 2 MB limit. |
| JSON_INVALID | UTF-8 read succeeded but Brave JSON/shape validation failed; `INVALID_BRAVE_RESPONSE` retained. |

Existing `RetrievalError` instances/codes propagate unchanged. Cleanup failures
cannot overwrite an observed HTTP rejection. Provider error strings, bodies, URLs,
queries, keys and credential headers are never included in diagnostics.

Normal calls still use `redirect:'error'`. A redirect rejection from native fetch
can be indistinguishable from a generic fetch exception. The temporary probe uses
`manual` solely to expose a 3xx status: it never follows or logs `Location`.
Cloudflare's [redirect documentation](https://developers.cloudflare.com/workers/runtime-apis/request/)
explains why automatic following could forward credential headers. No trusted
canonical redirect has been observed, so none is allowlisted or followed.

## Exact production procedure (not executed)

All commands run from `C:\Users\rombj\Downloads\News_AI_Agent`. The local ignored
`.env` must contain the existing `PRODUCTION_HEALTH_SECRET` for the client. The
probe reads the existing deployed Brave key; never put that key into CLI arguments.
Keep current deployed bindings and checked-in settings unchanged. `--keep-vars`
retains dashboard-only vars; explicitly configured Wrangler vars still apply.

1. Run `npm run check` and `npm test`.
2. Temporarily deploy the alternate entrypoint to the **same existing Worker**:

   ```powershell
   npx wrangler deploy src/entrypoints/brave-diagnostic-worker.ts --name personalized-news-ai-agent --keep-vars
   ```

3. In a separate terminal start:

   ```powershell
   npx wrangler tail personalized-news-ai-agent --format pretty
   ```

4. Replace the origin below with the existing Worker HTTPS origin (no webhook path
   or query) and run once:

   ```powershell
   node --env-file-if-exists=.env --import tsx scripts/brave-egress-probe.ts https://YOUR-EXISTING-WORKER.workers.dev
   ```

   This sends an authenticated POST to `/diagnostics/brave-egress`. One minimal
   Brave request may incur one charge. Output has exactly `reached`, `status`,
   `content_type`, `bytes`, `category`. No Telegram sends, RSS collection or AI calls
   are started by the probe. Existing scheduled behavior remains unchanged.

   `reached:true` means an HTTP Response was observed, not proof that Brave's origin
   generated it. `FETCH_FAILED` with status 0 still needs platform/network evidence;
   do not invent a more specific cause. A 3xx proves a redirect was returned in
   Workers, but does not authorize following its target. `SUCCESS` rules out a
   failure for this probe only, not an intermittent or query-specific failure.

   The probe reserves and records usage through **unchanged `collectNews`**, under
   the collector role, including unknown usage on failed/uncertain attempts. Its
   fixed run ID prevents concurrent/replayed requests and restarts from repeating
   the paid call. `ALREADY_ATTEMPTED` means no new fetch; read the first result/tail.
   Never rotate that ID or delete the reservation to retry. `BUDGET_EXCEEDED` means
   no fetch occurred. It stores no response articles/snippets. Generic probe query
   provenance remains in the existing retrieval ledger.

5. Restore the normal entrypoint immediately after capturing the result:

   ```powershell
   npx wrangler deploy src/entrypoints/worker.ts --name personalized-news-ai-agent --keep-vars
   ```

   This removes the probe route (404), retaining safe diagnostics for `/news`.
   The temporary entrypoint also refuses probes from `2026-10-07T00:00:00Z` onward.
   It never invokes the probe from cron. After diagnosis remove
   `src/entrypoints/brave-diagnostic-worker.ts`, `src/production/brave-probe.ts`,
   `scripts/brave-egress-probe.ts` and `tests/brave-probe.test.ts` in the cleanup patch;
   retain usage records and the permanent HTTP diagnostic tests.

6. If needed, tail again and send `/news` once to compare the normal `redirect:error`
   path. This is a separate potentially billable request, including AI on success.
   Inspect `BRAVE_HTTP_DIAGNOSTIC` followed by `TELEGRAM_APPLICATION_REQUEST_FAILED`.
   Do not repeatedly submit news requests as a diagnostic loop.

Neither the temporary deployment nor the live probe was run during implementation.
Validation passed: TypeScript, all 272 offline tests, the foundation demo, alternate
Worker bundling and the local workerd reader checks described above.
No credentials, schedule, OpenAI budget, grants, migrations, Telegram status flow,
news-now claims or retrieval accounting rules were changed.
