// 网页 API：每个 /api/web/... 路径对应的查询与写入。所有 SQL 都通过 asUser() 执行，数据库按用户隔离。
import { z } from 'zod';
import { asUser, type Database } from '../db/database.js';
import { neonDatabase } from '../db/neon.js';
import { DomainError, preferencesSchema, uuidSchema } from '../domain/preferences.js';
import { explain, latestDigest, ownedStory, recordStoryFeedback } from '../services/news-assistant.js';
import { OpenAIResponses } from '../ai/openai.js';
import { modelLimitsSchema } from '../ai/metered.js';
import { decideProposal, proposePreferences, readPreferences } from '../services/preferences.js';
import { firebasePushConfigured, firebaseSender } from '../adapters/firebase-push.js';
import { createConversationInTransaction, saveMessageInTransaction } from '../services/history.js';
import { provisionWebUser } from '../services/identity.js';

type ProductionEnv = Record<string, string | undefined>;
import { NewsNowError, type NewsNowHandler, type NewsSearchStage } from '../services/news-now.js';
import { childOperationId } from '../domain/hash.js';
import type { Digest } from '../digest/types.js';
import { hasSupportedNumbers } from '../digest/grounding.js';
import { safeImageUrl } from '../retrieval/images.js';
import { relatedNews, searchable, searchScore, searchText, minimumScore } from '../retrieval/search-articles.js';
import { readFeed, readerContext, markSeen, type CardGenerator } from '../feed/feed.js';
import { askCard, cardDetail, savedCards, setFeedback, setSaved, PRESETS } from '../feed/detail.js';
import { searchKey, readSearchCache, writeSearchCache, searchPool, POOL_ENOUGH } from '../feed/search.js';
import type { LanguageModel } from '../domain/ports.js';
import { PLAN_LIMITS, consumeQuota, localDay, quotaUsage, refundQuota, userPlan } from '../feed/quota.js';

/** 推荐流需要的后台服务（按需生成卡片）。未启用推荐流时为 undefined。 */
export type FeedServices = { generate?: CardGenerator; model?: LanguageModel };
const cardPath = /^\/feed\/cards\/([0-9a-f-]{36})(\/(?:save|feedback|ask))?$/;

const story = z.object({digestId:uuidSchema,position:z.number().int().min(1).max(30)});
const tokenShape = z.object({token:z.string().min(16).max(4096).regex(/^[A-Za-z0-9_:.-]+$/)});
const adminList = z.array(z.string().min(1).max(128));
const newsQuery = z.string().trim().max(300);
const cardFields = `i.digest_id,i.position,i.headline,i.section,i.metadata->'sources' AS sources,
  COALESCE(activity.saved_at IS NOT NULL,false) AS saved`;

type Scope = {userId:string;admin:boolean};
type SearchPreview = (event:{stage:NewsSearchStage|'cached';related:Awaited<ReturnType<typeof relatedNews>>})=>void;
export async function readJSON(request:Request): Promise<unknown> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw Error('INVALID_BODY');
  const reader = request.body?.getReader();
  if (!reader) throw Error('INVALID_BODY');
  let text = ''; let length = 0;
  const decoder = new TextDecoder('utf-8',{fatal:true});
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 32768) {
        await reader.cancel();
        throw Error('INVALID_BODY');
      }
      text += decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode()) as unknown;
  } catch { throw Error('INVALID_BODY'); }
  finally { reader.releaseLock(); }
}

export async function webRoute(request:Request,path:string,db:Database,scope:Scope,env:ProductionEnv,freshNews?:NewsNowHandler,preview?:SearchPreview,feed?:FeedServices) {
  const {userId,admin} = scope;
  const query = <T = Record<string,unknown>>(sql:string, params:unknown[] = []) =>
    asUser(db,userId,tx => tx.query<T>(sql,[userId,...params]));
  if (!(await query("SELECT id FROM users WHERE id=$1 AND status='active'")).rows.length) return [403,{error:'ACCOUNT_UNAVAILABLE'}] as const;
  const method = request.method;
  if (method === 'GET') {
    if (path === '/session') {
      const now = new Date();
      const plan = await userPlan(db,userId,now);
      const day = localDay(now,(await readPreferences(db,userId)).document.timezone);
      return [200,{admin,push:firebasePushConfigured(env),ai:env.WEB_AI_ENABLED === 'YES' || Boolean(feed?.model),fresh:Boolean(freshNews),feed:Boolean(feed),
        plan,limits:PLAN_LIMITS[plan],used:await quotaUsage(db,userId,day)}] as const;
    }
    if (path === '/feed') {
      if (!feed) return [503,{error:'FEED_NOT_CONFIGURED'}] as const;
      const topic = new URL(request.url).searchParams.get('topic') ?? undefined;
      return [200,await readFeed(db,userId,new Date(),{...(feed.generate ? {generate:feed.generate} : {}),...(topic ? {topic} : {})})] as const;
    }
    if (path === '/feed/saved') return [200,{items:await savedCards(db,userId,new Date())}] as const;
    const cardGet = cardPath.exec(path);
    if (cardGet && !cardGet[2]) return [200,await cardDetail(db,userId,cardGet[1]!,new Date(),feed?.generate)] as const;
    if (path === '/latest') {
      const digest = await latestDigest(db,userId);
      if (!digest) return [200,{digest:null}] as const;
      const {rows} = await query<{position:number}>('SELECT position FROM web_story_activity WHERE user_id=$1 AND digest_id=$2 AND saved_at IS NOT NULL',[digest.id]);
      return [200,{digest,savedPositions:rows.map(row=>row.position)}] as const;
    }
    if (path === '/preferences') return [200,await readPreferences(db,userId)] as const;
    if (path === '/digests') return [200,{rows:(await query(`
      SELECT id,document->>'title' AS title,generated_at,output_story_count
      FROM digests WHERE user_id=$1 AND status='succeeded' ORDER BY generated_at DESC LIMIT 30`)).rows}] as const;
    if (path.startsWith('/digests/')) {
      const id = uuidSchema.parse(path.slice('/digests/'.length));
      const {rows} = await query<{document:Digest;saved_positions:number[]}>(`
        SELECT d.document,ARRAY(SELECT a.position FROM web_story_activity a
          WHERE a.user_id=d.user_id AND a.digest_id=d.id AND a.saved_at IS NOT NULL) AS saved_positions
        FROM digests d WHERE d.user_id=$1 AND d.id=$2 AND d.status='succeeded'`,[id]);
      return rows[0] ? [200,{digest:rows[0].document,savedPositions:rows[0].saved_positions}] as const : [404,{error:'NOT_FOUND'}] as const;
    }
    if (path === '/story') {
      const params = new URL(request.url).searchParams;
      const {digestId,position} = story.parse({digestId:params.get('digestId'),position:Number(params.get('position'))});
      const {item,digest} = await ownedStory(db,userId,digestId,position);
      const {rows} = await query<{saved:boolean;direction:string|null}>(
        `SELECT EXISTS(SELECT 1 FROM web_story_activity WHERE user_id=$1 AND digest_id=$2 AND position=$3 AND saved_at IS NOT NULL) AS saved,
          (SELECT direction FROM user_feedback WHERE user_id=$1 AND digest_id=$2 AND story_position=$3) AS direction`,[digestId,position]);
      const articles = await asUser(db,userId,tx=>tx.query<{id:string;description:string;image_url:string|null}>(
        'SELECT id,left(description,1400) AS description,image_url FROM articles WHERE id=ANY($1::uuid[])',[item.sources.map(source=>source.articleId)]));
      const sources = item.sources.map(source=>{
        const article = articles.rows.find(row=>row.id===source.articleId);
        return {...source,imageUrl:safeImageUrl(article?.image_url) ?? safeImageUrl(source.imageUrl),
          preview:article?.description || null};
      });
      const previews = sources.flatMap(source=>source.preview?[source.preview]:[]);
      const facts = [item.headline,...previews];
      const summaryFromSource = item.summaryFromSource || (previews.length>0 && !hasSupportedNumbers(item.summary,facts));
      const summary = summaryFromSource && !item.summaryFromSource ? (previews[0] ?? item.headline).slice(0,500) : item.summary;
      const whyItMatters = previews.length && !hasSupportedNumbers(item.whyItMatters,facts) ? '' : item.whyItMatters;
      const keyPoints = previews.length ? item.keyPoints?.filter(point=>hasSupportedNumbers(point,facts)) : item.keyPoints;
      const related = digest.sections.flatMap(section=>section.items.map(entry=>({headline:entry.headline,section:section.name,sources:entry.sources})))
        .map((entry,index)=>({...entry,digest_id:digestId,position:index+1}))
        .filter(entry=>entry.position!==position).slice(0,2);
      const section = digest.sections.find(block=>block.items.includes(item))?.name;
      return [200,{digestId,position,item:{...item,sources,section,summary,whyItMatters,keyPoints,summaryFromSource},...rows[0],related}] as const;
    }
    if (path === '/discover') {
      const url = new URL(request.url);
      const keyword = newsQuery.parse(url.searchParams.get('q') ?? '');
      const params = searchText(keyword);
      const [phrase] = params;
      if (!keyword) return [200,{rows:(await query(`
        SELECT ${cardFields} FROM digest_items i
        JOIN digests d ON d.user_id=i.user_id AND d.id=i.digest_id
        LEFT JOIN web_story_activity activity
          ON activity.user_id=i.user_id AND activity.digest_id=i.digest_id AND activity.position=i.position
        WHERE i.user_id=$1 AND d.status='succeeded' ORDER BY d.generated_at DESC,i.position LIMIT 20`)).rows,related:[]}] as const;
      if (!phrase) return [200,{rows:[],related:[]}] as const;
      const [matches,related] = await Promise.all([
        query(`WITH matches AS (
          SELECT ${cardFields},d.generated_at,
            GREATEST(${searchScore(searchable('i.headline'))},
              ${searchScore(searchable("i.headline || ' ' || i.summary"))},
              COALESCE((SELECT max(${searchScore('a.normalized_title')})
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(i.metadata->'sources')='array'
                  THEN i.metadata->'sources' ELSE '[]'::jsonb END) AS source
                JOIN articles a ON a.id::text=source->>'articleId'),0)) AS score
          FROM digest_items i JOIN digests d ON d.user_id=i.user_id AND d.id=i.digest_id
          LEFT JOIN web_story_activity activity
            ON activity.user_id=i.user_id AND activity.digest_id=i.digest_id AND activity.position=i.position
          WHERE i.user_id=$1 AND d.status='succeeded'
        )
        SELECT digest_id,position,headline,section,sources,saved FROM matches
        WHERE score >= ${minimumScore} ORDER BY score DESC,generated_at DESC,position LIMIT 20`,[...params]),
        relatedNews(db,userId,keyword),
      ]);
      return [200,{rows:matches.rows,related}] as const;
    }
    if (path === '/saved' || path === '/reading') {
      const field = path === '/saved' ? 'saved_at' : 'read_at';
      return [200,{rows:(await query(`
        SELECT ${cardFields} FROM web_story_activity activity
        JOIN digest_items i USING (user_id,digest_id,position) WHERE activity.user_id=$1 AND activity.${field} IS NOT NULL
        ORDER BY activity.${field} DESC LIMIT 30`)).rows}] as const;
    }
    if (path === '/usage') return [200,{rows:(await query(`
      SELECT provider, count(*)::text AS attempts FROM ai_usage
      WHERE user_id=$1 AND created_at >= date_trunc('month',now(),'UTC') GROUP BY provider ORDER BY provider`)).rows}] as const;
    if (path === '/conversations') return [200,{rows:(await query(`
      SELECT conversation_id, role, content, created_at FROM messages
      WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20`)).rows}] as const;
    if (path === '/admin') {
      if (!admin) return [403,{error:'FORBIDDEN'}] as const;
      const [jobs,digests] = await Promise.all([
        query('SELECT job_type,status,error_code,updated_at FROM job_runs WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 15'),
        query("SELECT id,document->>'title' AS title,generated_at,output_story_count FROM digests WHERE user_id=$1 AND status='succeeded' ORDER BY generated_at DESC LIMIT 10"),
      ]);
      return [200,{jobs:jobs.rows,digests:digests.rows}] as const;
    }
  }
  if (method !== 'POST') return [404,{error:'NOT_FOUND'}] as const;
  const body = await readJSON(request);
  if (path === '/feed') {
    if (!feed) return [503,{error:'FEED_NOT_CONFIGURED'}] as const;
    const input = z.object({topic:z.string().max(40).optional(),exclude:z.array(uuidSchema).max(400).default([])}).strict().parse(body);
    return [200,await readFeed(db,userId,new Date(),{exclude:input.exclude,...(feed.generate ? {generate:feed.generate} : {}),...(input.topic ? {topic:input.topic} : {})})] as const;
  }
  if (path === '/feed/seen') {
    const input = z.object({ids:z.array(uuidSchema).min(1).max(50)}).strict().parse(body);
    await markSeen(db,userId,input.ids,new Date());
    return [200,{ok:true}] as const;
  }
  const cardPost = cardPath.exec(path);
  if (cardPost?.[2] === '/save') {
    const input = z.object({saved:z.boolean()}).strict().parse(body);
    await setSaved(db,userId,cardPost[1]!,input.saved,new Date());
    return [200,{ok:true}] as const;
  }
  if (cardPost?.[2] === '/feedback') {
    const input = z.object({feedback:z.enum(['more','less']).nullable()}).strict().parse(body);
    await setFeedback(db,userId,cardPost[1]!,input.feedback,new Date());
    return [200,{ok:true}] as const;
  }
  if (cardPost?.[2] === '/ask') {
    const input = z.object({requestId:uuidSchema,question:z.string().trim().min(1).max(300).optional(),
      preset:z.enum(Object.keys(PRESETS) as ['simple','impact','coverage']).optional()}).strict()
      .refine(value=>Boolean(value.question) !== Boolean(value.preset)).parse(body);
    const model = feed?.model ?? (env.WEB_AI_ENABLED === 'YES' ? new OpenAIResponses(env) : undefined);
    if (!model) return [503,{error:'AI_NOT_CONFIGURED'}] as const;
    try {
      return [200,await askCard(db,model,userId,{cardId:cardPost[1]!,requestId:input.requestId,...(input.question?{question:input.question}:{}),
        ...(input.preset?{preset:input.preset}:{}),monthlyBudgetNanodollars:BigInt(/^[1-9]\d{0,12}$/.test(env.WEB_AI_MONTHLY_BUDGET_NANODOLLARS ?? '') ? env.WEB_AI_MONTHLY_BUDGET_NANODOLLARS! : '200000000'),now:new Date()})] as const;
    } catch (error) {
      if (error instanceof Error && error.message === 'DAILY_LIMIT_ASK') return [429,{error:'DAILY_LIMIT_ASK'}] as const;
      if (error instanceof Error && /BUDGET|UNSUPPORTED|MODEL_|OPENAI_|PROVIDER_/.test(error.message)) return [503,{error:'AI_TEMPORARILY_UNAVAILABLE'}] as const;
      throw error;
    }
  }
  if (path === '/news/search') {
    const input = z.object({query:newsQuery.min(1),requestId:uuidSchema}).strict().parse(body);
    const now = new Date();
    const reader = await readerContext(db,userId,now);
    const {plan,day} = reader;
    const key = await searchKey(input.query,reader.lang,reader.home);
    // ① 共享缓存、② 新闻池：都不花钱、不扣额度。
    const cached = await readSearchCache(db,userId,key,now);
    const pool = feed ? await searchPool(db,userId,input.query,reader,now) : [];
    if (cached) return [200,{...cached,source:'cache',cards:pool,related:await relatedNews(db,userId,input.query)}] as const;
    if (pool.length >= POOL_ENOUGH) return [200,{source:'pool',digestId:null,warning:null,cards:pool,related:await relatedNews(db,userId,input.query)}] as const;
    // ③ 实时搜索：扣额度。同一个 requestId 重发（网络重试）不重复扣。
    const operationId = await childOperationId(userId,'web-fresh:'+input.requestId);
    if (freshNews && !(await consumeQuota(db,userId,'search',plan,day,1,input.requestId))) return [429,{error:'DAILY_LIMIT_SEARCH',plan,cards:pool}] as const;
    const publish = async (stage:NewsSearchStage|'cached') => {
      if (preview) preview({stage,related:await relatedNews(db,userId,input.query)});
    };
    if (preview) await publish('cached');
    const result = freshNews
      ? await freshNews({userId,operationId,text:input.query,question:false,now,windowHours:24,web:true,...(preview?{progress:publish}:{})})
        .then(digest=>({digestId:digest?.id ?? null,warning:null,...(digest?{briefing:{id:digest.id,sections:digest.sections}}:{})}))
        .catch(error=>{
          if (!(error instanceof NewsNowError)) { void refundQuota(db,userId,'search',day).catch(()=>{}); throw error; }
          // 服务端问题（Brave/OpenAI 故障或预算）退回这次额度；「没找到结果」不退。
          if (error.stage === 'generation' || /^BRAVE_(HTTP|COLLECTION|RESPONSE|BUDGET)/.test(error.code)) void refundQuota(db,userId,'search',day).catch(()=>{});
          return {digestId:null,warning:error.code};
        })
      : {digestId:null,warning:'FRESH_SEARCH_NOT_CONFIGURED'};
    if ('briefing' in result && result.briefing) await writeSearchCache(db,userId,key,reader.lang,reader.home,{digestId:null,warning:null,briefing:result.briefing},now)
      .catch(()=>{ console.error('SEARCH_CACHE_WRITE_FAILED'); });
    return [200,{...result,source:'live',cards:pool,related:await relatedNews(db,userId,input.query)}] as const;
  }
  if (path === '/preferences/propose') {
    const input = z.object({preferences:preferencesSchema,version:z.number().int().positive()}).parse(body);
    return [200,await proposePreferences(db,userId,input.preferences,undefined,input.version)] as const;
  }
  if (path === '/preferences/decide') {
    const input = z.object({id:uuidSchema,decision:z.enum(['confirm','cancel'])}).parse(body);
    return [200,await decideProposal(db,userId,input.id,input.decision)] as const;
  }
  if (path === '/story/read' || path === '/story/save') {
    const input = story.extend({saved:z.boolean().optional()}).parse(body);
    await ownedStory(db,userId,input.digestId,input.position);
    if (path === '/story/read') await query(`INSERT INTO web_story_activity(user_id,digest_id,position,read_at)
      VALUES($1,$2,$3,now()) ON CONFLICT(user_id,digest_id,position) DO UPDATE SET read_at=now()`,[input.digestId,input.position]);
    else await query(`INSERT INTO web_story_activity(user_id,digest_id,position,saved_at)
      VALUES($1,$2,$3,CASE WHEN $4::bool THEN now() ELSE NULL END)
      ON CONFLICT(user_id,digest_id,position) DO UPDATE SET saved_at=EXCLUDED.saved_at`,[input.digestId,input.position,input.saved === true]);
    return [200,{ok:true}] as const;
  }
  if (path === '/story/feedback') {
    const input = story.extend({direction:z.enum(['more','less'])}).parse(body);
    await recordStoryFeedback(db,userId,input.digestId,input.position,input.direction,new Date());
    return [200,{ok:true}] as const;
  }
  if (path === '/ask') {
    const input = story.extend({question:z.string().trim().min(1).max(500)}).parse(body);
    if (env.WEB_AI_ENABLED !== 'YES') return [503,{error:'AI_NOT_CONFIGURED'}] as const;
    const askNow = new Date();
    const askPlan = await userPlan(db,userId,askNow);
    const askDay = localDay(askNow,(await readPreferences(db,userId)).document.timezone);
    if (!(await consumeQuota(db,userId,'ask',askPlan,askDay))) return [429,{error:'DAILY_LIMIT_ASK',plan:askPlan}] as const;
    const limits = modelLimitsSchema.parse({maxInputTokens:12000,maxOutputTokens:2000,
      monthlyBudgetNanodollars:BigInt(env.WEB_AI_MONTHLY_BUDGET_NANODOLLARS ?? '0'),budgetScope:'conversation'});
    const reply = await explain(db,new OpenAIResponses(env),limits,userId,input.digestId,input.position,input.question,new Date())
      .catch(async error => { await refundQuota(db,userId,'ask',askDay).catch(()=>{}); throw error; });
    if (reply.kind === 'text') await asUser(db,userId,async tx => {
      const conversationId = await createConversationInTransaction(tx,userId);
      const createdAt = new Date();
      await saveMessageInTransaction(tx,userId,{conversationId,role:'user',content:input.question,createdAt});
      await saveMessageInTransaction(tx,userId,{conversationId,role:'assistant',content:reply.text,createdAt:new Date(+createdAt+1)});
    });
    return [200,reply] as const;
  }
  if (path.startsWith('/push/')) {
    const {token} = tokenShape.parse(body);
    if (path === '/push/remove') {
      await query('DELETE FROM web_push_devices WHERE user_id=$1 AND token=$2',[token]);
      return [200,{ok:true}] as const;
    }
    if (!firebasePushConfigured(env)) return [503,{error:'PUSH_NOT_CONFIGURED'}] as const;
    if (path === '/push/register') {
      const {rows} = await asUser(db,userId,async tx => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[userId]);
        return tx.query(`INSERT INTO web_push_devices(user_id,token)
          SELECT $1,$2 WHERE EXISTS(SELECT 1 FROM web_push_devices WHERE user_id=$1 AND token=$2)
            OR (SELECT count(*) FROM web_push_devices WHERE user_id=$1)<5
          ON CONFLICT(token) DO UPDATE SET updated_at=now() WHERE web_push_devices.user_id=$1 RETURNING user_id`,[userId,token]);
      });
      return rows.length ? [200,{ok:true}] as const : [409,{error:'DEVICE_LIMIT'}] as const;
    }
    if (path === '/push/test') {
      const claimed = await query(`UPDATE web_push_devices SET last_test_at=now() WHERE user_id=$1 AND token=$2
        AND (last_test_at IS NULL OR last_test_at<now()-interval '60 seconds') RETURNING user_id`,[token]);
      if (!claimed.rows.length) return [429,{error:'DEVICE_NOT_REGISTERED_OR_RATE_LIMITED'}] as const;
      const result = await firebaseSender(env)(token,true);
      if (result === 'unregistered') await query('DELETE FROM web_push_devices WHERE user_id=$1 AND token=$2',[token]);
      return result === 'sent' ? [200,{ok:true}] as const : [502,{error:'PUSH_SEND_FAILED'}] as const;
    }
  }
  return [404,{error:'NOT_FOUND'}] as const;
}

/** 日志只写路径、错误类型和代码；不写 message 原文，因为数据库错误里可能有 SQL 或私人数据。 */
export function safeErrorLog(path:string,error:unknown):string {
  const e = (error && typeof error === 'object' ? error : {}) as Record<string,unknown>;
  const pick = (value:unknown) => typeof value === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(value) ? value : undefined;
  return 'WEB_API_FAILED '+JSON.stringify({path:path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi,':id'),name:pick(e.name),
    code:pick(e.code) ?? pick(e.message),table:pick(e.table),column:pick(e.column),routine:pick(e.routine)});
}

export type WebIdentity = {uid:string;emailVerified:boolean};
const searchStreamType = 'application/x-ndjson';

function streamSearch(headers:Headers,run:(preview:SearchPreview)=>Promise<readonly [number,unknown]>,close:()=>Promise<void>) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (data:unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode(JSON.stringify(data)+'\n'));
      };
      void (async()=>{
        try {
          const [,result] = await run(event=>send({type:'preview',...event}));
          send({type:'result',result});
        } catch (error) {
          const invalid = error instanceof z.ZodError || (error instanceof Error && error.message === 'INVALID_BODY');
          if (!invalid) console.error(safeErrorLog('/news/search',error));
          send({type:'result',result:{error:invalid?'INVALID_INPUT':'SERVICE_UNAVAILABLE'}});
        } finally {
          await close().catch(()=>{});
          if (!cancelled) controller.close();
        }
      })();
    },
    cancel() { cancelled = true; },
  });
  headers.set('Content-Type',searchStreamType+'; charset=utf-8');
  return new Response(body,{headers});
}

/**
 * /api/web/* 的入口。调用前 auth.ts 已确认登录状态；这里负责：
 * 1. 只接受来自网站本身（appOrigin）的请求；
 * 2. 把 Neon Auth 用户映射成数据库用户（首次登录自动建档）；
 * 3. 打开 news_runtime 数据库连接，交给 webRoute 处理具体路径。
 */
export async function webRequest(request:Request,env:ProductionEnv,appOrigin:string,readIdentity:()=>Promise<WebIdentity|null>,
  localDb?:Database,freshNews?:NewsNowHandler,feed?:FeedServices):Promise<Response> {
  const headers = new Headers({'Cache-Control':'no-store'});
  const json = (status:number,value:unknown) => Response.json(value,{status,headers});
  const origin = request.headers.get('origin');
  if (origin && origin !== appOrigin) return json(403,{error:'ORIGIN_NOT_ALLOWED'});
  if (!localDb && !env.DATABASE_URL) return json(503,{error:'WEB_NOT_CONFIGURED'});
  try {
    const identity = await readIdentity();
    if (!identity) return json(401,{error:'SIGN_IN_REQUIRED'});
    const admin = adminList.parse(JSON.parse(env.WEB_ADMIN_USER_IDS?.trim() || '[]')).includes(identity.uid);
    const {db,close} = localDb ? {db:localDb,close:async()=>{}} : neonDatabase(env.DATABASE_URL!,'news_runtime');
    let streamOwnsConnection = false;
    try {
      const userId = await provisionWebUser(db,env.NEON_AUTH_BASE_URL!.trim().replace(/\/+$/,''),identity.uid);
      const path = new URL(request.url).pathname.slice('/api/web'.length);
      if (path==='/news/search' && request.method==='POST' && request.headers.get('accept')===searchStreamType) {
        const response = streamSearch(headers,preview=>webRoute(request,path,db,{userId,admin},env,freshNews,preview,feed),close);
        streamOwnsConnection = true;
        return response;
      }
      const [status,result] = await webRoute(request,path,db,{userId,admin},env,freshNews,undefined,feed);
      return json(status,result);
    } finally { if (!streamOwnsConnection) await close(); }
  } catch (error) {
    if (error instanceof z.ZodError || (error instanceof Error && error.message === 'INVALID_BODY')) return json(400,{error:'INVALID_INPUT'});
    if (error instanceof DomainError) return json(error.code === 'NOT_FOUND' ? 404 : error.code === 'FORBIDDEN' ? 403 : 409,{error:error.code});
    console.error(safeErrorLog(new URL(request.url).pathname,error));
    return json(503,{error:'SERVICE_UNAVAILABLE'});
  }
}
