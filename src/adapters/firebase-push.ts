// Firebase Cloud Messaging 手机/浏览器推送。只负责发送通知，登录由 Neon Auth 负责。
// 三个 FIREBASE_* 变量都填了才启用；留空即关闭推送。
type ProductionEnv = Record<string, string | undefined>;

const utf8 = new TextEncoder();
const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const encode = (value: unknown) => base64url(utf8.encode(JSON.stringify(value)));
const bytes = (token: string) => Uint8Array.from(atob(token.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const signAlgorithm = {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'};
const oauthUrl = 'https://oauth2.googleapis.com/token';
const firebaseFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export const validProject = (project: string | undefined): project is string =>
  /^[a-z][a-z\d-]{4,29}$/.test(project ?? '');

export function firebasePushConfigured(env: ProductionEnv): boolean {
  return validProject(env.FIREBASE_PROJECT_ID) && Boolean(env.FIREBASE_SERVICE_ACCOUNT_EMAIL && env.FIREBASE_PRIVATE_KEY);
}

export function firebaseSender(env: ProductionEnv, fetcher = firebaseFetch) {
  const project = env.FIREBASE_PROJECT_ID;
  const email = env.FIREBASE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  let access: Promise<string> | undefined;
  async function obtainAccess(): Promise<string> {
    if (!validProject(project) || !email || !privateKey) throw Error('FCM_NOT_CONFIGURED');
    const encoded = privateKey.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
    const signingKey = await crypto.subtle.importKey('pkcs8', bytes(encoded), signAlgorithm, false, ['sign']);
    const iat = Math.floor(Date.now() / 1000);
    const body = encode({alg:'RS256', typ:'JWT'}) + '.' + encode({
      iss:email, aud:oauthUrl, iat, exp:iat+300, scope:'https://www.googleapis.com/auth/firebase.messaging',
    });
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, utf8.encode(body));
    const response = await fetcher(oauthUrl, {method:'POST', body:new URLSearchParams({
      grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion:body+'.'+base64url(new Uint8Array(signature)),
    }), signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw Error('FCM_OAUTH_FAILED');
    const { access_token } = await response.json() as {access_token?:unknown};
    if (typeof access_token !== 'string' || !access_token) throw Error('FCM_OAUTH_FAILED');
    return access_token;
  }
  return async (token: string, test: boolean): Promise<'sent'|'unregistered'|'failed'> => {
    access ??= obtainAccess();
    const response = await fetcher('https://fcm.googleapis.com/v1/projects/' + project + '/messages:send', {
      method:'POST', headers:{Authorization:'Bearer '+await access, 'Content-Type':'application/json'},
      body:JSON.stringify({message:{token, data:{kind:test?'test':'briefing'}, webpush:{
        headers:{TTL:'900',Urgency:'normal'},
        notification:{title:'AI News Agent', body:test?'手机通知已启用。':'你的新闻简报已准备好。', tag:test?'news-test':'daily-news'},
      }}}), signal:AbortSignal.timeout(8000),
    });
    if (response.ok) return 'sent';
    if (response.status === 404) {
      const body = await response.json().catch(() => null) as {error?:{details?:{errorCode?:string}[]}} | null;
      if (body?.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED')) return 'unregistered';
    }
    return 'failed';
  };
}
