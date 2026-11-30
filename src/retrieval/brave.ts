import { z } from 'zod';
import type { Clock, NewsRetriever, RetrievalRequest, RetrievalBatch } from '../domain/ports.js';
import { systemClock } from '../domain/ports.js';
import { fetchText, RetrievalError, reportHttpDiagnostic, type Fetcher, type HttpDiagnosticSink, type HttpDiagnostic } from './http.js';
import { parseDate } from './normalize.js';

const resultSchema = z.object({
  title: z.string().min(1), url: z.string().min(1), description: z.string().nullable().optional(),
  age: z.string().nullable().optional(), page_age: z.string().nullable().optional(),
  page_fetched: z.string().nullable().optional(), fetched_content_timestamp: z.number().int().nonnegative().nullable().optional(),
  profile: z.object({ name: z.string().optional(), long_name: z.string().nullable().optional() }).nullable().optional(),
  extra_snippets: z.array(z.string()).nullable().optional(),
});
const resultsSchema = z.object({results:z.array(z.unknown())});
const headlineResultsSchema = z.object({
  type:z.literal('search'),web:resultsSchema.nullish(),news:resultsSchema.nullish(),
});

export class BraveRetriever implements NewsRetriever {
  readonly provider = 'brave' as const;
  constructor(private apiKey: string, private fetcher: Fetcher = (url,init)=>globalThis.fetch(url,init), private clock: Clock = systemClock,
    private diagnostic:HttpDiagnosticSink=()=>{}) {
    if (!apiKey.trim()) throw new Error('BRAVE_API_KEY required');
  }
  async collect(request: RetrievalRequest): Promise<RetrievalBatch> {
    const headline = request.searchIndex==='headline';
    if (!request.query.trim() || request.query.length > 400 || request.query.trim().split(/\s+/).length > 50
      || !Number.isInteger(request.limit) || request.limit < 1 || request.limit > (headline?20:50)) throw new RetrievalError('INVALID_SEARCH_REQUEST');
    const url = new URL(headline ? 'https://api.search.brave.com/res/v1/web/search' : 'https://api.search.brave.com/res/v1/news/search');
    url.searchParams.set('q', request.query);
    url.searchParams.set('count', String(request.limit));
    if (!headline) url.searchParams.set('country', 'ALL');
    url.searchParams.set('search_lang', 'en');
    url.searchParams.set('spellcheck', 'false');
    if (headline) {
      url.searchParams.set('result_filter','web,news');
      url.searchParams.set('text_decorations','false');
    }
    if (!request.searchIndex) url.searchParams.set('freshness', `${request.since.toISOString().slice(0, 10)}to${this.clock.now().toISOString().slice(0, 10)}`);
    let detail:HttpDiagnostic|undefined;
    const report:HttpDiagnosticSink=event=>{detail=event;reportHttpDiagnostic(this.diagnostic,event);};
    const { response, text } = await fetchText(this.fetcher, url.href, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': this.apiKey },
    }, request.signal,2_000_000,report);
    if (response.status === 304) throw new RetrievalError('INVALID_BRAVE_RESPONSE');
    let results: unknown[];
    try {
      const data:unknown = JSON.parse(text);
      if (headline) {
        const {web,news} = headlineResultsSchema.parse(data);
        const seen = new Set<string>();
        results = [...(web?.results ?? []),...(news?.results ?? [])].filter(value=>{
          const url = resultSchema.safeParse(value).data?.url;
          if (!url || seen.has(url)) return false;
          seen.add(url);
          return true;
        }).slice(0,request.limit);
      } else results = resultsSchema.parse(data).results.slice(0,request.limit);
    }
    catch {
      if(detail)report({...detail,stage:'json',category:'JSON_INVALID'});
      throw new RetrievalError('INVALID_BRAVE_RESPONSE');
    }
    const batch: RetrievalBatch = { items: [], fetched: results.length, failures: [], notModified: false, etag: null, lastModified: null };
    const fetchedAt = this.clock.now().toISOString();
    results.forEach((raw, index) => {
      const parsed = resultSchema.safeParse(raw);
      if (!parsed.success) { batch.failures.push({ code: 'INVALID_BRAVE_ITEM', index }); return; }
      const item = parsed.data;
      const publishedAt = parseDate(item.page_age);
      let source: string;
      try { source = item.profile?.long_name ?? item.profile?.name ?? new URL(item.url).hostname; }
      catch { batch.failures.push({ code: 'INVALID_BRAVE_URL', index }); return; }
      batch.items.push({ url: item.url, title: item.title, source, publishedAt, fetchedAt,
        excerpt: item.description ?? '', contentKind: 'snippet', dateKind: publishedAt ? 'page_age' : 'unknown',
        // Preserve provider hints for later publisher-side verification. Neither
        // relative age nor crawl time is a substitute for publication time.
        rawMetadata: { page_age: item.page_age ?? null, age: item.age ?? null,
          page_fetched: item.page_fetched ?? null, fetched_content_timestamp: item.fetched_content_timestamp ?? null,
          date_status: publishedAt ? 'provider_page_age' : item.page_age ? 'unusable_page_age' : 'missing_page_age',
          extra_snippets: item.extra_snippets?.slice(0, 5) ?? [] },
      });
    });
    return batch;
  }
}
