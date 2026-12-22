/* SwiftSlip service worker: cache Touch and Keypad shells without mixing navigation pages. */
const VERSION = "swiftslip-v8";
const SHELL = [
  "./", "index.html", "manifest.json", "icon-192.png", "icon-512.png",
  "keypad/index.html", "keypad/manifest.webmanifest"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
  if (req.mode === "navigate") {
    const path = new URL(req.url).pathname.replace(/\\/+$/, "");
    const isKeypad = /\\/keypad(?:\\/index\\.html)?$/.test(path);
    const scopePath = new URL(self.registration.scope).pathname.replace(/\\/+$/, "");
    const isHome = path === scopePath || path === scopePath + "/index.html";
    if (!isHome && !isKeypad) {
      e.respondWith(fetch(req));
      return;
    }
    const cacheKey = new URL(isKeypad ? "keypad/index.html" : "index.html", self.registration.scope).href;
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(cacheKey, copy));
        return res;
      }).catch(async () => (await caches.match(cacheKey)) || (await caches.match("index.html")))
    );
    return;
  }
  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); return res;
    }))
  );
});

self.addEventListener("sync", (e) => {
  if (e.tag === "swiftslip-sync") e.waitUntil(self.clients.matchAll().then((cs) => cs.forEach((c) => c.postMessage("flush"))));
});
