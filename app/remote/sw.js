// Minimal service worker: no caching (Jarvis is live data), present so Android offers "Install app".
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
