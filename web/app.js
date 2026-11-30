// 前端：所有请求都发往同一网址下的 /api（Vercel 会转发到 Railway 后端），登录 Cookie 因此是第一方 Cookie。
import './firebase-config.js';

const settings = globalThis.NEWS_APP;
const screen = document.querySelector('#screen');
const status = document.querySelector('#status');
const landing = screen.innerHTML;
const sdk = 'https://www.gstatic.com/firebasejs/11.6.1/';
let app;
let neonAuth = false;
let authStatus = 'checking';
let user;
let session;
let idleTimer;
let toastFrame;
const storyActions = new Map();
let view = 'home';
let sequence = 0;
let accountError;
let initialView = readLocation();
let returnTo;
const errors = {
  SIGN_IN_REQUIRED:'请先登录。',
  ACCOUNT_UNAVAILABLE:'此账号暂不可用。',
  WEB_NOT_CONFIGURED:'新闻服务尚未连接，请联系管理员。',
  SERVICE_UNAVAILABLE:'暂时无法连接新闻服务，请稍后重试。',
  NOT_FOUND:'这条内容不存在，或已无法访问。',
  SIGN_UP_FAILED:'未能创建账号。请检查邮箱和密码，或尝试登录。',
  SIGN_IN_FAILED:'登录失败。请检查邮箱和密码。',
  AUTH_RATE_LIMITED:'登入尝试过多，请稍后再试。',
  NEON_AUTH_UNAVAILABLE:'Neon 登录服务暂时不可用，请重试。',
  NEON_AUTH_NOT_CONFIGURED:'登录服务尚未启用。',
  ORIGIN_NOT_ALLOWED:'请从应用的登录网址打开此页，再试一次。',
  INVALID_INPUT:'请检查输入内容。',
  STALE:'偏好已在其他设备更新，请重新打开并预览。',
  NO_CHANGE:'没有需要保存的更改。',
  EXPIRED:'预览已过期，请重新确认。',
  AI_NOT_CONFIGURED:'AI 解读尚未启用。',
  FRESH_SEARCH_NOT_CONFIGURED:'即时新闻搜索尚未启用。',
  BRAVE_BUDGET_EXCEEDED:'本应用的 Brave 月度预算已用完。仍可查看已收录或由 RSS 找到的报道。',
  BRAVE_HTTP_429:'Brave API 达到套餐配额或请求频率上限。仍可查看已收录的报道。',
  BRAVE_HTTP_401:'Brave 无法验证凭据。仍可查看已收录的报道。',
  BRAVE_HTTP_403:'Brave 拒绝了请求。仍可查看已收录的报道。',
  OPENAI_HTTP_401:'已完成新闻检索。OpenAI 未接受当前 API Key，暂时无法生成 AI 简报。',
  OPENAI_HTTP_403:'已完成新闻检索。OpenAI 拒绝了简报请求，暂时无法生成 AI 简报。',
  RANKING_BUDGET_EXCEEDED:'AI 排序预算已用完。仍可查看相关报道。',
  DIGEST_BUDGET_EXCEEDED:'AI 简报预算已用完。仍可查看相关报道。',
  NEWS_ALREADY_ATTEMPTED:'相同搜索已在处理，或刚刚尝试过。请稍后查看简报历史。',
  DEVICE_LIMIT:'设备数量已达上限，或此浏览器已绑定其他账号。',
  DEVICE_NOT_REGISTERED_OR_RATE_LIMITED:'设备未登记，或刚发送过测试，请稍后再试。',
  PUSH_NOT_CONFIGURED:'通知服务尚未启用。',
  PUSH_SEND_FAILED:'发送测试通知失败，请检查权限后重新启用。',
};

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, character =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
}

function message(text, tone = 'success') {
  clearTimeout(idleTimer);
  cancelAnimationFrame(toastFrame);
  status.replaceChildren();
  toastFrame = requestAnimationFrame(() => {
    const toast = document.createElement('span');
    toast.className = 'toast toast-'+tone;
    toast.innerHTML = icon(tone === 'error' ? 'info' : 'check')+'<span>'+escape(text)+'</span>';
    status.replaceChildren(toast);
    idleTimer = setTimeout(() => status.replaceChildren(),tone === 'error' ? 4500 : 2400);
  });
}

function explainError(error) {
  return errors[error.message] ?? '暂时无法完成操作，请重试。';
}

async function apiRequest(path, body, accept) {
  if (!user) throw Error('SIGN_IN_REQUIRED');
  return fetch('/api/web'+path,{
    method:body === undefined ? 'GET' : 'POST',
    headers:{...(body === undefined ? {} : {'Content-Type':'application/json'}),...(accept ? {Accept:accept} : {})},
    ...(body === undefined ? {} : {body:JSON.stringify(body)}),
    credentials:'same-origin',cache:'no-store',
  });
}

async function api(path, body) {
  const response = await apiRequest(path,body);
  const result = await response.json();
  if (!response.ok) throw Error(result.error ?? 'SERVICE_UNAVAILABLE');
  return result;
}

async function liveSearch(query,onPreview) {
  const type = 'application/x-ndjson';
  const response = await apiRequest('/news/search',{query,requestId:crypto.randomUUID()},type);
  if (!response.ok || !response.headers.get('content-type')?.startsWith(type) || !response.body) {
    const result = await response.json();
    if (!response.ok) throw Error(result.error ?? 'SERVICE_UNAVAILABLE');
    return result;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      buffer += value;
      let newline;
      while ((newline=buffer.indexOf('\n'))>=0) {
        const event = JSON.parse(buffer.slice(0,newline));
        buffer = buffer.slice(newline+1);
        if (event.type === 'preview') onPreview(event);
        if (event.type === 'result') {
          if (event.result.error) throw Error(event.result.error);
          return event.result;
        }
      }
    }
    throw Error('SERVICE_UNAVAILABLE');
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

async function neonRequest(path,body) {
  let response, result;
  try {
    response = await fetch('/api/auth/'+path,{
      credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(12_000),
      ...(body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),
    });
    result = await response.json();
  } catch {
    throw Error('NEON_AUTH_UNAVAILABLE');
  }
  if (!response.ok) throw Error(result.error ?? 'NEON_AUTH_UNAVAILABLE');
  return result;
}

async function loadNeonSession(requireUser = false) {
  const result = await neonRequest('session');
  if (requireUser && !result.user) throw Error('NEON_AUTH_UNAVAILABLE');
  user = result.user;
  session = undefined;
  accountError = undefined;
  if (user) {
    try {session = await api('/session');}
    catch (error) {
      accountError = error;
    }
  }
  await openInitialView();
}

async function connectNeonAuth() {
  authStatus = 'checking';
  try {
    const {enabled} = await neonRequest('config');
    if (typeof enabled !== 'boolean') throw Error('NEON_AUTH_UNAVAILABLE');
    neonAuth = enabled;
    authStatus = enabled ? 'ready' : 'disabled';
    if (neonAuth) {
      await loadNeonSession();
      return;
    }
  } catch {
    authStatus = 'unavailable';
  }
  await openInitialView();
}

function readLocation() {
  const params = new URLSearchParams(location.hash.slice(1));
  const requested = params.get('view') || 'home';
  const routes = ['home','discover','saved','history','reading','conversations','signin','signup','profile','preferences','delivery','usage','admin'];
  const route = routes.includes(requested) || /^\/(?:brief\/[\da-f-]{36}|story\/[\da-f-]{36}\/\d{1,2})$/i.test(requested) ? requested : 'home';
  return {route,search:route === 'discover' ? (params.get('q') || '').slice(0,300) : ''};
}

function openInitialView() {
  const target = initialView ?? (session ? returnTo : undefined) ?? {route:'home',search:''};
  initialView = undefined;
  if (session) returnTo = undefined;
  return go(user && !session ? 'signin' : target.route,target.search,{history:'replace',focus:false});
}

const button = (label, route) => '<button type="button" class="outline-button" data-route="'+escape(route)+'">'+escape(label)+'</button>';
const heading = (label, content = '') => '<header class="page-top"><div><h1>'+escape(label)+'</h1>'+content+'</div></header>';
const empty = (copy) => '<div class="empty"><p>'+escape(copy)+'</p></div>';
const row = (title, subtitle, action = '') => '<div class="data-row"><div><strong>'+escape(title)+'</strong><small>'+escape(subtitle)+'</small></div>'+action+'</div>';
const dateLabel = date => new Date(date).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
const storyKey = row => '/story/'+row.digest_id+'/'+row.position;
const digestLink = id => '/brief/'+id;
const iconPaths = {
  brief:'<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  compass:'<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z"/>',
  save:'<path d="M6 5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4-6 4Z"/>',
  history:'<path d="M3 12a9 9 0 1 1 2.1 5.8M3 5v7h7m2-5v5l3 2"/>',
  user:'<circle cx="12" cy="8" r="3.5"/><path d="M5 20v-1a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v1"/>',
  search:'<circle cx="10.8" cy="10.8" r="5.8"/><path d="m15 15 4 4"/>',
  back:'<path d="M19 12H5m6-6-6 6 6 6"/>',
  next:'<path d="m9 6 6 6-6 6"/>',
  down:'<path d="m6 9 6 6 6-6"/>',
  check:'<path d="m5 12 4 4L19 6"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  spark:'<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z"/>',
  more:'<path d="M7 10h3l3-6c1-.8 2 .2 2 1.4V10h3a2 2 0 0 1 2 2l-1 6a2 2 0 0 1-2 2h-7l-3-2m0-8H4v8h3v-8Z"/>',
  less:'<path d="M7 14h3l3 6c1 .8 2-.2 2-1.4V14h3a2 2 0 0 0 2-2l-1-6a2 2 0 0 0-2-2h-7L7 6m0 8H4V6h3v8Z"/>',
  external:'<path d="M14 4h6v6m0-6-9 9m6 1v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h5"/>',
  photo:'<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9" r="1.5"/><path d="m4 17 5-4 3 3 4-5 4 4"/>',
  chat:'<path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5 9 9 0 0 1-3-.5L5 20l1.5-4A7.5 7.5 0 1 1 20 11.5Z"/>',
};
function icon(name) {
  return '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+iconPaths[name]+'</svg>';
}

function urlOf(raw, allowHttp = false) {
  try {
    const url = new URL(raw);
    if (url.username || url.password || !(url.protocol === 'https:' || allowHttp && url.protocol === 'http:')) return null;
    return url.href;
  } catch { return null; }
}

function media(item) {
  const sources = (item.sources ?? []).map(source=>({url:urlOf(source.imageUrl),name:source.name}));
  if (item.image_url) sources.push({url:urlOf(item.image_url),name:item.source});
  return sources.filter((source,index,all)=>source.url && all.findIndex(other=>other.url===source.url)===index);
}

function newsImage(image, className = '') {
  return '<span class="news-image '+className+'">'+icon('brief')+(image
    ? '<img src="'+escape(image.url)+'" alt="" referrerpolicy="no-referrer" loading="lazy" decoding="async">' : '')+'</span>';
}

const dateMeta = date => Number.isFinite(Date.parse(date)) ? dateLabel(date) : '';
const sectionLabel = section => ({'Search Results':'搜索结果','Top Stories':'精选','AI & Technology':'AI 与科技',World:'国际',Business:'财经',
  Science:'科学',Environment:'环境',Sports:'体育',Health:'健康',Politics:'政治'})[section] ?? section;
const digestTitle = title => ({'Search briefing':'搜索简报','News now':'即时简报','Morning Briefing':'今日简报'})[title] ?? title;
const storyRef = (id, position) => ' data-story="'+escape(id)+'" data-position="'+escape(position)+'"';
const saveButton = (saved, compact) => '<button class="outline-button '+(compact?'bookmark-chip':'')+'" type="button" data-action="save" aria-pressed="'+Boolean(saved)+'">'+icon('save')+'<span>'+ (saved?'已收藏':'收藏')+'</span></button>';
const routeButton = (label, route, symbol, className = 'outline-button') => '<button class="'+className+'" type="button" data-route="'+escape(route)+'">'+icon(symbol)+'<span>'+escape(label)+'</span></button>';
const externalLink = (href, content, className) => '<a class="'+className+'" href="'+escape(href)+'" target="_blank" rel="noopener noreferrer">'+content+'</a>';

for (const control of document.querySelectorAll('nav [data-route], .profile[data-route]')) {
  const symbol = {home:'brief',discover:'compass',saved:'save',history:'history',profile:'user'}[control.dataset.route];
  const label = control.textContent;
  control.innerHTML = icon(symbol)+'<span>'+escape(label)+'</span>';
}

document.addEventListener('error',event=>{
  if (event.target.matches?.('.news-image img')) event.target.hidden = true;
},true);
const hero = (title, copy, action) => '<section class="hero"><div class="hero-copy"><div class="kicker">个人新闻简报</div><h1>'+escape(title)+'</h1><p>'+escape(copy)+'</p>'+action+
  '</div><div class="graphic" aria-hidden="true"><span class="lines"></span><span class="tile"></span><span class="spark"></span><span class="dot"></span></div></section>';

function setNavigation() {
  document.querySelectorAll('[data-session]').forEach(element => {element.hidden = !session;});
  document.querySelectorAll('[data-guest]').forEach(element => {
    element.hidden = Boolean(session) || ['signin','signup'].includes(view);
    element.textContent = neonAuth && user ? '我的账号' : '登录';
  });
  const category = view.startsWith('/brief/') || view.startsWith('/story/') ? 'home' :
    ['reading','conversations'].includes(view) ? 'history' :
    ['preferences','delivery','usage','admin'].includes(view) ? 'profile' : view;
  document.querySelectorAll('nav [data-route], .profile[data-route]').forEach(element => {
    if (element.dataset.route === category) element.setAttribute('aria-current','page');
    else element.removeAttribute('aria-current');
  });
}

function storyList(rows, showSave = true, showSummary = false) {
  if (!rows.length) return empty('这里还没有新闻。');
  return '<div class="story-list news-cards">'+rows.map(item=>{
    const lead = item.sources?.[0];
    const meta = [lead?.name,dateMeta(lead?.publishedAt)].filter(Boolean).join(' · ');
    return '<article class="news-card"'+storyRef(item.digest_id,item.position)+'>'+
      '<button type="button" class="card-open" data-route="'+escape(storyKey(item))+'">'+newsImage(media(item)[0])+
      '<span class="story-copy">'+(item.section?'<span class="section-chip">'+escape(sectionLabel(item.section))+'</span>':'')+
      '<strong>'+escape(item.headline)+'</strong>'+(meta?'<small>'+escape(meta)+'</small>':'')+
      (showSummary&&item.summary?'<span class="search-card-summary">'+(item.summaryFromSource?'来源摘要 · ':'')+escape(item.summary)+'</span>':'')+'</span></button>'+
      '<div class="card-action">'+(showSave ? saveButton(item.saved,true) :
        '<button type="button" class="icon-button" aria-label="阅读 '+escape(item.headline)+'" data-route="'+escape(storyKey(item))+'">'+icon('next')+'</button>')+'</div></article>';
  }).join('')+'</div>';
}

function relatedList(rows,query) {
  const links = rows.map(item => {
    const url = urlOf(item.url,true);
    if (!url) return '';
    const date = dateMeta(item.published_at) || '发布日期待核实';
    return '<li>'+externalLink(url,newsImage(media(item)[0])+'<span class="story-copy"><strong>'+escape(item.title)+'</strong>'+
      '<small>'+escape(item.source)+' · '+escape(date)+'</small></span>'+icon('external'),'card-open')+'</li>';
  }).filter(Boolean);
  const external = new URL('https://search.brave.com/news');
  external.searchParams.set('q',query);
  return (links.length ? '<div class="stack"><h3>相关报道</h3><ul class="news-cards external-cards">'+links.join('')+'</ul></div>' :
    '<p class="muted">目前收录的来源没有找到相关报道。</p>')+
    '<a href="'+escape(external.href)+'" target="_blank" rel="noopener noreferrer">在 Brave 新闻中继续搜索</a>';
}

function items(digest, savedPositions = []) {
  return digest.sections.flatMap(section => section.items.map(item => ({...item,section:section.name})))
    .map((item,index) => ({...item,digest_id:digest.id,position:index+1,saved:savedPositions.includes(index+1)}));
}

function authForm(type) {
  const signup = type === 'signup';
  const title = signup ? '创建账号' : '登录';
  const card = (name, body) => '<section class="auth-card" aria-labelledby="auth-title"><h1 id="auth-title">'+name+'</h1>'+body+'</section>';
  if (!neonAuth) {
    if (authStatus === 'checking') return card(title,'<p class="muted" role="status">正在连接登录服务…</p>');
    const copy = authStatus === 'disabled' ? errors.NEON_AUTH_NOT_CONFIGURED : '暂时连不上登录服务。';
    return card(title,'<p class="auth-notice" role="status">'+copy+'</p>'+
      '<button type="button" class="outline-button" data-action="connect-auth">重试</button>');
  }
  if (neonAuth && user) return card('打开新闻首页',
    '<p class="auth-notice" role="status">'+escape(explainError(accountError ?? Error('SERVICE_UNAVAILABLE')))+'</p>'+
    '<div class="actions"><button type="button" class="outline-button" data-action="refresh-session">重试</button>'+
    '<button type="button" class="link-button" data-action="logout">退出登录</button></div>');
  return card(title,
    '<form class="stack" data-form="'+type+'">'+(signup ? '<label class="field"><span>姓名</span><input name="name" autocomplete="name" maxlength="120" required></label>' : '')+
    '<label class="field"><span>邮箱</span><input type="email" name="email" autocomplete="email" maxlength="254" required></label>'+
    '<label class="field"><span>密码</span><input type="password" name="password" maxlength="128" '+(signup?'minlength="8" ':'')+'autocomplete="'+(signup?'new-password':'current-password')+'" required></label>'+
    '<button type="submit" class="pill-button">'+title+'</button>'+
    '<p class="auth-notice" role="status" data-auth-notice>'+(authStatus === 'unavailable' ? errors.NEON_AUTH_UNAVAILABLE : '')+'</p></form>'+
    '<div class="auth-links">'+(type === 'signin' ?
      '<span>还没有账号？ <button type="button" class="link-button" data-route="signup">注册</button></span>' :
      '<button type="button" class="link-button" data-route="signin">返回登录</button>')+
    (user ? '<button type="button" class="link-button" data-action="logout">退出登录</button>' : '')+'</div>');
}

function accordion(label, symbol, contents) {
  return '<details class="article-accordion"><summary>'+icon(symbol)+'<span>'+escape(label)+'</span>'+icon('down')+
    '</summary><div class="accordion-body">'+contents+'</div></details>';
}

function originalLinks(sources) {
  return sources.map(source=>{
    const url = urlOf(source.url,true);
    if (!url) return '';
    const date = dateMeta(source.publishedAt);
    return externalLink(url,icon('external')+'<span><strong>阅读 '+escape(source.name)+' 原文</strong>'+
      (date?'<small>'+escape(date)+'</small>':'')+'</span>'+icon('next'),'original-link');
  }).join('');
}

function storyPage({digestId,position,item,saved,direction,related}) {
  const covers = media(item);
  const lead = item.sources[0];
  const points = item.keyPoints ?? [];
  const notes = item.sources.map(source=>'<li><strong>'+escape(source.name)+'</strong>'+
    '<span>'+escape([dateMeta(source.publishedAt)||'发布日期待核实',source.contentKind==='full_text'?'全文':'来源摘要'].join(' · '))+'</span>'+
    (source.preview?'<p class="source-preview">'+escape(source.preview)+'</p>':'')+'</li>').join('');
  const feedback = ['more','less'].map(action=>'<button class="outline-button" type="button" data-action="'+action+'" aria-pressed="'+(direction===action)+'">'+
    icon(action)+'<span>'+(action==='more'?'多看类似':'少看类似')+'</span></button>').join('');
  return '<article class="reading article-page"'+storyRef(digestId,position)+'>'+
    '<div class="article-toolbar">'+routeButton('返回简报',digestLink(digestId),'back','link-button')+saveButton(saved,false)+'</div>'+
    '<header class="article-hero'+(covers.length?' with-cover':'')+'"><div class="article-heading">'+
    (item.section?'<span class="section-chip">'+escape(sectionLabel(item.section))+'</span>':'')+
    '<h1>'+escape(item.headline)+'</h1><p class="article-meta">'+escape([lead?.name,dateMeta(lead?.publishedAt)].filter(Boolean).join(' · '))+
    '</p></div>'+(covers.length?'<figure>'+newsImage(covers[0])+'<figcaption>'+escape(covers[0].name)+'</figcaption></figure>':'')+'</header>'+
    '<section class="article-overview"><div class="article-heading-line">'+icon(item.summaryFromSource?'brief':'spark')+
    '<h2>发生了什么</h2><span class="ai-label">'+(item.summaryFromSource?'来源摘要':'AI 摘要')+'</span></div>'+
    '<p>'+escape(item.summary)+'</p></section>'+
    '<div class="article-sections">'+
    (points.length?accordion('关键细节','brief','<ul class="key-points">'+points.map(point=>'<li>'+escape(point)+'</li>').join('')+'</ul>'):'')+
    (item.whyItMatters?accordion('为什么重要','info','<p>'+escape(item.whyItMatters)+'</p>'):'')+
    (notes?accordion('新闻来源','external','<ul class="source-notes">'+notes+'</ul>'):'')+
    (covers.length>1?accordion('报道图片','photo','<div class="article-gallery">'+covers.slice(1,4).map(image=>
      '<figure>'+newsImage(image)+'<figcaption>'+escape(image.name)+'</figcaption></figure>').join('')+'</div>'):'')+
    (session.ai?accordion('问这条新闻','chat','<form data-form="ask" class="search-line"><input name="question" aria-label="你的问题" placeholder="输入关于这条新闻的问题" required maxlength="500"><button class="pill-button">提问</button></form><p class="answer-copy" id="answer" role="status"></p>'):'')+
    '</div><section class="original-links" aria-label="原文链接">'+originalLinks(item.sources)+'</section>'+
    '<section class="feedback-box"><h2>调整推荐</h2><div class="actions">'+feedback+'</div></section>'+
    (related.length?'<section class="other-stories"><h2>同一简报</h2>'+storyList(related,false)+'</section>':'')+'</article>';
}

function historyTabs(route) {
  return '<nav class="history-tabs" aria-label="历史类别">'+[['history','过往简报','brief'],['reading','阅读记录','history'],['conversations','问答记录','chat']].map(([target,label,symbol])=>
    '<button type="button" data-route="'+target+'"'+(route===target?' aria-current="page"':'')+'>'+icon(symbol)+'<span>'+label+'</span></button>').join('')+
    '</nav>';
}

function historyGroups(rows) {
  const groups = new Map();
  for (const entry of rows) {
    if (!groups.has(entry.conversation_id)) groups.set(entry.conversation_id,[]);
    groups.get(entry.conversation_id).push(entry);
  }
  return [...groups.values()].map(messages => {
    const question = messages.find(entry => entry.role === 'user');
    const answer = messages.find(entry => entry.role === 'assistant');
    if (!question && !answer) return '';
    return accordion((question ?? answer).content,'chat',
      '<p class="answer-copy">'+escape(answer?.content ?? '')+'</p><small>'+escape(dateMeta((question ?? answer).created_at))+'</small>');
  }).join('');
}

function preferencesForm(profile, delivery) {
  const p = profile.document;
  const options = (values, selected) => values.map(([value,label]) => '<option value="'+escape(value)+'"'+(value === selected ? ' selected' : '')+'>'+escape(label)+'</option>').join('');
  const mapField = (name,label) => '<label class="field"><span>'+label+'</span><input name="'+name+'" value="'+escape(Object.keys(p[name]).join(', '))+'" placeholder="用逗号分隔"></label>';
  const form = delivery ?
    '<label class="chip-label"><input name="enabled" type="checkbox"'+(p.deliveryEnabled?' checked':'')+'>每日简报任务</label>'+
    '<div class="grid-settings"><label class="field"><span>推送时间</span><input name="time" type="time" value="'+escape(p.deliveryTime)+'" required></label>'+
    '<label class="field"><span>时区</span><input name="zone" value="'+escape(p.timezone)+'" maxlength="80" required></label></div>' :
    mapField('topics','主题')+mapField('regions','地区')+
    '<div class="grid-settings"><label class="field"><span>简报语言</span><input name="language" value="'+escape(p.language)+'" minlength="2" maxlength="35" required></label>'+
    '<label class="field"><span>简报长度</span><select name="length">'+options([['quick','精简'],['normal','标准'],['deep','深度']],p.digestLength)+'</select></label></div>'+
    '<details><summary>更多偏好</summary><div class="stack">'+mapField('sources','常看来源')+
    '<label class="field"><span>排除词</span><input name="exclusions" value="'+escape(p.exclusions.join(', '))+'" placeholder="用逗号分隔"></label></div></details>';
  return '<form class="panel stack" data-version="'+escape(profile.version)+'" data-form="'+(delivery?'delivery':'preferences')+'">'+form+
    '<button class="pill-button" type="submit">预览更改</button></form>'+
    (delivery ? '<section class="panel stack"><h2>手机通知</h2>'+
      (session.push && settings.firebase && settings.vapidKey && 'Notification' in window && 'serviceWorker' in navigator
        ? '<p class="muted">在手机上授权后，简报会显示在系统通知栏。</p>'+
          '<div class="actions"><button class="pill-button" type="button" data-action="enable-push">启用手机通知</button>'+
          '<button class="outline-button" type="button" data-action="test-push">发送测试</button>'+
          '<button class="link-button" type="button" data-action="remove-push">关闭此设备通知</button></div>'
        : '<p class="muted">当前环境不支持手机通知，或服务还未配置。</p>')+'</section>' : '');
}

async function content(route, search) {
  if (!session) return route === 'home' ? landing : authForm(route === 'signup' ? 'signup' : 'signin');
  if (route === 'home') {
    const {digest,savedPositions} = await api('/latest');
    return hero(digest ? digestTitle(digest.title) : '读懂今天。',digest ? digest.outputStoryCount+' 条精选' : '简报准备好后会显示在这里。',
      digest ? button('阅读今日简报',digestLink(digest.id)) : button('浏览已归档新闻','discover'))+
      (digest ? '<div class="home-layout'+(session.ai ? '' : ' single-column')+'"><section><h2>简报精选</h2>'+storyList(items(digest,savedPositions).slice(0,3))+'</section>'+
        (session.ai ? '<aside class="assistant"><h2>问问 AI</h2><p>打开一条新闻，向 AI 提问。</p>'+button('选择一条新闻',digestLink(digest.id))+'</aside>' : '')+'</div>' : '');
  }
  if (route.startsWith('/brief/')) {
    const {digest,savedPositions} = await api('/digests/'+route.split('/')[2]);
    const cards = items(digest,savedPositions);
    return '<div class="editorial-page">'+routeButton('全部简报','history','back','link-button')+
      heading(digestTitle(digest.title),'<p class="muted">'+escape(dateMeta(digest.generatedAt))+' · '+escape(digest.outputStoryCount)+' 条新闻</p>')+
      digest.sections.map(section=>'<section class="digest-section"><h2>'+escape(sectionLabel(section.name))+'</h2>'+
        storyList(cards.filter(item=>item.section===section.name))+'</section>').join('')+'</div>';
  }
  if (route.startsWith('/story/')) {
    const [, ,digestId,position] = route.split('/');
    return storyPage(await api('/story?'+new URLSearchParams({digestId,position})));
  }
  if (route === 'discover') {
    const {rows,related=[]} = await api('/discover?q='+encodeURIComponent(search));
    const live = session.fresh ? '<section class="panel stack"><h2>搜索新闻</h2><p class="muted">输入标题或关键词，短标题可加引号。找到的报道会由 AI 筛选并整理。</p>'+
      '<form class="search-line" data-form="fresh-news"><input name="q" type="search" aria-label="新闻标题或关键词" maxlength="300" required placeholder="例如：NVIDIA、马来西亚经济"><button class="pill-button">'+icon('search')+'<span>搜索新闻</span></button></form>'+
      '<div class="search-progress"><p id="fresh-news-status" role="status"></p><span id="fresh-news-timing"></span></div>'+
      '<div id="fresh-news-results" class="stack"></div></section>' : '';
    return '<div class="editorial-page discover-page">'+heading('发现')+live+'<section class="panel stack"><h2>搜索已有简报</h2><form class="search-line" data-form="search"><input name="q" type="search" aria-label="搜索已有简报" value="'+escape(search)+'" maxlength="300" placeholder="例如：科技、市场"><button class="pill-button">'+icon('search')+'<span>搜索</span></button></form>'+
      (search && !rows.length ? empty('你的简报里没有找到这条新闻。') : storyList(rows))+
      (search ? relatedList(related,search) : '')+'</section></div>';
  }
  if (route === 'saved') return '<div class="editorial-page">'+heading('收藏')+storyList((await api('/saved')).rows)+'</div>';
  if (route === 'reading') return '<div class="editorial-page">'+heading('历史')+historyTabs(route)+storyList((await api('/reading')).rows)+'</div>';
  if (route === 'history') {
    const {rows} = await api('/digests');
    return '<div class="editorial-page">'+heading('历史')+historyTabs(route)+
      (rows.length ? '<div class="history-list">'+rows.map(digest=>'<article class="history-card">'+icon('brief')+
        '<div><h2>'+escape(digestTitle(digest.title))+'</h2><small>'+escape(dateMeta(digest.generated_at))+' · '+escape(digest.output_story_count)+
        ' 条新闻</small></div>'+routeButton('阅读',digestLink(digest.id),'next')+'</article>').join('')+'</div>' : empty('还没有简报。'))+'</div>';
  }
  if (route === 'conversations') return '<div class="editorial-page">'+heading('历史')+historyTabs(route)+
    '<div class="article-sections">'+(historyGroups((await api('/conversations')).rows) || empty('还没有问答记录。'))+'</div></div>';
  if (route === 'profile') return heading('我的')+'<div class="panel">'+row('阅读偏好','主题、地区、语言和简报长度',button('编辑','preferences'))+
    row('推送与通知','安排简报时间并绑定手机',button('设置','delivery'))+row('用量','本月调用记录',button('查看','usage'))+
    (session.admin ? row('管理后台','当前授权账号的运营记录',button('打开','admin')) : '')+
    row('账户',user.email,'<button class="outline-button" type="button" data-action="logout">退出登录</button>')+'</div>';
  if (route === 'preferences' || route === 'delivery') return heading(route === 'delivery'?'推送与通知':'阅读偏好')+
    '<div class="reading stack">'+preferencesForm(await api('/preferences'),route === 'delivery')+'</div>';
  if (route === 'usage') {
    const {rows} = await api('/usage');
    return heading('用量')+(rows.length ? '<div class="panel">'+rows.map(entry => row(entry.provider,entry.attempts+' 次请求')).join('')+'</div>' : empty('本月暂无记录。'));
  }
  if (route === 'admin') {
    const {jobs,digests} = await api('/admin');
    return '<section class="admin-view">'+heading('News Ops · 运营后台')+'<h2>最近 AI 任务</h2>'+
      (jobs.length ? '<div class="panel">'+jobs.map(job => row(job.job_type+' · '+job.status,dateLabel(job.updated_at),escape(job.error_code ?? ''))).join('')+'</div>' : empty('还没有 AI 任务记录。'))+
      '<h2>近期简报</h2>'+ (digests.length ? '<div class="panel">'+digests.map(digest => row(digest.title,dateLabel(digest.generated_at),button('查看',digestLink(digest.id)))).join('')+'</div>' : empty('还没有简报。'))+'</section>';
  }
  return heading('页面不存在')+button('回到首页','home');
}

async function go(route, search = '', options = {}) {
  const turn = ++sequence;
  if (session && ['signin','signup'].includes(route)) route = 'home';
  if (!session && !['home','signup','signin'].includes(route)) {
    returnTo = {route,search};
    route = 'signin';
  }
  view = route;
  const params = new URLSearchParams({view:route});
  if (route === 'discover' && search) params.set('q',search);
  const hash = '#'+params;
  if (options.history !== 'skip' && location.hash !== hash) {
    if (options.history === 'replace') history.replaceState(null,'',hash);
    else history.pushState(null,'',hash);
  }
  setNavigation();
  screen.setAttribute('aria-busy','true');
  screen.innerHTML = '<p class="muted" role="status">正在加载…</p>';
  try {
    const html = await content(route,search);
    if (turn !== sequence) return;
    screen.innerHTML = html;
    const story = storyReference(screen.querySelector('article.article-page'));
    if (story) api('/story/read',story).catch(() => {});
  } catch (error) {
    if (turn === sequence) screen.innerHTML = heading('暂时无法加载')+empty(explainError(error))+
      '<button type="button" class="outline-button" data-action="retry">重试</button>';
  } finally {
    if (turn === sequence) {
      screen.removeAttribute('aria-busy');
      if (options.focus !== false) screen.focus();
    }
  }
}

window.addEventListener('popstate',() => {
  const target = readLocation();
  void go(target.route,target.search,{history:'skip'});
});

function confirmSettings(proposal) {
  const fields = {language:'语言',digestLength:'简报长度',writingStyle:'风格',timezone:'时区',deliveryTime:'推送时间',
    deliveryEnabled:'每日任务',topics:'主题',regions:'地区',sources:'来源',exclusions:'排除词'};
  const dialog = document.createElement('dialog');
  const text = value => typeof value === 'boolean' ? (value?'开启':'关闭') :
    Array.isArray(value) ? (value.join('、') || '无') : typeof value === 'object' ? (Object.keys(value).join('、') || '无') : value;
  const changes = Object.keys(fields).filter(key => JSON.stringify(proposal.old_value[key]) !== JSON.stringify(proposal.new_value[key]));
  dialog.innerHTML = '<h2>确认更改</h2><div class="row-panel">'+changes.map(key => row(fields[key],text(proposal.old_value[key])+' → '+text(proposal.new_value[key]))).join('')+
    '</div><form method="dialog" class="actions"><button class="outline-button" value="cancel">取消</button><button class="pill-button" value="confirm">确认</button></form>';
  document.querySelector('#news-daybreak').append(dialog);
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close',() => {
    resolve(dialog.returnValue === 'confirm'?'confirm':'cancel');
    dialog.remove();
  },{once:true}));
}

function entries(raw) {
  return [...new Set(String(raw).split(/[,，]/).map(entry => entry.trim()).filter(Boolean))];
}

function priorities(raw, existing) {
  return Object.fromEntries(entries(raw).map(key => [key,Object.hasOwn(existing,key)?existing[key]:3]));
}

const tokenKey = () => 'daybreak-push:'+user.uid;
function storyReference(element) {
  return element ? {digestId:element.dataset.story,position:Number(element.dataset.position)} : null;
}
let pushSDK;
async function push(action) {
  if (!app || !session.push || !settings.vapidKey || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return message('此环境暂不能启用手机推送。');
  }
  if (action === 'enable-push' && await Notification.requestPermission() !== 'granted') return message('未授予系统通知权限。');
  let token = localStorage.getItem(tokenKey());
  if (action === 'test-push') {
    if (!token) return message('请先启用此设备的通知。');
    await api('/push/test',{token});
    return message('测试通知已提交，请查看系统通知栏。');
  }
  pushSDK ??= await import(sdk+'firebase-messaging.js');
  if (!await pushSDK.isSupported()) return message('此浏览器不支持 Firebase 通知。');
  const messaging = pushSDK.getMessaging(app);
  if (action === 'remove-push') {
    if (token) await api('/push/remove',{token});
    await pushSDK.deleteToken(messaging);
    localStorage.removeItem(tokenKey());
    return message('此设备的通知已关闭。');
  }
  const serviceWorkerRegistration = await navigator.serviceWorker.register('./firebase-messaging-sw.js');
  token = await pushSDK.getToken(messaging,{vapidKey:settings.vapidKey,serviceWorkerRegistration});
  await api('/push/register',{token});
  localStorage.setItem(tokenKey(),token);
  message('手机通知已启用。');
}

async function submit(form) {
  const values = new FormData(form);
  const type = form.dataset.form;
  if (type === 'search') return go('discover',values.get('q'));
  if (type === 'fresh-news') {
    const feedback = document.querySelector('#fresh-news-status');
    const timing = document.querySelector('#fresh-news-timing');
    const results = document.querySelector('#fresh-news-results');
    const query = String(values.get('q')).trim();
    const submitButton = form.querySelector('button');
    submitButton.disabled = true;
    feedback.textContent = '正在查找报道…';
    results.replaceChildren();
    const started = performance.now();
    const elapsed = () => ((performance.now()-started)/1000).toFixed(1)+' 秒';
    timing.textContent = '已用时 0.0 秒';
    const timer = setInterval(()=>{
      if (!timing.isConnected) clearInterval(timer);
      else timing.textContent = '已用时 '+elapsed();
    },150);
    let hasPreview = false;
    try {
      const result = await liveSearch(query,({stage,related})=>{
        if (!feedback.isConnected) return;
        if (related.length) {
          hasPreview = true;
          results.innerHTML = relatedList(related,query);
        }
        feedback.textContent = stage==='generation' ? '正在整理 AI 简报，已找到的报道可以先阅读。' :
          hasPreview ? '已显示相关报道，正在检查最新来源…' : '正在查找报道…';
      });
      if (!feedback.isConnected) return;
      feedback.textContent = result.digestId ? 'AI 搜索简报已生成。' : result.warning
        ? explainError(new Error(result.warning)) : result.related?.length
          ? '已找到原文。AI 未选出适合整理的报道。'
          : '没有找到相关报道。';
      const sourceResults = relatedList(result.related ?? [],query);
      const cards = result.briefing ? storyList(items(result.briefing),false,true) : '';
      results.innerHTML = result.digestId
        ? cards+routeButton('查看 AI 简报',digestLink(result.digestId),'spark','pill-button')+accordion('搜索来源','external',sourceResults)
        : sourceResults;
    } catch (error) {
      feedback.textContent = explainError(error);
      if (!hasPreview) results.innerHTML = relatedList([],query);
    } finally {
      clearInterval(timer);
      timing.textContent = '总耗时 '+elapsed();
      submitButton.disabled = false;
    }
    return;
  }
  if (type === 'signup' || type === 'signin') {
    const credentials = {email:values.get('email'),password:values.get('password')};
    await neonRequest(type,type === 'signup' ? {...credentials,name:values.get('name')} : credentials);
    await loadNeonSession(type === 'signin');
    if (!user && type === 'signup') {
      await go('signin');
      message('账号已创建，请登录。');
    }
    return;
  }
  if (type === 'ask') {
    const current = storyReference(form.closest('[data-story]'));
    const answer = document.querySelector('#answer');
    answer.textContent = '正在解读…';
    try { answer.textContent = (await api('/ask',{...current,question:values.get('question')})).text; }
    catch (error) { answer.textContent = explainError(error); }
    return;
  }
  if (type === 'preferences' || type === 'delivery') {
    const {document:before,version} = await api('/preferences');
    if (version !== Number(form.dataset.version)) throw Error('STALE');
    const preferences = type === 'delivery' ? {...before,deliveryEnabled:values.has('enabled'),deliveryTime:values.get('time'),timezone:values.get('zone')} :
      {...before,language:values.get('language'),digestLength:values.get('length'),exclusions:entries(values.get('exclusions')),
        topics:priorities(values.get('topics'),before.topics),regions:priorities(values.get('regions'),before.regions),sources:priorities(values.get('sources'),before.sources)};
    const proposal = await api('/preferences/propose',{preferences,version});
    const decision = await confirmSettings(proposal);
    await api('/preferences/decide',{id:proposal.id,decision});
    if (decision === 'confirm') {
      message('设置已更新。');
      await go('profile');
    }
  }
}

document.addEventListener('submit',event => {
  const form = event.target;
  if (!form.dataset.form) return;
  event.preventDefault();
  const control = event.submitter ?? form.querySelector('[type="submit"]');
  if (control?.disabled) return;
  const notice = form.querySelector('[data-auth-notice]');
  const label = control?.textContent;
  if (control) control.disabled = true;
  if (notice && control) {
    notice.textContent = '';
    control.textContent = form.dataset.form === 'signin' ? '登录中…' : '提交中…';
  }
  submit(form).catch(error => {
    if (notice) notice.textContent = explainError(error);
    else message(explainError(error),'error');
  }).finally(() => {
    if (!control) return;
    control.disabled = false;
    if (notice) control.textContent = label;
  });
});

function changeStory(control, action) {
  const parent = control.closest('[data-story]');
  const reference = storyReference(parent);
  if (!reference) return;
  const key = storyKey({digest_id:reference.digestId,position:reference.position});
  const work = (storyActions.get(key) ?? Promise.resolve()).then(async()=>{
    const selector = '[data-story="'+reference.digestId+'"][data-position="'+reference.position+'"]';
    if (action === 'save') {
      const saved = control.getAttribute('aria-pressed') !== 'true';
      await api('/story/save',{...reference,saved});
      const rendered = [...document.querySelectorAll(selector+' [data-action="save"]')];
      for (const button of new Set([...rendered,control])) {
        button.setAttribute('aria-pressed',String(saved));
        button.querySelector('span').textContent = saved ? '已收藏' : '收藏';
      }
      message(saved ? '已收藏' : '已取消收藏');
      if (view==='saved' && !saved && storyActions.get(key)===work) {
        parent.remove();
        const list = screen.querySelector('.story-list');
        if (list && !list.childElementCount) list.outerHTML = empty('这里还没有新闻。');
      }
    } else {
      await api('/story/feedback',{...reference,direction:action});
      for (const button of document.querySelectorAll(selector+' [data-action="more"],'+selector+' [data-action="less"]')) {
        button.setAttribute('aria-pressed',String(button.dataset.action===action));
      }
      message(action==='more' ? '已记录：多看类似' : '已记录：少看类似');
    }
  }).catch(error => message(explainError(error),'error')).finally(()=>{
    if (storyActions.get(key)===work) storyActions.delete(key);
  });
  storyActions.set(key,work);
}

document.addEventListener('click',async event => {
  const control = event.target.closest('button');
  const data = control?.dataset;
  if (!data) return;
  if (data.route) return go(data.route);
  if (!data.action) return;
  if (['save','more','less'].includes(data.action)) return changeStory(control,data.action);
  control.disabled = true;
  try {
    if (data.action === 'retry') {
      const target = readLocation();
      await go(target.route,target.search,{history:'skip'});
    } else if (data.action === 'connect-auth') {
      initialView = readLocation();
      await connectNeonAuth();
    } else if (data.action === 'refresh-session') await loadNeonSession();
    else if (data.action === 'logout') {
      const token = localStorage.getItem(tokenKey());
      if (token && session) {
        await api('/push/remove',{token});
        localStorage.removeItem(tokenKey());
      }
      await neonRequest('signout',{});
      await loadNeonSession();
    } else if (data.action.endsWith('-push')) await push(data.action);
  } catch (error) { message(explainError(error),'error'); }
  finally {control.disabled = false;}
});

if (initialView.route !== 'home') screen.innerHTML = authForm(initialView.route === 'signup' ? 'signup' : 'signin');
await connectNeonAuth();

// 手机推送（可选）：firebase-config.js 里填了 Firebase 公开配置和 VAPID 公钥才会启用。
if (settings.firebase && settings.vapidKey) {
  try {
    const {initializeApp} = await import(sdk+'firebase-app.js');
    app = initializeApp(settings.firebase);
    if ('serviceWorker' in navigator && 'Notification' in window) {
      pushSDK = await import(sdk+'firebase-messaging.js');
      if (await pushSDK.isSupported()) pushSDK.onMessage(pushSDK.getMessaging(app),async payload => {
        const worker = await navigator.serviceWorker.getRegistration();
        if (worker && Notification.permission === 'granted') await worker.showNotification('AI News Agent',{
          body:payload.data?.kind === 'test' ? '手机通知已启用。' : '你的新闻简报已准备好。',
          icon:'./icon.svg',tag:payload.data?.kind === 'test' ? 'news-test' : 'daily-news',
        });
      });
    }
  } catch {
    app = undefined;
  }
}
