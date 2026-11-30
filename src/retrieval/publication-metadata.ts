import { canonicalUrl,parseDate } from './normalize.js';
import type { PublicationEvidence } from '../domain/publication.js';
import { RetrievalError,publicHttpsUrl } from './http.js';

export const MAX_HEAD_BYTES=65536;

export function publicationTime(value:unknown,now:Date,earliest=+now-86400000):string|null {
  if(typeof value!=='string'||value.length>100)return null;
  const raw=value.trim();
  // Date-only and timezone-free values cannot establish a publication instant.
  if(!/(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})|\d{2}:\d{2}(?::\d{2})?\s+(?:GMT|UTC|[+-]\d{4}))$/i.test(raw))return null;
  const parsed=parseDate(raw);
  if(!parsed||Date.parse(parsed)>+now||Date.parse(parsed)<earliest)return null;
  return parsed;
}

export function publisherArticleUrl(value:string):URL {
  const url=publicHttpsUrl(value);
  // No signed/private query tokens, literal IPs, URL credentials or alternate ports.
  if(url.search||url.hash||url.hostname.endsWith('.')||url.href.length>2048)throw new RetrievalError('PUBLISHER_URL_UNSAFE');
  return url;
}

function decode(value:string):string {
  return value.replace(/&(?:amp|quot|apos|lt|gt);|&#(?:x[0-9a-f]+|\d+);/gi,entity=>{
    const named:Record<string,string>={'&amp;':'&','&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>'};
    const hit=named[entity.toLowerCase()];if(hit)return hit;
    const hex=entity[2]?.toLowerCase()==='x',n=parseInt(entity.slice(hex?3:2,-1),hex?16:10);
    return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'';
  });
}

// A small fail-closed tokenizer for HEAD metadata only. No scripts, entities,
// external contexts, body text or publisher-provided code are executed.
function headTags(html:string) {
  if(new TextEncoder().encode(html).length>MAX_HEAD_BYTES)throw new RetrievalError('PUBLISHER_HEAD_TOO_LARGE');
  const tags:{name:string;attrs:Record<string,string>;text:string}[]=[];
  let i=0,inHead=false,closed=false;
  while(i<html.length) {
    const start=html.indexOf('<',i);if(start<0)break;
    if(html.startsWith('<!--',start)){const end=html.indexOf('-->',start+4);if(end<0)throw new RetrievalError('PUBLISHER_HEAD_INVALID');i=end+3;continue;}
    let end=start+1,quote='';
    for(;end<html.length;end++) {const c=html[end]!;if(quote){if(c===quote)quote='';}else if(c==='"'||c==="'")quote=c;else if(c==='>')break;}
    if(end===html.length)throw new RetrievalError('PUBLISHER_HEAD_INVALID');
    const raw=html.slice(start+1,end),match=/^\s*(\/?)\s*([a-z][a-z0-9:-]*)\b/i.exec(raw);
    i=end+1;if(!match)continue;
    const closing=!!match[1],name=match[2]!.toLowerCase();
    if(name==='head'){if(closing){closed=true;break;}if(inHead)throw new RetrievalError('PUBLISHER_HEAD_INVALID');inHead=true;continue;}
    if(name==='body')break;
    if(!inHead)continue;
    if(['template','noscript','iframe','base'].includes(name))throw new RetrievalError('PUBLISHER_HEAD_UNSUPPORTED');
    if(closing)continue;
    const attrs:Record<string,string>={};
    const rest=raw.slice(match[0].length);
    const attribute=/([^\s=/>]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let a:RegExpExecArray|null;
    while((a=attribute.exec(rest))) {
      const key=a[1]!.toLowerCase();
      if(Object.hasOwn(attrs,key))throw new RetrievalError('PUBLISHER_ATTRIBUTE_CONFLICT');
      attrs[key]=decode(a[2]??a[3]??a[4]??'');
      if(Object.keys(attrs).length>40)throw new RetrievalError('PUBLISHER_HEAD_INVALID');
    }
    if(name==='script'||name==='style'||name==='title') {
      const close=new RegExp(`</${name}\\s*>`,'gi');close.lastIndex=i;
      const found=close.exec(html);if(!found)throw new RetrievalError('PUBLISHER_HEAD_INVALID');
      const text=html.slice(i,found.index);i=close.lastIndex;
      if(name==='script'&&attrs.type?.toLowerCase()==='application/ld+json')tags.push({name,attrs,text});
    }else if(name==='link'||name==='meta')tags.push({name,attrs,text:''});
    if(tags.length>128)throw new RetrievalError('PUBLISHER_HEAD_TOO_COMPLEX');
  }
  if(!inHead||!closed)throw new RetrievalError('PUBLISHER_HEAD_INCOMPLETE');
  return tags;
}

export function publisherMetadata(head:string,target:string,now:Date):PublicationEvidence|null {
  const url=publisherArticleUrl(target),tags=headTags(head);
  const same=(value:string)=>{try{return canonicalUrl(new URL(value,url).href)===canonicalUrl(target);}catch{return false;}};
  const identities=tags.filter(t=>t.name==='link'&&t.attrs.rel?.toLowerCase().split(/\s+/).includes('canonical'))
    .map(t=>t.attrs.href??'').concat(tags.filter(t=>t.name==='meta'&&t.attrs.property?.toLowerCase()==='og:url').map(t=>t.attrs.content??''));
  if(!identities.length||identities.some(x=>!same(x)))throw new RetrievalError('PUBLISHER_ARTICLE_MISMATCH');
  if(tags.some(t=>t.name==='meta'&&/^(robots|personalnewsagent)$/i.test(t.attrs.name??'')
    &&/\b(noindex|noarchive|nosnippet|noai|none)\b/i.test(t.attrs.content??'')))throw new RetrievalError('PUBLISHER_ACCESS_RESTRICTED');
  const evidence:PublicationEvidence[]=[];
  const add=(method:PublicationEvidence['method'],field:string,value:unknown)=>{
    const publishedAt=publicationTime(value,now);
    if(!publishedAt)throw new RetrievalError('PUBLISHER_DATE_UNUSABLE');
    evidence.push({method,field,value:String(value),sourceUrl:target,articleUrl:canonicalUrl(target),publishedAt,verifiedAt:now.toISOString()});
  };
  let nodes=0;
  const schemaContext=(value:unknown):boolean=>{
    if(Array.isArray(value))return value.length>0&&value.every(schemaContext);
    if(value&&typeof value==='object'){const object=value as Record<string,unknown>;return Object.keys(object).length===1&&schemaContext(object['@vocab']);}
    return typeof value==='string'&&/^https?:\/\/schema\.org\/?$/.test(value);
  };
  const visit=(node:unknown,depth:number,inSchema=false)=>{
    if(++nodes>256||depth>12)throw new RetrievalError('PUBLISHER_HEAD_TOO_COMPLEX');
    if(Array.isArray(node)){for(const entry of node)visit(entry,depth+1,inSchema);return;}
    if(!node||typeof node!=='object')return;
    const n=node as Record<string,unknown>,types=Array.isArray(n['@type'])?n['@type']:[n['@type']];
    const context=Object.hasOwn(n,'@context')?schemaContext(n['@context']):inSchema;
    if(context&&types.some(t=>['Article','NewsArticle','https://schema.org/Article','https://schema.org/NewsArticle'].includes(String(t)))) {
      const identity=(v:unknown):string|null=>typeof v==='string'?v:v&&typeof v==='object'&&typeof (v as Record<string,unknown>)['@id']==='string'?(v as Record<string,string>)['@id']!:null;
      const ids=[identity(n.url),identity(n.mainEntityOfPage)].filter((x):x is string=>x!==null);
      if(!ids.length){const id=identity(n['@id']);if(id)ids.push(id);}
      if(ids.length&&ids.every(same)&&Object.hasOwn(n,'datePublished'))add('jsonld','datePublished',n.datePublished);
    }
    // Only graph/top-level article objects; never harvest nested related-story dates.
    if(n['@graph'])visit(n['@graph'],depth+1,context);
  };
  for(const tag of tags) {
    if(tag.name==='script') {let json:unknown;try{json=JSON.parse(tag.text);}catch{throw new RetrievalError('PUBLISHER_JSONLD_INVALID');}visit(json,0);}
    if(tag.name==='meta'&&tag.attrs.property?.toLowerCase()==='article:published_time')add('open_graph','article:published_time',tag.attrs.content);
  }
  if(!evidence.length)return null;
  if(new Set(evidence.map(e=>e.publishedAt)).size!==1)throw new RetrievalError('PUBLISHER_DATE_CONFLICT');
  return evidence.find(e=>e.method==='jsonld')??evidence[0]!;
}
