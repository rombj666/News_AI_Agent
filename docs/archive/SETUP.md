# Setup and boundaries

## Reproducible offline baseline (M1.1)

The declared minimum is Node **22.12.0** (`package.json`). `.nvmrc` selects
**22.23.3**, the runtime verified for this baseline, with its bundled npm
**10.9.9**. Select the runtime before installing dependencies; Node 18 is below
the supported minimum. With nvm loaded, run from the repository root:

```sh
nvm install
nvm use
node --version
npm --version
npm ci
npm run check
npm test
npm run demo
```

Use the existing npm `package-lock.json` (lockfile version 3); `npm ci` restores
the locked dependencies without updating their versions. No credentials or
`.env` setup is needed for these commands. Dependency installation requires npm
registry access, but the checks themselves use local dependencies.

`check` runs `tsc --noEmit` over `src`, `scripts`, and `tests`, with strict
NodeNext module resolution and an ES2022 target. There is no separate `build`
script or emitted application bundle in this baseline. `test` runs the existing
`tests/*.test.ts` files through Node's test runner and `tsx`, with test file
concurrency set to one. Tests and the foundation demo preload
`scripts/offline-guard.mjs`, which blocks real `fetch` calls; providers are
mocked. PGlite applies migrations only to isolated test databases. The scheduler
restart test creates a unique `.local/scheduler-test-*` directory and removes it
afterward; it does not open the persistent bot database.

Restricted execution environments must permit `tsx` to create its local IPC
pipe. A startup `listen EPERM ... tsx-...pipe` error occurs before tests execute
and requires local IPC permission. It does not require production credentials
or a remote database. Validation for this milestone also cleared inherited
environment variables so shell credentials and Node preload options were absent.

## Existing live setup notes

Current local scheduling setup: [SCHEDULING.md](SCHEDULING.md). Preview/confirm
settings with `schedule:settings`, then explicitly opt into a one-run test or
`scheduler:dev`. The latter runs polling and scheduling in one PGlite process.
No Neon branch, Cloudflare deployment or webhook is required for this phase.
Live scripts load `.env`; normal tests/demos do not. Older foundation notes below
are historical; the scheduling guide describes current live requirements.

1. Run npm ci, npm run check, npm test, npm run demo with Node 22.12+.
2. No accounts or credentials are required for the foundation. PGlite runs the migration against an isolated local PostgreSQL engine, with no installed database server.
3. For explicit retrieval live testing, create an ignored .env from .env.example and follow docs/NEWS_PIPELINE.md. Only that command reads it. Store secrets there rather than in chat. Cloudflare will use secret bindings.
4. Before live operation, configure OpenAI API access, Brave Search, a Telegram bot and allowlisted Telegram user ID, and a Neon development branch. No resources have been created yet.
5. Use a dedicated non-owner runtime role with grants to only required tables. Apply migrations with a separate owner. The local role harness in scripts/local-db.ts shows RLS behavior for tests; it is not production provisioning.

Development defaults: 15-minute proposal expiry, 30-day active-history window, 12,000 input tokens, 2,000 output tokens, 10 fresh searches/day, USD 10/month planning ceiling. These are provisional values, not confirmed personal settings. The retrieval live test uses its own explicit rate/budget and enforced ten-request/day account collection cap. General LLM/product-wide limits are not yet wired. Schedule stays disabled until onboarding confirms it.

Health endpoint: GET /health only. It reports component stage, not database/provider readiness. All other routes return 404. No scheduled handler is installed yet.
