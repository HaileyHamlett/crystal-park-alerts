// Crystal Park service worker: shows push notifications.
// Pushes carry no data; we fetch the resident's new notices from the server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

async function getToken() {
  const cache = await caches.open('cp-settings');
  const r = await cache.match('/__token');
  return r ? r.text() : null;
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    const token = await getToken();
    const url = token ? `/me?t=${encodeURIComponent(token)}` : '/me';
    let notices = [];
    try {
      if (token) {
        const res = await fetch(`/api/r/inbox?t=${encodeURIComponent(token)}`, { cache: 'no-store' });
        if (res.ok) notices = (await res.json()).notices || [];
      }
    } catch (e) { /* fall through to generic notification */ }
    if (!notices.length) {
      // Browsers require a visible notification for every push
      return self.registration.showNotification('Crystal Park', { body: 'You have a new update. Tap to open.', icon: '/icon-192.png', badge: '/icon-192.png', data: { url } });
    }
    for (const n of notices.slice(0, 5)) {
      const emergency = n.kind === 'emergency';
      await self.registration.showNotification(emergency ? `EMERGENCY: ${n.title}` : n.title, {
        body: n.body, tag: `cp-${n.id}`, icon: '/icon-192.png', badge: '/icon-192.png',
        requireInteraction: emergency, renotify: true, vibrate: emergency ? [400, 200, 400, 200, 400] : [200],
        data: { url },
      });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/me';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if (new URL(c.url).pathname === '/me') { await c.navigate(url); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
