/* The dashboard's service worker. It only shows the daily reminder and opens the app when the
   reminder is tapped: no fetch handler and no cache, so pages always load fresh. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  const at = path => new URL(path, self.registration.scope).href;
  event.waitUntil(self.registration.showNotification(String(data.title || "Today"), {
    body: String(data.body || ""),
    tag: String(data.tag || "day"),
    icon: at("assets/icons/dashboard-192.png"),
    badge: at("assets/icons/favicon-32.png"),
    data: { url: at(String(data.url || "./#/dashboard")) }
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(windows => {
    const open = windows.find(w => w.url.startsWith(self.registration.scope));
    if (open) return open.focus().then(w => (w && "navigate" in w ? w.navigate(url) : w)).catch(() => self.clients.openWindow(url));
    return self.clients.openWindow(url);
  }));
});
