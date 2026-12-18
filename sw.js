/* marsX service worker: shows a generic notification when a push arrives while the app is closed.
   Push carries NO message text (end-to-end encryption stays intact). Place this file next to index.html.
   v2: sender photo as icon, mention / thinking-of-you styling, tap opens the exact chat, call ring, re-subscribe on key change. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const APP_URL = '/app';   // the chat app lives at /app (landing page is at /)
const chatUrl = chat => APP_URL + (chat ? '?chat=' + encodeURIComponent(chat) : '');

self.addEventListener('push', e => {
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.some(w => w.visibilityState === 'visible' || w.focused)) return;   // app is open and on screen: user sees it live, no notification
    let d = null;
    try { d = e.data ? e.data.json() : null; } catch (_) {}
    const isCall = !!(d && (d.kind === 'call' || d.kind === 'videocall'));
    const soft = !!(d && d.kind === 'think');                                   // "thinking of you": gentle buzz
    const icon = (d && typeof d.icon === 'string' && d.icon.startsWith('https://')) ? d.icon : 'icon-192.png';
    await self.registration.showNotification((d && d.title) || 'marsX', {
      body: (d && d.body) || 'You have a new message or call',
      tag: (d && d.tag) || 'marsx-msg',
      renotify: true,
      requireInteraction: isCall,                       // call notification stays until tapped
      vibrate: isCall ? [500, 250, 500, 250, 500, 250, 500] : soft ? [60] : (d && d.mention) ? [120, 80, 120] : [120],
      icon,
      badge: 'icon-192.png',
      timestamp: (d && +d.ts) || Date.now(),
      data: { url: chatUrl(d && d.chat), chat: d && d.chat }
    });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {}, chat = data.chat;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // prefer a window that already has the chat app open (not the landing page)
    const appWin = wins.find(w => new URL(w.url).pathname.replace(/\/$/, '').startsWith('/app'));
    if (appWin) {
      try { appWin.postMessage({ marsx: 'open-chat', chat }); } catch (_) {}
      if ('focus' in appWin) return appWin.focus();
    }
    const target = wins[0];
    if (target && 'navigate' in target) { try { await target.navigate(data.url || chatUrl(chat)); return target.focus(); } catch (_) {} }
    return self.clients.openWindow(data.url || chatUrl(chat));
  })());
});

// Browser rotated the push keys: ask an open app window to subscribe again (app handles 'resubscribe')
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    wins.forEach(w => { try { w.postMessage({ marsx: 'resubscribe' }); } catch (_) {} });
  })());
});
