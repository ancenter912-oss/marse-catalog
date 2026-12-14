"use strict";

const CONFIG = {
  pageSize: 60,
  autoCheckMinutes: 30,
  swipeThreshold: 60,
  maxZoom: 5,
  doubleTapZoom: 2.5,
  doubleTapMs: 300,
  shareJpegQuality: 0.9,
  typoOneFrom: 4,
  typoTwoFrom: 8,
  toastMs: 3500,
  perishableMinDays: 7,
  perishableMaxDays: 21,
  synonymGroups: [
    ["печенье", "печиво"],
    ["конфеты", "цукерки"],
    ["пирожные", "тістечка"],
    ["пряники", "пряник"],
  ],
};

const $ = (id) => document.getElementById(id);

const state = {
  bundledCatalog: null,
  catalogVersion: "",
  products: [],
  filtered: [],
  rendered: 0,
  query: "",
  category: "",
  brand: "",
  perishableOnly: false,
  perishableCount: 0,
  index: 0,
};

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[’'ʼ`´ьъ]/g, "")
    .replace(/[іїы]/g, "и")
    .replace(/[єэё]/g, "е")
    .replace(/й/g, "и")
    .replace(/ґ/g, "г")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/[^\p{L}\p{N}.]+/gu, " ")
    .replace(/и{2,}/g, "и")
    .trim();
}

const SYNONYMS = new Map();
for (const group of CONFIG.synonymGroups) {
  const words = group.map(normalize);
  for (const word of words) SYNONYMS.set(word, words);
}

function prefixDistance(token, word, limit) {
  let previous2 = null;
  let previous = Array.from({ length: word.length + 1 }, (_, i) => i);
  for (let i = 1; i <= token.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= word.length; j++) {
      const cost = token[i - 1] === word[j - 1] ? 0 : 1;
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (i > 1 && j > 1 && token[i - 1] === word[j - 2] && token[i - 2] === word[j - 1]) {
        value = Math.min(value, previous2[j - 2] + 1);
      }
      current[j] = value;
      best = Math.min(best, value);
    }
    if (best > limit) return limit + 1;
    previous2 = previous;
    previous = current;
  }
  return Math.min(...previous);
}

function tokenScore(token, entry) {
  const variants = SYNONYMS.get(token) || [token];
  for (const variant of variants) {
    if (entry.name.includes(variant)) return 10;
    if (entry.all.includes(variant)) return 6;
  }
  if (/\d/.test(token) || token.length < CONFIG.typoOneFrom) return 0;
  const limit = token.length >= CONFIG.typoTwoFrom ? 2 : 1;
  for (const word of entry.words) {
    if (word.length >= token.length - limit && prefixDistance(token, word.slice(0, token.length + limit), limit) <= limit) return 2;
  }
  return 0;
}

function parseShelfLifeDays(text) {
  const source = String(text || "").toLowerCase();
  if (!source) return null;
  const values = [];
  const regex = /(\d+(?:[.,]\d+)?)\s*(год|діб|доба|доби|дн|день|днів|міс)?/g;
  let match;
  while ((match = regex.exec(source)) !== null) {
    const number = parseFloat(match[1].replace(",", "."));
    if (!Number.isFinite(number)) continue;
    const unit = match[2] || "";
    if (unit === "год") values.push(number / 24);
    else if (unit === "міс") values.push(number * 30);
    else values.push(number);
  }
  if (!values.length) return null;
  return { min: Math.min(...values), max: Math.max(...values) };
}

function indexProduct(product) {
  const name = normalize(product.name);
  const all = normalize([product.name, product.brand, product.category, product.weight, product.shelf_life, product.description].join(" "));
  const shelfDays = parseShelfLifeDays(product.shelf_life);
  const isPerishable = Boolean(
    shelfDays && shelfDays.min <= CONFIG.perishableMaxDays && shelfDays.max >= CONFIG.perishableMinDays
  );
  return { product, name, all, words: [...new Set(all.split(" "))], shelfDays, isPerishable };
}

function search() {
  const tokens = normalize(state.query).split(" ").filter(Boolean);
  const results = [];
  for (const entry of state.products) {
    const { product } = entry;
    if (state.perishableOnly && !entry.isPerishable) continue;
    if (state.category && product.category !== state.category) continue;
    if (state.brand && product.brand !== state.brand) continue;
    let score = 0;
    let matched = true;
    for (const token of tokens) {
      const value = tokenScore(token, entry);
      if (!value) {
        matched = false;
        break;
      }
      score += value;
    }
    if (matched) results.push({ entry, product, score });
  }
  if (tokens.length) {
    results.sort((a, b) => b.score - a.score);
  } else if (state.perishableOnly) {
    results.sort(
      (a, b) =>
        a.entry.shelfDays.min - b.entry.shelfDays.min ||
        a.entry.shelfDays.max - b.entry.shelfDays.max ||
        a.product.name.localeCompare(b.product.name, "uk")
    );
  }
  return results.map((item) => item.product);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function createCard(product, index) {
  const item = element("li");
  const card = element("button", "card");
  card.type = "button";
  card.dataset.index = index;
  const image = element("img");
  image.src = product.image;
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  const body = element("span", "card-body");
  body.append(element("span", "card-name", product.name));
  if (product.brand) body.append(element("span", "card-meta", product.brand));
  const tags = element("span", "tags");
  if (product.weight) tags.append(element("span", "tag", product.weight));
  if (product.shelf_life) {
    const days = parseShelfLifeDays(product.shelf_life);
    const perishable = Boolean(days && days.min <= CONFIG.perishableMaxDays && days.max >= CONFIG.perishableMinDays);
    tags.append(element("span", perishable ? "tag tag-perishable" : "tag", "⏱ " + product.shelf_life));
  }
  body.append(tags);
  card.append(image, body);
  item.append(card);
  return item;
}

function renderMore() {
  const next = state.filtered.slice(state.rendered, state.rendered + CONFIG.pageSize);
  const fragment = document.createDocumentFragment();
  next.forEach((product, offset) => fragment.append(createCard(product, state.rendered + offset)));
  state.rendered += next.length;
  $("list").append(fragment);
}

function render() {
  state.filtered = search();
  state.rendered = 0;
  $("list").textContent = "";
  renderMore();
  const total = state.perishableOnly ? state.perishableCount : state.products.length;
  $("count").textContent = state.perishableOnly
    ? `Скоропорт (7–21 дн.): ${state.filtered.length} из ${total}`
    : `Найдено: ${state.filtered.length} из ${total}`;
  $("empty").hidden = state.filtered.length > 0;
  $("clear").hidden = !state.query;
  $("reset").hidden = !(state.query || state.category || state.brand);
  $("tab-all").setAttribute("aria-selected", String(!state.perishableOnly));
  $("tab-perishable").setAttribute("aria-selected", String(state.perishableOnly));
}

function renderChips(containerId, field, allLabel) {
  const counts = new Map();
  for (const entry of state.products) {
    if (state.perishableOnly && !entry.isPerishable) continue;
    const { product } = entry;
    if (field === "brand" && state.category && product.category !== state.category) continue;
    if (product[field]) counts.set(product[field], (counts.get(product[field]) || 0) + 1);
  }
  if (state[field] && !counts.has(state[field])) state[field] = "";
  const container = $(containerId);
  container.textContent = "";
  const values = ["", ...[...counts.keys()].sort((a, b) => a.localeCompare(b, "uk"))];
  for (const value of values) {
    const chip = element("button", "chip", value || allLabel);
    chip.type = "button";
    chip.setAttribute("aria-pressed", String(state[field] === value));
    if (value) chip.append(element("small", "", String(counts.get(value))));
    chip.addEventListener("click", () => {
      state[field] = state[field] === value ? "" : value;
      const scroll = container.scrollLeft;
      refreshChips();
      container.scrollLeft = scroll;
      render();
      window.scrollTo(0, 0);
    });
    container.append(chip);
  }
}

function refreshChips() {
  renderChips("categories", "category", "Все");
  renderChips("brands", "brand", "Все бренды");
}

function applyCatalogData(catalog) {
  state.catalogVersion = catalog.version || "";
  state.products = catalog.products.map(indexProduct);
  state.perishableCount = state.products.reduce((sum, entry) => sum + (entry.isPerishable ? 1 : 0), 0);
  $("tab-all-count").textContent = String(state.products.length);
  $("tab-perishable-count").textContent = String(state.perishableCount);
  $("catalog-date").textContent = catalog.generated_at
    ? "База от " + new Date(catalog.generated_at).toLocaleString("ru-RU", { dateStyle: "medium", timeStyle: "short" })
    : "";
  refreshChips();
  render();
}

async function loadCatalog() {
  try {
    const response = await fetch("data/catalog.json");
    if (!response.ok) throw new Error(response.status);
    const bundled = await response.json();
    state.bundledCatalog = bundled;
    const active = window.MarseNative ? await window.MarseNative.resolveInitialCatalog(bundled) : bundled;
    applyCatalogData(active);
  } catch (error) {
    console.error(error);
    toast("Не удалось загрузить каталог", "Повторить", loadCatalog);
  }
}

let toastTimer = 0;

function toast(text, actionLabel, action) {
  clearTimeout(toastTimer);
  $("toast-text").textContent = text;
  const button = $("toast-action");
  button.hidden = !actionLabel;
  button.textContent = actionLabel || "";
  button.onclick = () => {
    $("toast").hidden = true;
    if (action) action();
  };
  $("toast").hidden = false;
  if (!actionLabel) toastTimer = setTimeout(() => ($("toast").hidden = true), CONFIG.toastMs);
}

const view = { scale: 1, x: 0, y: 0 };
let shareFile = null;
let shareJpegBlob = null;
let shareToken = 0;

function applyView(animate) {
  const photo = $("photo");
  photo.classList.toggle("animate", Boolean(animate));
  photo.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
}

function clampView() {
  const stage = $("stage");
  const photo = $("photo");
  const ratio = photo.naturalWidth / photo.naturalHeight || 1;
  const width = Math.min(stage.clientWidth, stage.clientHeight * ratio);
  const height = width / ratio;
  const limitX = Math.max(0, (width * view.scale - stage.clientWidth) / 2);
  const limitY = Math.max(0, (height * view.scale - stage.clientHeight) / 2);
  view.x = Math.min(limitX, Math.max(-limitX, view.x));
  view.y = Math.min(limitY, Math.max(-limitY, view.y));
}

function resetView(animate) {
  Object.assign(view, { scale: 1, x: 0, y: 0 });
  applyView(animate);
}

function showProduct(index) {
  const total = state.filtered.length;
  state.index = (index + total) % total;
  const product = state.filtered[state.index];
  resetView(false);
  $("photo").src = product.image;
  $("photo").alt = product.name;
  $("v-name").textContent = product.name;
  for (const plate of document.querySelectorAll(".plate")) {
    const value = product[plate.dataset.field];
    plate.hidden = !value;
    plate.querySelector("strong").textContent = value || "";
  }
  $("position").textContent = `${state.index + 1} / ${total}`;
  $("details").scrollTop = 0;
  prepareShare(product);
  for (const step of [1, -1]) new Image().src = state.filtered[(state.index + step + total) % total].image;
}

function openViewer(index) {
  $("viewer").hidden = false;
  document.body.classList.add("locked");
  $("search").blur();
  history.pushState({ viewer: true }, "");
  showProduct(index);
}

function hideViewer() {
  $("viewer").hidden = true;
  document.body.classList.remove("locked");
  if (pendingUpdateCheck) {
    pendingUpdateCheck = false;
    checkUpdates(false);
  }
}

function step(direction) {
  if (state.filtered.length < 2) return resetView(true);
  showProduct(state.index + direction);
  $("photo").animate(
    [{ transform: `translateX(${direction * 40}%)`, opacity: 0.2 }, { transform: "translateX(0)", opacity: 1 }],
    { duration: 180, easing: "ease-out" }
  );
}

function shareText(product) {
  return [
    product.name,
    product.brand && `Бренд: ${product.brand}`,
    product.weight && `Вес/фасовка: ${product.weight}`,
    product.shelf_life && `Срок годности: ${product.shelf_life}`,
    product.description && `\n${product.description}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function buildJpegBlob(product) {
  const blob = await (await fetch(product.image)).blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", CONFIG.shareJpegQuality));
}

async function prepareShare(product) {
  const token = ++shareToken;
  shareFile = null;
  shareJpegBlob = null;
  try {
    const jpeg = await buildJpegBlob(product);
    if (token === shareToken && jpeg) {
      shareJpegBlob = jpeg;
      shareFile = new File([jpeg], `${product.id}.jpg`, { type: "image/jpeg" });
    }
  } catch (error) {
    console.error(error);
  }
}

async function share() {
  const product = state.filtered[state.index];
  const text = shareText(product);
  const copied = navigator.clipboard ? navigator.clipboard.writeText(text).then(() => true, () => false) : Promise.resolve(false);
  try {
    if (window.MarseNative && window.MarseNative.isNative) {
      const jpegBlob = shareJpegBlob || (await buildJpegBlob(product).catch(() => null));
      await window.MarseNative.shareNative({ id: product.id, name: product.name, text, jpegBlob });
      return;
    }
    if (navigator.share) {
      const data = { title: product.name, text };
      if (shareFile && navigator.canShare && navigator.canShare({ files: [shareFile] })) data.files = [shareFile];
      await navigator.share(data);
      return;
    }
  } catch (error) {
    if (error.name === "AbortError") return;
    console.error(error);
  }
  toast((await copied) ? "Текст скопирован, вставьте его в мессенджер" : "Отправка недоступна: нужен HTTPS");
}

const pointers = new Map();
let gesture = null;
let lastTap = { time: 0, x: 0, y: 0 };

function stagePoint(x, y) {
  const box = $("stage").getBoundingClientRect();
  return { x: x - box.left - box.width / 2, y: y - box.top - box.height / 2 };
}

function startGesture(multi) {
  const points = [...pointers.values()];
  if (!points.length) return;
  const [a, b] = points;
  gesture = {
    multi,
    pinch: Boolean(b),
    start: stagePoint(b ? (a.x + b.x) / 2 : a.x, b ? (a.y + b.y) / 2 : a.y),
    distance: b ? Math.hypot(a.x - b.x, a.y - b.y) || 1 : 0,
    view: { ...view },
    moved: 0,
    dx: 0,
    dy: 0,
  };
}

function onPointerDown(event) {
  if (event.target.closest("button")) return;
  $("stage").setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  startGesture(pointers.size > 1);
}

function onPointerMove(event) {
  if (!pointers.has(event.pointerId) || !gesture) return;
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  const [a, b] = [...pointers.values()];
  const point = stagePoint(gesture.pinch ? (a.x + b.x) / 2 : a.x, gesture.pinch ? (a.y + b.y) / 2 : a.y);
  gesture.dx = point.x - gesture.start.x;
  gesture.dy = point.y - gesture.start.y;
  gesture.moved = Math.max(gesture.moved, Math.hypot(gesture.dx, gesture.dy));
  if (gesture.pinch) {
    const ratio = Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance;
    view.scale = Math.min(CONFIG.maxZoom, Math.max(1, gesture.view.scale * ratio));
    const factor = view.scale / gesture.view.scale;
    view.x = point.x - (gesture.start.x - gesture.view.x) * factor;
    view.y = point.y - (gesture.start.y - gesture.view.y) * factor;
    clampView();
  } else if (view.scale > 1) {
    view.x = gesture.view.x + gesture.dx;
    view.y = gesture.view.y + gesture.dy;
    clampView();
  } else if (!gesture.multi) {
    view.x = gesture.dx;
  }
  applyView(false);
}

function onPointerUp(event) {
  if (!pointers.delete(event.pointerId) || !gesture) return;
  if (pointers.size) return startGesture(true);
  const finished = gesture;
  gesture = null;
  if (event.type === "pointercancel") return view.scale > 1 ? undefined : resetView(true);
  if (!finished.multi && finished.moved < 10) return handleTap(event);
  if (view.scale > 1.02) return;
  if (!finished.multi && Math.abs(finished.dx) > CONFIG.swipeThreshold && Math.abs(finished.dx) > Math.abs(finished.dy)) {
    return step(finished.dx < 0 ? 1 : -1);
  }
  resetView(true);
}

function handleTap(event) {
  const now = performance.now();
  const isDouble = now - lastTap.time < CONFIG.doubleTapMs && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 40;
  lastTap = { time: isDouble ? 0 : now, x: event.clientX, y: event.clientY };
  if (!isDouble) return;
  if (view.scale > 1) return resetView(true);
  const point = stagePoint(event.clientX, event.clientY);
  view.scale = CONFIG.doubleTapZoom;
  view.x = point.x * (1 - view.scale);
  view.y = point.y * (1 - view.scale);
  clampView();
  applyView(true);
}

function bindDetailsSwipe() {
  const details = $("details");
  let start = null;
  details.addEventListener("pointerdown", (event) => (start = { x: event.clientX, y: event.clientY }));
  details.addEventListener("pointercancel", () => (start = null));
  details.addEventListener("pointerup", (event) => {
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    start = null;
    if (Math.abs(dx) > CONFIG.swipeThreshold && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  });
}

function bindTheme() {
  const media = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => {
    const theme = localStorage.getItem("theme") || (media.matches ? "dark" : "light");
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#181c22" : "#ffffff";
  };
  media.addEventListener("change", apply);
  $("theme").addEventListener("click", () => {
    localStorage.setItem("theme", document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    apply();
  });
  apply();
}

function askWorker(worker) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => (event.data.error ? reject(new Error(event.data.error)) : resolve(event.data));
    worker.postMessage({ type: "SYNC" }, [channel.port2]);
  });
}

let lastCheck = 0;
let pendingUpdateCheck = false;

async function checkUpdates(manual) {
  if (window.MarseNative && window.MarseNative.isNative) {
    if (!manual && !$("viewer").hidden) {
      pendingUpdateCheck = true;
      return;
    }
    if (!navigator.onLine) return manual ? toast("Нет интернета, работает сохранённая база") : undefined;
    if (!manual && Date.now() - lastCheck < CONFIG.autoCheckMinutes * 60000) return;
    if (!state.bundledCatalog) return;
    lastCheck = Date.now();
    $("update").disabled = true;
    try {
      const result = await window.MarseNative.syncRemoteCatalog(state.bundledCatalog, state.catalogVersion, (done, total) => {
        $("offline-state").textContent = total && done < total ? `Сохраняю фото: ${done} / ${total}` : "✓ Офлайн-режим готов";
      });
      if (result.updated && result.catalog) {
        applyCatalogData(result.catalog);
        toast(`Каталог обновлён: ${result.count} товаров`);
      } else if (manual) {
        toast("У вас последняя версия каталога");
      }
      $("offline-state").textContent = "✓ Офлайн-режим готов";
    } catch (error) {
      console.error(error);
      lastCheck = 0;
      if (manual) toast("Обновить не удалось, работает прежняя база");
    } finally {
      $("update").disabled = false;
    }
    return;
  }
  if (!("serviceWorker" in navigator)) return manual ? loadCatalog() : undefined;
  if (!navigator.onLine) return manual ? toast("Нет интернета, работает сохранённая база") : undefined;
  if (!manual && Date.now() - lastCheck < CONFIG.autoCheckMinutes * 60000) return;
  lastCheck = Date.now();
  $("update").disabled = true;
  try {
    const registration = await navigator.serviceWorker.ready;
    await registration.update();
    const result = await askWorker(registration.active);
    if (result.updated || result.count !== state.products.length) {
      await loadCatalog();
      toast(`Каталог обновлён: ${result.count} товаров`);
    } else if (manual) {
      toast("У вас последняя версия каталога");
    }
    $("offline-state").textContent = "✓ Офлайн-режим готов";
  } catch (error) {
    console.error(error);
    lastCheck = 0;
    if (manual) toast("Обновить не удалось, работает прежняя база");
  } finally {
    $("update").disabled = false;
  }
}

function bindServiceWorker() {
  if (window.MarseNative && window.MarseNative.isNative) {
    document.documentElement.dataset.native = "true";
    $("offline-state").textContent = "✓ Офлайн-режим готов";
    window.MarseNative.bindBackButton(() => {
      if (!$("viewer").hidden) {
        hideViewer();
        return true;
      }
      return false;
    });
    window.addEventListener("online", () => checkUpdates(false));
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && checkUpdates(false));
    checkUpdates(false);
    return;
  }
  if (!("serviceWorker" in navigator)) {
    $("offline-state").textContent = "Офлайн-режим требует HTTPS или localhost";
    return;
  }
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) toast("Приложение обновлено", "Перезагрузить", () => location.reload());
  });
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data.type === "PROGRESS" && event.data.total) {
      $("offline-state").textContent =
        event.data.done < event.data.total ? `Сохраняю фото: ${event.data.done} / ${event.data.total}` : "✓ Офлайн-режим готов";
    }
  });
  navigator.serviceWorker.register("sw.js").catch((error) => {
    console.error(error);
    $("offline-state").textContent = "Офлайн-режим не включился";
  });
  navigator.serviceWorker.ready.then(() => {
    $("offline-state").textContent = "✓ Офлайн-режим готов";
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    checkUpdates(false);
  });
  window.addEventListener("online", () => checkUpdates(false));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && checkUpdates(false));
}

function bindInstall() {
  let prompt = null;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    prompt = event;
    $("install").hidden = false;
  });
  $("install").addEventListener("click", async () => {
    if (!prompt) return;
    await prompt.prompt();
    prompt = null;
    $("install").hidden = true;
  });
}

function init() {
  bindTheme();
  bindInstall();
  $("search").addEventListener("input", (event) => {
    state.query = event.target.value;
    render();
  });
  $("search").addEventListener("keydown", (event) => event.key === "Enter" && event.target.blur());
  $("clear").addEventListener("click", () => {
    state.query = $("search").value = "";
    render();
    $("search").focus();
  });
  $("reset").addEventListener("click", () => {
    state.query = $("search").value = state.category = state.brand = "";
    refreshChips();
    render();
  });
  const setMode = (perishableOnly) => {
    if (state.perishableOnly === perishableOnly) return;
    state.perishableOnly = perishableOnly;
    refreshChips();
    render();
    window.scrollTo(0, 0);
  };
  $("tab-all").addEventListener("click", () => setMode(false));
  $("tab-perishable").addEventListener("click", () => setMode(true));
  $("list").addEventListener("click", (event) => {
    const card = event.target.closest(".card");
    if (card) openViewer(Number(card.dataset.index));
  });
  new IntersectionObserver((entries) => entries[0].isIntersecting && state.rendered < state.filtered.length && renderMore(), {
    rootMargin: "600px",
  }).observe($("more"));
  $("close").addEventListener("click", () => history.back());
  window.addEventListener("popstate", hideViewer);
  document.addEventListener("keydown", (event) => {
    if ($("viewer").hidden) return;
    if (event.key === "Escape") history.back();
    if (event.key === "ArrowRight") step(1);
    if (event.key === "ArrowLeft") step(-1);
  });
  const stage = $("stage");
  stage.addEventListener("pointerdown", onPointerDown);
  stage.addEventListener("pointermove", onPointerMove);
  stage.addEventListener("pointerup", onPointerUp);
  stage.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("resize", () => !$("viewer").hidden && resetView(false));
  bindDetailsSwipe();
  $("share").addEventListener("click", share);
  $("update").addEventListener("click", () => checkUpdates(true));
  if (history.state && history.state.viewer) history.replaceState(null, "");
  loadCatalog();
  bindServiceWorker();
}

init();
