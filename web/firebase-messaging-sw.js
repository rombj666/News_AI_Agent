/* global firebase */
importScripts('./firebase-config.js');
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const destination = new URL('./?open=briefing', self.registration.scope);
    const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const existing = windows.find(client => client.url.startsWith(self.registration.scope));
    if (existing) {
      await existing.navigate(destination.href);
      await existing.focus();
    } else {
      await self.clients.openWindow(destination.href);
    }
  })());
});
if (self.NEWS_APP.firebase) {
  importScripts('https://www.gstatic.com/firebasejs/11.6.1/firebase-app-compat.js');
  importScripts('https://www.gstatic.com/firebasejs/11.6.1/firebase-messaging-compat.js');
  firebase.initializeApp(self.NEWS_APP.firebase);
  firebase.messaging();
}
