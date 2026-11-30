import type { Database } from '../db/database.js';
import type { Clock } from '../domain/ports.js';
import { systemClock } from '../domain/ports.js';
import type { PublicationEvidence } from '../domain/publication.js';
import { requestHash } from '../domain/hash.js';
import type { NormalizedArticle } from './normalize.js';
import { canonicalUrl } from './normalize.js';
import { publicationTime,publisherArticleUrl,publisherMetadata,MAX_HEAD_BYTES } from './publication-metadata.js';
import { publisherPolicySchema,robotsPermits,type PublicationVerificationOptions,type MetadataResponse,type PublisherPolicy } from './publisher-access.js';
import { RetrievalError } from './http.js';
import { untilAborted } from '../jobs/deadline.js';

const optionsDefault:PublicationVerificationOptions={policies:[]};

const sourceReference=(value:string)=>{const url=new URL(value);return url.origin+url.pathname;};

export function rssPublication(article:NormalizedArticle,sourceUrl:string,now:Date,sourceId?:string,earliest?:number):PublicationEvidence|null {
  const value=article.rawMetadata.published,publishedAt=publicationTime(value,now,earliest);
  if(!publishedAt||publishedAt!==article.publishedAt)return null;
  return {method:'rss',sourceUrl:sourceReference(sourceUrl),articleUrl:article.canonicalUrl,field:'published',value:String(value),publishedAt,verifiedAt:now.toISOString(),...(sourceId?{sourceId}:{})};
}

function apply(article:NormalizedArticle,evidence:PublicationEvidence):NormalizedArticle {
  return {...article,publishedAt:evidence.publishedAt,dateKind:'published',publicationProvenance:evidence,
    rawMetadata:{...article.rawMetadata,publication_verification:{status:'verified',...evidence}}};
}

function excluded(article:NormalizedArticle,reason:string):NormalizedArticle {
  return {...article,publishedAt:null,dateKind:'unknown',
    rawMetadata:{...article.rawMetadata,publication_verification:{status:'excluded',reason}}};
}

async function feedEvidence(db:Database,url:string,now:Date):Promise<PublicationEvidence|null> {
  const rows=await db.query<{feed_url:string;source_id:string;value:string|null;original_url:string}>(`SELECT s.feed_url,s.id AS source_id,ar.raw_metadata->>'published' AS value,ar.original_url
    FROM article_urls u JOIN articles a ON a.id=u.article_id JOIN article_retrievals ar ON ar.article_id=a.id
    JOIN retrieval_runs r ON r.id=ar.run_id JOIN sources s ON s.id=r.source_id
    WHERE u.canonical_url=$1 AND r.provider='rss' AND r.user_id IS NULL AND s.enabled=true
      AND r.status IN ('succeeded','partial') AND a.date_kind='published'
    ORDER BY ar.fetched_at DESC,r.id LIMIT 5`,[url]);
  const valid=rows.rows.flatMap(row=>{const date=publicationTime(row.value,now);
    try{return date&&canonicalUrl(row.original_url)===url?[{...row,date}]:[];}catch{return [];}});
  if(new Set(valid.map(r=>r.date)).size>1)throw new RetrievalError('RSS_PUBLICATION_CONFLICT');
  const row=valid[0];
  return row?{method:'rss',sourceUrl:sourceReference(row.feed_url),sourceId:row.source_id,articleUrl:url,field:'published',value:row.value!,publishedAt:row.date,verifiedAt:now.toISOString()}:null;
}

// One collection gets at most two publisher candidates / four HTTP requests,
// with no sleeps, retries or per-request head-of-line waiting behind another user.
export function publicationVerifier(db:Database,options:PublicationVerificationOptions=optionsDefault,clock:Clock=systemClock) {
  let policies:PublisherPolicy[];
  try{if(options.policies.length>100)throw Error();policies=options.policies.map(p=>publisherPolicySchema.parse(p));
    if(new Set(policies.map(p=>p.origin)).size!==policies.length)throw Error();}
  catch{throw new RetrievalError('PUBLISHER_POLICIES_INVALID');}
  let candidates=0;
  const inFlight=new Map<string,Promise<NormalizedArticle>>();
  return async(article:NormalizedArticle,parentSignal:AbortSignal):Promise<NormalizedArticle>=>{
    if(article.dateKind==='published'&&article.publishedAt)return article;
    const existing=inFlight.get(article.canonicalUrl);
    if(existing){const prior=await existing;return prior.publicationProvenance&&publicationTime(prior.publicationProvenance.value,clock.now())
      ?apply(article,prior.publicationProvenance):excluded(article,String((prior.rawMetadata.publication_verification as {reason?:string})?.reason??'PUBLISHER_UNVERIFIED'));}
    const work=(async()=>{
      const now=clock.now();let url:URL;
      try {
        parentSignal.throwIfAborted();
        const feed=await feedEvidence(db,article.canonicalUrl,now);
        if(feed)return apply(article,feed);
        url=publisherArticleUrl(canonicalUrl(article.canonicalUrl));
      }catch(error){return excluded(article,error instanceof RetrievalError&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:parentSignal.aborted?'PUBLISHER_CANCELLED':'PUBLISHER_VERIFICATION_UNAVAILABLE');}
      const policy=policies.find(p=>p.origin===url.origin);
      if(!policy||Date.parse(policy.approvedUntil)<=+now)return excluded(article,'PUBLISHER_NOT_APPROVED');
      if(!policy.cacheAllowed)return excluded(article,'PUBLISHER_CACHE_PERMISSION_REQUIRED');
      const policyKey=await requestHash(policy);
      const claim=crypto.randomUUID();
      const cached=await db.transaction(async tx=>{
        const prior=(await tx.query<{policy_key:string;status:string;evidence:PublicationEvidence|null;reason:string|null;expires_at:Date}>(
          'SELECT policy_key,status,evidence,reason,expires_at FROM publication_date_cache WHERE canonical_url=$1 FOR UPDATE',[url.href])).rows[0];
        if(prior&&prior.policy_key===policyKey&&+prior.expires_at>+now)return {owned:false,...prior};
        const inserted=await tx.query(`INSERT INTO publication_date_cache(canonical_url,policy_key,status,claim_token,expires_at)
          VALUES($1,$2,'pending',$3,$4) ON CONFLICT(canonical_url) DO UPDATE SET policy_key=$2,status='pending',claim_token=$3,
          expires_at=$4,evidence=NULL,reason=NULL WHERE publication_date_cache.expires_at<=$5
            OR (publication_date_cache.policy_key<>$2 AND publication_date_cache.status<>'pending') RETURNING canonical_url`,
          [url.href,policyKey,claim,new Date(+now+8000).toISOString(),now.toISOString()]);
        return {owned:inserted.rows.length>0,status:'pending',evidence:null,reason:null};
      });
      if(!cached.owned) {
        if(cached.status==='verified'&&cached.evidence&&publicationTime(cached.evidence.value,now)===cached.evidence.publishedAt
          &&cached.evidence.articleUrl===article.canonicalUrl)return apply(article,cached.evidence);
        return excluded(article,cached.reason??'PUBLISHER_VERIFICATION_BUSY');
      }
      let evidence:PublicationEvidence|null=null,reason='PUBLISHER_METADATA_MISSING',cacheSeconds=3600;
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(new RetrievalError('PUBLISHER_TIMEOUT')),2500);
      const signal=AbortSignal.any([parentSignal,controller.signal]);
      const finish=async()=>{
        const fresh=clock.now();
        if(evidence&&(!publicationTime(evidence.value,fresh)||Date.parse(policy.approvedUntil)<=+fresh)){evidence=null;reason='PUBLISHER_DATE_UNUSABLE';}
        const transient=['PUBLISHER_COLLECTION_LIMIT','PUBLISHER_ADMISSION_LIMIT','PUBLISHER_SAFE_TRANSPORT_UNAVAILABLE','PUBLISHER_CANCELLED'].includes(reason);
        const expiry=evidence?Math.min(+fresh+cacheSeconds*1000,Date.parse(evidence.publishedAt)+86400000,Date.parse(policy.approvedUntil)):+fresh+(transient?0:300000);
        const saved=await db.query(`UPDATE publication_date_cache SET status=$3,evidence=$4::jsonb,reason=$5,expires_at=$6
          WHERE canonical_url=$1 AND claim_token=$2 AND status='pending' RETURNING canonical_url`,
          [url.href,claim,evidence?'verified':'rejected',evidence?JSON.stringify(evidence):null,evidence?null:reason,new Date(expiry).toISOString()]);
        if(!saved.rows.length){evidence=null;reason='PUBLISHER_VERIFICATION_LEASE_LOST';}
      };
      try {
        if(!options.transport)throw new RetrievalError('PUBLISHER_SAFE_TRANSPORT_UNAVAILABLE');
        if(candidates++>=2)throw new RetrievalError('PUBLISHER_COLLECTION_LIMIT');
        const read=async(target:string,kind:'robots'|'head'):Promise<MetadataResponse>=>{
          signal.throwIfAborted();
          if(Date.parse(policy.approvedUntil)<=+clock.now())throw new RetrievalError('PUBLISHER_PERMISSION_EXPIRED');
          const slot=await db.transaction(async tx=>{
            await tx.query('SELECT pg_advisory_xact_lock(74102925)');
            const counts=(await tx.query<{total:number;origin:number;active:number;origin_active:number}>(`SELECT
              count(*) FILTER(WHERE started_at>clock_timestamp()-interval '1 minute')::integer AS total,
              count(*) FILTER(WHERE origin=$1 AND started_at>clock_timestamp()-interval '1 minute')::integer AS origin,
              count(*) FILTER(WHERE NOT finished AND expires_at>clock_timestamp())::integer AS active,
              count(*) FILTER(WHERE origin=$1 AND NOT finished AND expires_at>clock_timestamp())::integer AS origin_active
              FROM publisher_metadata_requests WHERE started_at>clock_timestamp()-interval '1 minute'`,[url.origin])).rows[0]!;
            if(counts.total>=20||counts.origin>=6||counts.active>=2||counts.origin_active>=1)return null;
            return (await tx.query<{id:string}>(`INSERT INTO publisher_metadata_requests(origin,expires_at)
              VALUES($1,clock_timestamp()+interval '3 seconds') RETURNING id`,[url.origin])).rows[0]!.id;
          });
          if(!slot)throw new RetrievalError('PUBLISHER_ADMISSION_LIMIT');
          let ended=true;
          try {
            signal.throwIfAborted();
            if(Date.parse(policy.approvedUntil)<=+clock.now())throw new RetrievalError('PUBLISHER_PERMISSION_EXPIRED');
            ended=false;
            const result=await untilAborted(()=>options.transport!.read(target,kind,signal),signal);
            ended=true;
            if((result.status!==200&&(kind!=='head'||result.status!==206))
              ||!(kind==='head'?/^text\/html\b/i:/^text\/plain\b/i).test(result.contentType))throw new RetrievalError('PUBLISHER_ACCESS_UNAVAILABLE');
            if(new TextEncoder().encode(result.text).length>(kind==='head'?MAX_HEAD_BYTES:32768))throw new RetrievalError('PUBLISHER_RESPONSE_TOO_LARGE');
            if(/\b(noindex|noarchive|nosnippet|noai|none)\b/i.test(result.robotsTag))throw new RetrievalError('PUBLISHER_ACCESS_RESTRICTED');
            if(kind==='head') {
              if(/\b(no-cache|no-store|private)\b/i.test(result.cacheControl))throw new RetrievalError('PUBLISHER_RETENTION_RESTRICTED');
              for(const match of result.cacheControl.matchAll(/(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?(\d+)"?/gi))cacheSeconds=Math.min(cacheSeconds,Number(match[1]));
              if(cacheSeconds<=0)throw new RetrievalError('PUBLISHER_RETENTION_RESTRICTED');
            }
            return result;
          }finally{if(ended)await db.query('UPDATE publisher_metadata_requests SET finished=true WHERE id=$1',[slot]);}
        };
        const robots=await read(url.origin+'/robots.txt','robots');
        if(!robotsPermits(robots.text,url))throw new RetrievalError('PUBLISHER_ROBOTS_DENIED');
        const head=await read(url.href,'head');
        evidence=publisherMetadata(head.text,url.href,clock.now());
        if(evidence&&Date.parse(policy.approvedUntil)<=+clock.now()){evidence=null;reason='PUBLISHER_PERMISSION_EXPIRED';}
      }catch(error){reason=error instanceof RetrievalError&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:signal.aborted?'PUBLISHER_TIMEOUT':'PUBLISHER_VERIFICATION_FAILED';}
      finally{clearTimeout(timer);}
      await finish();
      return evidence?apply(article,evidence):excluded(article,reason);
    })().catch(()=>excluded(article,'PUBLISHER_VERIFICATION_UNAVAILABLE'));
    inFlight.set(article.canonicalUrl,work);
    const result=await work;
    return result.publicationProvenance&&!publicationTime(result.publicationProvenance.value,clock.now())?excluded(article,'PUBLISHER_DATE_UNUSABLE'):result;
  };
}
