// 一键初始化/升级 Neon 数据库。可以重复运行，已完成的步骤会自动跳过。
//   npm run db:setup
// 步骤：
//   1. 用拥有者连接（MIGRATION_DATABASE_URL）执行 migrations/ 里尚未执行的迁移
//   2. 执行 scripts/production-grants.sql，建立 news_runtime / news_collector / news_quality 三个角色并授权
//   3. 给三个角色开启登录并设置密码（没填 DB_*_PASSWORD 就自动生成）
//   4. 若填了 *_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS，就写入 OpenAI / Brave 的全站月度用量上限（即时搜索必需）
//   5. 若填了三个应用连接串，就逐个检查角色权限是否正确
// 最后会打印三条完整的连接串，直接复制到 Railway 即可。请勿截图或分享这段输出。
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { neonDatabase, validateNeonUrl, type DatabaseRole } from '../src/db/neon.js';
import { loadMigrations, migrate } from '../src/db/file-migrations.js';
import { databaseReadiness } from '../src/db/readiness.js';

// 留空的变量视为未填写。
const env = Object.fromEntries(Object.entries(process.env).filter(([,value]) => value !== undefined && value.trim() !== ''));
const fail = (text: string): never => { console.error('✗ ' + text); process.exit(1); };

let ownerUrl: string;
try { ownerUrl = validateNeonUrl(env.MIGRATION_DATABASE_URL); }
catch { fail('MIGRATION_DATABASE_URL 缺少或无效。请填 Neon 控制台 Connect 里 neondb_owner 的连接串（需含 sslmode=require）。'); }

const host = new URL(ownerUrl!);
const roles: {role: DatabaseRole; password: string; url: string; value?: string}[] = [
  {role: 'news_runtime', password: 'DB_RUNTIME_PASSWORD', url: 'DATABASE_URL'},
  {role: 'news_collector', password: 'DB_COLLECTOR_PASSWORD', url: 'COLLECTOR_DATABASE_URL'},
  {role: 'news_quality', password: 'DB_QUALITY_PASSWORD', url: 'QUALITY_DATABASE_URL'},
];
for (const {password} of roles) {
  const value = env[password];
  if (value && !/^[A-Za-z0-9_-]{24,128}$/.test(value)) fail(`${password} 须为 24–128 位的字母、数字、_ 或 -（避免连接串需要转义）。`);
}
const money = (name: string) => {
  const value = env[name]?.trim();
  if (!value) return null;
  if (!/^[1-9]\d{0,14}$/.test(value)) fail(`${name} 须为正整数（单位 nanodollar，1 美元 = 1000000000）。`);
  return value;
};
const openaiBudget = money('OPENAI_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS');
const braveBudget = money('BRAVE_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS');

const owner = neonDatabase(ownerUrl!);
try {
  const before = await owner.db.query<{users: string | null; migrations: string | null}>(
    "SELECT to_regclass('public.users')::text AS users, to_regclass('public.schema_migrations')::text AS migrations");
  if (before.rows[0]?.users && !before.rows[0]?.migrations) {
    fail('数据库里已有 users 表，但没有迁移记录（schema_migrations）。请改用一个新的空数据库或新的 Neon 分支，以免覆盖旧数据。');
  }
  const applied = await migrate(owner.db, await loadMigrations());
  console.log(applied.length ? `✓ 已执行迁移：${applied.join(', ')}` : '✓ 迁移已是最新');

  await owner.db.exec(await readFile(new URL('./production-grants.sql', import.meta.url), 'utf8'));
  console.log('✓ 已建立应用角色并授权');

  for (const entry of roles) {
    const {role, password} = entry;
    const value = env[password] ?? randomBytes(24).toString('base64url');
    entry.value = value;
    await owner.db.transaction(async tx => {
      const {rows} = await tx.query<{sql: string}>('SELECT format($$ALTER ROLE %I WITH LOGIN PASSWORD %L$$, $1::text, $2::text) AS sql', [role, value]);
      await tx.exec(rows[0]!.sql);
    });
    console.log(`✓ ${role} 已可登录`);
  }

  const policies: [string, string | null, number, number, number][] = [
    // provider, 月度上限, 每分钟请求数, 全站同时进行数, 每个用户同时进行数
    ['openai', openaiBudget, 60, 4, 2],
    ['brave', braveBudget, 50, 2, 1],
  ];
  for (const [provider, budget, rpm, inFlight, perUser] of policies) {
    if (!budget) { console.log(`- 未填 ${provider.toUpperCase()}_ACCOUNT_MONTHLY_BUDGET_NANODOLLARS，跳过 ${provider} 用量上限`); continue; }
    await owner.db.query(`INSERT INTO provider_resource_policies(provider,monthly_budget_nanodollars,requests_per_minute,max_in_flight,user_max_in_flight)
      VALUES($1,$2::bigint,$3,$4,$5) ON CONFLICT(provider) DO UPDATE SET monthly_budget_nanodollars=EXCLUDED.monthly_budget_nanodollars,
      requests_per_minute=EXCLUDED.requests_per_minute,max_in_flight=EXCLUDED.max_in_flight,user_max_in_flight=EXCLUDED.user_max_in_flight`,
      [provider, budget, rpm, inFlight, perUser]);
    console.log(`✓ 已设置 ${provider} 全站月度上限`);
  }

  console.log('\n===== 复制下面三行到 Railway → Variables（Raw Editor 可一次贴上）=====');
  for (const {role, url, value} of roles) {
    console.log(`${url}=postgresql://${role}:${value}@${host.host}${host.pathname}?sslmode=require`);
  }
  console.log('=====（每次运行都会换新密码；如果重新运行，Railway 里的三行也要一起更新）');
} finally { await owner.close(); }

// 最后用三条新连接串各自登录，确认权限正确（没有超级用户权限、只能看自己的数据）。
console.log('');
for (const {role, url, value} of roles) {
  const connection = neonDatabase(`postgresql://${role}:${value}@${host.host}${host.pathname}?sslmode=require`, role);
  try { await databaseReadiness(connection.db, role); console.log(`✓ ${url} 检查通过`); }
  catch (error) {
    const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'CONNECTION_FAILED';
    console.error(`✗ ${url} 检查失败：${code}`);
    process.exitCode = 1;
  }
  finally { await connection.close(); }
}
