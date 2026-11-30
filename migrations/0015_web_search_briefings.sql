ALTER TABLE digests DROP CONSTRAINT digests_purpose_check;
ALTER TABLE digests ADD CONSTRAINT digests_purpose_check
  CHECK (purpose IN ('scheduled','news_now','current_question','web_search'));

ALTER TABLE digest_items ALTER COLUMN story_cluster_id DROP NOT NULL;
ALTER TABLE digest_items ADD COLUMN search_article_id uuid REFERENCES articles(id);
ALTER TABLE digest_items ADD CONSTRAINT digest_items_one_news_reference
  CHECK (num_nonnulls(story_cluster_id,search_article_id)=1);
ALTER TABLE digest_items ADD CONSTRAINT digest_items_unique_search_article
  UNIQUE (user_id,digest_id,search_article_id);
