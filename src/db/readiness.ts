import type { Database } from './database.js';
import type { DatabaseRole } from './neon.js';

// Read-only schema/grant probes. A healthy socket alone does not establish that
// the application version can use the reliability and publication migrations.
const probes:Record<DatabaseRole,string[]>={
  news_runtime:[
    'SELECT quality_run_id,lease_expires_at FROM public.job_runs LIMIT 0',
    'SELECT request_deadline_at,attempt_finished_at,accounted_at FROM public.ai_usage LIMIT 0',
    'SELECT quality_run_id,cluster_id,document,candidate FROM public.quality_snapshot_clusters LIMIT 0',
  ],
  news_collector:[
    'SELECT deadline_at FROM public.retrieval_runs LIMIT 0',
    'SELECT lease_token,lease_expires_at FROM public.scheduled_collection_batches LIMIT 0',
    'SELECT publication_provenance FROM public.articles LIMIT 0',
    'SELECT policy_key,claim_token,evidence,expires_at FROM public.publication_date_cache LIMIT 0',
    'SELECT origin,started_at,expires_at,finished FROM public.publisher_metadata_requests LIMIT 0',
  ],
  news_quality:[
    'SELECT input_key FROM public.quality_runs LIMIT 0',
    'SELECT quality_run_id,cluster_id,document,candidate FROM public.quality_snapshot_clusters LIMIT 0',
  ],
};
// 旧版 Telegram/定时任务的表仍在数据库里（迁移不可修改），一样要求开启强制 RLS。
const privateTables=['users','user_preferences','pending_preference_changes','conversations','messages',
  'ai_usage','job_runs','digests','digest_items','retrieval_runs','article_retrievals',
  'scheduled_pipeline_runs','news_now_runs','telegram_sessions','telegram_updates',
  'telegram_deliveries','user_feedback','telegram_webhook_inbox'];
const requiredGrants:Record<DatabaseRole,Record<string,string>>={
  news_runtime:{job_runs:'SELECT INSERT UPDATE',ai_usage:'SELECT INSERT UPDATE',quality_snapshot_clusters:'SELECT',digests:'SELECT INSERT UPDATE',digest_items:'SELECT INSERT UPDATE'},
  news_collector:{articles:'SELECT INSERT UPDATE',article_urls:'SELECT INSERT UPDATE',retrieval_runs:'SELECT INSERT UPDATE',
    article_retrievals:'SELECT INSERT UPDATE',ai_usage:'SELECT INSERT UPDATE',scheduled_collection_batches:'SELECT INSERT UPDATE',
    publication_date_cache:'SELECT INSERT UPDATE',publisher_metadata_requests:'SELECT INSERT UPDATE'},
  news_quality:{articles:'SELECT',article_urls:'SELECT',quality_runs:'SELECT INSERT',quality_snapshot_clusters:'SELECT INSERT',
    story_clusters:'SELECT INSERT UPDATE DELETE',article_cluster_members:'SELECT INSERT UPDATE DELETE'},
};

export async function databaseReadiness(db:Database,role:DatabaseRole):Promise<void> {
  await db.transaction(async tx=>{
    for(const sql of probes[role])await tx.query(sql);
    const security=await tx.query<{ready:boolean}>(`SELECT
      (SELECT count(*)=$2 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND c.relrowsecurity AND c.relforcerowsecurity)
      AND NOT has_schema_privilege(current_user,'public','CREATE')
      AND NOT has_table_privilege(current_user,'public.provider_resource_policies','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      AND EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='public.ai_usage'::regclass
        AND tgname='provider_resources' AND tgenabled='O' AND NOT tgisinternal)
      AND EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='public.ai_usage'::regclass
        AND tgname='usage_accounting_time' AND tgenabled='O' AND NOT tgisinternal)
      AND EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid='public.enforce_provider_resources()'::regprocedure
        AND prosecdef AND proconfig @> ARRAY['search_path=pg_catalog, public']) AS ready`,[privateTables,privateTables.length]);
    if(!security.rows[0]?.ready)throw Error('DATABASE_SECURITY_NOT_READY');
    const grants=Object.entries(requiredGrants[role]).flatMap(([table,privileges])=>privileges.split(' ').map(privilege=>({table:'public.'+table,privilege})));
    const granted=await tx.query<{ready:boolean}>(`SELECT bool_and(has_table_privilege(current_user,g.relation,g.privilege)) AS ready
      FROM unnest($1::text[],$2::text[]) AS g(relation,privilege)`,[grants.map(g=>g.table),grants.map(g=>g.privilege)]);
    if(!granted.rows[0]?.ready)throw Error('DATABASE_GRANTS_NOT_READY');
    if(role!=='news_quality') {
      // Permission only: readiness must never reserve money or mutate policy.
      const permission=await tx.query<{ready:boolean}>("SELECT has_function_privilege(current_user,'public.provider_policy_enabled(text)','EXECUTE') AS ready");
      if(!permission.rows[0]?.ready)throw Error('DATABASE_GRANTS_NOT_READY');
    }
  });
}
