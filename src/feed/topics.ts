// 固定主题清单。设置页、AI 卡片标签和推荐排序都用这里的 id，
// 不再靠自由文字比对（之前中文「人工智能」对不上英文标签「AI」）。
export const TOPICS = [
  { id: 'ai', zh: '人工智能', en: 'AI', ms: 'AI', keywords: ['ai', 'artificial intelligence', 'openai', 'chatgpt', 'machine learning', 'chatbot'] },
  { id: 'technology', zh: '科技', en: 'Technology', ms: 'Teknologi', keywords: ['tech', 'technology', 'chip', 'semiconductor', 'smartphone', 'software', 'apple', 'google', 'microsoft'] },
  { id: 'business', zh: '商业', en: 'Business', ms: 'Perniagaan', keywords: ['business', 'company', 'market', 'shares', 'stock', 'deal', 'ceo'] },
  { id: 'economy', zh: '经济', en: 'Economy', ms: 'Ekonomi', keywords: ['economy', 'economic', 'inflation', 'interest rate', 'gdp', 'trade', 'ringgit', 'budget'] },
  { id: 'politics', zh: '政治', en: 'Politics', ms: 'Politik', keywords: ['politics', 'election', 'minister', 'government', 'parliament', 'policy'] },
  { id: 'world', zh: '国际', en: 'World', ms: 'Dunia', keywords: ['world', 'international', 'war', 'united nations', 'summit'] },
  { id: 'science', zh: '科学', en: 'Science', ms: 'Sains', keywords: ['science', 'research', 'space', 'nasa', 'scientists', 'study'] },
  { id: 'health', zh: '健康', en: 'Health', ms: 'Kesihatan', keywords: ['health', 'hospital', 'disease', 'medical', 'vaccine', 'covid'] },
  { id: 'sports', zh: '体育', en: 'Sports', ms: 'Sukan', keywords: ['sport', 'sports', 'football', 'badminton', 'olympic', 'match', 'league'] },
  { id: 'climate', zh: '气候环境', en: 'Climate', ms: 'Iklim', keywords: ['climate', 'environment', 'flood', 'weather', 'emissions', 'haze'] },
  { id: 'entertainment', zh: '娱乐', en: 'Entertainment', ms: 'Hiburan', keywords: ['film', 'music', 'celebrity', 'entertainment', 'movie', 'concert'] },
] as const;

export type TopicId = typeof TOPICS[number]['id'];
export const TOPIC_IDS = TOPICS.map((topic) => topic.id) as TopicId[];

export type FeedLanguage = 'zh' | 'en' | 'ms';
export const FEED_LANGUAGES: FeedLanguage[] = ['zh', 'en', 'ms'];

/** 偏好里的语言字段（历史上是自由文字）→ 三种界面语言之一。 */
export function feedLanguage(value: string): FeedLanguage {
  const v = value.trim().toLowerCase();
  if (/^zh|中文|华文|chinese/.test(v)) return 'zh';
  if (/^(ms|bm)\b|melayu|malay/.test(v)) return 'ms';
  return 'en';
}

/** 偏好里的主题键（可能是 id，也可能是旧的自由文字）→ 主题 id。 */
export function topicIdOf(key: string): TopicId | null {
  const k = key.trim().toLowerCase();
  const hit = TOPICS.find((t) => t.id === k || t.zh === key.trim() || t.en.toLowerCase() === k || t.ms.toLowerCase() === k
    || (t.keywords as readonly string[]).includes(k));
  return hit?.id ?? null;
}

/** 没有 AI 标签时，按标题和摘要的关键词粗略归类。 */
export function guessTopics(text: string): TopicId[] {
  const words = ` ${text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return TOPICS.filter((t) => t.keywords.some((kw) => words.includes(` ${kw} `))).map((t) => t.id).slice(0, 3);
}

export function topicName(id: string, lang: FeedLanguage): string {
  const t = TOPICS.find((topic) => topic.id === id);
  return t ? t[lang] : id;
}
