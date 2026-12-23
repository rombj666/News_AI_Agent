// 免费版 / 会员的每日额度。日期按用户自己的时区计算。
import { asUser, type Database } from '../db/database.js';

export type Plan = 'free' | 'pro';
export type QuotaKind = 'search' | 'ask' | 'ai_card';
/** null = 不限。改这里就能调整方案。 */
export const PLAN_LIMITS: Record<Plan, Record<QuotaKind, number | null>> = {
  free: { search: 1, ask: 3, ai_card: 8 },
  pro: { search: 5, ask: 5, ai_card: null },
};

export function localDay(now: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch { return new Date(+now + 8 * 3600000).toISOString().slice(0, 10); }
}

export async function userPlan(db: Database, userId: string, now: Date): Promise<Plan> {
  const row = (await asUser(db, userId, (tx) => tx.query<{ plan: Plan; expires_at: Date | null }>(
    'SELECT plan,expires_at FROM user_entitlements WHERE user_id=$1', [userId]))).rows[0];
  return row?.plan === 'pro' && (!row.expires_at || +row.expires_at > +now) ? 'pro' : 'free';
}

export async function quotaUsage(db: Database, userId: string, day: string): Promise<Record<QuotaKind, number>> {
  const rows = (await asUser(db, userId, (tx) => tx.query<{ kind: QuotaKind; used: number }>(
    'SELECT kind,used FROM daily_quota_usage WHERE user_id=$1 AND usage_day=$2', [userId, day]))).rows;
  const used = { search: 0, ask: 0, ai_card: 0 };
  for (const row of rows) used[row.kind] = row.used;
  return used;
}

/**
 * 用掉 n 次额度。超过上限返回 false，且不会扣。
 * 给了 requestKey 时，同一个请求重发只扣一次（第二次直接返回 true）。
 */
export async function consumeQuota(db: Database, userId: string, kind: QuotaKind, plan: Plan, day: string, n = 1, requestKey?: string): Promise<boolean> {
  const limit = PLAN_LIMITS[plan][kind];
  if (n <= 0) return true;
  return asUser(db, userId, async (tx) => {
    if (requestKey) {
      const fresh = await tx.query('INSERT INTO quota_requests(user_id,request_key) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING user_id',
        [userId, `${kind}:${requestKey}`.slice(0, 100)]);
      if (!fresh.rows.length) return true;
    }
    const { rows } = await tx.query<{ used: number }>(`INSERT INTO daily_quota_usage(user_id,usage_day,kind,used)
      SELECT $1,$2,$3,$4 WHERE $5::integer IS NULL OR $4 <= $5::integer
      ON CONFLICT(user_id,usage_day,kind) DO UPDATE SET used=daily_quota_usage.used+EXCLUDED.used
      WHERE $5::integer IS NULL OR daily_quota_usage.used+EXCLUDED.used <= $5::integer RETURNING used`, [userId, day, kind, n, limit]);
    if (!rows.length && requestKey) await tx.query('DELETE FROM quota_requests WHERE user_id=$1 AND request_key=$2', [userId, `${kind}:${requestKey}`.slice(0, 100)]);
    return rows.length === 1;
  });
}

/** 服务出错（不是用户的问题）时退回额度。 */
export async function refundQuota(db: Database, userId: string, kind: QuotaKind, day: string): Promise<void> {
  await asUser(db, userId, (tx) => tx.query(`UPDATE daily_quota_usage SET used=GREATEST(used-1,0)
    WHERE user_id=$1 AND usage_day=$2 AND kind=$3`, [userId, day, kind]));
}
