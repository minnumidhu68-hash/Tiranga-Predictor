// Minimal service worker — registers so the page can be installed as a PWA.
// We don't cache anything intentionally; the poller needs fresh network calls.
self.addEventListener("install", (e) => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
