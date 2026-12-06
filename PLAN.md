# План: Автономный APK + GitHub Pages OTA для каталога Marse (Вариант А+, Track L)

## Архитектура
- **Вариант А+:** Capacitor 6 Android APK (`com.marse.catalog`, «Каталог Марсе») со всеми вшитыми `.webp` карточками и `data/catalog.json` для мгновенного офлайн-старта + дельта-OTA обновления через `https://ancenter912-oss.github.io/marse-catalog/`.
- **Инфраструктура сборки:** локальный OpenJDK 17.0.18 + Android SDK (`platforms/android-34`, `build-tools/36.0.0`) из Unity с прокси-директорией `%LOCALAPPDATA%\MarseAndroidSdk` и локальным keystore (`keystore/marse-release.jks`), публикация OTA на `gh-pages` и APK в GitHub Releases (`ancenter912-oss/marse-catalog`).

---

## Итерации

- [x] **Итерация 1: Нарезка `Catalog Marse 27.09.2026 (1).pdf` (32 страницы) через `build_catalog.py` + `claude-sync`**
  - **Scope Lock:** `PLAN.md`, `cache_manifest.json`, `work/**`, `app/data/catalog.json`, `app/assets/products/**`, `app/sw.js`, `review.html`
  - **Исполнитель:** `claude-sync` (`--model sonnet`, батчи по 8 страниц) + локальный `build_catalog.py prepare` / `apply`
  - **Verification Gate:** `complete: True`, `pages: 32`, `total_products: 906` (+460 к 446), `version: 9b1e06b9d944`.

- [x] **Итерация 2: Нативный Android-мост + дельта-OTA (`app/native-ota.js`)** `[WebOffload: Глубокий анализ]`
  - **Scope Lock:** `app/native-ota.js`, `app/index.html`, `app/app.js`, `app/style.css`, `app/sw.js`, `build_catalog.py`, `PLAN.md`
  - **Fallback (`model-relay`):** Gemini Web `STALLED_OR_TIMEOUT` → `relay.py init` → `app/native-ota.js` создан Claude Code → `relay.py pickup` и склейка выполнены.
  - **Verification Gate:** `node --check app/native-ota.js` (OK), `node --check app/app.js` (OK), `py_compile build_catalog.py` (OK), `build_catalog.py apply` (`Service Worker cache version updated`, 906 товаров).

- [x] **Итерация 3: Capacitor 6 Android + сборщик подписанного APK и OTA (`build_release.py`)** `[WebOffload: Повседневные дела]`
  - **Scope Lock:** `.gitignore`, `package.json`, `package-lock.json`, `capacitor.config.json`, `build_release.py`, `android/**`, `keystore/**`, `dist/MarseCatalog.apk`, `PLAN.md`
  - **Fallback (`model-relay`):** не понадобился (сгенерировано через Gemini Web `Повседневные дела` / `4 Hydrogen`).
  - **Verification Gate:** `dist/MarseCatalog.apk` (36.42 МБ), `apksigner.bat verify --verbose` (`Verified using v1 scheme: true`, `Verified using v2 scheme: true`), внутри `assets/public/` подтверждены `native-ota.js`, `data/catalog.json` (906 товаров) и 906 `.webp`.

- [x] **Итерация 4 `[REVIEW]`: Аудит (`claude-sync`), публикация GitHub Pages OTA & Release, визуальная проверка**
  - **Scope Lock:** `PLAN.md`, `README.md` (и точечные правки файлов итераций 2–3 при замечаниях аудита)
  - **Исполнитель:** `claude-sync --mode review --model haiku` + `gh` CLI + `browser` subagent (`Flash`, `"Catalog Visual Verifier"`)
  - **Verification Gate:** аудит без Blocker, 4 Major исправлены и APK пересобран (`apksigner verify`: `v1/v2 scheme: true`, 36.42 МБ), `https://ancenter912-oss.github.io/marse-catalog/data/catalog.json` HTTP 200 (906 товаров, `version: 9b1e06b9d944`), релиз `v1.0.0` опубликован, визуальная проверка `review.html` и `app/` на `localhost:8123` пройдена (с ограничением: режим `data-native="true"` не проверялся из-за запрета `evaluate` в песочнице браузера).

- [x] **Итерация 5: Умная дедупликация каталога и проверка живого OTA-обновления (без пересборки `v1.0.0` APK)**
  - **Scope Lock:** `PLAN.md`, `build_catalog.py`, `app/app.js`, `app/data/catalog.json`, `app/assets/products/**`, `app/sw.js`, `review.html`, `guide.html`
  - **Verification Gate:** `py_compile build_catalog.py` (OK), `node --check app/app.js` (OK), `build_catalog.py apply` (**906 → 709** товаров, `version: a84ab0d623ae`, бренды `Marse: 606`, `СВАТ: 99`, `Семі: 4`), `--skip-apk --publish-ota` (`0192548`), HTTP 200 на `https://ancenter912-oss.github.io/marse-catalog/data/catalog.json`, живая визуальная проверка в браузере (`709 из 709`, 4 чистых чипа брендов, 1× `ВАФЛІ ЦИТРУС`, 1× обычный `КЕКС НАРІЗНИЙ` + 3 вкусовых).
