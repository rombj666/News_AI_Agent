import { rankingOutputSchema } from '../ai/ranking-schema.js';
import { ModelError } from '../ai/openai.js';
import { asUser, type Database } from '../db/database.js';
import { uuidSchema } from '../domain/preferences.js';
import { freshness } from '../quality/freshness.js';
import { qualityConfigSchema,type QualityOptions } from '../quality/config.js';
import { canonicalUrl } from '../retrieval/normalize.js';
import type { DigestSource, RankedStory } from './types.js';
import type { StoryCluster } from '../quality/types.js';

type SourceRow={id:string;title:string;canonical_url:string;source_name:string;description:string;
  published_at:Date|null;date_kind:'published'|'page_age'|'unknown';content_kind:string;representative:boolean;image_url:string|null};

// Read only: no quality refresh, retrieval, or ranking call. Trust DB attribution,
// never caller-supplied candidates or model-produced links.
export async function loadRankedStories(db: Database, userId: string, operationIds: string[], now: Date,
  periodStart: Date, periodEnd: Date,qualityOptions:QualityOptions={}): Promise<RankedStory[]> {
  if (operationIds.length > 10 || new Set(operationIds).size !== operationIds.length) throw new ModelError('DIGEST_RANKING_LIMIT');
  operationIds.forEach(id => uuidSchema.parse(id));
  return asUser(db,userId,async tx => {
    const jobs = await tx.query<{ id: string; result: unknown;quality_run_id:string|null }>(`SELECT id,result,quality_run_id FROM job_runs WHERE user_id=$1
      AND id=ANY($2::uuid[]) AND job_type='news_ranking' AND status='succeeded' ORDER BY updated_at DESC,id`,[userId,operationIds]);
    if (jobs.rows.length !== operationIds.length) throw new ModelError('DIGEST_RANKING_NOT_OWNED_OR_READY');
    const stories: RankedStory[] = [];
    const seen = new Set<string>();
    for (const job of jobs.rows) {
      for (const classification of rankingOutputSchema.parse(job.result).stories) {
        if (seen.has(classification.clusterId)) continue;
        seen.add(classification.clusterId);
        let members:SourceRow[];
        if(job.quality_run_id) {
          const snapshot=await tx.query<{document:StoryCluster}>(`SELECT document FROM quality_snapshot_clusters
            WHERE quality_run_id=$1 AND cluster_id=$2`,[job.quality_run_id,classification.clusterId]);
          const cluster=snapshot.rows[0]?.document;
          if(!cluster)throw new ModelError('DIGEST_EVIDENCE_SNAPSHOT_MISSING');
          members=cluster.members.map(({article:a})=>({id:a.id,title:a.title,canonical_url:a.canonicalUrl,
            source_name:a.sourceName,description:a.description,published_at:a.publishedAt?new Date(a.publishedAt):null,
            date_kind:a.dateKind,content_kind:a.contentKind,representative:a.id===cluster.representative.id,image_url:null}))
            .sort((a,b)=>Number(b.representative)-Number(a.representative)||+(b.published_at??0)-+(a.published_at??0)||a.id.localeCompare(b.id)).slice(0,20);
          // Presentation images are not factual model evidence. Preserve the
          // existing enrichment/removal behavior without changing pinned text.
          const images=await tx.query<{id:string;image_url:string|null}>('SELECT id,image_url FROM articles WHERE id=ANY($1::uuid[])',[members.map(m=>m.id)]);
          for(const member of members)member.image_url=images.rows.find(a=>a.id===member.id)?.image_url??null;
        } else {
          // Compatibility for pre-migration rankings. Hold the refresh lock
          // while reading their legacy evidence; never mix refresh generations.
          await tx.query('SELECT pg_advisory_xact_lock(74102921)');
          members=(await tx.query<SourceRow>(
          `SELECT a.id,a.title,a.canonical_url,a.source_name,a.description,a.published_at,a.date_kind,a.content_kind,a.image_url,
            a.id=c.representative_article_id AS representative FROM story_clusters c
            JOIN article_cluster_members m ON m.cluster_id=c.id JOIN articles a ON a.id=m.article_id
            WHERE c.id=$1 AND c.active=true ORDER BY representative DESC,a.published_at DESC,a.id LIMIT 20`,[classification.clusterId])).rows;
        }
        const sources: DigestSource[] = [];
        let headline: string | null = null;
        for (const row of members) {
          const publishedAt = row.published_at?.toISOString() ?? null;
          if (freshness({publishedAt,dateKind:row.date_kind},now,qualityConfigSchema.parse(qualityOptions)) !== 'fresh') continue;
          if (!row.published_at || row.published_at < periodStart || row.published_at >= periodEnd) continue;
          canonicalUrl(row.canonical_url); // Validate stored links; preserve the exact stored value.
          headline ??= row.title;
          sources.push({articleId:row.id,name:row.source_name,url:row.canonical_url,publishedAt:publishedAt!,
            snippet:row.description,contentKind:row.content_kind,...(row.image_url?{imageUrl:row.image_url}:{})});
        }
        if (headline && sources.length) stories.push({rankingOperationId:job.id,classification,headline,sources});
      }
    }
    return stories;
  });
}
