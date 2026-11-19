import type { Queryable, Database } from '../db/database.js';
import { asUser } from '../db/database.js';

// Terminalize abandoned generation, never repeat it. Unknown ledger entries and
// reservations remain intact; only an explicit reconciled/operator action can
// release uncertain spend. Delivery and Telegram jobs are deliberately excluded.
export async function recoverGenerationInTransaction(tx:Queryable,userId:string,now:Date) {
  const expired=await tx.query<{id:string}>(`UPDATE job_runs SET status='uncertain',error_code='JOB_LEASE_EXPIRED',updated_at=$2
    WHERE user_id=$1 AND job_type IN ('news_ranking','news_digest') AND status IN ('running','pending')
    AND COALESCE(lease_expires_at,updated_at+interval '15 minutes') <= $2 RETURNING id`,[userId,now.toISOString()]);
  if(expired.rows.length)await tx.query(`UPDATE digests SET status='failed',error_code='JOB_LEASE_EXPIRED'
    WHERE user_id=$1 AND id=ANY($2::uuid[]) AND status='running'`,[userId,expired.rows.map(r=>r.id)]);
  return expired.rows.length;
}

export function recoverGeneration(db:Database,userId:string,now:Date) {
  return asUser(db,userId,tx=>recoverGenerationInTransaction(tx,userId,now));
}
