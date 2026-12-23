import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authSettings, handleApi } from '../src/http/auth.js';
import { webRequest } from '../src/http/web-api.js';
import { localDatabase } from '../src/db/local.js';
import { provisionWebUser } from '../src/services/identity.js';
import { asUser } from '../src/db/database.js';

const local = 'http://localhost:3001';
const env = {
  NEON_AUTH_BASE_URL:'https://ep-fixture.neonauth.ap-southeast-1.aws.neon.tech/neondb/auth',
  NEON_AUTH_COOKIE_SECRET:'a'.repeat(32),
  NEON_AUTH_ORIGIN:local,
};
const handleNodeNeonAuth = (request:Request,values:Record<string,string|undefined>) => handleApi(request,values,authSettings(values));

test('Node Neon Auth exposes only a readiness boolean and rejects cross-site writes', async () => {
  const config = await handleNodeNeonAuth(new Request(local+'/api/auth/config'),env);
  assert.deepEqual(await config?.json(),{enabled:true});
  const wrongOrigin = new Request(local+'/api/auth/signup',{
    method:'POST',headers:{Origin:'https://other.example.test','Content-Type':'application/json'},body:'{}',
  });
  assert.equal((await handleNodeNeonAuth(wrongOrigin,env))?.status,403);
  const incorrectForm = new Request(local+'/api/auth/signup',{
    method:'POST',headers:{Origin:local,'Content-Type':'application/json'},body:'{}',
  });
  assert.equal((await handleNodeNeonAuth(incorrectForm,env))?.status,400);
  assert.equal(await handleNodeNeonAuth(new Request(local+'/health'),env),null);
});

test('Node Neon Auth distinguishes rejected credentials from provider failures', async t => {
  const authRequest = () => new Request(local+'/api/auth/signin',{
    method:'POST',headers:{Origin:local,'Content-Type':'application/json'},
    body:JSON.stringify({email:'member@example.com',password:'example-password'}),
  });
  const upstream = t.mock.method(globalThis,'fetch',async () =>
    Response.json({code:'INVALID_EMAIL_OR_PASSWORD'},{status:401}));
  const invalid = await handleNodeNeonAuth(authRequest(),env);
  assert.equal(invalid?.status,401);
  assert.deepEqual(await invalid?.json(),{error:'SIGN_IN_FAILED'});

  upstream.mock.mockImplementation(async () => Response.json({code:'MAINTENANCE'},{status:503}));
  const unavailable = await handleNodeNeonAuth(authRequest(),env);
  assert.equal(unavailable?.status,503);
  assert.deepEqual(await unavailable?.json(),{error:'NEON_AUTH_UNAVAILABLE'});
});

test('Neon data access requires a signed-in account and an application database', async () => {
  const request = new Request(local+'/api/web/session');
  assert.equal((await webRequest(request,{},local,async () => ({uid:'test',emailVerified:true}))).status,503);
  const connection = await localDatabase();
  try {
    assert.equal((await webRequest(request,{},local,async () => null,connection.runtime)).status,401);
    const crossSite = new Request(local+'/api/web/session',{headers:{Origin:'https://other.example.test'}});
    assert.equal((await webRequest(crossSite,{},local,async () => ({uid:'test',emailVerified:true}),connection.runtime)).status,403);
  } finally {await connection.close();}
});

test('first Neon login creates an isolated web account and can load its own home data', async () => {
  const connection = await localDatabase();
  try {
    const identity = async () => ({uid:'auth-fixture',emailVerified:false});
    const request = (route:string) => webRequest(new Request(local+'/api/web/'+route),env,local,identity,connection.runtime);
    const session = await request('session');
    assert.equal(session.status,200);
    assert.deepEqual(await session.json(),{admin:false,push:false,ai:false,fresh:false,feed:false,plan:'free',
      limits:{search:1,ask:3,ai_card:8},used:{search:0,ask:0,ai_card:0}});
    assert.deepEqual(await (await request('latest')).json(),{digest:null});
    assert.equal((await request('preferences')).status,200);
    const operations:string[] = [];
    for (let i=0;i<2;i++) {
      const search = new Request(local+'/api/web/news/search',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:' NVIDIA ',requestId:'11111111-1111-4111-8111-111111111111'}),
      });
      const response = await webRequest(search,env,local,identity,connection.runtime,async params => {
        assert.equal(params.text,'NVIDIA');
        assert.equal(params.windowHours,24);
        operations.push(params.operationId);
        return null;
      });
      assert.equal(response.status,200);
      assert.deepEqual(await response.json(),{digestId:null,warning:null,source:'live',cards:[],related:[]});
    }
    assert.equal(operations[0],operations[1]);
    const userId = await provisionWebUser(connection.runtime,env.NEON_AUTH_BASE_URL,'auth-fixture');
    const otherId = await provisionWebUser(connection.runtime,env.NEON_AUTH_BASE_URL,'different-fixture');
    assert.notEqual(userId,otherId);
    assert.equal((await asUser(connection.runtime,userId,tx => tx.query('SELECT id FROM users WHERE id=$1',[otherId]))).rows.length,0);
  } finally {await connection.close();}
});

test('web news stream sends cached results before the AI job completes', async () => {
  const connection = await localDatabase();
  const request = new Request(local+'/api/web/news/search',{
    method:'POST',headers:{Accept:'application/x-ndjson','Content-Type':'application/json'},
    body:JSON.stringify({query:'Malaysia',requestId:crypto.randomUUID()}),
  });
  let release = ()=>{};
  const gate = new Promise<void>(resolve=>{release=resolve;});
  try {
    const response = await webRequest(request,env,local,async()=>({uid:'preview-test',emailVerified:true}),connection.runtime,async ({progress})=>{
      await progress?.('sources');
      await gate;
      await progress?.('generation');
      return null;
    });
    assert.match(response.headers.get('content-type') ?? '',/^application\/x-ndjson/);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const event = async()=>JSON.parse((await reader.read()).value ?? '');
    assert.deepEqual(await event(),{type:'preview',stage:'cached',related:[]});
    assert.deepEqual(await event(),{type:'preview',stage:'sources',related:[]});
    release();
    assert.deepEqual(await event(),{type:'preview',stage:'generation',related:[]});
    assert.deepEqual(await event(),{type:'result',result:{digestId:null,warning:null,source:'live',cards:[],related:[]}});
    assert.equal((await reader.read()).done,true);
  } finally {
    release();
    await connection.close();
  }
});
