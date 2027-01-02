/* Keeps the app itself available offline. Job data is never cached here:
   the app keeps its own last copy, and GitHub API calls always go to the network. */
const CACHE = "jobs-app-v5";
const SHELL = ["./", "index.html", "app.css", "app.js", "fonts/archivo.woff2", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.includes("/data/")) return;
  // Network first, so a new version shows up at once; the cache is the offline fallback.
  e.respondWith(fetch(e.request).then((resp) => {
    const copy = resp.clone();
    if (resp.ok) caches.open(CACHE).then((c) => c.put(e.request, copy));
    return resp;
  }).catch(() => caches.match(e.request)));
});
