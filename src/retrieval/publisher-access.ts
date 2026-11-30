import { z } from 'zod';
import { publisherArticleUrl } from './publication-metadata.js';
import { RetrievalError } from './http.js';

export const PUBLISHER_AGENT='PersonalNewsAgent';
export const publisherPolicySchema=z.object({
  origin:z.string().max(253).refine(v=>{try{const u=publisherArticleUrl(v);return u.origin===v;}catch{return false;}}),
  approvalReference:z.string().trim().min(1).max(512),
  approvedUntil:z.iso.datetime({offset:true}),
  cacheAllowed:z.boolean(),
}).strict();
export type PublisherPolicy=z.infer<typeof publisherPolicySchema>;
export type MetadataResponse={status:number;contentType:string;cacheControl:string;robotsTag:string;text:string};
// Implementations MUST pin DNS-validated public addresses, verify TLS for the
// original hostname, forbid redirects, and stop after HEAD metadata / byte cap.
export interface PublisherTransport {
  read(url:string,kind:'robots'|'head',signal:AbortSignal):Promise<MetadataResponse>;
}
export type PublicationVerificationOptions={policies:PublisherPolicy[];transport?:PublisherTransport};

export function publicationPolicies(env:Record<string,string|undefined>):PublisherPolicy[] {
  try {
    const rows=z.array(publisherPolicySchema).max(100).parse(JSON.parse(env.PUBLISHER_DATE_POLICIES_JSON??'[]'));
    if(new Set(rows.map(r=>r.origin)).size!==rows.length)throw Error();
    return rows;
  }catch{throw new RetrievalError('PUBLISHER_POLICIES_INVALID');}
}

export function robotsPermits(text:string,url:URL):boolean {
  if(new TextEncoder().encode(text).length>32768)return false;
  type Group={agents:string[];rules:{allow:boolean;path:string}[];restricted:boolean};
  const groups:Group[]=[];let current:Group|null=null,hasRules=false;
  for(const line of text.split(/\r?\n/)) {
    const clean=line.split('#')[0]!.trim();if(!clean)continue;
    const colon=clean.indexOf(':');if(colon<0)return false;
    const name=clean.slice(0,colon).trim().toLowerCase(),value=clean.slice(colon+1).trim();
    if(name==='user-agent') {
      if(!/^(\*|[a-z0-9_-]+)$/i.test(value))return false;
      if(!current||hasRules){current={agents:[],rules:[],restricted:false};groups.push(current);hasRules=false;}
      current.agents.push(value.toLowerCase());
    }else if(current) {
      hasRules=true;
      if(name==='allow'||name==='disallow'){if(value){if(!value.startsWith('/')||value.length>2048||/[^\x21-\x7e]|%/.test(value)||current.rules.length>=128)return false;current.rules.push({allow:name==='allow',path:value});}}
      else if(['crawl-delay','request-rate'].includes(name))current.restricted=true;
    }
  }
  const specificity=(g:Group)=>Math.max(-1,...g.agents.map(a=>a==='*'?0:a&&PUBLISHER_AGENT.toLowerCase().includes(a)?a.length:-1));
  const best=Math.max(-1,...groups.map(specificity));
  const selected=groups.filter(g=>best>=0&&specificity(g)===best);
  if(selected.some(g=>g.restricted))return false;
  const path=url.pathname+url.search;
  const matches=selected.flatMap(g=>g.rules).filter(r=>{
    const anchored=r.path.endsWith('$'),p=anchored?r.path.slice(0,-1):r.path;
    // Literal segments avoid regex backtracking on hostile wildcard rules.
    const parts=p.split('*');
    if(!path.startsWith(parts[0]!))return false;
    if(parts.length===1)return !anchored||path===p;
    let cursor=parts[0]!.length;
    for(const part of parts.slice(1,-1)){const at=path.indexOf(part,cursor);if(at<0)return false;cursor=at+part.length;}
    const last=parts.at(-1)!;
    return anchored?path.endsWith(last)&&path.length-last.length>=cursor:path.indexOf(last,cursor)>=0;
  }).sort((a,b)=>b.path.replace(/[*$]/g,'').length-a.path.replace(/[*$]/g,'').length||Number(b.allow)-Number(a.allow));
  return matches[0]?.allow??true;
}
