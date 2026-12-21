"use strict";

const VERSION = "v0.1.0-preview.1";
const CACHE_PREFIX = "wfi-preview-shell-";
const CACHE = CACHE_PREFIX + VERSION;

const RELATIVE_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./adapter.js",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./apple-touch-icon.png",
  "./icon-192.png",
  "./icon-512.png"
];

function getScopeAssets() {
  const base = self.registration ? self.registration.scope : new URL("./", self.location.href).href;
  const urls = RELATIVE_ASSETS.map(rel => new URL(rel, base).href);
  return { base, urls, set: new Set(urls) };
}

self.addEventListener("install", event => {
  const { urls } = getScopeAssets();
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(urls))
  );
});

self.addEventListener("message", event => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE)
          .map(name => caches.delete(name))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const { request } = event;
  const url = new URL(request.url);
  const { base, set } = getScopeAssets();

  // Only handle same-origin GET requests within this app's scoped static shell.
  if (request.method !== "GET" || url.origin !== self.location.origin || url.search) {
    return;
  }

  const cleanHref = url.origin + url.pathname;
  if (!set.has(cleanHref)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(cleanHref, { ignoreVary: false });
      if (cached) return cached;
      if (request.mode === "navigate") {
        const indexFallback = await cache.match(new URL("./index.html", base).href);
        if (indexFallback) return indexFallback;
      }
      return fetch(request);
    })
  );
});
