-- 数据库授权（由 npm run db:setup 自动执行，也可在 Neon SQL Editor 里手动执行）。
-- 必须以数据库拥有者（例如 neondb_owner）身份、在迁移之后运行。
-- 三个应用角色各自只拿到需要的最小权限；它们不拥有任何表，也不能绕过行级安全（RLS）。
--   news_runtime   网页 API：读写用户自己的数据
--   news_collector 抓新闻：写入公共文章与检索记录
--   news_quality   去重与归类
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
GRANT INSERT (id) ON users TO news_runtime;
GRANT SELECT, INSERT, UPDATE ON feed_cards TO news_collector;
GRANT SELECT ON feed_cards TO news_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON feed_views, daily_quota_usage, quota_requests TO news_runtime;
GRANT SELECT ON user_entitlements TO news_runtime;
GRANT SELECT ON articles, sources, article_retrievals, retrieval_runs TO news_collector;
GRANT SELECT, INSERT ON feed_card_answers TO news_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON search_cache TO news_runtime;
