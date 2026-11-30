import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNewsNow,newsSearchPlan,NewsNowError } from '../src/services/news-now.js';
import { BraveRetriever } from '../src/retrieval/brave.js';
import { asUser } from '../src/db/database.js';
import { readPreferences } from '../src/services/preferences.js';
import { initialPreferences } from '../src/domain/preferences.js';
import { ModelError } from '../src/ai/openai.js';
import { createUser } from '../src/services/identity.js';
import { newsFixture,SCHEDULE_NOW as now } from './fixtures/news.js';

test('personalized plan uses priorities/regions; explicit scope overrides them without mutation',()=>{
  const p={...initialPreferences(),topics:{AI:5,football:0},regions:{Malaysia:4,USA:4},exclusions:['entertainment news']};
  const before=structuredClone(p),personal=newsSearchPlan('/news',p),explicit=newsSearchPlan('Latest NVIDIA news',p);
  assert.match(personal.query,/ai/);assert.match(personal.query,/malaysia/);assert.match(personal.query,/usa/);assert.doesNotMatch(personal.query,/football/);
  assert.equal(explicit.query,'nvidia');assert.equal(newsSearchPlan('What happened with OpenAI this week?',p).windowHours,168);
  assert.deepEqual(p,before);
});

async function fixture(mode:'success'|'empty'|'malformed'|'http'='success') {
  const f=await newsFixture();let searches=0;const queries:string[]=[];
  const brave=new BraveRetriever('fixture-key',async url=>{
    searches++;queries.push(new URL(url).searchParams.get('q')!);
    if(mode==='http')return new Response('private provider response',{status:401});
    if(mode==='malformed')return new Response('not json private');
    return Response.json({results:mode==='empty'?[]:f.items.map(item=>({title:item.title,url:item.url,
      description:item.excerpt,page_age:item.publishedAt,profile:{name:item.source}}))});
  },{now:()=>now});
  const deps={...f.deps,brave,braveLimits:{braveCostPerRequest:1000n,monthlyBudget:10000n,pricingVersion:'fixture',dailyRequests:10},rss:f.deps.sources};
  const request={userId:f.userId,operationId:crypto.randomUUID(),text:'/news',question:false,now};
  return {...f,deps,request,queries,get searches(){return searches;}};
}
test('/news retrieves Brave + RSS, deduplicates, saves digest, meters usage and is replay-safe',async()=>{
  const f=await fixture();try {
    const before=await readPreferences(f.db.runtime,f.userId),run=createNewsNow(f.deps);
    const digest=await run(f.request);assert.ok(digest);assert.equal(digest.outputStoryCount,2);
    assert.equal(f.searches,1);assert.equal(f.counts.retrieval,1);assert.equal(f.counts.ranking,1);assert.equal(f.counts.digest,1);
    assert.equal((await f.db.owner.query('SELECT id FROM articles')).rows.length,2);
    assert.equal((await run(f.request))?.id,digest.id);assert.equal(f.searches,1);assert.equal(f.counts.ranking,1);
    assert.deepEqual(await readPreferences(f.db.runtime,f.userId),before);
    const usage=await asUser(f.db.runtime,f.userId,tx=>tx.query('SELECT provider,job_type FROM ai_usage'));
    assert.equal(usage.rows.length,3);
    const other=await createUser(f.db.owner);
    assert.equal((await asUser(f.db.runtime,other,tx=>tx.query('SELECT id FROM news_now_runs'))).rows.length,0);
    assert.equal((await asUser(f.db.runtime,other,tx=>tx.query('SELECT query FROM retrieval_runs'))).rows.length,0);
    await assert.rejects(()=>run({...f.request,text:'Latest other news'}),/NEWS_REQUEST_CONFLICT/);
  }finally{await f.db.close();}
});
test('explicit request scopes fresh results and direct questions use a short source-linked saved digest',async()=>{
  const f=await fixture();try {
    const digest=await createNewsNow(f.deps)({...f.request,text:"What's happening with telescope software today?",question:true});
    assert.ok(digest);assert.equal(digest.type,'quick');assert.equal(digest.outputStoryCount,1);
    assert.match(digest.sections[0]!.items[0]!.headline,/telescope/);assert.ok(digest.sections[0]!.items[0]!.sources.length);
    assert.equal(f.queries[0],'telescope software');
  }finally{await f.db.close();}
});
test('Brave-only page-age hints stay excluded until publisher verified; stale and irrelevant results never reach Luna',async()=>{
  const f=await fixture();try {
    f.deps.rss=[];
    f.items[1]!.publishedAt=new Date(+now-2*86400000).toISOString();
    assert.equal(await createNewsNow(f.deps)(f.request),null);assert.equal(f.counts.ranking,0);
    const deps={...f.deps,publicationVerification:{policies:[{origin:'https://example.com',approvalReference:'fixture only',approvedUntil:'2027-01-01T00:00:00Z',cacheAllowed:true}],
      transport:{read:async(url:string,kind:'robots'|'head')=>({status:200,contentType:kind==='robots'?'text/plain':'text/html',cacheControl:'public',robotsTag:'',
        text:kind==='robots'?'User-agent: *\nAllow: /':`<head><link rel="canonical" href="${url}"><meta property="article:published_time" content="${f.items.find(item=>item.url===url)?.publishedAt}"></head>`})}}};
    const digest=await createNewsNow(deps)({...f.request,operationId:crypto.randomUUID()});assert.equal(digest?.outputStoryCount,1);
    f.items[0]!.publishedAt=null;
    const empty=await createNewsNow(deps)({...f.request,operationId:crypto.randomUUID(),text:'Latest nonexistent topic news'});
    assert.equal(empty,null);assert.equal(f.counts.ranking,1);
  }finally{await f.db.close();}
});
test('undated Brave-only results do not produce current-news claims',async()=>{
  const f=await fixture();try {
    f.deps.rss=[];for(const item of f.items)item.publishedAt=null;
    assert.equal(await createNewsNow(f.deps)(f.request),null);assert.equal(f.counts.ranking+f.counts.digest,0);
  }finally{await f.db.close();}
});
for(const mode of ['empty','malformed','http'] as const)test(`Brave ${mode} has distinct outcome and no AI calls`,async()=>{
  const f=await fixture(mode);try {
    const run=createNewsNow(f.deps);
    if(mode==='empty')assert.equal(await run(f.request),null);
    else await assert.rejects(()=>run(f.request),mode==='http'?/BRAVE_HTTP_401/:/BRAVE_INVALID_BRAVE_RESPONSE/);
    assert.equal(f.counts.ranking+f.counts.digest,0);
    if(mode!=='empty')await assert.rejects(()=>run(f.request),/NEWS_ALREADY_ATTEMPTED/);
    assert.equal(f.searches,1);
  }finally{await f.db.close();}
});
test('Brave allowance rejects before another call and failed request remains claimed',async()=>{
  const f=await fixture();try {
    f.deps.braveLimits.dailyRequests=1;const run=createNewsNow(f.deps);await run(f.request);
    const next={...f.request,operationId:crypto.randomUUID()};
    await assert.rejects(()=>run(next),/BRAVE_BUDGET_EXCEEDED/);
    await assert.rejects(()=>run(next),/NEWS_ALREADY_ATTEMPTED/);assert.equal(f.searches,1);
  }finally{await f.db.close();}
});
test('Luna failure keeps safe stage/code and reservations with no automatic retry',async()=>{
  const f=await fixture();try {
    f.deps.model={...f.deps.model,generate:async()=>{throw new ModelError('MODEL_TIMEOUT');}};
    const run=createNewsNow(f.deps);
    await assert.rejects(()=>run(f.request),error=>error instanceof NewsNowError&&error.stage==='generation'&&error.code==='MODEL_TIMEOUT');
    await assert.rejects(()=>run(f.request),/NEWS_ALREADY_ATTEMPTED/);
    const rows=await asUser(f.db.runtime,f.userId,tx=>tx.query('SELECT status,estimated_cost_nanodollars,reserved_cost_nanodollars FROM ai_usage WHERE provider=\'openai\''));
    assert.equal(rows.rows[0]!.status,'unknown');assert.equal(rows.rows[0]!.estimated_cost_nanodollars,null);assert.ok(BigInt(String(rows.rows[0]!.reserved_cost_nanodollars))>0n);
  }finally{await f.db.close();}
});
test('web search allows another click and falls back to dated RSS at the Brave budget',async()=>{
  const f=await fixture();try {
    f.deps.braveLimits.dailyRequests=1;
    f.deps.braveLimits.monthlyBudget=2000n;
    const run=createNewsNow(f.deps);
    const first={...f.request,text:'telescope',web:true as const,windowHours:24 as const};
    assert.ok(await run(first));
    assert.ok(await run({...first,operationId:crypto.randomUUID()}));
    const fallback=await run({...first,operationId:crypto.randomUUID()});
    assert.ok(fallback);
    assert.equal(f.searches,2);
    assert.equal(fallback.sections.flatMap(s=>s.items).length,1);
  }finally{await f.db.close();}
});
test('unlimited local web uses archival Brave headlines in parallel and meters repeated searches',async()=>{
  const f=await fixture('empty');try {
    const received:URL[]=[];
    let releaseRSS=()=>{};
    const firstBrave=new Promise<void>(resolve=>{releaseRSS=resolve;});
    const initialRSS=f.deps.rss[0]!;
    const rss=[{...initialRSS,retriever:{...initialRSS.retriever,async collect(request:Parameters<typeof initialRSS.retriever.collect>[0]){
      await firstBrave;
      return initialRSS.retriever.collect(request);
    }}}];
    const title='NASA’s Webb Reveals New Features in Heart of Milky Way';
    const url='https://news.example.com/earlier-report';
    const brave=new BraveRetriever('fixture',async address=>{
      received.push(new URL(address));
      releaseRSS();
      const match={title,url,description:'An older astronomy report',page_age:'2023-11-20T10:00:00Z'};
      return Response.json({type:'search',web:{results:[match]},news:{results:[match]}});
    },{now:()=>now});
    const run=createNewsNow({...f.deps,brave,rss,unlimitedWebBrave:true,
      braveLimits:{...f.deps.braveLimits,monthlyBudget:1000n,dailyRequests:1}});
    const input={...f.request,text:title,web:true as const,windowHours:24 as const};
    const digest = await run(input);
    assert.ok(digest);
    assert.equal(digest.sections[0]?.items[0]?.sources[0]?.publishedAt,null);
    assert.equal(digest.sections[0]?.items[0]?.summary,'An older astronomy report');
    assert.equal((await run({...input,operationId:crypto.randomUUID()}))?.id,digest.id);
    assert.equal(received.length,2);
    assert.equal(f.counts.retrieval,1);
    assert.equal(f.counts.ranking,0);
    assert.equal(f.counts.digest,1);
    for(const uri of received) {
      assert.equal(uri.pathname,'/res/v1/web/search');
      assert.equal(uri.searchParams.get('q'),title);
      assert.equal(uri.searchParams.has('freshness'),false);
    }
    const saved=await f.db.runtime.query('SELECT canonical_url FROM articles WHERE canonical_url=$1',[url]);
    assert.equal(saved.rows.length,1);
    const usage=await asUser(f.db.runtime,f.userId,tx=>tx.query("SELECT estimated_cost_nanodollars FROM ai_usage WHERE provider='brave' AND status='succeeded'"));
    assert.equal(usage.rows.length,2);
  }finally{await f.db.close();}
});
