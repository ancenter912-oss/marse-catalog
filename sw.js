"use strict";

const SHELL_VERSION = "d5237490ae5a";
const SHELL_CACHE = `shell-${SHELL_VERSION}`;
const DATA_PREFIX = "data-";
const CONCURRENCY = 6;
const absolute = (path) => new URL(path, self.registration.scope).href;
const CATALOG_URL = absolute("data/catalog.json");
const INDEX_URL = absolute("./");
const SHELL_FILES = [
  "./",
  "style.css",
  "native-ota.js",
  "app.js",
  "manifest.json",
  "assets/icons/icon-192.png",
  "assets/icons/icon-512.png",
];

async function broadcast(message) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  for (const client of clients) client.postMessage(message);
}

async function digest(text) {
  const hash = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

async function fetchFresh(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response;
}

async function dropOtherData(keep) {
  const names = await caches.keys();
  await Promise.all(names.filter((name) => name.startsWith(DATA_PREFIX) && name !== keep).map((name) => caches.delete(name)));
}

async function downloadCatalog() {
  const response = await fetchFresh(CATALOG_URL);
  const text = await response.text();
  const catalog = JSON.parse(text);
  const name = DATA_PREFIX + (await digest(text));
  const cache = await caches.open(name);
  const count = catalog.products.length;
  if (await cache.match(CATALOG_URL)) {
    await dropOtherData(name);
    return { updated: false, count };
  }
  const urls = [...new Set(catalog.products.map((product) => absolute(product.image)))];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < urls.length) {
      const url = urls[next++];
      if (!(await cache.match(url))) {
        const stored = await caches.match(url);
        await cache.put(url, stored || (await fetchFresh(url)));
      }
      done++;
      if (done % 5 === 0 || done === urls.length) broadcast({ type: "PROGRESS", done, total: urls.length });
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await cache.put(CATALOG_URL, new Response(text, { headers: { "Content-Type": "application/json; charset=utf-8" } }));
  await dropOtherData(name);
  return { updated: true, count };
}

let running = null;

function sync() {
  if (!running) running = downloadCatalog().finally(() => (running = null));
  return running;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      await shell.addAll(SHELL_FILES.map((path) => new Request(absolute(path), { cache: "reload" })));
      await sync();
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name.startsWith("shell-") && name !== SHELL_CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data.type !== "SYNC") return;
  const port = event.ports[0];
  event.waitUntil(
    sync().then(
      (result) => port.postMessage(result),
      (error) => port.postMessage({ error: String(error) })
    )
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      const key = request.mode === "navigate" ? INDEX_URL : request;
      return (await shell.match(key)) || (await caches.match(key)) || fetch(request);
    })()
  );
});
