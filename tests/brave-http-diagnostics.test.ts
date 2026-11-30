import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BraveRetriever } from '../src/retrieval/brave.js';
import { fetchText,RetrievalError,logBraveHttpDiagnostic,type Fetcher,type HttpDiagnostic } from '../src/retrieval/http.js';

const secret='PRIVATE_KEY_DO_NOT_LOG',query='PRIVATE_QUERY_DO_NOT_LOG',body='PRIVATE_BODY_DO_NOT_LOG';
const clock={now:()=>new Date('2026-09-30T00:00:00Z')};
const request=()=>({query,since:new Date('2026-09-29T00:00:00Z'),limit:1,signal:new AbortController().signal});
async function failure(fetcher:Fetcher,code:string,expected:Partial<HttpDiagnostic>) {
  const events:HttpDiagnostic[]=[],logs:string[]=[];const original=console.log;
  console.log=(line:string)=>{logs.push(line);};
  try {
    await assert.rejects(()=>new BraveRetriever(secret,fetcher,clock,event=>{events.push(event);logBraveHttpDiagnostic(event);}).collect(request()),
      error=>error instanceof RetrievalError&&error.code===code);
  }finally{console.log=original;}
  assert.equal(events.length,1);
  for(const [key,value] of Object.entries(expected))assert.equal(events[0]![key as keyof HttpDiagnostic],value);
  assert.doesNotMatch(logs.join(),/PRIVATE_|https:|X-Subscription|Location/i);
  assert.match(logs[0]!,/^BRAVE_HTTP_DIAGNOSTIC: stage=\w+ status=\d+ content_type=\w+ bytes=\d+ category=[A-Z0-9_]+$/);
}
test('fetch exception is distinct and never exposes exception text or cause',async()=>{
  await failure(async function(this:unknown,url,init){
    assert.equal(this,undefined);assert.equal(new URL(url).pathname,'/res/v1/news/search');assert.equal(init.redirect,'error');
    assert.equal(new Headers(init.headers).get('X-Subscription-Token'),secret);
    throw new Error(`${secret} ${query} ${url}`,{cause:new Error(body)});
  },'FETCH_FAILED',{stage:'fetch',status:0,content_type:'none',bytes:0,category:'FETCH_FAILED'});
});
for(const status of [401,403,429,500])test(`HTTP ${status} preserves status code without reading private error body`,async()=>{
  await failure(async()=>new Response(body,{status,headers:{'Content-Type':`application/json; private=${secret}`}}),
    `HTTP_${status}`,{stage:'response',status,content_type:'json',bytes:0,category:'HTTP_STATUS'});
});
test('missing response body preserves EMPTY_RESPONSE with precise category',async()=>{
  await failure(async()=>new Response(null,{status:200}),'EMPTY_RESPONSE',
    {stage:'read',status:200,content_type:'none',bytes:0,category:'RESPONSE_BODY_MISSING'});
});
test('body stream failure is distinct from fetch and decode failures',async()=>{
  await failure(async()=>new Response(new ReadableStream({start(controller){controller.error(new Error(body+secret));}})),
    'RESPONSE_BODY_READ_FAILED',{stage:'read',status:200,bytes:0,category:'RESPONSE_BODY_READ_FAILED'});
});
test('invalid UTF-8 is rejected after bounded body read',async()=>{
  await failure(async()=>new Response(new Uint8Array([0xc3,0x28]),{headers:{'Content-Type':'application/json'}}),
    'UTF8_DECODE_FAILED',{stage:'decode',status:200,bytes:2,category:'UTF8_DECODE_FAILED'});
});
test('oversized declared response is cancelled before read',async()=>{
  let cancelled=false;
  await failure(async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{'Content-Length':'2000001'}}),
    'RESPONSE_TOO_LARGE',{stage:'response',status:200,bytes:0,category:'RESPONSE_TOO_LARGE'});
  assert.equal(cancelled,true);
});
test('oversized actual response is rejected even with a misleading small Content-Length',async()=>{
  await failure(async()=>new Response(new Uint8Array(2_000_001),{headers:{'Content-Length':'1'}}),
    'RESPONSE_TOO_LARGE',{stage:'read',status:200,bytes:2_000_001,category:'RESPONSE_TOO_LARGE'});
});
test('redirect response is classified without reading Location or following it',async()=>{
  let calls=0;
  await failure(async()=>{calls++;return new Response(null,{status:302,headers:{Location:`https://private.example/${secret}?q=${query}`}});},
    'HTTP_302',{stage:'response',status:302,bytes:0,category:'REDIRECT_FAILED'});
  assert.equal(calls,1);
});
test('abort preserves timeout code and fixed category',async()=>{
  const controller=new AbortController();const events:HttpDiagnostic[]=[];
  await assert.rejects(()=>fetchText(async()=>{controller.abort(new Error(secret));throw Error(query);},
    'https://private.example/',{},controller.signal,2_000_000,e=>events.push(e)),/ABORTED_OR_TIMEOUT/);
  assert.deepEqual(events,[{stage:'fetch',status:0,content_type:'none',bytes:0,category:'TIMEOUT'}]);
});
test('cleanup failure cannot replace HTTP status and injected RetrievalError remains intact',async()=>{
  await failure(async()=>new Response(new ReadableStream({cancel(){throw Error(secret);}}),{status:403}),
    'HTTP_403',{category:'HTTP_STATUS'});
  const original=new RetrievalError('KNOWN_PROVIDER_ERROR');
  await assert.rejects(()=>fetchText(async()=>{throw original;},'https://example.com',{},request().signal),e=>e===original);
});
test('successful Brave JSON reads split UTF-8 chunks and reports only normalized metadata',async()=>{
  const value=JSON.stringify({results:[{title:'科技 📰',url:'https://example.com/story',description:body}]});
  const bytes=new TextEncoder().encode(value),events:HttpDiagnostic[]=[];
  const batch=await new BraveRetriever(secret,async()=>new Response(new ReadableStream({start(controller){
    for(const byte of bytes)controller.enqueue(new Uint8Array([byte]));controller.close();
  }}),{headers:{'Content-Type':'application/json; charset=utf-8'}}),clock,e=>events.push(e)).collect(request());
  assert.equal(batch.items[0]!.title,'科技 📰');
  assert.deepEqual(events,[{stage:'response',status:200,content_type:'json',bytes:bytes.length,category:'SUCCESS'}]);
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE_|example.com|科技/);
});
test('JSON parsing is separate from transport decoding and preserves existing code',async()=>{
  const events:HttpDiagnostic[]=[];
  await assert.rejects(()=>new BraveRetriever(secret,async()=>new Response(body,{headers:{'Content-Type':'text/html'}}),clock,
    e=>events.push(e)).collect(request()),/INVALID_BRAVE_RESPONSE/);
  assert.equal(events[0]!.category,'SUCCESS');assert.equal(events[1]!.category,'JSON_INVALID');assert.equal(events[1]!.stage,'json');
  assert.equal(events[1]!.content_type,'html');assert.doesNotMatch(JSON.stringify(events),/PRIVATE_/);
});
test('default Brave fetch wrapper calls global host fetch with its global receiver',async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async function(){assert.equal(this,globalThis);return Response.json({results:[]});};
  try{assert.equal((await new BraveRetriever(secret).collect(request())).fetched,0);}finally{globalThis.fetch=original;}
});
