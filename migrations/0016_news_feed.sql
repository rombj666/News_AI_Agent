-- 推荐流：按国家共享的新闻卡片池、个人观看记录、每日额度与会员方案。
-- 卡片是公共内容（与 articles 一样不含私人数据），每条新闻只生成一次，所有用户共用。

CREATE TABLE feed_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 新闻群的代表文章；同一条新闻在同一国家只有一张卡片。
  representative_article_id uuid NOT NULL REFERENCES articles(id),
  country text NOT NULL CHECK (country IN ('MY','WORLD')),
  article_ids uuid[] NOT NULL CHECK (cardinality(article_ids) BETWEEN 1 AND 10),
  original_title text NOT NULL CHECK (length(original_title) BETWEEN 1 AND 1000),
  published_at timestamptz NOT NULL,
  source_count integer NOT NULL CHECK (source_count >= 1),
  hot_score integer NOT NULL DEFAULT 0,
  topics text[] NOT NULL DEFAULT '{}',
  -- 普通卡片用的标题翻译 {"zh":..,"en":..,"ms":..}
  title_translations jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(title_translations)='object'),
  -- AI 卡片：pending → generating → ready | failed
  ai_status text NOT NULL DEFAULT 'pending' CHECK (ai_status IN ('pending','generating','ready','failed')),
  ai_document jsonb CHECK (ai_document IS NULL OR jsonb_typeof(ai_document)='object'),
  ai_attempts integer NOT NULL DEFAULT 0 CHECK (ai_attempts BETWEEN 0 AND 3),
  ai_lease_expires_at timestamptz,
  ai_generated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (country, representative_article_id),
  CHECK ((ai_status='ready') = (ai_document IS NOT NULL))
);
CREATE INDEX feed_cards_rank ON feed_cards(country, published_at DESC);
CREATE INDEX feed_cards_pending ON feed_cards(country, ai_status, hot_score DESC);

-- 个人：已推送过的卡片（避免重复）与当天看过的 AI 卡片数。
CREATE TABLE feed_views (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id uuid NOT NULL REFERENCES feed_cards(id) ON DELETE CASCADE,
  served_at timestamptz NOT NULL DEFAULT now(),
  ai_served boolean NOT NULL DEFAULT false,
  saved_at timestamptz,
  -- 用户对这张卡片的反馈：多推荐 / 少推荐这类新闻，用来调整之后的排序。
  feedback text CHECK (feedback IN ('more','less')),
  PRIMARY KEY (user_id, card_id)
);
CREATE INDEX feed_views_recent ON feed_views(user_id, served_at DESC);

-- 每日额度：search / ask / ai_card，按用户时区的日期计算。
CREATE TABLE daily_quota_usage (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_day date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('search','ask','ai_card')),
  used integer NOT NULL CHECK (used >= 0),
  PRIMARY KEY (user_id, usage_day, kind)
);

-- 已扣过额度的请求（同一 requestId 重发时不重复扣）。
CREATE TABLE quota_requests (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_key)
);

-- 会员方案。只由付款回调（服务端、拥有者角色）写入；应用请求只能读取自己的。
CREATE TABLE user_entitlements (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan text NOT NULL CHECK (plan IN ('free','pro')),
  expires_at timestamptz,
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 40),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['feed_views','daily_quota_usage','quota_requests','user_entitlements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY own_rows ON %I USING (user_id = request_user_id()) WITH CHECK (user_id = request_user_id())', t);
  END LOOP;
END $$;

-- 卡片上「推荐问题」的 AI 回答：只根据公开报道生成，按语言缓存，所有用户共用。
-- 用户自己输入的问题不会存在这里。
CREATE TABLE feed_card_answers (
  card_id uuid NOT NULL REFERENCES feed_cards(id) ON DELETE CASCADE,
  lang text NOT NULL CHECK (lang IN ('zh','en','ms')),
  preset text NOT NULL CHECK (preset IN ('simple','impact','coverage')),
  answer jsonb NOT NULL CHECK (jsonb_typeof(answer)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, lang, preset)
);

-- 跨用户共享的搜索结果：键是「关键词 + 语言 + 国家」的哈希，不保存原始搜索词或用户。
CREATE TABLE search_cache (
  cache_key text PRIMARY KEY CHECK (cache_key ~ '^[0-9a-f]{64}$'),
  lang text NOT NULL CHECK (lang IN ('zh','en','ms')),
  country text NOT NULL CHECK (country IN ('MY','WORLD')),
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX search_cache_expiry ON search_cache(expires_at);

-- 收集角色可以记录「共享」的 OpenAI 用量（生成卡片与翻译标题），仍受全站上限触发器限制。
CREATE POLICY collect_feed_usage ON ai_usage TO PUBLIC
  USING (current_user = 'news_collector' AND scope = 'shared' AND provider = 'openai' AND job_type IN ('feed_card','feed_translation'))
  WITH CHECK (current_user = 'news_collector' AND scope = 'shared' AND provider = 'openai' AND job_type IN ('feed_card','feed_translation'));
