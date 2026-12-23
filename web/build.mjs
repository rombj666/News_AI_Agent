// Vercel 构建脚本：把网页文件复制到 dist/，并根据 Vercel 环境变量生成 firebase-config.js。
// 本地也可以运行：node web/build.mjs
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const here = new URL('./', import.meta.url);
const dist = new URL('./dist/', import.meta.url);
const files = ['index.html','app.css','app.js','i18n.js','firebase-config.js','manifest.webmanifest','firebase-messaging-sw.js','icon.svg'];

// 1. 部署到 Vercel 时，确认 vercel.json 里的后端网址已经改成你的 Railway 网址。
const vercel = JSON.parse(await readFile(new URL('vercel.json', here), 'utf8'));
const backend = vercel.rewrites?.find(rule => rule.source === '/api/:path*')?.destination ?? '';
if (process.env.VERCEL && (!backend.startsWith('https://') || backend.includes('YOUR-RAILWAY-DOMAIN'))) {
  console.error('构建失败：请把 web/vercel.json 里的 YOUR-RAILWAY-DOMAIN 换成 Railway 后端的网域，例如 news-ai-agent-production.up.railway.app');
  process.exit(1);
}

// 2. 复制文件。
await rm(dist, {recursive: true, force: true});
await mkdir(dist, {recursive: true});
await Promise.all(files.map(file => copyFile(new URL(file, here), new URL(file, dist))));

// 3. 推送配置（可选）。两个变量都填了才写入；否则保持关闭。
const firebaseJson = process.env.FIREBASE_WEB_CONFIG?.trim();
const vapidKey = process.env.FIREBASE_VAPID_KEY?.trim();
if (firebaseJson && vapidKey) {
  let firebase;
  try { firebase = JSON.parse(firebaseJson); } catch {
    console.error('构建失败：FIREBASE_WEB_CONFIG 必须是 JSON，例如 {"apiKey":"...","projectId":"...","messagingSenderId":"...","appId":"..."}');
    process.exit(1);
  }
  await writeFile(new URL('firebase-config.js', dist),
    `// 由 build.mjs 根据 Vercel 环境变量生成。\nglobalThis.NEWS_APP = ${JSON.stringify({firebase, vapidKey}, null, 2)};\n`);
  console.log('已启用手机推送配置。');
} else if (firebaseJson || vapidKey) {
  console.warn('提示：FIREBASE_WEB_CONFIG 和 FIREBASE_VAPID_KEY 要两个都填，推送才会启用。');
}
console.log('网页已构建到 web/dist/');
