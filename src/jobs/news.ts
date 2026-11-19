import { z } from 'zod';
import { asUser,type Database } from '../db/database.js';
import { uuidSchema } from '../domain/preferences.js';
import { requestHash,childOperationId } from '../domain/hash.js';
import { systemClock,type Clock,type LanguageModel } from '../domain/ports.js';
import { sharedCollection,type CollectionSource } from '../scheduling/collection.js';
import { refreshQuality } from '../quality/service.js';
import { rankStories,fitRankingCandidates } from '../ai/ranking.js';
import { ModelError } from '../ai/openai.js';
import type { ModelLimits } from '../ai/metered.js';
import { readPreferences } from '../services/preferences.js';
import { generateDigest,readDigest } from '../digest/service.js';
import { recoverGeneration } from './recovery.js';
import type { Digest } from '../digest/types.js';

export type BackendNewsDeps={db:Database;collector:Database;quality:Database;model:LanguageModel;
  sources:CollectionSource[];rankingLimits:ModelLimits;digestLimits:ModelLimits;clock?:Clock};
const inputSchema=z.object({userId:uuidSchema,operationId:uuidSchema,now:z.date(),
  deadlineMs:z.number().int().min(1).max(8*60000).default(8*60000)}).strict();
export type BackendNewsRequest=z.input<typeof inputSchema>;
type Result={digestId:string|null};

// Internal background service for UUID users of any future channel. No HTTP
// handler, channel identity, notification or delivery side effect is introduced.
export async function runBackendNews(deps:BackendNewsDeps,raw:BackendNewsRequest,externalSignal?:AbortSignal):Promise<Digest|null> {
  const input=inputSchema.parse(raw),{userId,operationId,now}=input;
  if(!Number.isFinite(+now))throw new ModelError('BACKEND_TIME_INVALID');
  const clock=deps.clock??systemClock;
  const key=await requestHash({now:now.toISOString(),sources:deps.sources.map(s=>({provider:s.retriever.provider,request:s.request}))});
  await recoverGeneration(deps.db,userId,clock.now());
  const lease=crypto.randomUUID();
  const prior=await asUser(deps.db,userId,async tx=>{
    if(!(await tx.query("SELECT id FROM users WHERE id=$1 AND status='active'",[userId])).rows.length)throw new ModelError('BACKEND_USER_NOT_READY');
    const inserted=await tx.query(`INSERT INTO job_runs(id,user_id,job_type,occurrence_key,status,request_key,attempts,created_at,updated_at,lease_expires_at,result)
      VALUES($1::uuid,$2,'backend_news',$1::text,'running',$3,1,$4,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
      [operationId,userId,key,clock.now().toISOString(),new Date(+clock.now()+input.deadlineMs+60000).toISOString(),JSON.stringify({lease})]);
    if(inserted.rows.length)return null;
    const job=(await tx.query<{request_key:string;status:string;result:Result&{lease?:string};lease_expires_at:Date|null}>(
      'SELECT request_key,status,result,lease_expires_at FROM job_runs WHERE id=$1 AND user_id=$2 FOR UPDATE',[operationId,userId])).rows[0];
    if(!job||job.request_key!==key)throw new ModelError('BACKEND_OPERATION_CONFLICT');
    if(job.status==='succeeded')return job.result;
    if(job.status==='running'&&job.lease_expires_at&&+job.lease_expires_at>+clock.now())throw new ModelError('BACKEND_IN_PROGRESS');
    // Child IDs are stable. Resume only after lease expiry; attempted unknown
    // children fail closed, successful children replay without another charge.
    if(job.status==='failed'||job.status==='uncertain') {
      const children=await tx.query('SELECT id FROM job_runs WHERE user_id=$1 AND id=ANY($2::uuid[])',
        [userId,[await childOperationId(operationId,'ranking'),await childOperationId(operationId,'digest')]]);
      if(children.rows.length||job.status==='uncertain')throw new ModelError('BACKEND_ALREADY_ATTEMPTED');
    }
    await tx.query(`UPDATE job_runs SET status='running',attempts=attempts+1,lease_expires_at=$3,result=$4::jsonb,updated_at=$5 WHERE id=$1 AND user_id=$2`,
      [operationId,userId,new Date(+clock.now()+input.deadlineMs+60000).toISOString(),JSON.stringify({lease}),clock.now().toISOString()]);
    return null;
  });
  if(prior)return prior.digestId?readDigest(deps.db,userId,prior.digestId):null;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(new ModelError('BACKEND_DEADLINE_EXCEEDED')),input.deadlineMs);
  const signal=AbortSignal.any([controller.signal,...(externalSignal?[externalSignal]:[])]);
  let stage='admission';
  const settle=(status:string,result:Result|null,error:string|null)=>asUser(deps.db,userId,async tx=>{
    const saved=await tx.query(
    `UPDATE job_runs SET status=$3,result=$4::jsonb,error_code=$5,updated_at=$6
     WHERE id=$1 AND user_id=$2 AND status='running' AND result->>'lease'=$7 RETURNING id`,
    [operationId,userId,status,JSON.stringify(result),error,clock.now().toISOString(),lease]);
    if(!saved.rows.length)throw new ModelError('BACKEND_LEASE_LOST');
  });
  try {
    signal.throwIfAborted();
    for(const provider of ['openai',...(deps.sources.some(s=>s.retriever.provider==='brave')?['brave']:[])]) {
      const policy=await deps.db.query<{enabled:boolean}>('SELECT provider_policy_enabled($1) AS enabled',[provider]);
      if(!policy.rows[0]?.enabled)throw new ModelError('PROVIDER_POLICY_REQUIRED');
    }
    stage='retrieval';
    const retrieval=await sharedCollection(deps.collector,deps.sources,now,signal,clock);
    signal.throwIfAborted();
    if(retrieval.some(r=>r.status==='running'))throw new ModelError('SHARED_COLLECTION_IN_PROGRESS');
    stage='quality';
    const quality=await refreshQuality(deps.quality,now);
    signal.throwIfAborted();
    if(!quality.candidates.length){await settle('succeeded',{digestId:null},null);return null;}
    const prefs=await readPreferences(deps.db,userId);
    quality.candidates=fitRankingCandidates(quality.candidates,prefs.document,deps.rankingLimits);
    stage='ranking';
    const rankingId=await childOperationId(operationId,'ranking');
    const priorRanking=await asUser(deps.db,userId,tx=>tx.query<{status:string}>("SELECT status FROM job_runs WHERE id=$1 AND user_id=$2",[rankingId,userId]));
    // Reuse saved classification with its original evidence version after an
    // interrupted orchestration; do not hash a new snapshot into a paid retry.
    if(priorRanking.rows.length&&priorRanking.rows[0]!.status!=='succeeded')throw new ModelError('RANKING_OPERATION_ALREADY_ATTEMPTED');
    if(!priorRanking.rows.length)await rankStories(deps.db,deps.model,userId,rankingId,quality,deps.rankingLimits,clock.now(),{signal});
    signal.throwIfAborted();
    stage='digest';
    const result=await generateDigest(deps.db,deps.model,{userId,operationId:await childOperationId(operationId,'digest'),
      rankingOperationIds:[rankingId],periodStart:new Date(+now-86400000),periodEnd:now},deps.digestLimits,{},clock.now(),signal);
    await settle('succeeded',{digestId:result.digest?.id??null},null);
    return result.digest;
  } catch(error) {
    const code=error instanceof ModelError?error.code:signal.aborted?'BACKEND_DEADLINE_EXCEEDED':`BACKEND_${stage.toUpperCase()}_FAILED`;
    const unknown=await asUser(deps.db,userId,async tx=>tx.query(`SELECT id FROM ai_usage WHERE user_id=$1
      AND operation_id=ANY($2::uuid[]) AND estimated_cost_nanodollars IS NULL`,
      [userId,[await childOperationId(operationId,'ranking'),await childOperationId(operationId,'digest')]]));
    await settle(unknown.rows.length?'uncertain':'failed',null,code);
    throw new ModelError(code);
  } finally{clearTimeout(timer);}
}

// Bounded caller-selected UUID batch. Each invocation has an absolute deadline;
// it is intended for Cron/long-lived workers, never short HTTP waitUntil work.
export async function runBackendBatch(deps:BackendNewsDeps,requests:BackendNewsRequest[],deadline:Date) {
  if(requests.length>100||!Number.isFinite(+deadline)||+deadline>Date.now()+8*60000)throw new ModelError('BACKEND_BATCH_INVALID');
  const results:{userId:string;status:string;digestId?:string}[]=[];
  for(const request of requests) {
    const remaining=+deadline-Date.now();if(remaining<=0)break;
    try {
      const digest=await runBackendNews(deps,{...request,deadlineMs:Math.min(request.deadlineMs??8*60000,remaining)});
      results.push({userId:request.userId,status:digest?'completed':'no_fresh',...(digest?{digestId:digest.id}:{})});
    }catch{results.push({userId:request.userId,status:'failed'});}
  }
  return results;
}
