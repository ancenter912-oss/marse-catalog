# Offline merchandiser catalog

Claude Code распознаёт страницы, скрипт вырезает карточки, приложение только показывает их и ищет. API-ключи не нужны.

## 1. Разовая подготовка ПК

```powershell
cd C:\Antigravity_project\Marse
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## 2. Новые каталоги

1. Положить PDF и картинки в `raw_inputs` (подпапки разрешены).
2. Открыть Claude Code в папке проекта и выполнить:

| Команда | Эффект |
|---|---|
| `/catalog` | обработать до 40 новых страниц |
| `/catalog 100` | обработать до 100 страниц за раз |
| `/catalog переделай supplier.pdf#3` | заново нарезать указанную страницу |

3. Открыть `review.html` и проверить вырезки и цифры. Под каждой карточкой указано `файл#страница` для переделки.

Если страниц больше лимита, выполните `/catalog` ещё раз: готовые не разбираются повторно.

Правила распознавания и список категорий: [extraction_rules.md](extraction_rules.md).

Первый успешный разбор заменяет три демо-товара настоящими.

### Скрипт вручную

| Команда | Эффект |
|---|---|
| `build_catalog.py prepare` | разложить новые страницы в `work/pages`, список в `work/tasks.json` |
| `build_catalog.py apply` | вырезать карточки по `work/results`, обновить базу и `review.html` |
| `build_catalog.py redo "supplier.pdf#3"` | сбросить страницу (без `#3` — весь файл) |

| Флаг | Эффект |
|---|---|
| `--limit 40` | страниц за один `prepare`, `0` — все |
| `--force` | с `prepare`: разобрать всё заново |
| `--prune` | убрать товары файлов, удалённых из `raw_inputs` |
| `--zip` | с `apply`: собрать архив в `dist` |
| `--quality 82` | качество WebP |
| `--card-side 1280` | длинная сторона вырезанной карточки, px |
| `--padding 0.008` | запас вокруг карточки (увеличьте, если режет края) |
| `--render-side 2800`, `--max-dpi 220` | детализация страниц PDF перед вырезкой |
| `--view-side 2000` | размер страницы для распознавания (мелкий текст не читается — увеличьте) |

Флаги вырезки (`--quality`, `--card-side`, `--padding`, `--render-side`) задаются у `apply`.

## 3. Проверка на ПК

```powershell
python -m http.server 8000 -d app
```

Открыть http://localhost:8000

## 4. Android APK и бесплатный хостинг (GitHub Pages + OTA)

Автономный офлайн Android APK (`dist/MarseCatalog.apk`, все фото и база вшиты внутрь) собирается локально на Windows через Unity OpenJDK 17 + Android SDK и публикуется на GitHub Pages (`https://ancenter912-oss.github.io/marse-catalog/`):

```powershell
# Собрать и подписать dist/MarseCatalog.apk
.\.venv\Scripts\python.exe build_release.py

# Собрать APK и сразу обновить онлайн-витрину / OTA-базу на GitHub Pages
.\.venv\Scripts\python.exe build_release.py --publish-ota

# Обновить только OTA-базу (без пересборки APK — друг получит новые товары кнопкой «Обновить каталог»)
.\.venv\Scripts\python.exe build_release.py --skip-apk --publish-ota
```

## 5. Обновление базы на телефоне

1. После разбора новых PDF в `raw_inputs/` выполните `build_catalog.py apply`.
2. Опубликуйте обновления командой `.\.venv\Scripts\python.exe build_release.py --skip-apk --publish-ota` (или пересоберите APK при изменении интерфейса).
3. В приложении на телефоне с интернетом база обновится автоматически или по кнопке «Обновить каталог» (скачаются только новые/изменившиеся фото).

## 6. Настройка внешнего вида

- `app/style.css`, блок `:root`: цвета, `--thumb` (миниатюра), `--font-base`, `--font-name`, `--photo-share` (доля фото в режиме презентации), `--plate-columns` (ширина плашек веса и срока), `--tap`.
- `app/app.js`, блок `CONFIG`: чувствительность свайпа, зум, защита от опечаток, синонимы поиска, период автопроверки.

После правки этих файлов выполните `build_catalog.py apply`, чтобы телефон получил новую версию.
