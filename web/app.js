// 前端：所有请求都发往同一网址下的 /api（Vercel 转发到 Railway 后端），登录 Cookie 因此是第一方 Cookie。
// 页面：落地页 → 注册/登录 → 首次设置（语言、主题+国家、通知）→ 推荐流（上滑卡片）→ 卡片详情 + 问 AI、搜索、收藏、我的。
import './firebase-config.js';
import {LANGS, TOPICS, STRINGS, uiLanguage} from './i18n.js';

const root = document.querySelector('#app');
const toastRegion = document.querySelector('#toast');
const config = globalThis.NEWS_APP ?? {};
const firebaseSdk = 'https://www.gstatic.com/firebasejs/11.6.1/';
const FREE_AI_CARDS = 8;

const state = {
  lang: uiLanguage(localStorage.getItem('nai-lang') || navigator.language),
  auth: 'checking',            // checking | ready | disabled | unavailable
  user: null,
  session: null,
  prefs: null,
  accountError: null,
  feed: freshFeed(''),
  cards: new Map(),            // 卡片详情缓存（返回推荐流或打开问 AI 不重复请求）
  asks: new Map(),             // 每张卡片的问答记录
  search: {q:'', running:false, result:null, related:[], stage:'', started:0, error:null},
  onboarding: null,
  saving: Promise.resolve(),
};
let firebaseApp;
let pushSDK;

function freshFeed(topic) {
  return {topic, items: [], slides: 0, loading: false, done: false, endShown: false, upsellShown: false, error: null, index: 0, plan: 'free'};
}

// ---------- 小工具 ----------
function t(key, vars = {}) {
  const text = STRINGS[state.lang][key] ?? STRINGS.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''));
}
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}
function safeUrl(raw) {
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function ago(date) {
  const ms = Date.now() - Date.parse(date);
  if (!Number.isFinite(ms)) return '';
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 2) return t('time.now');
  if (m < 60) return t('time.m', {n: m});
  if (m < 60 * 24) return t('time.h', {n: Math.round(m / 60)});
  return t('time.d', {n: Math.round(m / 1440)});
}
const topicName = id => TOPICS.find(topic => topic.id === id)?.[state.lang] ?? id;
const errorText = error => STRINGS[state.lang]['err.' + (error?.message ?? error)] ? t('err.' + (error?.message ?? error)) : t('err.generic');

function toast(text, tone = 'ok') {
  const node = document.createElement('div');
  node.className = 'toast toast-' + tone;
  node.textContent = text;
  toastRegion.replaceChildren(node);
  setTimeout(() => node.remove(), tone === 'error' ? 4500 : 2400);
}

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  save: '<path d="M6 3h12v18l-6-4-6 4z"/>',
  heart: '<path d="M12 20s-7-4.5-7-10a4 4 0 017-2.6A4 4 0 0119 10c0 5.5-7 10-7 10z"/>',
  ban: '<circle cx="12" cy="12" r="8"/><path d="M6.5 6.5l11 11"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  back: '<path d="M19 12H5m6-6-6 6 6 6"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  share: '<path d="M4 12v7a1 1 0 001 1h14a1 1 0 001-1v-7M16 6l-4-4-4 4M12 2v13"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  send: '<path d="M4 12l16-8-6 16-2-7-8-1z"/>',
  ext: '<path d="M14 4h6v6m0-6-9 9m6 1v5a1 1 0 01-1 1H5a1 1 0 01-1-1V8a1 1 0 011-1h5"/>',
  check: '<path d="M5 12l4 4L19 6"/>',
  feed: '<rect x="5" y="3" width="14" height="18" rx="3"/><path d="M9 8h6M9 12h6"/>',
  bookmark: '<path d="M6 3h12v18l-6-4-6 4z"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20v-1a4 4 0 014-4h6a4 4 0 014 4v1"/>',
};
const icon = (name, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

// 每个主题一种底色，没有图片时当卡片头图。
const TINTS = {
  ai: ['#c9d8ff', '#2244d9'], technology: ['#d6e4ff', '#3f5bd8'], business: ['#ffe9a6', '#e0a100'], economy: ['#d9f4e7', '#1d6b45'],
  politics: ['#ffd9d2', '#c2412d'], world: ['#dfe6f5', '#112352'], science: ['#e5dcff', '#6a45d9'], health: ['#d4f3f0', '#11857a'],
  sports: ['#ffe2c4', '#e06a00'], climate: ['#dcefd2', '#3f8a28'], entertainment: ['#ffd8ec', '#c0307a'],
};
function tint(item) {
  const [bg, shape] = TINTS[item.topics?.[0]] ?? ['#eaf0ff', '#2244d9'];
  return `style="--tint:${bg};--shape:${shape}"`;
}
function hero(item, className = 'card-hero') {
  const image = safeUrl(item.imageUrl);
  return `<div class="${className}" ${tint(item)} aria-hidden="true"><span class="shape"></span><span class="dot"></span>${image ? `<img src="${esc(image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</div>`;
}
document.addEventListener('error', event => { if (event.target.tagName === 'IMG') event.target.remove(); }, true);

// ---------- 后端请求 ----------
async function request(path, body, accept) {
  return fetch('/api/web' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...(accept ? {Accept: accept} : {})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    credentials: 'same-origin', cache: 'no-store',
  });
}
async function api(path, body) {
  let response, result;
  try {
    response = await request(path, body);
    result = await response.json();
  } catch { throw Error('SERVICE_UNAVAILABLE'); }
  if (!response.ok) throw Object.assign(Error(result.error ?? 'SERVICE_UNAVAILABLE'), {data: result});
  return result;
}
async function authApi(path, body) {
  let response, result;
  try {
    response = await fetch('/api/auth/' + path, {
      credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(12000),
      ...(body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}),
    });
    result = await response.json();
  } catch { throw Error('NEON_AUTH_UNAVAILABLE'); }
  if (!response.ok) throw Error(result.error ?? 'NEON_AUTH_UNAVAILABLE');
  return result;
}

/** 搜索：后端用 NDJSON 流先发「已找到的报道」，最后发结果。 */
async function streamSearch(query, onPreview) {
  const type = 'application/x-ndjson';
  const response = await request('/news/search', {query, requestId: crypto.randomUUID()}, type);
  if (!response.ok || !response.headers.get('content-type')?.startsWith(type) || !response.body) {
    const result = await response.json().catch(() => ({error: 'SERVICE_UNAVAILABLE'}));
    if (!response.ok) throw Object.assign(Error(result.error ?? 'SERVICE_UNAVAILABLE'), {data: result});
    return result;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += value;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (event.type === 'preview') onPreview(event);
        if (event.type === 'result') {
          if (event.result.error) throw Object.assign(Error(event.result.error), {data: event.result});
          return event.result;
        }
      }
    }
    throw Error('SERVICE_UNAVAILABLE');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function loadAccount() {
  const {user} = await authApi('session');
  state.user = user;
  state.session = null;
  state.prefs = null;
  state.accountError = null;
  if (!user) return;
  try {
    const [session, prefs] = await Promise.all([api('/session'), api('/preferences')]);
    state.session = session;
    state.prefs = prefs.document;
    setLanguage(uiLanguage(prefs.document.language), false);
  } catch (error) {
    state.accountError = error;
  }
}
async function refreshSession() {
  try { state.session = await api('/session'); } catch { /* 额度显示稍后再更新 */ }
}

/** 保存偏好：后端要求先预览（propose）再确认（decide），并检查版本，避免多设备互相覆盖。 */
function savePreferences(patch) {
  const job = state.saving.then(async () => {
    const {document, version} = await api('/preferences');
    const preferences = {...document, ...patch};
    try {
      const proposal = await api('/preferences/propose', {preferences, version});
      await api('/preferences/decide', {id: proposal.id, decision: 'confirm'});
    } catch (error) {
      if (error.message !== 'NO_CHANGE') throw error;
    }
    state.prefs = preferences;
    return preferences;
  });
  state.saving = job.catch(() => {});
  return job;
}

function setLanguage(lang, persist = true) {
  state.lang = lang;
  localStorage.setItem('nai-lang', lang);
  document.documentElement.lang = {zh: 'zh-Hans', en: 'en', ms: 'ms'}[lang];
  if (persist && state.prefs) {
    state.feed = freshFeed('');
    state.cards.clear();
    state.asks.clear();
    return savePreferences({language: LANGS.find(l => l.id === lang).pref});
  }
}

// ---------- 路由 ----------
function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, query = ''] = raw.split('?');
  return {path, params: new URLSearchParams(query)};
}
function go(path, replace = false) {
  const target = '#' + path;
  if (location.hash === target) return render();
  if (replace) { history.replaceState(null, '', target); render(); }
  else location.hash = target;
}
addEventListener('hashchange', () => render());

function guard({path}) {
  const guest = ['/', '/signin', '/signup'];
  if (!state.session) return guest.includes(path) ? null : '/';
  if (!state.prefs?.onboarded) return path.startsWith('/welcome') || path === '/generating' ? null : '/welcome/1';
  if (guest.includes(path)) return '/feed';
  return null;
}

let renderToken = 0;
async function render() {
  const token = ++renderToken;
  const route = parseHash();
  const redirect = state.auth === 'checking' ? null : guard(route);
  if (redirect) return go(redirect, true);
  const {path, params} = route;
  document.body.dataset.theme = path.startsWith('/feed') ? 'dark' : 'light';
  try {
    if (state.auth === 'checking') return paint(splash());
    if (path === '/') return paint(landing());
    if (path === '/signin' || path === '/signup') return paint(authPage(path.slice(1)));
    if (path.startsWith('/welcome/')) return paint(onboardingPage(Number(path.split('/')[2]) || 1));
    if (path === '/generating') return await generatingPage(token);
    if (path.startsWith('/feed')) return feedPage(decodeURIComponent(path.split('/')[2] ?? ''));
    if (path.startsWith('/card/')) return await cardPage(path.split('/')[2], params.get('ask') === '1', token);
    if (path === '/search') return paint(searchPage(params.get('q') ?? ''));
    if (path === '/saved') return await savedPage(token);
    if (path === '/me') return paint(mePage());
    return go(state.session ? '/feed' : '/', true);
  } catch (error) {
    if (token === renderToken) paint(screen(`<div class="center-state"><p>${esc(errorText(error))}</p><button class="btn" data-act="reload">${t('feed.retry')}</button></div>`, true));
  }
}
function paint(html) {
  root.innerHTML = html;
  root.querySelector('[autofocus]')?.focus();
}
const screen = (body, nav = false, active = '') => `<div class="screen">${body}${nav ? dock(active) : ''}</div>`;
function dock(active) {
  const items = [['/feed', 'feed', 'nav.feed'], ['/search', 'search', 'nav.search'], ['/saved', 'bookmark', 'nav.saved'], ['/me', 'user', 'nav.me']];
  return `<nav class="dock" aria-label="Main">${items.map(([path, symbol, key]) =>
    `<button type="button" data-go="${path}" ${active === path ? 'aria-current="page"' : ''}><span class="bar" aria-hidden="true"></span>${icon(symbol, 20)}<span>${t(key)}</span></button>`).join('')}</nav>`;
}
const splash = () => `<div class="screen center-state"><span class="brand-mark big" aria-hidden="true"></span><p>${t('feed.loading')}</p></div>`;

// ---------- 落地页、注册、登录 ----------
function langSwitch() {
  return `<label class="lang-switch"><span class="sr">Language</span><select data-change="ui-lang">${LANGS.map(l =>
    `<option value="${l.id}" ${l.id === state.lang ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>`;
}
function landing() {
  const points = [1, 2, 3].map(n => `<li><span class="num" aria-hidden="true">${n}</span><span><strong>${t(`landing.p${n}.t`)}</strong><small>${t(`landing.p${n}.b`)}</small></span></li>`).join('');
  return `<div class="screen landing">
    <header class="top-bar"><span class="brand"><span class="brand-mark" aria-hidden="true"></span>AI News Agent</span>${langSwitch()}</header>
    <section class="landing-hero"><p class="kicker">${t('brand.tag')}</p><h1>${t('landing.title')}</h1><p>${t('landing.copy')}</p></section>
    <ul class="points">${points}</ul>
    <div class="actions"><button class="btn btn-yellow" data-go="/signup">${t('landing.signup')}</button>
      <button class="btn btn-ghost-light" data-go="/signin">${t('landing.signin')}</button></div>
  </div>`;
}
function authPage(type) {
  const signup = type === 'signup';
  let body;
  if (state.auth !== 'ready') {
    body = state.auth === 'disabled' ? `<p class="notice">${t('err.NEON_AUTH_NOT_CONFIGURED')}</p>`
      : `<p class="notice">${t('auth.unavailable')}</p><button class="btn" data-act="reconnect">${t('auth.retry')}</button>`;
  } else if (state.user && !state.session) {
    body = `<p class="notice">${t('auth.accountError')} ${esc(errorText(state.accountError))}</p><button class="btn" data-act="reconnect">${t('auth.retry')}</button>
      <button class="btn btn-ghost" data-act="signout">${t('me.signout')}</button>`;
  } else {
    body = `<form class="form" data-form="${type}">
      ${signup ? `<label>${t('auth.name')}<input name="name" autocomplete="name" maxlength="80" required></label>` : ''}
      <label>${t('auth.email')}<input name="email" type="email" autocomplete="email" required ${signup ? '' : 'autofocus'}></label>
      <label>${t('auth.password')}<input name="password" type="password" minlength="8" autocomplete="${signup ? 'new-password' : 'current-password'}" required>
        ${signup ? `<small>${t('auth.passwordHint')}</small>` : ''}</label>
      <p class="form-error" role="alert"></p>
      <button class="btn btn-primary" type="submit">${t(signup ? 'auth.signup' : 'auth.signin')}</button>
    </form>
    <button class="link" data-go="${signup ? '/signin' : '/signup'}">${t(signup ? 'auth.toSignin' : 'auth.toSignup')}</button>`;
  }
  return `<div class="screen page auth">
    <header class="top-bar"><button class="icon-btn" data-go="/" aria-label="${t('back')}">${icon('back')}</button>${langSwitch()}</header>
    <h1>${t(signup ? 'auth.signup' : 'auth.signin')}</h1>${body}</div>`;
}

// ---------- 首次设置 ----------
function onboardingState() {
  if (!state.onboarding) {
    const prefs = state.prefs ?? {};
    const topics = new Set(Object.entries(prefs.topics ?? {}).filter(([, weight]) => weight > 0).map(([key]) => key).filter(key => TOPICS.some(topic => topic.id === key)));
    state.onboarding = {lang: state.lang, topics, country: prefs.feedCountry ?? 'MY'};
  }
  return state.onboarding;
}
function progress(step) {
  return `<div class="steps"><span>${t('step', {n: step})}</span><div class="step-bar" aria-hidden="true">${[1, 2, 3].map(n => `<span ${n <= step ? 'class="on"' : ''}></span>`).join('')}</div></div>`;
}
function onboardingPage(step) {
  const onb = onboardingState();
  const backButton = step > 1 ? `<button class="icon-btn" data-go="/welcome/${step - 1}" aria-label="${t('back')}">${icon('back')}</button>` : '';
  if (step === 1) {
    return `<div class="screen page onboarding"><header class="top-bar">${backButton}${progress(1)}</header>
      <h1>${t('onb.lang.title')}</h1><p class="muted">${t('onb.lang.sub')}</p>
      <div class="choices">${LANGS.map(l => `<button type="button" class="choice" data-act="onb-lang" data-value="${l.id}" aria-pressed="${onb.lang === l.id}">
        <span class="tag" aria-hidden="true">${l.tag}</span><span><strong>${esc(l.name)}</strong><small>${esc(l.note)}</small></span><span class="tick" aria-hidden="true">${icon('check', 16)}</span></button>`).join('')}</div>
      <p class="muted small">${t('onb.lang.note')}</p>
      <div class="actions"><button class="btn btn-primary" data-go="/welcome/2">${t('next')}</button></div></div>`;
  }
  if (step === 2) {
    return `<div class="screen page onboarding"><header class="top-bar">${backButton}${progress(2)}</header>
      <h1>${t('onb.topics.title')}</h1><p class="muted">${t('onb.topics.sub')}</p>
      <div class="chips">${TOPICS.map(topic => `<button type="button" class="chip" data-act="onb-topic" data-value="${topic.id}" aria-pressed="${onb.topics.has(topic.id)}">${esc(topic[state.lang])}</button>`).join('')}</div>
      <h2 class="label">${t('onb.country')}</h2>
      <div class="segmented two">${['MY', 'WORLD'].map(c => `<button type="button" data-act="onb-country" data-value="${c}" aria-pressed="${onb.country === c}"><strong>${t('country.' + c)}</strong><small>${t(`country.${c}.note`)}</small></button>`).join('')}</div>
      <div class="actions"><button class="btn btn-primary" data-go="/welcome/3" ${onb.topics.size < 3 ? 'disabled' : ''}>${t('onb.topics.next', {n: onb.topics.size})}</button></div></div>`;
  }
  const pushReady = pushAvailable();
  return `<div class="screen page onboarding"><header class="top-bar">${backButton}${progress(3)}</header>
    <h1>${t('onb.notify.title')}</h1><p class="muted">${t('onb.notify.sub')}</p>
    <section class="panel notify-panel"><span class="bell" aria-hidden="true">${icon('heart', 22)}</span>
      ${pushReady ? `<button class="btn" data-act="onb-push">${t('onb.notify.allow')}</button>` : `<p class="muted small">${t('onb.notify.unavailable')}</p>`}</section>
    <div class="actions"><button class="btn btn-primary" data-act="onb-finish">${t('onb.finish')}</button>
      ${pushReady ? `<button class="btn btn-ghost" data-act="onb-finish">${t('onb.notify.skip')}</button>` : ''}</div></div>`;
}
async function finishOnboarding(button) {
  const onb = onboardingState();
  if (onb.topics.size < 3) return go('/welcome/2');
  button.disabled = true;
  try {
    let timezone = 'Asia/Kuala_Lumpur';
    try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || timezone; } catch { /* 用默认 */ }
    await savePreferences({
      language: LANGS.find(l => l.id === onb.lang).pref,
      topics: Object.fromEntries([...onb.topics].map(id => [id, 4])),
      feedCountry: onb.country, timezone, onboarded: true,
    });
    state.onboarding = null;
    state.feed = freshFeed('');
    go('/generating', true);
  } catch (error) {
    button.disabled = false;
    toast(errorText(error), 'error');
  }
}
async function generatingPage(token) {
  const topics = Object.keys(state.prefs?.topics ?? {}).map(topicName).join('、');
  const steps = ['gen.s1', 'gen.s2', 'gen.s3', 'gen.s4'];
  paint(`<div class="screen page generating"><span class="brand-mark big pulse" aria-hidden="true"></span>
    <h1>${t('gen.title')}</h1><p class="muted">${esc(t('gen.sub', {topics}))}</p>
    <ol class="gen-steps">${steps.map((key, i) => `<li data-step="${i}"><span class="mark" aria-hidden="true"></span>${t(key)}</li>`).join('')}</ol></div>`);
  const mark = n => root.querySelectorAll('.gen-steps li').forEach((li, i) => li.classList.toggle('done', i < n));
  let n = 0;
  const timer = setInterval(() => mark(Math.min(3, ++n)), 700);
  await Promise.all([loadMoreFeed(), new Promise(resolve => setTimeout(resolve, 2400))]);
  clearInterval(timer);
  if (token !== renderToken) return;
  mark(4);
  setTimeout(() => { if (token === renderToken) go('/feed', true); }, 400);
}

// ---------- 推荐流 ----------
function channels(active) {
  const mine = Object.keys(state.prefs?.topics ?? {}).filter(id => TOPICS.some(topic => topic.id === id));
  const list = [['', t('feed.all')], ...mine.map(id => [id, topicName(id)]), ...TOPICS.filter(topic => !mine.includes(topic.id)).map(topic => [topic.id, topic[state.lang]])];
  return `<nav class="channels" aria-label="Channels">${list.map(([id, name]) =>
    `<button type="button" data-go="/feed${id ? '/' + id : ''}" ${id === active ? 'aria-current="true"' : ''}>${esc(name)}</button>`).join('')}</nav>`;
}
function feedPage(topic) {
  if (state.feed.topic !== topic) state.feed = freshFeed(topic);
  const feed = state.feed;
  paint(`<div class="screen feed">
    <header class="feed-top">${channels(topic)}<button class="icon-btn light" data-go="/search" aria-label="${t('nav.search')}">${icon('search')}</button></header>
    <div class="reel" id="reel" tabindex="0">${feed.items.map(slide).join('')}<div class="reel-sentinel" id="reel-tail">${tailState()}</div></div>
    ${dock('/feed')}</div>`);
  const reel = root.querySelector('#reel');
  watchReel(reel);
  if (feed.index) reel.querySelector(`[data-slide="${feed.index}"]`)?.scrollIntoView({block: 'start'});
  if (!feed.items.length && !feed.done) loadMoreFeed();
}
function tailState() {
  const feed = state.feed;
  if (feed.error) return `<div class="center-state light"><p>${esc(errorText(feed.error))}</p><button class="btn btn-yellow" data-act="feed-retry">${t('feed.retry')}</button></div>`;
  if (feed.done && !feed.items.length) return `<div class="center-state light"><p>${t(feed.topic ? 'feed.emptyTopic' : 'feed.empty')}</p></div>`;
  if (feed.done) return endSlide(true);
  return `<div class="center-state light"><span class="spinner" aria-hidden="true"></span><p>${t('feed.loading')}</p></div>`;
}
function endSlide(final) {
  return `<section class="end-slide"><h2>${t('feed.end.title')}</h2><p>${t('feed.end.body')}</p>
    <div class="end-links">
      <button data-act="scroll-top"><strong>${t('feed.end.topics')}</strong><small>${t('feed.end.topicsSub')}</small>${icon('arrow', 18)}</button>
      <button data-go="/search"><strong>${t('feed.end.search')}</strong><small>${t('feed.end.searchSub')}</small>${icon('arrow', 18)}</button>
    </div>${final ? `<button class="link light" data-go="/me">${t('feed.end.settings')}</button>` : ''}</section>`;
}
/** 推荐流里的一页：新闻卡片、会员提示或「已看完」提示。 */
function slide(entry, position) {
  const n = position + 1;
  const wrap = (inner, extra = '') => `<section class="slide" data-slide="${position}" ${extra}>${inner}
    <button type="button" class="next-hint" data-act="next">${icon('up', 16)}${t('feed.next', {n})}</button></section>`;
  if (entry.type === 'upsell') {
    return wrap(`<article class="card upsell"><span class="badge yellow">PRO</span><h2>${t('feed.upsell.title', {n: FREE_AI_CARDS})}</h2>
      <p>${t('feed.upsell.body')}</p><div class="actions"><button class="btn btn-primary" data-go="/me">${t('feed.upsell.cta')}</button>
      <button class="btn btn-ghost" data-act="next">${t('feed.upsell.continue')}</button></div></article>`);
  }
  if (entry.type === 'end') return wrap(endSlide(false));
  const item = entry.item;
  const sources = item.sources ?? [];
  const names = sources.slice(0, 3).map(s => s.name).join(' · ');
  const body = item.kind === 'ai'
    ? `<ul class="points">${(item.points ?? []).map(p => `<li>${esc(p)}</li>`).join('')}</ul>`
    : `${item.originalTitle && item.originalTitle !== item.headline ? `<p class="original"><span>${t('feed.original')}</span> ${esc(item.originalTitle)}</p>` : ''}
       ${item.snippet ? `<p class="snippet">${esc(item.snippet)}</p>` : ''}`;
  return wrap(`<article class="card" data-card="${esc(item.id)}">
    ${hero(item)}
    <div class="card-tags"><span class="badge dark">${esc(item.section || topicName(item.topics?.[0]))}</span><span class="badge light">${esc(ago(item.publishedAt))}</span>
      ${item.kind === 'plain' ? `<span class="badge muted">${t('feed.plain')}</span>` : ''}</div>
    <div class="card-body" data-go="/card/${esc(item.id)}">
      <h2>${esc(item.headline)}</h2>${body}
      ${names ? `<p class="sources">${esc(t('feed.sources', {names, n: sources.length}))}</p>` : ''}
      ${item.reason ? `<p class="why">${esc(t('feed.why', {reason: item.reason}))}</p>` : ''}
    </div>
    <div class="rail">
      <button type="button" class="rail-btn" data-act="save" data-id="${esc(item.id)}" aria-pressed="${Boolean(item.saved)}" aria-label="${t('act.save')}">${icon('save')}</button>
      <button type="button" class="rail-btn" data-act="more" data-id="${esc(item.id)}" aria-pressed="${item.feedback === 'more'}" aria-label="${t('act.more')}">${icon('heart')}</button>
      <button type="button" class="rail-btn" data-act="less" data-id="${esc(item.id)}" aria-pressed="${item.feedback === 'less'}" aria-label="${t('act.less')}">${icon('ban')}</button>
      <button type="button" class="rail-btn ai" data-go="/card/${esc(item.id)}?ask=1" aria-label="${t('act.ai')}">AI</button>
      <button type="button" class="rail-btn go" data-go="/card/${esc(item.id)}" aria-label="${t('act.open')}">${icon('arrow')}</button>
    </div></article>`, `aria-label="${esc(item.headline)}"`);
}
let reelObserver;
function watchReel(reel) {
  reelObserver?.disconnect();
  reelObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      if (entry.target.id === 'reel-tail') { loadMoreFeed(); continue; }
      state.feed.index = Number(entry.target.dataset.slide);
      markSeen(state.feed.items[state.feed.index]?.item);
      if (state.feed.index >= state.feed.items.length - 3) loadMoreFeed();
    }
  }, {root: reel, threshold: 0.6});
  reel.querySelectorAll('.slide, #reel-tail').forEach(node => reelObserver.observe(node));
}
/** 真的滑到才算看过；攒一秒一起送，失败也不影响阅读。 */
const seenQueue = new Set();
let seenTimer;
function markSeen(item) {
  if (!item || item.seen) return;
  item.seen = true;
  seenQueue.add(item.id);
  clearTimeout(seenTimer);
  seenTimer = setTimeout(() => {
    const ids = [...seenQueue].slice(0, 50);
    seenQueue.clear();
    api('/feed/seen', {ids}).catch(() => {});
  }, 1000);
}
async function loadMoreFeed() {
  const feed = state.feed;
  if (feed.loading || feed.done) return;
  feed.loading = true;
  feed.error = null;
  const before = feed.items.length;
  try {
    const exclude = feed.items.flatMap(entry => entry.item ? [entry.item.id] : []).slice(-400);
    const result = await api('/feed', {exclude, ...(feed.topic ? {topic: feed.topic} : {})});
    if (state.feed !== feed) return;
    feed.plan = result.plan;
    const added = [];
    if (!feed.endShown && result.items.length && (result.replay || (result.exhausted && feed.items.length))) { feed.endShown = true; added.push({type: 'end'}); }
    for (const item of result.items) {
      if (item.kind === 'plain' && result.plan === 'free' && !feed.upsellShown) { feed.upsellShown = true; added.push({type: 'upsell'}); }
      added.push({type: 'item', item});
    }
    if (!result.items.length) feed.done = true;
    feed.items.push(...added);
    if (result.items.some(item => item.kind === 'ai')) refreshSession();
  } catch (error) {
    if (state.feed === feed) feed.error = error;
  } finally {
    feed.loading = false;
  }
  appendSlides(feed, before);
}
function appendSlides(feed, from) {
  const reel = root.querySelector('#reel');
  const tail = reel?.querySelector('#reel-tail');
  if (!reel || !tail || state.feed !== feed) return;
  // 新卡片插在「加载中」前面时，浏览器会跟着「加载中」往下跳，造成自动一直加载；所以要停在原来的位置。
  const position = reel.scrollTop;
  tail.insertAdjacentHTML('beforebegin', feed.items.slice(from).map((entry, i) => slide(entry, from + i)).join(''));
  tail.innerHTML = tailState();
  if (Math.abs(reel.scrollTop - position) > 1) reel.scrollTop = position;
  watchReel(reel);
}
function feedItem(id) {
  return state.feed.items.find(entry => entry.item?.id === id)?.item ?? state.cards.get(id)?.item;
}
function scrollReel(step) {
  const reel = root.querySelector('#reel');
  if (reel) reel.scrollBy({top: step * reel.clientHeight, behavior: 'smooth'});
}

// 收藏、多推/少推：先改界面，失败再改回来。
async function cardAction(button) {
  const id = button.dataset.id;
  const action = button.dataset.act;
  const item = feedItem(id) ?? {};
  const detail = state.cards.get(id)?.item;
  const targets = [item, detail].filter(Boolean);
  const previous = {saved: item.saved, feedback: item.feedback};
  try {
    if (action === 'save') {
      const saved = !item.saved;
      targets.forEach(target => { target.saved = saved; });
      syncButtons(id);
      await api(`/feed/cards/${id}/save`, {saved});
      toast(saved ? t('act.saved') : t('act.undone'));
    } else {
      const feedback = item.feedback === action ? null : action;
      targets.forEach(target => { target.feedback = feedback; });
      syncButtons(id);
      await api(`/feed/cards/${id}/feedback`, {feedback});
      toast(feedback ? t(feedback === 'more' ? 'act.moreDone' : 'act.lessDone') : t('act.undone'));
    }
  } catch (error) {
    targets.forEach(target => Object.assign(target, previous));
    syncButtons(id);
    toast(errorText(error), 'error');
  }
}
function syncButtons(id) {
  const item = feedItem(id);
  if (!item) return;
  root.querySelectorAll(`[data-id="${id}"]`).forEach(button => {
    const act = button.dataset.act;
    button.setAttribute('aria-pressed', String(act === 'save' ? Boolean(item.saved) : item.feedback === act));
    const label = button.querySelector('.label');
    if (label && act === 'save') label.textContent = item.saved ? t('act.saved') : t('act.save');
  });
}

// ---------- 卡片详情 + 问 AI ----------
async function cardPage(id, askOpen, token) {
  if (!/^[0-9a-f-]{36}$/.test(id ?? '')) return go('/feed', true);
  let detail = state.cards.get(id);
  if (!detail) {
    paint(screen(`<div class="center-state"><span class="spinner" aria-hidden="true"></span></div>`));
    detail = await api('/feed/cards/' + id);
    state.cards.set(id, detail);
    const inFeed = state.feed.items.find(entry => entry.item?.id === id);
    if (inFeed && detail.item.kind === 'ai') inFeed.item = {...inFeed.item, ...detail.item};
    if (detail.item.kind === 'ai') refreshSession();
  }
  if (token !== renderToken) return;
  paint(storyHtml(detail, askOpen));
  if (askOpen) root.querySelector('.ask-input')?.focus();
}
function storyHtml(detail, askOpen) {
  const item = detail.item;
  const sources = item.sources ?? [];
  const tabs = item.kind === 'ai'
    ? [['points', t('story.points')], ['why', t('story.why')], ['sources', t('story.sources')]]
    : [['sources', t('story.sources')]];
  const tab = (key) => {
    if (key === 'points') return `<ul class="points big">${(item.points ?? []).map(p => `<li>${esc(p)}</li>`).join('')}</ul>`;
    if (key === 'why') return `<p class="lead">${esc(item.whyItMatters)}</p>`;
    return `<div class="quotes">${sources.map((s, i) => `<blockquote><cite>[${i + 1}] ${esc(s.name)}</cite><p>${esc(s.preview || t('story.noPreview'))}</p></blockquote>`).join('')}</div>`;
  };
  return `<div class="screen story">
    <div class="story-hero">${hero(item, 'story-image')}
      <div class="story-bar"><button class="icon-btn glass" data-act="back" aria-label="${t('back')}">${icon('back')}</button>
        <span class="spacer"></span>
        <button class="icon-btn glass" data-act="save" data-id="${esc(item.id)}" aria-pressed="${Boolean(item.saved)}" aria-label="${t('act.save')}">${icon('save')}</button>
        <button class="icon-btn glass" data-act="share" aria-label="${t('act.share')}">${icon('share')}</button></div></div>
    <div class="story-body">
      <div class="meta"><span class="badge blue">${esc(item.section || topicName(item.topics?.[0]))}</span><span>${esc(t('story.ago', {t: ago(item.publishedAt), n: sources.length}))}</span></div>
      <h1>${esc(item.headline)}</h1>
      ${item.kind === 'plain' && item.originalTitle !== item.headline ? `<p class="original"><span>${t('feed.original')}</span> ${esc(item.originalTitle)}</p>` : ''}
      ${detail.aiLocked ? `<div class="locked"><p>${t('story.locked')}</p><button class="btn btn-small" data-go="/me">${t('feed.upsell.cta')}</button></div>` : ''}
      <div class="tabs" role="tablist">${tabs.map(([key, name], i) => `<button role="tab" data-act="tab" data-tab="${key}" aria-selected="${i === 0}">${name}</button>`).join('')}</div>
      ${tabs.map(([key], i) => `<div class="tab-panel" data-panel="${key}" ${i ? 'hidden' : ''}>${tab(key)}</div>`).join('')}
      <section class="read-list"><h2>${t('story.read')}</h2>${sources.map((s, i) => {
        const url = safeUrl(s.url);
        return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><span class="n">[${i + 1}]</span><span class="name">${esc(s.name)}</span><small>${esc(ago(s.publishedAt))}</small>${icon('ext', 16)}</a>` : '';
      }).join('')}</section>
      <div class="story-actions">
        <button class="btn btn-ghost btn-small" data-act="more" data-id="${esc(item.id)}" aria-pressed="${item.feedback === 'more'}">${icon('heart', 16)}${t('act.more')}</button>
        <button class="btn btn-ghost btn-small" data-act="less" data-id="${esc(item.id)}" aria-pressed="${item.feedback === 'less'}">${icon('ban', 16)}${t('act.less')}</button>
      </div>
    </div>
    <div class="ask-dock">${state.session?.ai ? `<div class="preset-row">${detail.presets.map(p => `<button class="chip small" data-act="ask-preset" data-preset="${p.id}">${esc(p.text)}</button>`).join('')}</div>
      <button class="ask-open" data-act="ask-open">${icon('send', 16)}<span>${t('story.askPlaceholder')}</span></button>` : `<p class="muted small">${t('ask.off')}</p>`}</div>
    ${askOpen && state.session?.ai ? askSheet(detail) : ''}
  </div>`;
}
function askSheet(detail) {
  const item = detail.item;
  const log = state.asks.get(item.id) ?? [];
  const limits = state.session?.limits ?? {};
  const left = Math.max(0, (limits.ask ?? 0) - (state.session?.used?.ask ?? 0));
  const messages = log.map(m => m.role === 'user' ? `<p class="msg user">${esc(m.text)}</p>`
    : m.role === 'pending' ? `<div class="msg ai pending"><span class="spinner small" aria-hidden="true"></span>${t('ask.thinking')}</div>`
      : m.role === 'error' ? `<p class="msg ai error">${esc(m.text)}</p>`
        : `<div class="msg ai"><p>${esc(m.answer)}</p>
          ${m.citations?.length ? `<div class="cites"><span>${t('ask.cite')}</span>${m.citations.map(c => {
            const url = safeUrl(c.url);
            return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">[${c.n}] ${esc(c.name)}</a>` : `<span>[${c.n}] ${esc(c.name)}</span>`;
          }).join('')}</div>` : ''}
          ${m.notCovered ? `<small>${esc(t('ask.notCovered', {text: m.notCovered}))}</small>` : ''}</div>`).join('');
  return `<div class="sheet-backdrop" data-act="ask-close"></div>
  <section class="sheet" role="dialog" aria-modal="true" aria-label="${t('ask.title')}">
    <header class="sheet-head"><span class="ai-badge" aria-hidden="true">AI</span><div><strong>${t('ask.title')}</strong>
      <small>${esc(t('ask.sub', {n: item.sources?.length ?? 0}))}</small></div>
      <button class="icon-btn" data-act="ask-close" aria-label="${t('ask.close')}">${icon('close')}</button></header>
    <div class="sheet-context"><small>${t('ask.discussing')}</small><strong>${esc(item.headline)}</strong></div>
    <div class="messages" id="messages">${messages}
      <div class="suggest"><small>${t('ask.suggest')}</small><div class="preset-row wrap">${detail.presets.map(p =>
        `<button class="chip small" data-act="ask-preset" data-preset="${p.id}">${esc(p.text)}</button>`).join('')}</div>
        <button class="link" data-act="ask-search">${t('ask.more')}</button></div></div>
    <form class="ask-form" data-form="ask"><input class="ask-input" name="question" maxlength="300" autocomplete="off" placeholder="${t('story.askPlaceholder')}" required>
      <button class="icon-btn send" type="submit" aria-label="${t('ask.send')}">${icon('send')}</button></form>
    <p class="quota-note">${state.session?.limits ? t('ask.left', {n: left}) : t('ask.unlimited')}</p>
  </section>`;
}
async function ask(cardId, input) {
  const detail = state.cards.get(cardId);
  if (!detail) return;
  const log = state.asks.get(cardId) ?? [];
  state.asks.set(cardId, log);
  const label = input.preset ? detail.presets.find(p => p.id === input.preset)?.text : input.question;
  log.push({role: 'user', text: label}, {role: 'pending'});
  redrawAsk(detail);
  try {
    const answer = await api(`/feed/cards/${cardId}/ask`, {requestId: crypto.randomUUID(), ...input});
    log.splice(log.length - 1, 1, {role: 'ai', ...answer});
    if (input.question) await refreshSession();
  } catch (error) {
    log.splice(log.length - 1, 1, {role: 'error', text: errorText(error)});
  }
  redrawAsk(detail);
}
function redrawAsk(detail) {
  if (!parseHash().path.startsWith('/card/' + detail.item.id)) return;
  const typed = root.querySelector('.ask-input')?.value ?? '';
  paint(storyHtml(detail, true));
  const input = root.querySelector('.ask-input');
  if (input) { input.value = typed; input.focus(); }
  const box = root.querySelector('#messages');
  if (box) box.scrollTop = box.scrollHeight;
}

// ---------- 搜索 ----------
function recentSearches() {
  try { return JSON.parse(localStorage.getItem('nai-recent') || '[]').slice(0, 8); } catch { return []; }
}
function remember(query) {
  const list = [query, ...recentSearches().filter(q => q !== query)].slice(0, 8);
  localStorage.setItem('nai-recent', JSON.stringify(list));
}
function searchPage(query) {
  const s = state.search;
  const limits = state.session?.limits;
  const left = Math.max(0, (limits?.search ?? 0) - (state.session?.used?.search ?? 0));
  const showing = s.q && s.q === query;
  const recent = recentSearches();
  return screen(`<div class="page search">
    <h1>${t('search.title')}</h1>
    <form class="search-form" data-form="search" role="search"><span class="search-icon">${icon('search', 18)}</span>
      <input name="q" value="${esc(query)}" maxlength="300" placeholder="${t('search.placeholder')}" autocomplete="off" ${showing ? '' : 'autofocus'} required>
      <button class="btn btn-primary btn-small" type="submit" ${s.running ? 'disabled' : ''}>${t('search.go')}</button></form>
    <p class="quota-note left">${state.session?.fresh ? `${t('search.left', {n: left})} · ${t('search.freeNote')}` : t('search.off')}</p>
    <div id="search-results">${showing ? searchResults() : `
      ${recent.length ? `<section class="block"><div class="block-head"><h2>${t('search.recent')}</h2><button class="link" data-act="clear-recent">${t('search.clear')}</button></div>
        <div class="chips">${recent.map(q => `<button class="chip" data-act="search-again" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div></section>` : ''}
      <section class="block"><h2>${t('search.topics')}</h2><div class="chips">${TOPICS.map(topic =>
        `<button class="chip" data-act="search-again" data-q="${esc(topic[state.lang])}">${esc(topic[state.lang])}</button>`).join('')}</div></section>`}</div>
  </div>`, true, '/search');
}
function searchResults() {
  const s = state.search;
  const result = s.result;
  const elapsed = ((s.finished || performance.now()) - s.started) / 1000;
  const cards = result?.cards ?? s.error?.data?.cards ?? [];
  const status = s.running
    ? `<p class="search-status"><span class="spinner small" aria-hidden="true"></span>${t(s.stage === 'generation' ? 'search.writing' : s.related.length ? 'search.related' : 'search.finding')} · ${t('search.elapsed', {s: elapsed.toFixed(1)})}</p>`
    : s.error ? `<p class="search-status warn">${esc(errorText(s.error))}</p>`
      : result?.source === 'cache' ? `<p class="search-status ok">${t('search.fromCache')}</p>`
        : result?.source === 'pool' ? `<p class="search-status ok">${t('search.fromPool')}</p>`
          : result?.warning === 'FRESH_SEARCH_NOT_CONFIGURED' ? ''
          : result?.warning ? `<p class="search-status warn">${esc(errorText(result.warning))}</p>` : '';
  const briefing = result?.briefing ? briefingHtml(result.briefing, elapsed) : '';
  const related = result?.related ?? s.related;
  const nothing = !s.running && !briefing && !cards.length && !related.length;
  return `${status}${briefing}
    ${!s.running && result && !result.briefing && result.source === 'live' && related.length && !result.warning ? `<p class="muted small">${t('search.noBriefing')}</p>` : ''}
    ${cards.length ? `<section class="block"><h2>${t('search.pool')}</h2><div class="mini-cards">${cards.map(miniCard).join('')}</div></section>` : ''}
    ${related.length ? `<section class="block"><h2>${t('search.archive')}</h2><div class="link-list">${related.map(r => {
      const url = safeUrl(r.url);
      return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><strong>${esc(r.title)}</strong><small>${esc(r.source)} · ${esc(ago(r.published_at))}</small>${icon('ext', 16)}</a>` : '';
    }).join('')}</div></section>` : ''}
    ${nothing ? `<p class="muted">${t('search.none')}</p>` : ''}
    ${!s.running ? `<a class="link" href="https://search.brave.com/news?q=${encodeURIComponent(s.q)}" target="_blank" rel="noopener noreferrer">${t('search.brave')}</a>` : ''}`;
}
function briefingHtml(briefing, elapsed) {
  const items = briefing.sections.flatMap(section => section.items);
  const sources = [];
  const number = source => {
    let index = sources.findIndex(s => s.url === source.url);
    if (index < 0) { sources.push(source); index = sources.length - 1; }
    return index + 1;
  };
  const points = items.map(item => {
    const cites = [...new Set((item.sources ?? []).map(number))];
    return `<li><span class="num" aria-hidden="true"></span><div><strong>${esc(item.headline)}</strong>
      <p>${esc(item.summary)} ${cites.map(n => `<a class="cite" href="#src-${n}">[${n}]</a>`).join('')}</p>
      ${item.whyItMatters ? `<small>${esc(item.whyItMatters)}</small>` : ''}</div></li>`;
  }).join('');
  return `<article class="answer"><div class="answer-head"><span class="ai-badge" aria-hidden="true">AI</span>
      <small>${t('search.basis', {n: sources.length})}${state.search.result?.source === 'live' ? ' · ' + t('search.elapsed', {s: elapsed.toFixed(0)}) : ''}</small></div>
    <ol class="answer-points">${points}</ol><small class="muted">${t('search.cite')}</small></article>
    <section class="block"><h2>${t('search.sourcesN', {n: sources.length})}</h2><div class="source-strip">${sources.map((s, i) => {
      const url = safeUrl(s.url);
      return `<a id="src-${i + 1}" ${url ? `href="${esc(url)}" target="_blank" rel="noopener noreferrer"` : ''}><span class="n">[${i + 1}]</span><strong>${esc(s.name)}</strong><small>${esc(ago(s.publishedAt))}</small></a>`;
    }).join('')}</div></section>`;
}
function miniCard(item) {
  return `<button class="mini-card" data-go="/card/${esc(item.id)}">${hero(item, 'mini-image')}<span><strong>${esc(item.headline)}</strong>
    <small>${esc([item.sources?.[0]?.name, ago(item.publishedAt)].filter(Boolean).join(' · '))}${item.kind === 'ai' ? ' · AI' : ''}</small></span></button>`;
}
async function runSearch(query) {
  const s = state.search;
  if (s.running) return;
  Object.assign(s, {q: query, running: true, result: null, related: [], stage: '', error: null, started: performance.now(), finished: 0});
  remember(query);
  go('/search?q=' + encodeURIComponent(query));
  const redraw = () => {
    const box = root.querySelector('#search-results');
    if (box && parseHash().path === '/search') box.innerHTML = searchResults();
  };
  redraw();
  const timer = setInterval(redraw, 250);
  try {
    s.result = await streamSearch(query, ({stage, related}) => { s.stage = stage; s.related = related ?? []; redraw(); });
    if (s.result.source === 'live') refreshSession();
  } catch (error) {
    s.error = error;
  } finally {
    clearInterval(timer);
    s.running = false;
    s.finished = performance.now();
    if (parseHash().path === '/search') render();
  }
}

// ---------- 收藏 ----------
async function savedPage(token) {
  paint(screen(`<div class="page"><h1>${t('saved.title')}</h1><div class="center-state"><span class="spinner" aria-hidden="true"></span></div></div>`, true, '/saved'));
  const {items} = await api('/feed/saved');
  if (token !== renderToken) return;
  paint(screen(`<div class="page saved"><h1>${t('saved.title')}</h1>${items.length
    ? `<div class="mini-cards">${items.map(miniCard).join('')}</div>` : `<div class="empty">${icon('bookmark', 28)}<p>${t('saved.empty')}</p></div>`}</div>`, true, '/saved'));
}

// ---------- 我的 ----------
function mePage() {
  const prefs = state.prefs ?? {};
  const session = state.session ?? {};
  const pro = session.plan === 'pro';
  const limits = session.limits ?? {};
  const used = session.used ?? {};
  const quota = (label, kind) => `<div class="row"><span>${label}</span><span>${used[kind] ?? 0} / ${limits[kind] == null ? t('me.unlimited') : limits[kind]}</span></div>`;
  const mine = new Set(Object.entries(prefs.topics ?? {}).filter(([, w]) => w > 0).map(([k]) => k));
  const name = state.user?.name || state.user?.email || '';
  return screen(`<div class="page me">
    <h1>${t('me.title')}</h1>
    <div class="profile"><span class="avatar" aria-hidden="true">${esc(name.slice(0, 1).toUpperCase())}</span>
      <span><strong>${esc(state.user?.name || '')}</strong><small>${esc(state.user?.email || '')} · ${t(pro ? 'me.pro' : 'me.free')}</small></span></div>
    <section class="group"><h2>${t('me.reading')}</h2>
      <div class="field"><span>${t('me.language')}</span><div class="segmented three">${LANGS.map(l =>
        `<button data-act="set-lang" data-value="${l.id}" aria-pressed="${state.lang === l.id}">${esc(l.name)}</button>`).join('')}</div></div>
      <div class="field"><span>${t('me.country')}</span><div class="segmented two">${['MY', 'WORLD'].map(c =>
        `<button data-act="set-country" data-value="${c}" aria-pressed="${(prefs.feedCountry ?? 'MY') === c}">${t('country.' + c)}</button>`).join('')}</div></div>
      <div class="field"><span>${t('me.topics')} <small class="muted">${t('me.topicsHint')}</small></span><div class="chips">${TOPICS.map(topic =>
        `<button class="chip" data-act="set-topic" data-value="${topic.id}" aria-pressed="${mine.has(topic.id)}">${esc(topic[state.lang])}</button>`).join('')}</div></div>
    </section>
    <section class="group"><h2>${t('me.notify')}</h2>${pushAvailable()
      ? `<div class="button-list"><button data-act="push-on">${t('me.pushOn')}</button><button data-act="push-test">${t('me.pushTest')}</button><button data-act="push-off">${t('me.pushOff')}</button></div>`
      : `<p class="muted small">${t('me.pushNone')}</p>`}</section>
    <section class="group"><h2>${t('me.plan')}</h2>
      <div class="rows"><div class="row"><strong>${t(pro ? 'me.pro' : 'me.free')}</strong><span class="muted">${t('me.today')}</span></div>
        ${quota(t('me.aiCards'), 'ai_card')}${quota(t('me.searches'), 'search')}${quota(t('me.asks'), 'ask')}</div>
      ${pro ? '' : `<p class="upgrade">${t('me.upgrade')}</p>`}</section>
    <section class="group"><h2>${t('me.account')}</h2><button class="btn btn-danger" data-act="signout">${t('me.signout')}</button></section>
  </div>`, true, '/me');
}
async function changePreference(button, patch, resetFeed = true) {
  button.disabled = true;
  try {
    await savePreferences(patch);
    if (resetFeed) { state.feed = freshFeed(''); state.cards.clear(); }
    toast(t('me.saved'));
  } catch (error) {
    toast(errorText(error), 'error');
  }
  render();
}

// ---------- 推送 ----------
function pushAvailable() {
  return Boolean(state.session?.push && config.firebase && config.vapidKey && 'Notification' in window && 'serviceWorker' in navigator);
}
const tokenKey = () => 'nai-push:' + state.user?.uid;
async function firebase() {
  if (!firebaseApp) {
    const {initializeApp} = await import(firebaseSdk + 'firebase-app.js');
    firebaseApp = initializeApp(config.firebase);
  }
  pushSDK ??= await import(firebaseSdk + 'firebase-messaging.js');
  if (!await pushSDK.isSupported()) throw Error('UNSUPPORTED');
  return pushSDK.getMessaging(firebaseApp);
}
async function push(action) {
  if (!pushAvailable()) return toast(t('push.unsupported'), 'error');
  let token = localStorage.getItem(tokenKey());
  if (action === 'test') {
    if (!token) return toast(t('push.first'));
    await api('/push/test', {token});
    return toast(t('push.test'));
  }
  let messaging;
  try { messaging = await firebase(); } catch { return toast(t('push.unsupported'), 'error'); }
  if (action === 'off') {
    if (token) await api('/push/remove', {token});
    await pushSDK.deleteToken(messaging).catch(() => {});
    localStorage.removeItem(tokenKey());
    return toast(t('push.disabled'));
  }
  if (await Notification.requestPermission() !== 'granted') return toast(t('push.denied'), 'error');
  const serviceWorkerRegistration = await navigator.serviceWorker.register('./firebase-messaging-sw.js');
  token = await pushSDK.getToken(messaging, {vapidKey: config.vapidKey, serviceWorkerRegistration});
  await api('/push/register', {token});
  localStorage.setItem(tokenKey(), token);
  toast(t('push.enabled'));
}

// ---------- 事件 ----------
document.addEventListener('click', async event => {
  const target = event.target.closest('[data-go], [data-act]');
  if (!target || target.disabled) return;
  if (target.dataset.go && !target.dataset.act) {
    if (event.target.closest('a[href]')) return;
    return go(target.dataset.go);
  }
  const act = target.dataset.act;
  const route = parseHash();
  const cardId = route.path.startsWith('/card/') ? route.path.split('/')[2] : null;
  try {
    switch (act) {
      case 'reload': return render();
      case 'reconnect': return connect();
      case 'next': return scrollReel(1);
      case 'scroll-top': {
        const channel = root.querySelector('.channels button:not([aria-current])');
        channel?.scrollIntoView({inline: 'center', block: 'nearest', behavior: 'smooth'});
        channel?.focus({preventScroll: true});
        return;
      }
      case 'feed-retry': state.feed.error = null; return loadMoreFeed();
      case 'save': case 'more': case 'less': return cardAction(target);
      case 'back': return history.length > 1 ? history.back() : go('/feed');
      case 'share': {
        const url = location.href.split('?')[0];
        if (navigator.share) return navigator.share({title: state.cards.get(cardId)?.item.headline, url}).catch(() => {});
        await navigator.clipboard.writeText(url);
        return toast(t('act.copied'));
      }
      case 'tab':
        root.querySelectorAll('[role="tab"]').forEach(tab => tab.setAttribute('aria-selected', String(tab === target)));
        root.querySelectorAll('.tab-panel').forEach(panel => { panel.hidden = panel.dataset.panel !== target.dataset.tab; });
        return;
      case 'ask-open': return go(`/card/${cardId}?ask=1`, true);
      case 'ask-close': return go(`/card/${cardId}`, true);
      case 'ask-preset':
        if (!route.params.get('ask')) history.replaceState(null, '', `#/card/${cardId}?ask=1`);
        return ask(cardId, {preset: target.dataset.preset});
      case 'ask-search': return go('/search?q=' + encodeURIComponent(state.cards.get(cardId)?.item.originalTitle ?? ''));
      case 'search-again': return runSearch(target.dataset.q);
      case 'clear-recent': localStorage.removeItem('nai-recent'); return render();
      case 'onb-lang': onboardingState().lang = target.dataset.value; setLanguage(target.dataset.value, false); return render();
      case 'onb-topic': {
        const topics = onboardingState().topics;
        topics.has(target.dataset.value) ? topics.delete(target.dataset.value) : topics.add(target.dataset.value);
        return render();
      }
      case 'onb-country': onboardingState().country = target.dataset.value; return render();
      case 'onb-push': target.disabled = true; await push('on'); target.disabled = false; return;
      case 'onb-finish': return finishOnboarding(target);
      case 'set-lang': target.disabled = true; await setLanguage(target.dataset.value); toast(t('me.saved')); return render();
      case 'set-country': return changePreference(target, {feedCountry: target.dataset.value});
      case 'set-topic': {
        const topics = {...(state.prefs?.topics ?? {})};
        if (topics[target.dataset.value] > 0) delete topics[target.dataset.value]; else topics[target.dataset.value] = 4;
        return changePreference(target, {topics});
      }
      case 'push-on': return await push('on');
      case 'push-test': return await push('test');
      case 'push-off': return await push('off');
      case 'signout': {
        const token = localStorage.getItem(tokenKey());
        if (token && state.session) await api('/push/remove', {token}).catch(() => {});
        localStorage.removeItem(tokenKey());
        await authApi('signout', {});
        Object.assign(state, {user: null, session: null, prefs: null, feed: freshFeed(''), onboarding: null});
        state.cards.clear(); state.asks.clear();
        return go('/', true);
      }
    }
  } catch (error) {
    toast(errorText(error), 'error');
  }
});

document.addEventListener('change', event => {
  if (event.target.dataset.change === 'ui-lang') { setLanguage(event.target.value, false); render(); }
});

document.addEventListener('submit', async event => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const values = new FormData(form);
  const type = form.dataset.form;
  if (type === 'search') {
    const query = String(values.get('q') ?? '').trim();
    if (query) runSearch(query);
    return;
  }
  if (type === 'ask') {
    const question = String(values.get('question') ?? '').trim();
    const cardId = parseHash().path.split('/')[2];
    form.reset();
    if (question) ask(cardId, {question});
    return;
  }
  if (type === 'signin' || type === 'signup') {
    const button = form.querySelector('button[type="submit"]');
    const error = form.querySelector('.form-error');
    button.disabled = true;
    error.textContent = '';
    try {
      const credentials = {email: values.get('email'), password: values.get('password')};
      await authApi(type, type === 'signup' ? {...credentials, name: values.get('name')} : credentials);
      await loadAccount();
      if (!state.user && type === 'signup') { toast(t('auth.created')); return go('/signin'); }
      go(state.prefs?.onboarded ? '/feed' : '/welcome/1', true);
    } catch (problem) {
      error.textContent = errorText(problem);
      button.disabled = false;
    }
  }
});

// 电脑上用键盘翻推荐流：↓ / j 下一条，↑ / k 上一条。
document.addEventListener('keydown', event => {
  if (!parseHash().path.startsWith('/feed') || event.target.closest('input, textarea, select')) return;
  if (['ArrowDown', 'j', 'PageDown'].includes(event.key)) { event.preventDefault(); scrollReel(1); }
  if (['ArrowUp', 'k', 'PageUp'].includes(event.key)) { event.preventDefault(); scrollReel(-1); }
  if (event.key === 'Escape' && parseHash().params.get('ask')) go(parseHash().path, true);
});

// ---------- 启动 ----------
async function connect() {
  state.auth = 'checking';
  render();
  try {
    const {enabled} = await authApi('config');
    state.auth = enabled ? 'ready' : 'disabled';
    if (enabled) await loadAccount();
  } catch {
    state.auth = 'unavailable';
  }
  // 已登录但读不到账号资料：留在登录页显示原因。
  if (state.user && !state.session) return go('/signin', true);
  render();
}

setLanguage(state.lang, false);
await connect();

// 前台收到推送时，用系统通知显示。
if (config.firebase && config.vapidKey && 'serviceWorker' in navigator && 'Notification' in window) {
  firebase().then(messaging => pushSDK.onMessage(messaging, async payload => {
    const worker = await navigator.serviceWorker.getRegistration();
    if (worker && Notification.permission === 'granted') {
      await worker.showNotification('AI News Agent', {body: payload.notification?.body ?? payload.data?.body ?? 'AI News Agent', icon: './icon.svg', tag: payload.data?.kind ?? 'news'});
    }
  })).catch(() => {});
}
