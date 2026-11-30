import { lookup } from 'node:dns/promises';
import { BlockList,isIP } from 'node:net';
import { request } from 'node:https';
import { RetrievalError } from './http.js';
import { publisherArticleUrl,MAX_HEAD_BYTES } from './publication-metadata.js';
import { PUBLISHER_AGENT,type PublisherTransport } from './publisher-access.js';
import { untilAborted } from '../jobs/deadline.js';

const denied=new BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],
  ['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]] as const)denied.addSubnet(address,prefix,'ipv4');
for(const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]] as const)denied.addSubnet(address,prefix,'ipv6');
const globalV6=new BlockList();globalV6.addSubnet('2000::',3,'ipv6');

export function publicAddress(address:string):boolean {
  const kind=isIP(address);
  return kind===4?!denied.check(address,'ipv4'):kind===6&&globalV6.check(address,'ipv6')&&!denied.check(address,'ipv6');
}

export async function resolvePublisher(hostname:string,signal:AbortSignal,
  resolver:(host:string)=>Promise<{address:string;family:number}[]>=host=>lookup(host,{all:true,verbatim:true})) {
  let records:{address:string;family:number}[];
  try{records=await untilAborted(()=>resolver(hostname),signal);}
  catch{throw new RetrievalError(signal.aborted?'PUBLISHER_TIMEOUT':'PUBLISHER_DNS_UNAVAILABLE');}
  if(!records.length||records.length>32||records.some(r=>!publicAddress(r.address)||r.family!==isIP(r.address)))throw new RetrievalError('PUBLISHER_DNS_UNSAFE');
  return records.sort((a,b)=>a.address.localeCompare(b.address))[0]!;
}

// Node-only opt-in adapter. No generic fetch fallback is supplied for Workers:
// unsupported runtimes must skip rather than lose the DNS pinning guarantee.
export function nodePublisherTransport(deps?:{resolver:(host:string)=>Promise<{address:string;family:number}[]>;requester:typeof request}):PublisherTransport {
  return {async read(value,kind,parentSignal) {
    if(Reflect.get(globalThis,Symbol.for('news-ai.offline'))&&(!deps||typeof deps.resolver!=='function'||deps.requester===request))throw new RetrievalError('NETWORK_DISABLED');
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),2500);
    const signal=AbortSignal.any([controller.signal,parentSignal]);
    try {
    const url=publisherArticleUrl(value),ip=await resolvePublisher(url.hostname,signal,deps?.resolver);
    signal.throwIfAborted();
    return await new Promise((resolve,reject)=>{
      let done=false;
      const fail=()=>{if(!done){done=true;reject(new RetrievalError(signal.aborted?'PUBLISHER_TIMEOUT':'PUBLISHER_NETWORK_ERROR'));}};
      const req=(deps?.requester??request)(url,{method:'GET',agent:false,signal,rejectUnauthorized:true,servername:url.hostname,family:ip.family,
        minVersion:'TLSv1.2',maxHeaderSize:16384,
        // HTTPS validates the original hostname; connection lookup never resolves
        // again. The DNS answer cannot be rebound to a private address mid-request.
        lookup:(_host,_options,callback)=>callback(null,ip.address,ip.family),
        headers:{'User-Agent':`${PUBLISHER_AGENT}/0.3 (publication metadata only)`,
          Accept:kind==='head'?'text/html':'text/plain','Accept-Encoding':'identity',
          ...(kind==='head'?{Range:`bytes=0-${MAX_HEAD_BYTES-1}`}:{})}},res=>{
        const status=res.statusCode??0;
        const type=String(res.headers['content-type']??'').toLowerCase();
        const range=/^bytes 0-(\d+)\/(?:\d+|\*)$/i.exec(String(res.headers['content-range']??''));
        const bad=status!==200&&(kind!=='head'||status!==206)
          ||(status===206&&(!range||Number(range[1])>=MAX_HEAD_BYTES))
          ||!(kind==='head'?/^text\/html\b/:/^text\/plain\b/).test(type)
          ||/charset\s*=\s*(?!utf-8\b|us-ascii\b)[^;\s]+/i.test(type)
          ||!['','identity'].includes(String(res.headers['content-encoding']??''));
        if(bad){res.destroy();if(!done){done=true;reject(new RetrievalError(status>=300&&status<400?'PUBLISHER_REDIRECT_REJECTED':status>=400?`PUBLISHER_HTTP_${status}`:'PUBLISHER_RESPONSE_UNSUPPORTED'));}return;}
        const chunks:Buffer[]=[];let bytes=0;
        const complete=()=>{
          if(done)return;
          try {
            const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
            const end=kind==='head'?/<\/head\s*>/i.exec(text):null;
            if(kind==='head'&&!end){fail();return;}
            done=true;
            resolve({status,contentType:type,cacheControl:String(res.headers['cache-control']??''),robotsTag:String(res.headers['x-robots-tag']??''),
              text:end?text.slice(0,end.index+end[0].length):text});
          }catch{fail();}
        };
        res.on('data',(chunk:Buffer)=>{
          bytes+=chunk.length;chunks.push(chunk);
          // Only a small head prefix is processed. Never read a body, scripts,
          // linked resources, paywall page or a full article for extraction.
          const joined=Buffer.concat(chunks);
          const end=kind==='head'?/<\/head\s*>/i.exec(joined.toString('utf8')):null;
          const headBytes=end?Buffer.byteLength(joined.toString('utf8').slice(0,end.index+end[0].length)):Infinity;
          if(end&&headBytes<=MAX_HEAD_BYTES){chunks.splice(0,chunks.length,joined.subarray(0,headBytes));complete();res.destroy();}
          else if(bytes>(kind==='head'?MAX_HEAD_BYTES:32768)){res.destroy();fail();}
        });
        res.on('end',complete);res.on('error',fail);res.on('aborted',fail);
      });
      req.on('error',fail);req.end();
    });
    }finally{clearTimeout(timer);}
  }};
}
