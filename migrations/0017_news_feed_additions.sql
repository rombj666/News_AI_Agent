-- 0016 在部分数据库里执行的是较早的版本，少了反馈栏位、问答缓存和共享搜索缓存。
-- 这里全部写成「没有才加」，所以新旧数据库执行后结构都一样，不会改动已有数据。
ALTER TABLE feed_views ADD COLUMN IF NOT EXISTS ai_served boolean NOT NULL DEFAULT false;
ALTER TABLE feed_views ADD COLUMN IF NOT EXISTS saved_at timestamptz;
ALTER TABLE feed_views ADD COLUMN IF NOT EXISTS feedback text;
ALTER TABLE feed_views DROP CONSTRAINT IF EXISTS feed_views_feedback_check;
ALTER TABLE feed_views ADD CONSTRAINT feed_views_feedback_check CHECK (feedback IN ('more','less'));

CREATE TABLE IF NOT EXISTS quota_requests (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_key)
);
ALTER TABLE quota_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE quota_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_rows ON quota_requests;
CREATE POLICY own_rows ON quota_requests USING (user_id = request_user_id()) WITH CHECK (user_id = request_user_id());

CREATE TABLE IF NOT EXISTS feed_card_answers (
  card_id uuid NOT NULL REFERENCES feed_cards(id) ON DELETE CASCADE,
  lang text NOT NULL CHECK (lang IN ('zh','en','ms')),
  preset text NOT NULL CHECK (preset IN ('simple','impact','coverage')),
  answer jsonb NOT NULL CHECK (jsonb_typeof(answer)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, lang, preset)
);

CREATE TABLE IF NOT EXISTS search_cache (
  cache_key text PRIMARY KEY CHECK (cache_key ~ '^[0-9a-f]{64}$'),
  lang text NOT NULL CHECK (lang IN ('zh','en','ms')),
  country text NOT NULL CHECK (country IN ('MY','WORLD')),
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS search_cache_expiry ON search_cache(expires_at);
