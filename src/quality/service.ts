import type { Database, Queryable } from '../db/database.js';
import { QUALITY_VERSION, qualityConfigSchema, type QualityOptions } from './config.js';
import { prepareStories } from './pipeline.js';
import type { QualityArticle, StoryCluster, StoryCandidate, QualityStatistics } from './types.js';
import { requestHash } from '../domain/hash.js';

type ArticleRow = {
  id: string; canonical_url: string; title: string; source_name: string; source_domain: string; description: string;
  published_at: Date | null; fetched_at: Date; last_seen_at: Date;
  date_kind: QualityArticle['dateKind']; content_kind: QualityArticle['contentKind']; aliases: string[];
};

async function workingSet(db: Queryable, now: Date, options: QualityOptions) {
  const config = qualityConfigSchema.parse(options);
  if (!Number.isFinite(+now)) throw new Error('Invalid evaluation time');
  // Fresh coverage first, then bounded recent historical context for matching.
  // An archive of old/undated articles must never crowd out eligible news.
  const since = new Date(+now - (config.windowHours + config.maxStorySpanHours) * 3600000);
    const result = await db.query<ArticleRow>(`SELECT a.*,
      COALESCE((SELECT jsonb_agg(u.canonical_url ORDER BY u.canonical_url) FROM article_urls u WHERE u.article_id=a.id),'[]'::jsonb) AS aliases
      FROM articles a WHERE a.published_at >= $1 AND a.published_at <= $2
      AND a.date_kind='published'
      ORDER BY a.published_at DESC,a.id LIMIT $3`, [since.toISOString(),now.toISOString(),config.maxArticles]);
    const pool: QualityArticle[] = result.rows.map((row) => ({
      id: row.id, canonicalUrl: row.canonical_url, title: row.title, sourceName: row.source_name,
      sourceDomain: row.source_domain, description: row.description, publishedAt: row.published_at?.toISOString() ?? null,
      fetchedAt: row.fetched_at.toISOString(), lastSeenAt: row.last_seen_at.toISOString(),
      dateKind: row.date_kind, contentKind: row.content_kind, aliases: row.aliases,
    }));
    return pool;
}

export async function inspectQuality(db: Queryable, now: Date, options: QualityOptions = {}) {
  return prepareStories(await workingSet(db,now,options), now, options);
}

export async function refreshQuality(db: Database, now: Date, options: QualityOptions = {}) {
  const config = qualityConfigSchema.parse(options);
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(74102921)');
    // Same article-write lock as collection: evaluate a stable local pool.
    await tx.query('SELECT pg_advisory_xact_lock(74102919)');
    const pool = await workingSet(tx,now,config);
    const inputKey = await requestHash({now:now.toISOString(),config,version:QUALITY_VERSION,pool});
    const cached = await tx.query<{id:string;statistics:QualityStatistics}>(
      'SELECT id,statistics FROM quality_runs WHERE input_key=$1',[inputKey]);
    if(cached.rows[0]) {
      const snapshots=await tx.query<{document:StoryCluster;candidate:StoryCandidate|null}>(
        'SELECT document,candidate FROM quality_snapshot_clusters WHERE quality_run_id=$1 ORDER BY cluster_id',[cached.rows[0].id]);
      const candidates=snapshots.rows.flatMap(s=>s.candidate?[s.candidate]:[])
        .sort((a,b)=>Date.parse(b.representative.publishedAt!)-Date.parse(a.representative.publishedAt!)||a.clusterId.localeCompare(b.clusterId));
      return {runId:cached.rows[0].id,evaluatedAt:now.toISOString(),algorithmVersion:QUALITY_VERSION,
        config,statistics:cached.rows[0].statistics,clusters:snapshots.rows.map(s=>s.document)
          .sort((a,b)=>Date.parse(a.firstSeenAt)-Date.parse(b.firstSeenAt)||a.id.localeCompare(b.id)),candidates};
    }
    const quality = prepareStories(pool,now,config);
    const run = await tx.query<{ id: string }>(`INSERT INTO quality_runs(evaluated_at,algorithm_version,config,statistics,input_key)
      VALUES ($1,$2,$3::jsonb,$4::jsonb,$5) RETURNING id`, [now.toISOString(),QUALITY_VERSION,JSON.stringify(config),JSON.stringify(quality.statistics),inputKey]);
    const runId = run.rows[0]!.id;
    // Derived snapshot is replaced atomically. Retire old cluster IDs rather than
    // deleting historical cluster rows; original articles/provenance are untouched.
    await tx.query('DELETE FROM article_cluster_members');
    await tx.query('UPDATE story_clusters SET active=false WHERE active=true');
    for (const cluster of quality.clusters) {
      await tx.query(`INSERT INTO story_clusters(id,representative_article_id,cluster_title,normalized_topic_label,
        first_seen_at,latest_seen_at,source_count,article_count,quality_run_id,active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
        ON CONFLICT(id) DO UPDATE SET representative_article_id=EXCLUDED.representative_article_id,
        cluster_title=EXCLUDED.cluster_title,normalized_topic_label=EXCLUDED.normalized_topic_label,
        first_seen_at=EXCLUDED.first_seen_at,latest_seen_at=EXCLUDED.latest_seen_at,
        source_count=EXCLUDED.source_count,article_count=EXCLUDED.article_count,quality_run_id=EXCLUDED.quality_run_id,active=true`,
      [cluster.id,cluster.representative.id,cluster.title,cluster.topicLabel,cluster.firstSeenAt,cluster.latestSeenAt,cluster.sourceCount,cluster.articleCount,runId]);
      for (const member of cluster.members) {
        await tx.query(`INSERT INTO article_cluster_members(cluster_id,article_id,match_kind,similarity) VALUES ($1,$2,$3,$4)`,
          [cluster.id,member.article.id,member.matchKind,member.similarity]);
      }
      const candidate = quality.candidates.find(c=>c.clusterId===cluster.id);
      await tx.query(`INSERT INTO quality_snapshot_clusters(quality_run_id,cluster_id,document,candidate)
        VALUES($1,$2,$3::jsonb,$4::jsonb)`,[runId,cluster.id,JSON.stringify(cluster),
        candidate ? JSON.stringify(candidate) : null]);
    }
    return { runId, evaluatedAt: now.toISOString(), algorithmVersion: QUALITY_VERSION, ...quality };
  });
}
