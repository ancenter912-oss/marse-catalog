(function () {
  "use strict";

  const DB_NAME = "marse_ota_v1";
  const DB_VERSION = 1;
  const STORE_META = "meta";
  const STORE_BLOBS = "blobs";
  const DOWNLOAD_CONCURRENCY = 6;
  const PROGRESS_EVERY = 5;

  let activeObjectUrls = [];
  let dbPromise = null;

  const isNative = Boolean(
    window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === "function" &&
      window.Capacitor.isNativePlatform()
  );

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
        if (!db.objectStoreNames.contains(STORE_BLOBS)) db.createObjectStore(STORE_BLOBS);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
    return dbPromise;
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  }

  async function idbGet(store, key) {
    const db = await openDb();
    const tx = db.transaction(store, "readonly");
    return reqToPromise(tx.objectStore(store).get(key));
  }

  async function idbGetAllKeys(store) {
    const db = await openDb();
    const tx = db.transaction(store, "readonly");
    return reqToPromise(tx.objectStore(store).getAllKeys());
  }

  async function idbPut(store, key, value) {
    const db = await openDb();
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    return txDone(tx);
  }

  async function idbDeleteMany(store, keys) {
    if (!keys.length) return;
    const db = await openDb();
    const tx = db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    keys.forEach((k) => os.delete(k));
    return txDone(tx);
  }

  async function idbClear(stores) {
    const db = await openDb();
    const tx = db.transaction(stores, "readwrite");
    stores.forEach((s) => tx.objectStore(s).clear());
    return txDone(tx);
  }

  function revokeActiveUrls() {
    activeObjectUrls.forEach((u) => {
      try {
        URL.revokeObjectURL(u);
      } catch (e) {}
    });
    activeObjectUrls = [];
  }

  function getRemoteBaseUrl() {
    const meta = document.querySelector('meta[name="ota-base-url"]');
    const raw = meta ? String(meta.getAttribute("content") || "").trim() : "";
    if (!raw) return "";
    return raw.endsWith("/") ? raw : raw + "/";
  }

  function imageSet(catalog) {
    return new Set(((catalog && catalog.products) || []).map((p) => p.image));
  }

  async function hydrateCatalog(catalog, bundledImages, blobMap) {
    revokeActiveUrls();
    const products = catalog.products.map((product) => {
      if (bundledImages.has(product.image)) return product;
      const blob = blobMap.get(product.image);
      const url = URL.createObjectURL(blob);
      activeObjectUrls.push(url);
      return Object.assign({}, product, { image: url });
    });
    return Object.assign({}, catalog, { products });
  }

  async function resolveInitialCatalog(bundledCatalog) {
    try {
      const otaCatalog = await idbGet(STORE_META, "catalog");
      if (
        !otaCatalog ||
        (bundledCatalog.generated_at || "") >= (otaCatalog.generated_at || "")
      ) {
        await idbClear([STORE_META, STORE_BLOBS]);
        return bundledCatalog;
      }

      const bundledImages = imageSet(bundledCatalog);
      const blobMap = new Map();
      for (const product of otaCatalog.products) {
        if (bundledImages.has(product.image) || blobMap.has(product.image)) continue;
        const blob = await idbGet(STORE_BLOBS, product.image);
        if (!blob) return bundledCatalog;
        blobMap.set(product.image, blob);
      }
      return await hydrateCatalog(otaCatalog, bundledImages, blobMap);
    } catch (err) {
      return bundledCatalog;
    }
  }

  async function syncRemoteCatalog(bundledCatalog, currentVersion, onProgress) {
    const baseUrl = getRemoteBaseUrl();
    if (!baseUrl) throw new Error("OTA base URL is not configured");

    const response = await fetch(baseUrl + "data/catalog.json", { cache: "no-store" });
    if (!response.ok) throw new Error("OTA catalog fetch failed: HTTP " + response.status);
    const remote = await response.json();
    const remoteGen = String((remote && remote.generated_at) || "");
    const bundledGen = String((bundledCatalog && bundledCatalog.generated_at) || "");
    const existingOta = await idbGet(STORE_META, "catalog").catch(() => null);
    const otaGen = String((existingOta && existingOta.generated_at) || "");

    if (
      !remote ||
      !Array.isArray(remote.products) ||
      remote.version === currentVersion ||
      (bundledGen && remoteGen && remoteGen <= bundledGen) ||
      (otaGen && remoteGen && remoteGen < otaGen)
    ) {
      return {
        updated: false,
        count: (remote && Array.isArray(remote.products) && remote.products.length) || bundledCatalog.products.length,
        catalog: null,
      };
    }

    const safeImgRe = /^assets\/products\/[\w.-]+\.webp(\?v=\w+)?$/;
    for (const p of remote.products) {
      if (!p || typeof p.image !== "string" || !safeImgRe.test(p.image)) {
        throw new Error("Invalid product image path in OTA catalog");
      }
    }

    const report = typeof onProgress === "function" ? onProgress : function () {};
    const bundledImages = imageSet(bundledCatalog);
    const existingKeys = new Set(await idbGetAllKeys(STORE_BLOBS));
    const remoteImages = new Set(remote.products.map((p) => p.image));
    const needed = [...remoteImages].filter(
      (img) => !bundledImages.has(img) && !existingKeys.has(img)
    );

    const total = needed.length;
    let done = 0;
    let cursor = 0;

    if (total === 0) {
      report(0, 0);
    } else {
      const worker = async () => {
        while (cursor < total) {
          const img = needed[cursor++];
          const res = await fetch(baseUrl + img, { cache: "no-store" });
          if (!res.ok) throw new Error("OTA image fetch failed: " + img + " HTTP " + res.status);
          const blob = await res.blob();
          await idbPut(STORE_BLOBS, img, blob);
          done++;
          if (done % PROGRESS_EVERY === 0 || done === total) report(done, total);
        }
      };
      const workers = [];
      for (let i = 0; i < Math.min(DOWNLOAD_CONCURRENCY, total); i++) workers.push(worker());
      await Promise.all(workers);
    }

    await idbPut(STORE_META, "catalog", remote);

    const keysNow = await idbGetAllKeys(STORE_BLOBS);
    const stale = keysNow.filter((k) => !remoteImages.has(k) || bundledImages.has(k));
    await idbDeleteMany(STORE_BLOBS, stale);

    const blobMap = new Map();
    for (const img of remoteImages) {
      if (bundledImages.has(img)) continue;
      const blob = await idbGet(STORE_BLOBS, img);
      if (!blob) throw new Error("OTA blob missing after download: " + img);
      blobMap.set(img, blob);
    }
    const hydrated = await hydrateCatalog(remote, bundledImages, blobMap);
    return { updated: true, count: remote.products.length, catalog: hydrated };
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        resolve(result.replace(/^data:[^;]*;base64,/, ""));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function shareNative(options) {
    const opts = options || {};
    const plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
    const Filesystem = plugins.Filesystem;
    const Share = plugins.Share;
    try {
      const payload = { title: opts.name, text: opts.text, dialogTitle: opts.name };
      if (opts.jpegBlob) {
        const safeId = String(opts.id || "item").replace(/[^a-zA-Z0-9._-]/g, "_");
        const data = await blobToBase64(opts.jpegBlob);
        const written = await Filesystem.writeFile({
          path: "share/" + safeId + ".jpg",
          data: data,
          directory: "CACHE",
          recursive: true,
        });
        payload.files = [written.uri];
      }
      await Share.share(payload);
      return true;
    } catch (err) {
      if (err && (err.name === "AbortError" || /cancel/i.test(String(err.message || err)))) {
        return true;
      }
      throw err;
    }
  }

  function bindBackButton(onBack) {
    if (!isNative || !window.Capacitor.Plugins || !window.Capacitor.Plugins.App) return;
    const App = window.Capacitor.Plugins.App;
    App.addListener("backButton", () => {
      if (typeof onBack === "function" && onBack()) return;
      App.exitApp();
    });
  }

  window.MarseNative = {
    isNative: isNative,
    getRemoteBaseUrl: getRemoteBaseUrl,
    resolveInitialCatalog: resolveInitialCatalog,
    syncRemoteCatalog: syncRemoteCatalog,
    shareNative: shareNative,
    bindBackButton: bindBackButton,
  };
})();
