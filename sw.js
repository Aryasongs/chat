/* marsX service worker. Push still carries NO message text. v3: the text is fetched as ciphertext and decrypted
   here on the phone, so end-to-end encryption stays intact. Nothing is shown when App lock or a locked chat applies.
   Reply and react buttons appear only where the phone supports notification actions (not iPhone). */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const APP_URL = '/app';   // the chat app lives at /app (landing page is at /)
const API_KEY = 'AIzaSyC30TcmMVhP_8HdFYS1WufRiZwSDYNMTF0';
const DB_URL = 'https://pulse2-92372-default-rtdb.firebaseio.com/messenger/';
const PUSH_URL = 'https://marsx-push.sgursharn076.workers.dev';
const b64 = u => { let t = ''; u = new Uint8Array(u); for (let i = 0; i < u.length; i += 8192) t += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(t); };
const unb64 = t => Uint8Array.from(atob(t), c => c.charCodeAt(0));
const rand = n => crypto.getRandomValues(new Uint8Array(n));

function idbAll(name, store, key) {
  return new Promise(ok => {
    const r = indexedDB.open(name);
    r.onerror = () => ok(null);
    r.onupgradeneeded = () => r.transaction.abort();   // never create a database the app has not made
    r.onsuccess = () => {
      try {
        const o = r.result.transaction(store).objectStore(store), q = key === undefined ? o.getAll() : o.get(key);
        q.onsuccess = () => { r.result.close(); ok(q.result); };
        q.onerror = () => ok(null);
      } catch (_) { ok(null); }
    };
  });
}

/* who is signed in, and is this chat allowed to be shown? Anything unknown means: show nothing. */
async function session(chat) {
  const rows = await idbAll('firebaseLocalStorageDb', 'firebaseLocalStorage');
  const user = (rows || []).map(x => x.value).find(v => v && v.uid && v.stsTokenManager);
  const lock = await idbAll('msgr-e2ee', 'kv', 'sw:lock');
  if (!user || !chat || !lock || lock.uid !== user.uid || lock.app || lock.chats.includes(chat)) return null;
  const dev = await idbAll('msgr-e2ee', 'kv', 'dev:' + user.uid);
  if (!dev) return null;
  let token = user.stsTokenManager.accessToken;
  if (Date.now() > user.stsTokenManager.expirationTime - 60000) {
    const r = await (await fetch('https://securetoken.googleapis.com/v1/token?key=' + API_KEY, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: user.stsTokenManager.refreshToken }) })).json();
    token = r.id_token;
  }
  const uid = user.uid, cid = chat.startsWith('grp_') ? chat : [uid, chat].sort().join('_');
  const db = async (path, opt, query) => { const r = await fetch(DB_URL + path + '.json?auth=' + token + (query || ''), opt); if (!r.ok) throw new Error('db ' + r.status); return r.json(); };
  return { uid, cid, chat, dev, token, db };
}

async function shared(priv, pubJwk) {
  const pub = await crypto.subtle.importKey('jwk', JSON.parse(pubJwk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, priv, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function open_(s, rec) {
  const w = rec.k && rec.k[s.dev.id];
  if (!w) return null;
  const sk = await shared(s.dev.priv, await s.db('devices/' + rec.from + '/' + rec.fd + '/pub'));
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(w.i) }, sk, unb64(w.c));
  const mk = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(rec.iv) }, mk, unb64(rec.ct))));
}
const LABEL = { img: '📷 Photo', vo: '📷 View once photo', voice: '🎤 Voice message', vid: '🎬 Video', pdf: '📄 Document', gif: 'GIF', loc: '📍 Location', contact: '👤 Contact', poll: '📊 Poll', gift: '🎁 Gift' };
async function latest(chat) {
  const s = await session(chat);
  if (!s) return null;
  const all = await s.db('chats/' + s.cid + '/messages', undefined, '&orderBy=%22%24key%22&limitToLast=6');
  for (const [key, rec] of Object.entries(all || {}).sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
    if (rec.from === s.uid) return null;                       // already answered
    const p = await open_(s, rec);
    if (!p || (p.t !== 'text' && !LABEL[p.t])) continue;       // skip reactions, edits and call signals
    if (p.ex && p.ex < Date.now()) return null;
    return { key, text: p.t === 'text' ? String(p.text).slice(0, 200) : LABEL[p.t], life: p.ex ? p.ex - rec.ts : 0 };
  }
  return null;
}

/* reply or reaction: encrypted for every device in the chat, exactly like the app does */
async function send(s, payload, from) {
  const members = s.chat.startsWith('grp_') ? Object.keys((await s.db('groups/' + s.chat + '/members')) || {}) : [s.chat];
  if (!members.length) throw new Error('no members');
  const mk = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const raw = await crypto.subtle.exportKey('raw', mk), iv = rand(12), keys = {};
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, mk, new TextEncoder().encode(JSON.stringify(payload)));
  for (const u of new Set([...members, s.uid])) {
    for (const [id, d] of Object.entries((await s.db('devices/' + u)) || {})) {
      if (d.ok === false) continue;
      const wiv = rand(12);
      keys[id] = { i: b64(wiv), c: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: wiv }, await shared(s.dev.priv, d.pub), raw)) };
    }
  }
  await s.db('chats/' + s.cid + '/messages', { method: 'POST', body: JSON.stringify({ from: s.uid, fd: s.dev.id, ts: { '.sv': 'timestamp' }, iv: b64(iv), ct: b64(ct), k: keys }) });
  if (from && payload.t === 'text') {
    const name = (await s.db('users/' + s.uid + '/name').catch(() => null)) || 'Someone';
    await fetch(PUSH_URL + '/notify', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.token },
      body: JSON.stringify({ to: members.filter(u => u !== s.uid), name, kind: 'text', from: s.uid, ...(s.chat.startsWith('grp_') && { chat: s.chat }) }) }).catch(() => {});
  }
}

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
    let msg = null;   // decrypted here; after 6 seconds fall back to the generic text
    if (d && !isCall && !soft) msg = await Promise.race([latest(d.chat).catch(() => null), new Promise(r => setTimeout(r, 6000, null))]);
    const group = !!(d && String(d.chat).startsWith('grp_'));
    const actions = msg && self.Notification && self.Notification.maxActions >= 1
      ? [{ action: 'reply', type: 'text', title: 'Reply', placeholder: 'Message' }, { action: 'love', title: '❤️' }] : [];
    await self.registration.showNotification((d && d.title) || 'marsX', {
      body: msg ? (group ? d.body.split(' ')[0] + ': ' : '') + msg.text : (d && d.body) || 'You have a new message 💬',
      actions,
      tag: (d && d.tag) || 'marsx-msg',
      renotify: true,
      requireInteraction: isCall,                       // call notification stays until tapped
      vibrate: isCall ? [500, 250, 500, 250, 500, 250, 500] : soft ? [60] : (d && d.mention) ? [120, 80, 120] : [120],
      icon,
      badge: 'icon-192.png',
      timestamp: (d && +d.ts) || Date.now(),
      data: { url: chatUrl(d && d.chat), chat: d && d.chat, key: msg && msg.key, life: msg && msg.life }
    });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {}, chat = data.chat;
  const text = String(e.reply || '').trim().slice(0, 1000);
  if (e.action === 'love' || (e.action === 'reply' && text)) {
    e.waitUntil((async () => {
      try {
        const s = await session(chat);   // checks the lock again
        if (!s) throw new Error('locked');
        const ex = data.life ? { ex: Date.now() + data.life } : {};   // keep disappearing-message timer
        await send(s, e.action === 'love' ? { t: 'react', ref: data.key, e: '❤️' } : { t: 'text', text, ...ex }, true);
      } catch (_) {
        await self.registration.showNotification('marsX', { body: 'Not sent. Tap to open the chat.', icon: 'icon-192.png', tag: 'marsx-fail', data: { url: data.url, chat } });
      }
    })());
    return;
  }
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
