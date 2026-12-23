import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { webRequest, webRoute } from '../src/http/web-api.js';
import { firebaseSender } from '../src/adapters/firebase-push.js';
import { localDatabase } from '../src/db/local.js';
import { asUser } from '../src/db/database.js';
import { createUser } from '../src/services/identity.js';
import { collectNews } from '../src/retrieval/collect.js';
import { NewsNowError } from '../src/services/news-now.js';
import { refreshQuality } from '../src/quality/service.js';
import { generateDigest } from '../src/digest/service.js';
import { seedDigestRankings, digestFixtureModel, digestTestLimits, DIGEST_NOW, DIGEST_START, DIGEST_END } from './fixtures/digest.js';

const origin = 'https://news.example.test';
const env = {FIREBASE_PROJECT_ID:'news-test-app'};
let connection:Awaited<ReturnType<typeof localDatabase>>;
let alice:string;
let bob:string;
before(async () => {
  connection = await localDatabase();
  alice = await createUser(connection.owner);
  bob = await createUser(connection.owner);
});
after(async () => {await connection?.close();});

test('story layout receives publisher media and persists the latest bookmark and feedback for its owner',async()=>{
  const rankingId = await seedDigestRankings(connection,alice);
  const digestId = crypto.randomUUID();
  const {digest} = await generateDigest(connection.runtime,digestFixtureModel,{
    userId:alice,operationId:digestId,rankingOperationIds:[rankingId],periodStart:DIGEST_START,periodEnd:DIGEST_END,reader:true,
  },digestTestLimits,{},DIGEST_NOW);
  assert.ok(digest);
  const position = digest.sections.flatMap(section=>section.items).findIndex(item=>item.sources[0]?.imageUrl)+1;
  assert.ok(position>0);
  const body = {digestId,position};
  const call = (path:string,userId:string,value?:unknown) => webRoute(new Request(origin+path+
    (path==='/story'?'?digestId='+digestId+'&position='+position:''),value===undefined ? {} : {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value),
  }),path,connection.runtime,{userId,admin:false},env);
  const [,initial] = await call('/story',alice);
  assert.match(JSON.stringify(initial),/"imageUrl":"https:\/\/example\.com\/image/);
  assert.match(JSON.stringify(initial),/"preview":"(?:A|The) fictional/);
  await assert.rejects(()=>call('/story',bob),/NOT_FOUND/);
  for (const direction of ['more','less']) assert.equal((await call('/story/feedback',alice,{...body,direction}))[0],200);
  assert.equal((await call('/story/save',alice,{...body,saved:true}))[0],200);
  const [,updated] = await call('/story',alice);
  assert.match(JSON.stringify(updated),/"saved":true,"direction":"less"/);
  assert.equal((await call('/discover',alice))[0],200);
  assert.equal((await call('/story/save',alice,{...body,saved:false}))[0],200);
  assert.match(JSON.stringify((await call('/story',alice))[1]),/"saved":false/);
});

test('full source headlines and historical RSS remain searchable when Brave is out of budget', async () => {
  const headline = 'Regional research teams publish findings on renewable energy storage and announce further work with local universities and engineers';
  const published = new Date('2026-11-24T13:00:00Z');
  const now = new Date('2026-11-29T10:00:00Z');
  const clock = {now:()=>now};
  const source = {id:'search-archive',name:'Search archive',url:'https://publisher.example.test/feed',category:'science',enabled:true};
  const candidate = {url:'https://publisher.example.test/research',title:headline,source:source.name,publishedAt:published.toISOString(),
    fetchedAt:now.toISOString(),dateKind:'published' as const,excerpt:'',contentKind:'feed_excerpt' as const,
    rawMetadata:{published:published.toISOString()}};
  const older = new Date(+now-48*3600000).toISOString();
  await collectNews(connection.collector,{provider:'rss',source,collect:async()=>({
    items:[candidate,{...candidate,url:'https://publisher.example.test/zh',title:'馬來西亞經濟新消息',
      publishedAt:older,rawMetadata:{published:older}}],
    fetched:2,failures:[],notModified:false,etag:null,lastModified:null,
  })},{source,runId:crypto.randomUUID(),since:new Date('2026-11-01'),category:'science'},{clock});
  const privateCandidate={...candidate,url:'https://private.example.test/research'};
  await collectNews(connection.collector,{provider:'brave',collect:async()=>({
    items:[privateCandidate],fetched:1,failures:[],notModified:false,etag:null,lastModified:null,
  })},{userId:bob,runId:crypto.randomUUID(),query:headline,category:'science',since:new Date('2026-11-01')},
  {clock,limits:{braveCostPerRequest:1n,monthlyBudget:2n,pricingVersion:'fixture',dailyRequests:null}});
  const get = (keyword:string,userId=alice) => webRoute(new Request(origin+'/discover?q='+encodeURIComponent(keyword)),
    '/discover',connection.runtime,{userId,admin:false},env);
  const [,result] = await get(headline.toUpperCase()+'!');
  assert.deepEqual(result,{rows:[],related:[{title:headline,url:candidate.url,source:source.name,published_at:published,image_url:null}]});
  const [,chinese] = await get('馬來西亞經濟');
  assert.match(JSON.stringify(chinese),/馬來西亞經濟新消息/);
  const quality = await refreshQuality(connection.quality,now,{windowHours:24});
  assert.equal(quality.clusters.length,1);
  assert.equal(quality.candidates.length,0);
  assert.deepEqual((await get('nonexistent query'))[1],{rows:[],related:[]});
  const [,bobResult] = await get(headline,bob);
  assert.match(JSON.stringify(bobResult),/private\.example\.test/);
  const path = '/news/search';
  const [status,search] = await webRoute(new Request(origin+path,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:headline,requestId:crypto.randomUUID()}),
  }),path,connection.runtime,{userId:alice,admin:false},env,async request=>{
    assert.equal(request.windowHours,24);
    throw new NewsNowError('BRAVE_BUDGET_EXCEEDED','retrieval');
  });
  assert.equal(status,200);
  assert.deepEqual(search,{digestId:null,warning:'BRAVE_BUDGET_EXCEEDED',source:'live',cards:[],related:result && 'related' in result ? result.related : []});
  const local = {...source,id:'local-fixture',url:'https://publisher.example.test/local.xml',category:'malaysia'};
  const report = {...candidate,url:'https://publisher.example.test/transport',title:'New railway timetable unveiled',
    excerpt:'Officials announced a change for commuters in Kuala Lumpur.'};
  await collectNews(connection.collector,{provider:'rss',source:local,collect:async()=>({
    items:[report],fetched:1,failures:[],notModified:false,etag:null,lastModified:null,
  })},{source:local,runId:crypto.randomUUID(),since:new Date('2026-11-01'),category:local.category},{clock});
  for (const term of ['Malaysia','馬來西亞','Kuala Lumpur']) {
    assert.match(JSON.stringify((await get(term))[1]),/New railway timetable unveiled/);
  }
});

test('web API denies other origins and unauthenticated requests before external calls', async () => {
  const call = (headers:HeadersInit,method = 'GET') =>
    webRequest(new Request('https://api.example.test/api/web/session',{method,headers}),env,origin,async () => null,connection.runtime);
  assert.equal((await call({Origin:'https://wrong.example.test'})).status,403);
  assert.equal((await call({Origin:origin})).status,401);
  assert.equal((await call({Authorization:'Bearer invalid'})).status,401);
});

test('web proposals use shared preference version and admin access is server-side', async () => {
  const route = (path:string,userId:string,body?:unknown) => webRoute(
    new Request('https://api.example.test'+path,body === undefined ? {} : {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    }),path,connection.runtime,{userId,admin:false},{});
  assert.equal((await route('/admin',alice))[0],403);
  const profile = await route('/preferences',alice);
  assert.equal(profile[0],200);
  const current = profile[1] as {document:Record<string,unknown>;version:number};
  const payload = {preferences:{...current.document,language:'zh-CN'},version:current.version};
  const [,proposal] = await route('/preferences/propose',alice,payload);
  const {id} = proposal as {id:string};
  assert.equal(((await route('/preferences',alice))[1] as typeof current).document.language,'en');
  await assert.rejects(route('/preferences/decide',bob,{id,decision:'confirm'}),/NOT_FOUND/);
  await route('/preferences/decide',alice,{id,decision:'confirm'});
  await assert.rejects(route('/preferences/propose',alice,payload),/STALE/);
});

test('push token removal cannot affect another user and registration is capped', async () => {
  const post = (path:string,userId:string,token:string) => webRoute(new Request('https://api.example.test'+path,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token}),
  }),path,connection.runtime,{userId,admin:false},{...env,FIREBASE_SERVICE_ACCOUNT_EMAIL:'fixture',FIREBASE_PRIVATE_KEY:'fixture'});
  for (let i=0;i<5;i++) assert.equal((await post('/push/register',alice,'device-fixture-'+i))[0],200);
  assert.equal((await post('/push/register',alice,'device-fixture-6'))[0],409);
  assert.equal((await post('/push/register',alice,'device-fixture-0'))[0],200);
  await post('/push/remove',bob,'device-fixture-0');
  const devices = await asUser(connection.runtime,alice,tx=>tx.query('SELECT token FROM web_push_devices'));
  assert.equal(devices.rows.length,5);
  assert.equal((await asUser(connection.runtime,bob,tx=>tx.query('SELECT token FROM web_push_devices'))).rows.length,0);
});

test('FCM sends generic lock-screen copy and recognizes expired registrations', async () => {
  const pair = await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const pem = '-----BEGIN PRIVATE KEY-----\n'+Buffer.from(await crypto.subtle.exportKey('pkcs8',pair.privateKey)).toString('base64')+'\n-----END PRIVATE KEY-----';
  let calls = 0;
  const fetcher:typeof fetch = async (url,init) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      assert.equal(calls++,0);
      assert.ok(init?.body instanceof URLSearchParams);
      assert.match(init.body.get('assertion') ?? '',/^[\w-]+\.[\w-]+\.[\w-]+$/);
      return Response.json({access_token:'access-fixture'});
    }
    calls++;
    assert.equal(String(url),'https://fcm.googleapis.com/v1/projects/news-test-app/messages:send');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer access-fixture');
    const {message} = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(message).sort(),['data','token','webpush']);
    assert.equal(message.webpush.notification.title,'AI News Agent');
    if (message.token === 'expired') return Response.json({error:{details:[{errorCode:'UNREGISTERED'}]}},{status:404});
    return Response.json({name:'mock-message'});
  };
  const send = firebaseSender({...env,FIREBASE_SERVICE_ACCOUNT_EMAIL:'fcm@example.test',FIREBASE_PRIVATE_KEY:pem},fetcher);
  assert.equal(await send('test-token',true),'sent');
  assert.equal(await send('expired',false),'unregistered');
  assert.equal(calls,3);
});
