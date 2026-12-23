import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { Database, Queryable } from './database.js';
import { loadMigrations, migrate } from './file-migrations.js';
import { createHash } from 'node:crypto';
import { open, realpath, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';

function queries(client: PGlite | Transaction): Queryable {
  return {
    query: <T>(sql: string, params?: unknown[]) => client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
  };
}

async function lockDataDirectory(dataDir: string) {
  // Windows releases the named pipe even if Node is terminated before closing PGlite.
  if (process.platform === 'win32') {
    const directory = resolve(dataDir);
    const canonical = await realpath(directory).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return join(await realpath(dirname(directory)), basename(directory));
    });
    const id = createHash('sha256').update(canonical.toLowerCase()).digest('hex');
    const pipe = createServer(socket => socket.destroy());
    await new Promise<void>((ready, reject) => {
      pipe.once('error', (error: NodeJS.ErrnoException) => {
        reject(error.code === 'EADDRINUSE' ? Error('EEXIST: local database is in use') : error);
      });
      pipe.listen(`\\\\.\\pipe\\news-ai-agent-${id}`, ready);
    });
    return () => new Promise<void>((done, reject) => pipe.close(error => error ? reject(error) : done()));
  }
  const lockPath = `${dataDir}.process-lock`;
  const lock = await open(lockPath,'wx');
  return async () => {
    await lock.close();
    await unlink(lockPath);
  };
}

export async function localDatabase(dataDir?: string) {
  // PGlite cannot safely share a data directory across Node processes.
  const release = dataDir ? await lockDataDirectory(dataDir) : async () => {};
  const engine = new PGlite(dataDir);
  try {await engine.waitReady;} catch(error) {await release();throw error;}
  const owner: Database = {
    ...queries(engine),
    transaction: (work) => engine.transaction((tx) => work(queries(tx))),
  };
  try {
    await migrate(owner, await loadMigrations());
    // Test-only role; production provisioning must use a separate login/credential.
    await owner.exec(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'news_runtime') THEN
          CREATE ROLE news_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'news_collector') THEN
          CREATE ROLE news_collector NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'news_quality') THEN
          CREATE ROLE news_quality NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public TO news_runtime;
      GRANT SELECT ON users TO news_runtime;
      GRANT INSERT (id) ON users TO news_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON user_preferences, pending_preference_changes,
        conversations, messages, ai_usage, job_runs TO news_runtime;
      GRANT SELECT ON articles, article_urls, sources, retrieval_runs, article_retrievals TO news_runtime;
      GRANT USAGE ON SCHEMA public TO news_collector;
      GRANT SELECT, INSERT, UPDATE ON sources, articles, article_urls, retrieval_runs, article_retrievals TO news_collector;
      GRANT SELECT, INSERT, UPDATE ON ai_usage TO news_collector;
      GRANT USAGE ON SCHEMA public TO news_quality;
      GRANT SELECT ON articles, article_urls TO news_quality;
      GRANT SELECT, INSERT ON quality_runs TO news_quality;
      GRANT SELECT, INSERT, UPDATE, DELETE ON story_clusters, article_cluster_members TO news_quality;
      GRANT SELECT ON story_clusters, article_cluster_members TO news_runtime;
      GRANT SELECT, INSERT ON quality_snapshot_clusters TO news_quality;
      GRANT SELECT ON quality_snapshot_clusters TO news_runtime;
      GRANT EXECUTE ON FUNCTION provider_policy_enabled(text) TO news_runtime,news_collector;
      GRANT SELECT,INSERT,UPDATE ON publication_date_cache,publisher_metadata_requests TO news_collector;
      GRANT SELECT, INSERT, UPDATE ON digests, digest_items TO news_runtime;
      GRANT SELECT, INSERT, UPDATE ON user_feedback TO news_runtime;
      GRANT SELECT, INSERT, UPDATE ON scheduled_collection_batches TO news_collector;
      GRANT SELECT, INSERT, UPDATE ON news_now_runs TO news_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON web_story_activity, web_push_devices, web_push_deliveries TO news_runtime;
      GRANT SELECT, INSERT, UPDATE ON feed_cards TO news_collector;
      GRANT SELECT ON feed_cards TO news_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON feed_views, daily_quota_usage, quota_requests TO news_runtime;
      GRANT SELECT ON user_entitlements TO news_runtime;
      GRANT SELECT ON articles, sources, article_retrievals, retrieval_runs TO news_collector;
      GRANT SELECT, INSERT ON feed_card_answers TO news_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON search_cache TO news_runtime;
    `);
    const runtime: Database = {
      query: <T>(sql: string, params?: unknown[]) => runtime.transaction((tx) => tx.query<T>(sql, params)),
      exec: (sql) => runtime.transaction((tx) => tx.exec(sql)),
      transaction: (work) => engine.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE news_runtime');
        return work(queries(tx));
      }),
    };
    const collector: Database = {
      query: <T>(sql: string, params?: unknown[]) => collector.transaction((tx) => tx.query<T>(sql, params)),
      exec: (sql) => collector.transaction((tx) => tx.exec(sql)),
      transaction: (work) => engine.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE news_collector');
        return work(queries(tx));
      }),
    };
    const quality: Database = {
      query: <T>(sql: string, params?: unknown[]) => quality.transaction((tx) => tx.query<T>(sql, params)),
      exec: (sql) => quality.transaction((tx) => tx.exec(sql)),
      transaction: (work) => engine.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE news_quality');
        return work(queries(tx));
      }),
    };
    return { owner, runtime, collector, quality, close: async () => {try{await engine.close();}finally{await release();}} };
  } catch (error) {
    try{await engine.close();}finally{await release();}
    throw error;
  }
}
