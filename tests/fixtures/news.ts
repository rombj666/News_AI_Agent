import { localDatabase } from '../../src/db/local.js';
import { createUser } from '../../src/services/identity.js';
import { digestFixtureModel,digestTestLimits } from './digest.js';
import type { LanguageModel,NewsRetriever,NewsCandidate } from '../../src/domain/ports.js';

// 即时新闻测试用的离线环境：本地数据库、一个用户、两条虚构 RSS 新闻和一个假的 Luna 模型。
export const SCHEDULE_NOW=new Date('2026-09-26T23:00:00Z'); // 07:00 Kuala Lumpur
export async function newsFixture(empty=false,dataDir?:string) {
  const db=await localDatabase(dataDir),userId=await createUser(db.owner);
  const source={id:'fixture-scheduled',name:'Fictional Daily',url:'https://example.com/feed',category:'world',enabled:true};
  const items:NewsCandidate[]=empty?[]:[
    {url:'https://example.com/scheduled/1',title:'Regional science lab releases telescope software',excerpt:'A fictional science lab released telescope software for local researchers.',
      source:'Fictional Daily',publishedAt:new Date(+SCHEDULE_NOW-3600000).toISOString(),fetchedAt:SCHEDULE_NOW.toISOString(),dateKind:'published',contentKind:'feed_excerpt',rawMetadata:{published:new Date(+SCHEDULE_NOW-3600000).toISOString()}},
    {url:'https://example.com/scheduled/2',title:'Coastal council opens flood warning centre',excerpt:'A fictional coastal council opened its flood warning centre for residents.',
      source:'Fictional Daily',publishedAt:new Date(+SCHEDULE_NOW-7200000).toISOString(),fetchedAt:SCHEDULE_NOW.toISOString(),dateKind:'published',contentKind:'feed_excerpt',rawMetadata:{published:new Date(+SCHEDULE_NOW-7200000).toISOString()}},
  ];
  const counts={retrieval:0,ranking:0,digest:0};
  const retriever:NewsRetriever={provider:'rss',source,async collect(){counts.retrieval++;return {items,fetched:items.length,failures:[],notModified:false,etag:null,lastModified:null};}};
  const model:LanguageModel={...digestFixtureModel,async generate(request){
    const input=JSON.parse(request.context);
    if(input.articles) {
      counts.digest++;
      return {text:JSON.stringify({items:input.articles.slice(0,3).map((article:{id:string;snippet:string;title:string})=>({
        articleId:article.id,category:'world',summary:article.snippet||article.title,quote:(article.snippet||article.title).slice(0,55),
        whyItMatters:'',keyPoints:[],topics:[],
      }))}),usage:{inputTokens:100,cachedInputTokens:0,outputTokens:80},requestId:'resp_search_fixture'};
    }
    if(input.stories[0].sources) {counts.digest++;return digestFixtureModel.generate(request);}
    counts.ranking++;
    return {text:JSON.stringify({stories:input.stories.map((s:{clusterId:string})=>({clusterId:s.clusterId,primaryCategory:'world',secondaryCategories:[],region:'World',countries:[],
      importanceScore:60,userRelevanceScore:50,confidence:0.8,importanceReason:'Fictional public-interest report.',entities:[],topics:[]}))}),
      usage:{inputTokens:100,cachedInputTokens:0,outputTokens:80},requestId:'resp_mock_scheduler'};
  }};
  const deps={db:db.runtime,collector:db.collector,quality:db.quality,model,
    sources:[{retriever,request:{source,category:source.category,limit:10}}],rankingLimits:digestTestLimits,digestLimits:digestTestLimits,clock:{now:()=>SCHEDULE_NOW}};
  return {db,userId,deps,counts,items};
}
