import argparse
import hashlib
import html
import json
import os
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parent
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
PDF_SUFFIXES = {".pdf"}
TEXT_FIELDS = ("name", "brand", "category", "weight", "shelf_life", "description")
SHELL_FILES = (
    "index.html",
    "style.css",
    "native-ota.js",
    "app.js",
    "manifest.json",
    "assets/icons/icon-192.png",
    "assets/icons/icon-512.png",
)
SW_VERSION_PATTERN = re.compile(r'const SHELL_VERSION = "[^"]*";')
Image.MAX_IMAGE_PIXELS = 400_000_000


class FatalError(Exception):
    pass


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Prepare catalog pages for Claude Code and build the offline catalog.")
    parser.add_argument("command", choices=("prepare", "apply", "redo"))
    parser.add_argument("targets", nargs="*", help="redo: file or file#page, as shown in review.html")
    parser.add_argument("--input", type=Path, default=ROOT / "raw_inputs")
    parser.add_argument("--app", type=Path, default=ROOT / "app")
    parser.add_argument("--cache", type=Path, default=ROOT / "cache_manifest.json")
    parser.add_argument("--work", type=Path, default=ROOT / "work")
    parser.add_argument("--review", type=Path, default=ROOT / "review.html")
    parser.add_argument("--limit", type=int, default=40, help="prepare: pages per run, 0 for all")
    parser.add_argument("--view-side", type=int, default=2000)
    parser.add_argument("--render-side", type=int, default=2800)
    parser.add_argument("--max-dpi", type=int, default=220)
    parser.add_argument("--card-side", type=int, default=1280)
    parser.add_argument("--quality", type=int, default=82)
    parser.add_argument("--padding", type=float, default=0.008)
    parser.add_argument("--force", action="store_true", help="prepare: reprocess all files")
    parser.add_argument("--prune", action="store_true", help="drop products of files removed from the input folder")
    parser.add_argument("--zip", action="store_true", help="apply: pack the app folder into dist/")
    return parser.parse_args(argv)


def log(message):
    print(message, flush=True)


def read_json(path, fallback):
    if not path.exists():
        return fallback
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise FatalError(f"Cannot read {path}: {error}")


def write_atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(text, encoding="utf-8", newline="\n")
    os.replace(temporary, path)


def save_manifest(settings, manifest):
    write_atomic(settings.cache, json.dumps(manifest, ensure_ascii=False, indent=1))


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def scan_inputs(folder):
    folder.mkdir(parents=True, exist_ok=True)
    found = {}
    for path in sorted(folder.rglob("*")):
        if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES | PDF_SUFFIXES and not path.name.startswith(("~", ".")):
            found[path.relative_to(folder).as_posix()] = path
    return found


class Source:
    def __init__(self, path, settings):
        self.path = path
        self.settings = settings
        self.document = None
        if path.suffix.lower() in PDF_SUFFIXES:
            import pymupdf

            self.fitz = pymupdf
            self.document = pymupdf.open(path)
            if self.document.needs_pass:
                raise RuntimeError("PDF is password protected")
        self.page_count = self.document.page_count if self.document else 1

    def render(self, index):
        limit = self.settings.render_side
        if self.document is None:
            with Image.open(self.path) as original:
                original.draft("RGB", (limit, limit))
                image = ImageOps.exif_transpose(original)
                if image.mode in ("RGBA", "LA", "P"):
                    image = image.convert("RGBA")
                    background = Image.new("RGB", image.size, "white")
                    background.paste(image, mask=image.getchannel("A"))
                    image = background
                else:
                    image = image.convert("RGB")
            image.thumbnail((limit, limit), Image.LANCZOS)
            return image
        page = self.document.load_page(index)
        zoom = min(limit / max(page.rect.width, page.rect.height), self.settings.max_dpi / 72)
        pixmap = page.get_pixmap(matrix=self.fitz.Matrix(zoom, zoom), colorspace=self.fitz.csRGB, alpha=False)
        image = Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)
        del pixmap, page
        self.fitz.TOOLS.store_shrink(100)
        return image

    def close(self):
        if self.document is not None:
            self.document.close()


def parse_response(text):
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise RuntimeError("no JSON object in the result file")
    data = json.loads(text[start : end + 1])
    products = data.get("products")
    if not isinstance(products, list):
        raise RuntimeError("result has no 'products' array")
    return [item for item in products if isinstance(item, dict) and str(item.get("name", "")).strip()]


def normalize_bbox(raw):
    full = [0.0, 0.0, 1.0, 1.0]
    try:
        values = [float(value) for value in raw]
    except (TypeError, ValueError):
        return full
    if len(values) != 4:
        return full
    scale = 1.0 if max(values) <= 1.0 else 1000.0
    ymin, xmin, ymax, xmax = (min(1.0, max(0.0, value / scale)) for value in values)
    ymin, ymax = sorted((ymin, ymax))
    xmin, xmax = sorted((xmin, xmax))
    if ymax - ymin < 0.03 or xmax - xmin < 0.03:
        return full
    return [round(ymin, 4), round(xmin, 4), round(ymax, 4), round(xmax, 4)]


TRANSLIT = dict(
    zip(
        "абвгґдеєёжзиіїйклмнопрстуфхцчшщъыьэюя",
        ["a", "b", "v", "h", "g", "d", "e", "ie", "e", "zh", "z", "y", "i", "i", "i", "k", "l", "m", "n", "o", "p",
         "r", "s", "t", "u", "f", "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "iu", "ia"],
    )
)


def make_id(item):
    key = "|".join(" ".join(str(item.get(field, "")).lower().split()) for field in ("brand", "name", "weight"))
    latin = "".join(TRANSLIT.get(char, char) for char in str(item.get("name", "")).lower())
    slug = re.sub(r"[^a-z0-9]+", "-", latin).strip("-")[:48].strip("-")
    return f"{slug or 'item'}-{hashlib.sha1(key.encode('utf-8')).hexdigest()[:8]}"


def save_card(image, bbox, target, settings):
    ymin, xmin, ymax, xmax = bbox
    width, height = image.size
    pad = settings.padding
    box = (
        int(max(0.0, xmin - pad) * width),
        int(max(0.0, ymin - pad) * height),
        int(min(1.0, xmax + pad) * width),
        int(min(1.0, ymax + pad) * height),
    )
    card = image.crop(box)
    card.thumbnail((settings.card_side, settings.card_side), Image.LANCZOS)
    target.parent.mkdir(parents=True, exist_ok=True)
    card.save(target, "WEBP", quality=settings.quality, method=6)


def store_page(image, items, source_name, page_index, settings):
    products = []
    used = set()
    for item in items:
        base_id = make_id(item)
        product_id, counter = base_id, 2
        while product_id in used:
            product_id, counter = f"{base_id}-{counter}", counter + 1
        used.add(product_id)
        bbox = normalize_bbox(item.get("bbox"))
        save_card(image, bbox, settings.app / "assets" / "products" / f"{product_id}.webp", settings)
        record = {"id": product_id}
        record.update({field: " ".join(str(item.get(field, "")).split()) for field in TEXT_FIELDS})
        record["category"] = record["category"].lower() or "другое"
        record["bbox"] = bbox
        record["source"] = f"{source_name}#{page_index + 1}"
        products.append(record)
    return products


def reconcile(manifest, files, settings):
    entries = manifest["files"]
    pending = []
    for name, path in files.items():
        digest = file_digest(path)
        entry = entries.get(name)
        if entry is None or entry["sha256"] != digest:
            twin = next((key for key, value in entries.items() if value["sha256"] == digest), None)
            if twin is not None:
                entry = json.loads(json.dumps(entries[twin]))
                if twin not in files:
                    del entries[twin]
            else:
                entry = {"sha256": digest, "complete": False, "pages": {}}
            entries[name] = entry
        if settings.force and settings.command == "prepare":
            entry.update(complete=False, pages={})
            discard_work(settings, digest)
        if not entry["complete"]:
            pending.append((name, path))
    if settings.prune:
        for name in [key for key in entries if key not in files]:
            del entries[name]
            log(f"pruned: {name}")
    return pending


def page_key(digest, index):
    return f"{digest[:12]}-p{index + 1:04d}"


def page_image(settings, key):
    return settings.work / "pages" / f"{key}.jpg"


def page_result(settings, key):
    return settings.work / "results" / f"{key}.json"


def discard_work(settings, digest, index=None):
    pattern = f"{digest[:12]}-p*" if index is None else page_key(digest, index)
    for folder, suffix in (("pages", ".jpg"), ("results", ".json")):
        for path in (settings.work / folder).glob(pattern + suffix):
            path.unlink()


def prepare(manifest, pending, settings):
    (settings.work / "results").mkdir(parents=True, exist_ok=True)
    (settings.work / "pages").mkdir(parents=True, exist_ok=True)
    tasks, seen, ready, remaining, failures = [], set(), 0, 0, 0
    for name, path in pending:
        entry = manifest["files"][name]
        try:
            source = Source(path, settings)
        except Exception as error:
            failures += 1
            log(f"{name}: FAILED to open - {error}")
            continue
        try:
            entry["page_count"] = source.page_count
            for index in range(source.page_count):
                key = page_key(entry["sha256"], index)
                if str(index) in entry["pages"] or key in seen:
                    continue
                seen.add(key)
                if page_result(settings, key).exists():
                    ready += 1
                    continue
                if settings.limit and len(tasks) >= settings.limit:
                    remaining += 1
                    continue
                target = page_image(settings, key)
                if not target.exists():
                    try:
                        image = source.render(index)
                        image.thumbnail((settings.view_side, settings.view_side), Image.LANCZOS)
                        image.save(target, "JPEG", quality=88, optimize=True)
                    except Exception as error:
                        failures += 1
                        log(f"{name} page {index + 1}: FAILED to render - {error}")
                        continue
                tasks.append(
                    {
                        "source": f"{name}#{index + 1}",
                        "image": target.resolve().as_posix(),
                        "result": page_result(settings, key).resolve().as_posix(),
                    }
                )
        finally:
            source.close()
    save_manifest(settings, manifest)
    write_atomic(settings.work / "tasks.json", json.dumps(tasks, ensure_ascii=False, indent=1))
    log(f"Pages to analyze: {len(tasks)}, waiting for apply: {ready}, left for next runs: {remaining}")
    log(f"Task list: {(settings.work / 'tasks.json').resolve().as_posix()}")
    return failures


def apply_results(manifest, pending, settings):
    applied, failures = {}, 0
    for name, path in pending:
        entry = manifest["files"][name]
        digest = entry["sha256"]
        count = entry.get("page_count", 0)
        ready = [
            index
            for index in range(count)
            if str(index) not in entry["pages"] and page_result(settings, page_key(digest, index)).exists()
        ]
        if not ready:
            continue
        source = Source(path, settings)
        try:
            for index in ready:
                key = page_key(digest, index)
                try:
                    items = parse_response(page_result(settings, key).read_text(encoding="utf-8-sig"))
                    entry["pages"][str(index)] = store_page(source.render(index), items, name, index, settings)
                except Exception as error:
                    failures += 1
                    log(f"{name} page {index + 1}: INVALID {page_result(settings, key).as_posix()} - {error}")
                    continue
                applied[key] = (digest, index)
                log(f"{name} page {index + 1}: {len(items)} product(s)")
        finally:
            source.close()
        entry["complete"] = len(entry["pages"]) >= count
        save_manifest(settings, manifest)
    for digest, index in applied.values():
        discard_work(settings, digest, index)
    waiting = sum(
        max(0, entry.get("page_count", 1) - len(entry["pages"]))
        for entry in manifest["files"].values()
        if not entry["complete"]
    )
    log(f"Applied pages: {len(applied)}, still unprocessed: {waiting}")
    return failures


def redo(manifest, settings):
    if not settings.targets:
        raise FatalError("redo needs at least one file or file#page")
    for target in settings.targets:
        name, _, page = target.partition("#")
        entry = manifest["files"].get(name)
        if entry is None or (page and not page.isdigit()):
            raise FatalError(f"Unknown target: {target}")
        indexes = [int(page) - 1] if page else [int(key) for key in entry["pages"]]
        for index in indexes:
            entry["pages"].pop(str(index), None)
            discard_work(settings, entry["sha256"], index)
        entry["complete"] = False
        log(f"Marked for redo: {target}")
    save_manifest(settings, manifest)


def write_review(catalog, settings):
    base = Path(os.path.relpath(settings.app, settings.review.parent)).as_posix()
    cards = []
    for item in sorted(catalog.get("products", []), key=lambda value: value.get("source", "")):
        rows = "".join(
            f"<dt>{label}</dt><dd>{html.escape(item.get(field) or '—')}</dd>"
            for field, label in (
                ("brand", "Бренд"),
                ("category", "Категория"),
                ("weight", "Вес"),
                ("shelf_life", "Срок"),
                ("description", "Описание"),
            )
        )
        cards.append(
            f'<article><img loading="lazy" src="{html.escape(base + "/" + item["image"])}" alt="">'
            f"<h2>{html.escape(item['name'])}</h2><code>{html.escape(item.get('source', ''))}</code><dl>{rows}</dl></article>"
        )
    page = (
        '<!DOCTYPE html><html lang="ru"><meta charset="utf-8"><title>Контрольный лист</title><style>'
        "body{font:15px system-ui;margin:16px;background:#e9ebee}main{display:grid;gap:12px;"
        "grid-template-columns:repeat(auto-fill,minmax(300px,1fr))}article{background:#fff;padding:12px;border-radius:12px}"
        "img{width:100%;height:320px;object-fit:contain;border:1px dashed #999}h2{font-size:17px;margin:8px 0 4px}"
        "dl{display:grid;grid-template-columns:auto 1fr;gap:2px 8px}dt{color:#666}dd{margin:0}code{user-select:all}"
        f"</style><h1>Товаров: {len(cards)}</h1><main>{''.join(cards)}</main></html>"
    )
    write_atomic(settings.review, page)
    log(f"Review sheet: {settings.review.resolve().as_posix()}")


TYPE_PREFIX_RE = re.compile(
    r"^(печиво|тістечко|кекс|вафлі|рулет|рулетик|пиріг|пиріжки|булочка|слойка|"
    r"круасан|зефір|мармелад|сушка|пряник|пряники|торт|цукерки|безе)\s+"
)
BRAND_ALIASES = {"": "Marse", "marse": "Marse", "marsé": "Marse", "марсе": "Marse", "чм": "Marse", "нектар": "Marse", "сват": "СВАТ", "семі": "Семі", "семи": "Семі"}


def normalize_brand(raw):
    text = str(raw or "").strip()
    return BRAND_ALIASES.get(text.lower(), text)


def normalize_dedup_name(raw):
    text = str(raw or "").lower()
    for ch in "’'\"“”«»`´":
        text = text.replace(ch, "")
    text = text.replace("розинками", "родзинками").replace("пиріжок", "пиріжки")
    return re.sub(r"[^a-zа-яіїєґ0-9]+", " ", text).strip()


def weight_numbers_key(raw):
    nums = re.findall(r"\d+(?:\.\d+)?", str(raw or "").replace(",", "."))
    return "|".join(str(float(x)).rstrip("0").rstrip(".") or "0" for x in nums)


def source_priority(name, settings):
    path = settings.input / name
    mtime = -path.stat().st_mtime if path.exists() else 0.0
    rank = 0 if "2026" in name else (1 if path.exists() else 2)
    return (rank, mtime, name)


def build_catalog(manifest, settings):
    products = {}
    seen_exact_cross = {}
    seen_cat_stem_cross = {}
    seen_same_file = {}
    for name in sorted(manifest["files"], key=lambda n: source_priority(n, settings)):
        pages = manifest["files"][name]["pages"]
        for page in sorted(pages, key=int):
            for record in pages[page]:
                image_path = settings.app / "assets" / "products" / f"{record['id']}.webp"
                if not image_path.exists():
                    log(f"warning: image missing for {record['id']}, run redo for its page to restore it")
                    continue
                brand = normalize_brand(record.get("brand", ""))
                norm_name = normalize_dedup_name(record.get("name", ""))
                category = record.get("category", "другое")
                stem = TYPE_PREFIX_RE.sub("", norm_name).strip() or norm_name
                wn = weight_numbers_key(record.get("weight", ""))
                exact_key = (brand, norm_name)
                cat_stem_key = (brand, category, stem)
                dup_id = None
                for cross_map, key in ((seen_exact_cross, exact_key), (seen_cat_stem_cross, cat_stem_key)):
                    hit = cross_map.get(key)
                    if hit and hit[0] != name:
                        dup_id = hit[1]
                        break
                if dup_id is None:
                    same_key = (name, brand, category, stem, wn)
                    dup_id = seen_same_file.get(same_key)
                if dup_id is not None:
                    if not products[dup_id].get("description") and record.get("description"):
                        products[dup_id]["description"] = record["description"]
                    continue
                version = hashlib.sha1(image_path.read_bytes()).hexdigest()[:8]
                pid = record["id"]
                products[pid] = {**record, "brand": brand, "image": f"assets/products/{pid}.webp?v={version}"}
                seen_exact_cross.setdefault(exact_key, (name, pid))
                seen_cat_stem_cross.setdefault(cat_stem_key, (name, pid))
                seen_same_file[(name, brand, category, stem, wn)] = pid
    catalog_path = settings.app / "data" / "catalog.json"
    if not products and not (settings.prune and not manifest["files"]):
        log("No parsed products yet, catalog.json left unchanged")
        return read_json(catalog_path, {"version": "empty"})
    ordered = sorted(products.values(), key=lambda item: (item["category"], item["name"].lower()))
    body = json.dumps(ordered, ensure_ascii=False, sort_keys=True)
    version = hashlib.sha1(body.encode("utf-8")).hexdigest()[:12]
    previous = read_json(catalog_path, {})
    if previous.get("version") == version:
        log(f"Catalog unchanged: {len(ordered)} product(s)")
        return previous
    catalog = {
        "version": version,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "products": ordered,
    }
    write_atomic(catalog_path, json.dumps(catalog, ensure_ascii=False, separators=(",", ":")))
    keep = {f"{item['id']}.webp" for item in ordered}
    for orphan in (settings.app / "assets" / "products").glob("*.webp"):
        if orphan.name not in keep:
            orphan.unlink()
    log(f"Catalog written: {len(ordered)} product(s), version {version}")
    return catalog


def update_service_worker(catalog, settings):
    worker = settings.app / "sw.js"
    digest = hashlib.sha1(str(catalog.get("version", "")).encode("utf-8"))
    for relative in SHELL_FILES:
        path = settings.app / relative
        if path.exists():
            digest.update(path.read_bytes())
    line = f'const SHELL_VERSION = "{digest.hexdigest()[:12]}";'
    text = worker.read_text(encoding="utf-8")
    updated, count = SW_VERSION_PATTERN.subn(line, text, count=1)
    if count == 0:
        raise FatalError("SHELL_VERSION line not found in sw.js")
    if updated != text:
        write_atomic(worker, updated)
        log("Service Worker cache version updated")


def pack_app(catalog, settings):
    target = ROOT / "dist" / f"catalog-app-{catalog.get('version', 'empty')}"
    target.parent.mkdir(exist_ok=True)
    log(f"Archive: {shutil.make_archive(str(target), 'zip', settings.app)}")


def run(settings):
    manifest = read_json(settings.cache, {"files": {}})
    if settings.command == "redo":
        redo(manifest, settings)
        return 0
    files = scan_inputs(settings.input)
    pending = reconcile(manifest, files, settings)
    save_manifest(settings, manifest)
    if settings.command == "prepare":
        return 1 if prepare(manifest, pending, settings) else 0
    failures = apply_results(manifest, pending, settings)
    catalog = build_catalog(manifest, settings)
    update_service_worker(catalog, settings)
    write_review(catalog, settings)
    if settings.zip:
        pack_app(catalog, settings)
    return 1 if failures else 0


def main():
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    try:
        return run(parse_args())
    except FatalError as error:
        log(f"ERROR: {error}")
        return 2
    except KeyboardInterrupt:
        log("Interrupted. Applied pages are cached.")
        return 130


if __name__ == "__main__":
    sys.exit(main())
