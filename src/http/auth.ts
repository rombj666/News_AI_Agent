// 登录相关接口（/api/auth/*），并把已登录的请求转交给网页 API（/api/web/*）。
// 使用 @neon/auth/server：密码和会话都由 Neon Auth 管理，浏览器只拿到 HTTP-only Cookie。
import { createAuthServer, resolveNeonAuthLogging, serializeSetCookie } from '@neon/auth/server';
import { z } from 'zod';
import { readJSON, webRequest, type FeedServices } from './web-api.js';
import type { Database } from '../db/database.js';
import type { NewsNowHandler } from '../services/news-now.js';

type Env = Record<string, string | undefined>;
export type AuthSettings = {baseUrl:string;cookieSecret:string;origin:string};

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const login = z.object({email,password:z.string().min(1).max(128)}).strict();
const signup = login.extend({name:z.string().trim().min(1).max(120),password:z.string().min(8).max(128)});
const log = resolveNeonAuthLogging({logLevel:'silent'});

/**
 * 读取 Neon Auth 设置。NEON_AUTH_ORIGIN 是用户在浏览器里看到的网站地址：
 * 正式环境 = Vercel 网址（https），本地 = http://localhost:端口。
 * 返回 null 代表设置不完整或格式不对（启动检查会提前报出具体变量名）。
 */
export function authSettings(env:Env):AuthSettings | null {
  const baseUrl = env.NEON_AUTH_BASE_URL?.trim();
  const cookieSecret = env.NEON_AUTH_COOKIE_SECRET?.trim();
  const origin = env.NEON_AUTH_ORIGIN?.trim();
  if (!baseUrl || !origin || !cookieSecret || cookieSecret.length < 32) return null;
  try {
    const provider = new URL(baseUrl);
    const client = new URL(origin);
    if (provider.protocol !== 'https:' || !provider.hostname.includes('.neonauth.') ||
        !provider.hostname.endsWith('.neon.tech') || provider.username || provider.password || provider.search || provider.hash ||
        client.origin !== origin || (client.protocol !== 'https:' && client.hostname !== 'localhost')) return null;
    return {baseUrl,cookieSecret,origin};
  } catch { return null; }
}

/** 处理 /api/auth/* 与 /api/web/*；其他路径返回 null，交给调用者处理。 */
export async function handleApi(request:Request,env:Env,config:AuthSettings|null,localDb?:Database,freshNews?:NewsNowHandler,feed?:FeedServices):Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const authRoute = path.startsWith('/api/auth/');
  const appRoute = path.startsWith('/api/web/');
  if (!authRoute && !appRoute) return null;
  const headers = new Headers({'Cache-Control':'no-store'});
  const json = (status:number,body:unknown) => Response.json(body,{headers,status});
  if (path === '/api/auth/config' && request.method === 'GET') return json(200,{enabled:Boolean(config)});
  if (!config) return json(503,{error:'NEON_AUTH_NOT_CONFIGURED'});

  // 防跨站请求：写操作必须带上与网站一致的 Origin。
  const origin = request.headers.get('origin');
  if ((origin && origin !== config.origin) || (request.method === 'POST' && origin !== config.origin)) {
    return json(403,{error:'ORIGIN_NOT_ALLOWED'});
  }

  const auth = createAuthServer({...config, log, sameSite:'lax', context:() => ({
    getCookies:() => request.headers.get('cookie') ?? '',
    getHeader:name => request.headers.get(name),
    getOrigin:() => config.origin,
    getFramework:() => 'node',
    setCookie:(name,value,options) => {
      // Trust the SDK's cookie names and values and keep its security flags.
      headers.append('Set-Cookie',serializeSetCookie({name,value,...options}));
    },
  })});
  async function currentUser() {
    const {data,error} = await auth.getSession();
    if (error) throw Error('NEON_AUTH_SESSION_FAILED');
    const user = data?.user;
    return user ? {uid:user.id,email:user.email,name:user.name,emailVerified:user.emailVerified} : null;
  }

  if (appRoute) {
    const response = await webRequest(request,env,config.origin,currentUser,localDb,freshNews,feed);
    for (const cookie of headers.getSetCookie()) response.headers.append('Set-Cookie',cookie);
    return response;
  }

  try {
    if (request.method === 'GET' && path === '/api/auth/session') return json(200,{user:await currentUser()});
    if (request.method !== 'POST') return json(404,{error:'NOT_FOUND'});
    if (path === '/api/auth/signup') {
      const input = signup.parse(await readJSON(request));
      const {error} = await auth.signUp.email(input);
      return error ? json(400,{error:'SIGN_UP_FAILED'}) : json(201,{ok:true});
    }
    if (path === '/api/auth/signin') {
      const input = login.parse(await readJSON(request));
      const {error} = await auth.signIn.email(input);
      if (!error) return json(200,{ok:true});
      if (error.status === 401 && error.code === 'invalid_credentials') {
        return json(401,{error:'SIGN_IN_FAILED'});
      }
      if (error.status === 429) return json(429,{error:'AUTH_RATE_LIMITED'});
      return json(503,{error:'NEON_AUTH_UNAVAILABLE'});
    }
    if (path === '/api/auth/signout') {
      const {error} = await auth.signOut();
      return error ? json(503,{error:'NEON_AUTH_UNAVAILABLE'}) : json(200,{ok:true});
    }
    return json(404,{error:'NOT_FOUND'});
  } catch (error) {
    if (error instanceof z.ZodError || (error instanceof Error && error.message === 'INVALID_BODY')) return json(400,{error:'INVALID_INPUT'});
    return json(503,{error:'NEON_AUTH_UNAVAILABLE'});
  }
}
