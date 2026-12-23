// 后端启动入口。
//   npm start    → 正式环境（Railway）：只提供 API，监听 0.0.0.0:$PORT。
//   npm run dev  → 本地开发：同时托管 web/ 前端，打开 http://localhost:3001 即可使用。
//
// 提供的路径：
//   GET  /health         健康检查（Railway 用）
//   /api/auth/*          注册、登录、退出（Neon Auth）
//   /api/web/*           网页功能：首页简报、搜索、详情、收藏、偏好、问答、推送
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { mkdir, readFile } from 'node:fs/promises';
import { authSettings, handleApi } from './http/auth.js';
import { configuredNewsNow } from './http/news-setup.js';
import { checkServerEnv } from './config/server-env.js';
import { OpenAIResponses } from './ai/openai.js';
import { neonDatabase } from './db/neon.js';
import { parseRssSources, type RssSource } from './retrieval/sources.js';
import { generateCard } from './feed/cards.js';
import { runFeedCycle } from './feed/job.js';
import type { FeedServices } from './http/web-api.js';

const local = process.argv.includes('--local');
let stopping = false;
// 留空的变量（例如照抄 .env.example 的 `MAX_INPUT_TOKENS=`）一律视为「未填写」。
const filled = Object.fromEntries(Object.entries(process.env).filter(([,value]) => value !== undefined && value.trim() !== ''));
const rawPort = filled.PORT ?? (local ? '3001' : '3000');
if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) throw Error('INVALID_PORT');
const port = Number(rawPort);
const env: NodeJS.ProcessEnv = {
  ...filled, PORT:String(port),
  // 本地开发时浏览器访问的就是 localhost，登录网址跟随端口。
  ...(local ? {NEON_AUTH_ORIGIN:`http://localhost:${port}`} : {}),
};

// ---- 1. 检查环境变量 ----
const {problems,warnings,features} = checkServerEnv(env,local);
for (const warning of warnings) console.warn(warning);
if (problems.length) {
  console.error(`启动失败：以下环境变量缺少或无效 → ${problems.join(', ')}`);
  console.error('请对照 .env.example 填写（Railway：服务 → Variables）。');
  process.exit(1);
}
const auth = authSettings(env);

// ---- 2. 数据库：本地用 PGlite，正式环境用 Neon ----
const localStore = local && env.WEB_LOCAL_DATABASE !== 'NO' ? await (async () => {
  await mkdir('.local',{recursive:true});
  const {localDatabase} = await import('./db/local.js');
  return localDatabase('.local/news-web');
})() : undefined;

// RSS 来源：RSS_SOURCES_JSON 优先，否则读 config/rss-sources.json。
async function enabledSources(max:number):Promise<RssSource[]> {
  const sourceJson = env.RSS_SOURCES_JSON ?? await readFile(new URL('../config/rss-sources.json',import.meta.url),'utf8');
  const sources = parseRssSources(JSON.parse(sourceJson)).filter(source=>source.enabled).slice(0,max);
  if (!sources.length) {
    console.error('启动失败：没有启用的 RSS 来源（config/rss-sources.json 或 RSS_SOURCES_JSON）。');
    process.exit(1);
  }
  return sources;
}

// ---- 3. 即时新闻搜索（可选：WEB_LIVE_NEWS_ENABLED=YES）----
const freshNews = features.liveNews ? await (async () => {
  const sources = await enabledSources(8);
  const model = new OpenAIResponses(env);
  if (localStore) return configuredNewsNow(env,localStore,model,sources,undefined,env.WEB_BRAVE_UNLIMITED === 'YES');
  const runtime = neonDatabase(env.DATABASE_URL!,'news_runtime');
  const collector = neonDatabase(env.COLLECTOR_DATABASE_URL!,'news_collector');
  const quality = neonDatabase(env.QUALITY_DATABASE_URL!,'news_quality');
  const {rows} = await runtime.db.query<{allowed:boolean}>(`SELECT
    provider_policy_enabled('openai') AND provider_policy_enabled('brave') AS allowed`);
  if (!rows[0]?.allowed) {
    console.error('启动失败：数据库里还没有 OpenAI/Brave 的用量上限。请先运行 npm run db:setup（见 docs/DEPLOYMENT.md）。');
    process.exit(1);
  }
  return configuredNewsNow(env,{runtime:runtime.db,collector:collector.db,quality:quality.db},model,sources);
})() : undefined;

// ---- 4. 推荐流（FEED_ENABLED=YES）：后台每 30 分钟更新新闻池，前台按需生成卡片 ----
const feedDbs = features.feed ? (localStore
  ? {collector:localStore.collector,quality:localStore.quality}
  : {collector:neonDatabase(env.COLLECTOR_DATABASE_URL!,'news_collector').db,quality:neonDatabase(env.QUALITY_DATABASE_URL!,'news_quality').db}) : undefined;
const feedModel = feedDbs ? new OpenAIResponses(env) : null;
const feed:FeedServices|undefined = feedDbs && feedModel
  ? {generate:cardId=>generateCard(feedDbs.collector,feedModel,cardId,new Date()),model:feedModel} : undefined;
// 代码比数据库新时直接停止启动：Railway 会保留旧版本继续服务，而不是让推荐流坏掉。
if (feedDbs && !localStore) {
  const check = neonDatabase(env.DATABASE_URL!,'news_runtime');
  try { await check.db.query('SELECT v.seen_at,v.feedback,a.card_id,s.cache_key FROM feed_views v,feed_card_answers a,search_cache s LIMIT 0'); }
  catch (error) {
    if (['42703','42P01','42501'].includes((error as {code?:string}).code ?? '')) {
      console.error('启动失败：数据库结构不是最新。请先在本机运行 npm run db:setup，再重新部署。');
      process.exit(1);
    }
    console.warn('提示：启动时暂时无法检查数据库结构。');
  } finally { await check.close(); }
}
const feedSources = feedDbs ? await enabledSources(30) : [];
let feedRun:Promise<unknown>|undefined;
let feedTimer:NodeJS.Timeout|undefined;
function startFeedCycle() {
  if (!feedDbs || feedRun || stopping) return;
  feedRun = runFeedCycle({...feedDbs,model:feedModel,sources:feedSources,log:line=>console.log(line)},new Date())
    .catch(() => { console.error('FEED_CYCLE_FAILED'); })
    .finally(() => { feedRun = undefined; });
}

// ---- 5. 本地开发时顺便托管前端文件 ----
const staticFiles = new Map([
  ['/','index.html'], ['/index.html','index.html'], ['/app.js','app.js'], ['/app.css','app.css'], ['/i18n.js','i18n.js'],
  ['/firebase-config.js','firebase-config.js'], ['/firebase-messaging-sw.js','firebase-messaging-sw.js'],
  ['/manifest.webmanifest','manifest.webmanifest'], ['/icon.svg','icon.svg'],
]);
const fileTypes:Record<string,string> = {
  html:'text/html; charset=utf-8', js:'text/javascript; charset=utf-8', css:'text/css; charset=utf-8',
  webmanifest:'application/manifest+json', svg:'image/svg+xml',
};
async function serveLocalFrontend(request:Request):Promise<Response | null> {
  if (!local || (request.method !== 'GET' && request.method !== 'HEAD')) return null;
  const file = staticFiles.get(new URL(request.url).pathname);
  if (!file) return null;
  try {
    const bytes = await readFile(new URL('../web/'+file,import.meta.url));
    return new Response(bytes,{headers:{
      'Content-Type':fileTypes[file.split('.').pop()!]!,
      'Cache-Control':'no-cache', 'X-Content-Type-Options':'nosniff',
    }});
  } catch {return new Response(null,{status:404});}
}

function route(request:Request):Promise<Response | null> | Response {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/health') return Response.json({status:'ok',service:'news-ai-agent'});
  if (path.startsWith('/api/')) return handleApi(request,env,auth,localStore?.runtime,freshNews,feed);
  return serveLocalFrontend(request);
}

// ---- 6. HTTP 服务器（Node 请求 ⇄ Web 标准 Request/Response）----
function toWebRequest(incoming:IncomingMessage):Request {
  const path = incoming.url ?? '/';
  if (!path.startsWith('/') || path.startsWith('//')) throw Error('INVALID_REQUEST_TARGET');
  const headers = new Headers();
  for (const [key,value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) value.forEach(item => headers.append(key,item));
    else if (value !== undefined) headers.set(key,value);
  }
  const method = incoming.method ?? 'GET';
  const init:RequestInit & {duplex?:'half'} = {method,headers};
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
    init.duplex = 'half';
  }
  return new Request(new URL(path,'http://localhost'),init);
}

async function serve(incoming:IncomingMessage,outgoing:ServerResponse) {
  let request:Request;
  try { request = toWebRequest(incoming); }
  catch { outgoing.writeHead(400).end(); return; }
  try {
    const response = await route(request) ?? new Response(null,{status:404});
    response.headers.forEach((value,key) => {
      if (key !== 'set-cookie') outgoing.setHeader(key,value);
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outgoing.setHeader('Set-Cookie',cookies);
    outgoing.writeHead(response.status);
    if (response.body && request.method !== 'HEAD') {
      await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),outgoing);
    } else outgoing.end();
  } catch {
    if (outgoing.destroyed) return;
    console.error('NODE_HTTP_REQUEST_FAILED');
    if (!outgoing.headersSent) outgoing.writeHead(500).end();
    else outgoing.destroy();
  } finally {
    // Discard an unused body on responses that return before parsing the input.
    if (!incoming.readableEnded && !incoming.destroyed) incoming.resume();
  }
}

const server = createServer((incoming,outgoing) => { void serve(incoming,outgoing); });
server.on('error',() => { console.error('NODE_HTTP_LISTEN_FAILED'); process.exitCode = 1; });
server.listen(port,local ? 'localhost' : '0.0.0.0',() => {
  console.log(`News AI Agent ${local ? `本地开发：http://localhost:${port}` : `API 已启动，端口 ${port}`}`);
  console.log(`功能：推荐流=${features.feed ? '开' : '关'}，即时搜索=${features.liveNews ? '开' : '关'}，AI 问答=${features.ai ? '开' : '关'}，手机推送=${features.push ? '开' : '关'}`);
  if (feedDbs) {
    const minutes = Math.min(180,Math.max(10,Number(env.FEED_INTERVAL_MINUTES ?? 30) || 30));
    setTimeout(startFeedCycle,15_000).unref();
    feedTimer = setInterval(startFeedCycle,minutes*60_000);
  }
});

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(0),9_000);
  deadline.unref();
  clearInterval(feedTimer);
  await new Promise<void>(resolve => server.close(() => resolve()));
  await feedRun;
  await localStore?.close();
  clearTimeout(deadline);
}
process.on('SIGTERM',() => { void shutdown(); });
process.on('SIGINT',() => { void shutdown(); });
