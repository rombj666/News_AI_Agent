-- 「送到手机」和「真的看到」分开记录：只有真的看到的卡片才不再推荐。
-- 之前的记录无法分辨有没有看到，所以全部当作还没看，用户的推荐流会重新有内容。
ALTER TABLE feed_views ADD COLUMN IF NOT EXISTS seen_at timestamptz;
