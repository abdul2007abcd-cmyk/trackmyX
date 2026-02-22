// Spendly Service Worker v5 — Full PWA + Supabase Sync
const CACHE = 'spendly-v5';
const OFFLINE_QUEUE = 'spendly-offline-queue';

const PRECACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icons/icon-72x72.png',
  '/icons/icon-96x96.png',
  '/icons/icon-128x128.png',
  '/icons/icon-144x144.png',
  '/icons/icon-152x152.png',
  '/icons/icon-192x192.png',
  '/icons/icon-384x384.png',
  '/icons/icon-512x512.png',
  '/icons/maskable-512x512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE && k !== OFFLINE_QUEUE).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
      .then(() => replayOfflineQueue())
  );
});

self.addEventListener('fetch', e => {
  const { request } = e;
  const url = new URL(request.url);

  // Let non-GET requests through (except Supabase which we queue)
  if (request.method !== 'GET' && !url.hostname.includes('supabase.co')) return;

  // Supabase API calls
  if (url.hostname.includes('supabase.co')) {
    if (request.method !== 'GET') {
      e.respondWith(networkWithOfflineQueue(request));
    } else {
      e.respondWith(networkFirst(request));
    }
    return;
  }

  // App shell navigation
  if (request.mode === 'navigate') {
    e.respondWith(
      caches.match('/index.html').then(r => r || fetch(request).catch(() => caches.match('/index.html')))
    );
    return;
  }

  // Google Fonts — cache first
  if (url.hostname.includes('fonts.g') || url.hostname.includes('fonts.gstatic')) {
    e.respondWith(cacheFirst(request));
    return;
  }

  // Local assets — cache first
  if (url.origin === self.location.origin) {
    e.respondWith(cacheFirst(request));
    return;
  }
});

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res.ok) { const c = await caches.open(CACHE); c.put(request, res.clone()); }
    return res;
  } catch { return new Response('Offline', { status: 503 }); }
}

async function networkFirst(request) {
  try {
    const res = await fetch(request);
    if (res.ok) { const c = await caches.open(CACHE); c.put(request, res.clone()); }
    return res;
  } catch {
    const cached = await caches.match(request);
    return cached || new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}

async function networkWithOfflineQueue(request) {
  try {
    return await fetch(request.clone());
  } catch {
    await enqueueRequest(request);
    return new Response(JSON.stringify({ queued: true }), {
      status: 202, headers: { 'Content-Type': 'application/json' }
    });
  }
}

async function enqueueRequest(request) {
  try {
    const body = await request.text();
    const queue = await getQueue();
    queue.push({
      url: request.url, method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body, ts: Date.now()
    });
    await saveQueue(queue);
  } catch(e) { console.warn('SW enqueue failed', e); }
}

async function replayOfflineQueue() {
  const queue = await getQueue();
  if (!queue.length) return;
  const remaining = [];
  for (const item of queue) {
    try {
      const res = await fetch(item.url, {
        method: item.method, headers: item.headers, body: item.body || undefined
      });
      if (!res.ok) remaining.push(item);
    } catch { remaining.push(item); }
  }
  await saveQueue(remaining);
  if (queue.length > remaining.length) {
    notifyClients({ type: 'OFFLINE_QUEUE_REPLAYED', count: queue.length - remaining.length });
  }
}

async function getQueue() {
  const cache = await caches.open(OFFLINE_QUEUE);
  const res = await cache.match('queue');
  if (!res) return [];
  try { return await res.json(); } catch { return []; }
}

async function saveQueue(queue) {
  const cache = await caches.open(OFFLINE_QUEUE);
  await cache.put('queue', new Response(JSON.stringify(queue), {
    headers: { 'Content-Type': 'application/json' }
  }));
}

// Background sync
self.addEventListener('sync', e => {
  if (e.tag === 'spendly-sync') e.waitUntil(replayOfflineQueue());
});

// Push notifications
self.addEventListener('push', e => {
  const data = e.data?.json() || { title: 'Spendly', body: "Don't forget to log today's expenses!" };
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icons/icon-192x192.png',
      badge: '/icons/icon-96x96.png',
      tag: 'spendly-reminder',
      renotify: true,
      vibrate: [100, 50, 100],
      data: { url: data.url || '/' },
      actions: [
        { action: 'open', title: '📊 Open App' },
        { action: 'expense', title: '➕ Add Expense' }
      ]
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.action === 'expense' ? '/?action=expense' : (e.notification.data?.url || '/');
  if (e.action !== 'dismiss') {
    e.waitUntil(
      clients.matchAll({ type: 'window', includeUncontrolled: true }).then(wins => {
        const ex = wins.find(w => w.url.includes(self.location.origin));
        if (ex) { ex.focus(); ex.navigate(url); }
        else clients.openWindow(url);
      })
    );
  }
});

self.addEventListener('message', e => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

function notifyClients(msg) {
  self.clients.matchAll({ includeUncontrolled: true })
    .then(cs => cs.forEach(c => c.postMessage(msg)));
}
