import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LUNA_MODEL } from '../src/config/index.js';
import { initialPreferences, preferencesSchema } from '../src/domain/preferences.js';
import { estimateLunaCost, formatUsd, hasAllowance } from '../src/usage/pricing.js';
import { checkServerEnv } from '../src/config/server-env.js';

test('only Luna is allowed and new profiles do not enable delivery', () => {
  assert.equal(LUNA_MODEL, 'gpt-5.6-luna');
  assert.equal(initialPreferences().deliveryEnabled, false);
  assert.deepEqual(initialPreferences().topics, {});
});

test('preferences reject unknown keys, invalid times, timezones and priority overflow', () => {
  assert.throws(() => preferencesSchema.parse({ ...initialPreferences(), timezone: 'invented' }));
  assert.throws(() => preferencesSchema.parse({ ...initialPreferences(), deliveryTime: '25:00' }));
  assert.throws(() => preferencesSchema.parse({ ...initialPreferences(), topics: { AI: 6 } }));
  assert.throws(() => preferencesSchema.parse({ ...initialPreferences(), admin: true }));
});

test('Luna pricing uses cached input as a subset and preserves unknown usage', () => {
  assert.equal(estimateLunaCost({ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200 }), 368_000n);
  assert.equal(estimateLunaCost(null), null);
  assert.equal(estimateLunaCost({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }), 0n);
  assert.equal(formatUsd(440_000n), '$0.000440');
  assert.throws(() => estimateLunaCost({ inputTokens: 1, cachedInputTokens: 2, outputTokens: 0 }));
  assert.throws(() => estimateLunaCost({ inputTokens: -1, cachedInputTokens: 0, outputTokens: 0 }));
  assert.throws(() => estimateLunaCost({ inputTokens: 272_001, cachedInputTokens: 0, outputTokens: 0 }));
});

test('allowance accounts for reservations and fails closed on unknown costs', () => {
  const base = { spent: 5n, reserved: 3n, estimated: 2n, budget: 10n, unknownAttempts: 0 };
  assert.equal(hasAllowance(base), true);
  assert.equal(hasAllowance({ ...base, estimated: 3n }), false);
  assert.equal(hasAllowance({ ...base, unknownAttempts: 1 }), false);
  assert.throws(() => hasAllowance({ ...base, spent: -1n }));
});

const authEnv = {
  NEON_AUTH_BASE_URL:'https://ep-fixture.neonauth.ap-southeast-1.aws.neon.tech/neondb/auth',
  NEON_AUTH_COOKIE_SECRET:'a'.repeat(32),
  NEON_AUTH_ORIGIN:'https://news.example.com',
  DATABASE_URL:'postgresql://news_runtime:secret-value@ep-x.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
};
test('server start-up check names missing variables without printing values', () => {
  const empty = checkServerEnv({}, false);
  assert.deepEqual(empty.problems, ['NEON_AUTH_BASE_URL','NEON_AUTH_COOKIE_SECRET','NEON_AUTH_ORIGIN','DATABASE_URL']);
  assert.deepEqual(checkServerEnv(authEnv, false).problems, []);
  const insecure = checkServerEnv({...authEnv, NEON_AUTH_ORIGIN:'http://news.example.com'}, false);
  assert.equal(insecure.problems.length, 1);
  assert.doesNotMatch(insecure.problems.join(), /secret-value/);
  const live = checkServerEnv({...authEnv, WEB_LIVE_NEWS_ENABLED:'YES', WEB_AI_ENABLED:'YES'}, false).problems;
  for (const name of ['COLLECTOR_DATABASE_URL','QUALITY_DATABASE_URL','OPENAI_API_KEY','BRAVE_API_KEY','WEB_AI_MONTHLY_BUDGET_NANODOLLARS']) {
    assert.ok(live.includes(name), name);
  }
  assert.deepEqual(checkServerEnv({...authEnv, DATABASE_URL:undefined, NEON_AUTH_ORIGIN:'http://localhost:3001'}, true).problems, []);
  assert.match(checkServerEnv({...authEnv, FIREBASE_PROJECT_ID:'news-agent'}, false).warnings.join(), /FIREBASE_PRIVATE_KEY/);
});
