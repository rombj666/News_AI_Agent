// 手机推送用的 Firebase「公开」配置（不是密码，浏览器本来就看得到）。
// 留空 = 不启用推送。部署到 Vercel 时，build.mjs 会用 Vercel 环境变量
// FIREBASE_WEB_CONFIG 和 FIREBASE_VAPID_KEY 自动生成这个文件，一般不用手动改。
globalThis.NEWS_APP = {
  firebase: null,
  vapidKey: "",
};
