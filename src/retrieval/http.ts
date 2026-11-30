export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export class RetrievalError extends Error {
  constructor(public readonly code: string) { super(code); this.name = 'RetrievalError'; }
}

export type HttpDiagnostic = {
  stage:'fetch'|'response'|'read'|'decode'|'json';
  status:number; content_type:'none'|'json'|'html'|'other'; bytes:number;
  category:'FETCH_FAILED'|'RESPONSE_BODY_MISSING'|'RESPONSE_BODY_READ_FAILED'|'UTF8_DECODE_FAILED'
    |'REDIRECT_FAILED'|'TIMEOUT'|'HTTP_STATUS'|'RESPONSE_TOO_LARGE'|'SUCCESS'|'JSON_INVALID';
};
export type HttpDiagnosticSink=(event:HttpDiagnostic)=>void;
export function normalizedContentType(value:string|null):HttpDiagnostic['content_type'] {
  const type=(value??'').split(';')[0]!.trim().toLowerCase();
  return !type?'none':/^application\/(?:[a-z0-9.+-]*\+)?json$/.test(type)?'json':type==='text/html'?'html':'other';
}
// Only fixed categories, normalized media types and counts cross this boundary.
export function reportHttpDiagnostic(sink:HttpDiagnosticSink,event:HttpDiagnostic) {
  try{sink(event);}catch{/* Diagnostics must never mask a provider result. */}
}
export function logBraveHttpDiagnostic(event:HttpDiagnostic) {
  console.log(`BRAVE_HTTP_DIAGNOSTIC: stage=${event.stage} status=${event.status} content_type=${event.content_type} bytes=${event.bytes} category=${event.category}`);
}

// Feed URLs are operator-controlled configuration, never arbitrary chat input.
// DNS/network egress restrictions are additionally required before public URL submission.
export function publicHttpsUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
    || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || !host.includes('.') || host.includes(':')
    || /^\d+\.\d+\.\d+\.\d+$/.test(host)) throw new RetrievalError('UNSAFE_URL');
  return url;
}

export async function fetchText(
  fetcher: Fetcher, url: string, init: RequestInit, signal: AbortSignal, maxBytes = 2_000_000,
  diagnostic:HttpDiagnosticSink=()=>{},
): Promise<{ response: Response; text: string }> {
  let stage:HttpDiagnostic['stage']='fetch',status=0,content_type:HttpDiagnostic['content_type']='none',bytes=0;
  let category:HttpDiagnostic['category']='FETCH_FAILED';
  const report=(result:HttpDiagnostic['category'])=>reportHttpDiagnostic(diagnostic,{stage,status,content_type,bytes,category:result});
  try {
    signal.throwIfAborted();
    const response = await fetcher(url, { ...init, redirect: 'error', signal });
    stage='response';status=response.status;content_type=normalizedContentType(response.headers.get('content-type'));
    if (response.status === 304) {report('SUCCESS');return { response, text: '' };}
    if (!response.ok) {
      category=status>=300&&status<400?'REDIRECT_FAILED':'HTTP_STATUS';
      // Cleanup failures must not hide an observed HTTP status.
      await response.body?.cancel().catch(()=>undefined);
      throw new RetrievalError(`HTTP_${response.status}`);
    }
    if (Number(response.headers.get('content-length')) > maxBytes) {
      category='RESPONSE_TOO_LARGE';
      await response.body?.cancel().catch(()=>undefined);
      throw new RetrievalError('RESPONSE_TOO_LARGE');
    }
    stage='read';category='RESPONSE_BODY_READ_FAILED';
    const reader = response.body?.getReader();
    if (!reader) {category='RESPONSE_BODY_MISSING';throw new RetrievalError('EMPTY_RESPONSE');}
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maxBytes) {category='RESPONSE_TOO_LARGE';throw new RetrievalError('RESPONSE_TOO_LARGE');}
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      try{reader.releaseLock();}catch{/* Preserve the original read result. */}
    }
    const merged = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    stage='decode';category='UTF8_DECODE_FAILED';
    const text=new TextDecoder('utf-8', { fatal: true }).decode(merged);
    stage='response';report('SUCCESS');
    return { response, text };
  } catch (error) {
    report(signal.aborted?'TIMEOUT':category);
    if (error instanceof RetrievalError) throw error;
    // Never persist exceptions containing credential headers, query URLs, or response bodies.
    throw new RetrievalError(signal.aborted ? 'ABORTED_OR_TIMEOUT' : category);
  }
}
