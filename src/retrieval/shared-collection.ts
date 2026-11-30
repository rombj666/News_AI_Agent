import type { Database } from '../db/database.js';
import { systemClock,type Clock,type NewsRetriever } from '../domain/ports.js';
import { collectNews, type CollectionLimits, type CollectionRequest } from './collect.js';
import { requestHash,childOperationId } from '../domain/hash.js';
import type { PublicationVerificationOptions } from './publisher-access.js';

export type CollectionSource={retriever:NewsRetriever;request:Omit<CollectionRequest,'runId'|'since'|'userId'>;limits?:CollectionLimits;publicationVerification?:PublicationVerificationOptions};
export type CollectionSummary={provider:string;status:string;runId?:string;failureCode?:string;fetched?:number};
export async function sharedCollection(db:Database,sources:CollectionSource[],now:Date,signal?:AbortSignal,clock:Clock=systemClock,historyDays?:number):Promise<CollectionSummary[]> {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(new Error('COLLECTION_DEADLINE_EXCEEDED')),8*60000);
  try{return await collectBatch(db,sources,now,AbortSignal.any([controller.signal,...(signal?[signal]:[])]),clock,historyDays);}
  finally{clearTimeout(timer);}
}

async function collectBatch(db:Database,sources:CollectionSource[],now:Date,signal:AbortSignal,clock:Clock,historyDays:number|undefined):Promise<CollectionSummary[]> {
  if(!Number.isFinite(+now)||sources.length>100)throw Error('COLLECTION_BATCH_INVALID');
  if(sources.some(s=>'userId' in s.request))throw Error('PRIVATE_COLLECTION_NOT_SHARED');
  const hour=new Date(Math.floor(+now/3600000)*3600000);
  const descriptors=sources.map(s=>({provider:s.retriever.provider,request:s.request}));
  const entries=await Promise.all(sources.map(async(source,i)=>({source,key:await requestHash(descriptors[i])})));
  entries.sort((a,b)=>a.key.localeCompare(b.key));
  if(new Set(entries.map(e=>e.key)).size!==entries.length)throw Error('DUPLICATE_COLLECTION_SOURCE');
  const key=await requestHash({hour:hour.toISOString(),sources:entries.map(e=>e.key),...(historyDays ? {historyDays} : {})});
  const token=crypto.randomUUID(),claimedAt=clock.now();
  const claim=await db.transaction(async tx=>{
    const legacyKey=await requestHash({hour:hour.toISOString(),sources:descriptors});
    const legacy=historyDays ? undefined : (await tx.query<{status:string;results:CollectionSummary[]}>(
      'SELECT status,results FROM scheduled_collection_batches WHERE batch_key=$1 AND lease_token IS NULL',[legacyKey])).rows[0];
    if(legacy)return {id:'',results:legacy.status==='completed'?legacy.results:
      [{provider:'shared',status:'failed',failureCode:'LEGACY_COLLECTION_OUTCOME_UNKNOWN'}]};
    const inserted=await tx.query<{id:string}>(`INSERT INTO scheduled_collection_batches(batch_key,started_at,status,lease_token,lease_expires_at)
      VALUES($1,$2,'running',$3,$4) ON CONFLICT DO NOTHING RETURNING id`,[key,claimedAt.toISOString(),token,new Date(+claimedAt+120000).toISOString()]);
    if(inserted.rows[0]) return {id:inserted.rows[0].id,results:null};
    const prior=(await tx.query<{id:string;results:CollectionSummary[];status:string;lease_expires_at:Date|null;started_at:Date}>(
      'SELECT id,results,status,lease_expires_at,started_at FROM scheduled_collection_batches WHERE batch_key=$1 FOR UPDATE',[key])).rows[0]!;
    if(prior.status!=='running')return {id:prior.id,results:prior.results};
    if(+(prior.lease_expires_at??new Date(+prior.started_at+120000))>+claimedAt)
      return {id:prior.id,results:[{provider:'shared',status:'running',failureCode:'COLLECTION_IN_PROGRESS'}]};
    await tx.query('UPDATE scheduled_collection_batches SET lease_token=$2,lease_expires_at=$3 WHERE id=$1',[prior.id,token,new Date(+claimedAt+120000).toISOString()]);
    return {id:prior.id,results:null};
  });
  if(claim.results) return claim.results;
  const results:CollectionSummary[]=[];
  const batchSize = historyDays && entries.every(entry=>entry.source.retriever.provider==='rss') ? 4 : 1;
  for(let start=0;start<entries.length;start+=batchSize) {
    const group = entries.slice(start,start+batchSize);
    if(signal.aborted) {results.push({provider:group[0]!.source.retriever.provider,status:'running',failureCode:'STOPPED'});break;}
    const renewed=await db.query(`UPDATE scheduled_collection_batches SET lease_expires_at=$3
      WHERE id=$1 AND lease_token=$2 RETURNING id`,[claim.id,token,new Date(+clock.now()+120000).toISOString()]);
    if(!renewed.rows.length)return [{provider:'shared',status:'running',failureCode:'COLLECTION_LEASE_LOST'}];
    const updates = await Promise.all(group.map(async ({source,key:sourceKey}):Promise<CollectionSummary>=>{
      // Stable IDs survive a crash between a paid request and batch settlement.
      const runId=await childOperationId(claim.id,sourceKey);
      try {
        const result=await collectNews(db,source.retriever,{...source.request,runId,since:new Date(+hour-(historyDays ?? 1)*86400000)},
          {...(source.limits?{limits:source.limits}:{}),...(source.publicationVerification?{publicationVerification:source.publicationVerification}:{}),
            ...(historyDays && source.retriever.provider==='rss'?{timeoutMs:4500}:{}),clock,signal});
        return {provider:source.retriever.provider,status:result.status,runId:result.id,fetched:result.number_fetched};
      } catch {return {provider:source.retriever.provider,status:'failed',failureCode:'COLLECTION_FAILED_OR_BUDGET_REJECTED'};}
    }));
    results.push(...updates);
  }
  const pending=results.some(r=>r.status==='running');
  await db.query(`UPDATE scheduled_collection_batches SET results=$2::jsonb,status=$3,completed_at=$4,
    lease_expires_at=$6 WHERE id=$1 AND lease_token=$5`,
    [claim.id,JSON.stringify(results),pending?'running':'completed',pending?null:clock.now().toISOString(),token,clock.now().toISOString()]);
  return results;
}
