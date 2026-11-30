import { asUser, type Database } from '../db/database.js';

export type ArticleLink = {title:string;url:string;source:string;published_at:Date|null;image_url:string|null};
export type SearchArticle = ArticleLink & {id:string;snippet:string;content_kind:string;score:number};

const commonTitleWords = new Set('a an and are as at be by for from in is it of on or that the to was with'.split(' '));

export function searchText(query:string) {
  const phrase = query.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
  const tokens = [...new Set(phrase.split(' ').filter(word=>word.length>1))];
  const keywords = tokens.filter(word=>!commonTitleWords.has(word));
  const words = (keywords.length ? keywords : tokens).slice(0,20);
  const unsegmented = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(phrase);
  return [phrase,words,unsegmented] as const;
}

// Callers supply fixed SQL expressions. All query text stays in bind parameters.
export const searchScore = (column:string) => `CASE
  WHEN ${column}=$2 THEN 1000
  WHEN strpos(' ' || ${column} || ' ',' ' || $2 || ' ')>0 OR ($4::bool AND strpos(${column},$2)>0) THEN 500
  ELSE (SELECT count(*) FROM unnest($3::text[]) AS word
    WHERE strpos(' ' || ${column} || ' ',' ' || word || ' ')>0)::integer
END`;
export const searchable = (column:string) => `trim(regexp_replace(lower(normalize(${column}, NFKC)),'[^[:alnum:]]+',' ','g'))`;
export const minimumScore = 'GREATEST(1, (cardinality($3::text[])*2+2)/3)';

export async function searchArticles(db:Database,userId:string,query:string):Promise<SearchArticle[]> {
  const params = searchText(query);
  if (!params[0]) return [];
  return (await asUser(db,userId,tx=>tx.query<SearchArticle>(`
    WITH matches AS (
      SELECT a.id,a.title,a.canonical_url AS url,a.source_name AS source,a.image_url,
        left(a.description,750) AS snippet,a.content_kind,
        CASE WHEN a.date_kind='published' AND a.publication_provenance IS NOT NULL THEN a.published_at END AS published_at,
        GREATEST(${searchScore('a.normalized_title')},
          LEAST(75,${searchScore(searchable("left(a.description,1800) || CASE WHEN s.category='malaysia' AND s.enabled THEN ' malaysia' ELSE '' END"))}),
          CASE WHEN s.category='malaysia' AND s.enabled AND $2 IN ('malaysia','malaysian','马来西亚','馬來西亞') THEN 80 ELSE 0 END) AS score
      FROM articles a
      LEFT JOIN sources s ON s.id=a.publication_provenance->>'sourceId'
      WHERE (a.publication_provenance->>'method'='rss' OR EXISTS (
        SELECT 1 FROM article_retrievals ar JOIN retrieval_runs r ON r.id=ar.run_id
        WHERE ar.article_id=a.id AND r.user_id=$1
      ))
    )
    SELECT * FROM matches WHERE score >= ${minimumScore}
    ORDER BY score DESC,published_at DESC NULLS LAST,url LIMIT 8`,[userId,...params]))).rows;
}

export async function relatedNews(db:Database,userId:string,keyword:string):Promise<ArticleLink[]> {
  return (await searchArticles(db,userId,keyword)).map(({title,url,source,published_at,image_url})=>({title,url,source,published_at,image_url}));
}
