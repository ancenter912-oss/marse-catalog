from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import string
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent
PREFERRED_UNITY_EDITOR = "6000.0.78f1-x86_64"
BUILD_TOOLS_VERSION = "36.0.0"
DEFAULT_REPO_URL = "https://github.com/ancenter912-oss/marse-catalog.git"


def find_unity_android_toolchain() -> tuple[Path, Path]:
    hub_dir = Path(r"C:\Program Files\Unity\Hub\Editor")
    candidates = sorted(hub_dir.glob("*/Editor/Data/PlaybackEngines/AndroidPlayer"))
    if not candidates:
        raise RuntimeError(f"No Unity AndroidPlayer installation found under {hub_dir}")

    preferred = [p for p in candidates if PREFERRED_UNITY_EDITOR in p.parts]
    ordered = preferred + [p for p in candidates if p not in preferred]

    for player_dir in ordered:
        jdk_dir = player_dir / "OpenJDK"
        sdk_dir = player_dir / "SDK"
        java_exe = jdk_dir / "bin" / "java.exe"
        apksigner_bat = sdk_dir / "build-tools" / BUILD_TOOLS_VERSION / "apksigner.bat"
        if java_exe.is_file() and apksigner_bat.is_file():
            return jdk_dir, sdk_dir

    raise RuntimeError(
        "Unity AndroidPlayer found, but OpenJDK/bin/java.exe or "
        f"SDK/build-tools/{BUILD_TOOLS_VERSION}/apksigner.bat is missing."
    )


def prepare_writable_sdk(unity_sdk_dir: Path) -> Path:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        raise RuntimeError("LOCALAPPDATA environment variable is not set.")

    proxy = Path(local_app_data) / "MarseAndroidSdk"
    proxy.mkdir(parents=True, exist_ok=True)

    for name in ("platforms", "build-tools", "platform-tools", "cmdline-tools"):
        src = unity_sdk_dir / name
        dst = proxy / name
        if src.exists() and not dst.exists():
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(dst), str(src)],
                check=True,
            )

    licenses_dir = proxy / "licenses"
    licenses_dir.mkdir(parents=True, exist_ok=True)

    (licenses_dir / "android-sdk-license").write_bytes(
        b"\n24333f8a63b6825ea9c5514f83c2829b004d1fee\n"
        b"84831b9409646a918e30573bab4c9c9c346d8abd\n"
    )
    (licenses_dir / "android-sdk-preview-license").write_bytes(
        b"\n84831b9409646a918e30573bab4c9c9c346d8abd\n"
    )

    return proxy


def generate_icons() -> None:
    source_icon = ROOT / "app" / "assets" / "icons" / "icon-512.png"
    if not source_icon.is_file():
        raise FileNotFoundError(f"Source icon not found: {source_icon}")

    densities = (
        ("mdpi", 48),
        ("hdpi", 72),
        ("xhdpi", 96),
        ("xxhdpi", 144),
        ("xxxhdpi", 192),
    )
    icon_names = (
        "ic_launcher.png",
        "ic_launcher_round.png",
        "ic_launcher_foreground.png",
    )

    res_dir = ROOT / "android" / "app" / "src" / "main" / "res"
    with Image.open(source_icon) as img:
        base_rgba = img.convert("RGBA")
        for density, size in densities:
            target_dir = res_dir / f"mipmap-{density}"
            target_dir.mkdir(parents=True, exist_ok=True)
            resized = base_rgba.resize((size, size), Image.LANCZOS)
            for filename in icon_names:
                resized.save(target_dir / filename, format="PNG")


def ensure_keystore(jdk_dir: Path) -> dict:
    ks_dir = ROOT / "keystore"
    ks_dir.mkdir(parents=True, exist_ok=True)

    config_path = ks_dir / "keystore.json"
    jks_path = ks_dir / "marse-release.jks"

    if config_path.is_file() and jks_path.is_file():
        return json.loads(config_path.read_text(encoding="utf-8"))

    if config_path.is_file() != jks_path.is_file():
        raise RuntimeError(
            f"Incomplete keystore state in {ks_dir}: both keystore.json and marse-release.jks must exist together."
        )

    alphabet = string.ascii_letters + string.digits
    password = "".join(secrets.choice(alphabet) for _ in range(20))
    alias = "marse"

    ks_info = {
        "path": str(jks_path),
        "store_pass": password,
        "key_alias": alias,
        "key_pass": password,
    }

    keytool = jdk_dir / "bin" / "keytool.exe"
    if not keytool.is_file():
        raise FileNotFoundError(f"keytool.exe not found at {keytool}")

    subprocess.run(
        [
            str(keytool),
            "-genkeypair",
            "-v",
            "-keystore",
            str(jks_path),
            "-alias",
            alias,
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "10000",
            "-storepass",
            password,
            "-keypass",
            password,
            "-dname",
            "CN=Marse Catalog,O=Marse,C=UA",
        ],
        check=True,
    )

    config_path.write_text(json.dumps(ks_info, indent=2) + "\n", encoding="utf-8")
    return ks_info


def _find_block_span(text: str, header_regex: str, search_start: int = 0) -> tuple[int, int]:
    match = re.search(header_regex, text[search_start:])
    if not match:
        raise RuntimeError(f"Could not find Gradle block matching pattern: {header_regex}")

    open_brace = search_start + match.end() - 1
    depth = 0
    in_single = False
    in_double = False

    for idx in range(open_brace, len(text)):
        ch = text[idx]
        prev = text[idx - 1] if idx > 0 else ""
        if ch == "'" and not in_double and prev != "\\":
            in_single = not in_single
        elif ch == '"' and not in_single and prev != "\\":
            in_double = not in_double
        elif not in_single and not in_double:
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return open_brace, idx

    raise RuntimeError(f"Unbalanced braces while parsing Gradle block: {header_regex}")


def patch_gradle_and_local_props(sdk_proxy: Path) -> None:
    android_dir = ROOT / "android"
    android_dir.mkdir(parents=True, exist_ok=True)

    escaped_sdk = str(sdk_proxy).replace("\\", "\\\\").replace(":", "\\:")
    local_props_path = android_dir / "local.properties"
    local_props_path.write_text(f"sdk.dir={escaped_sdk}\n", encoding="utf-8")

    wrapper_props_path = android_dir / "gradle" / "wrapper" / "gradle-wrapper.properties"
    if wrapper_props_path.is_file():
        wrapper_text = wrapper_props_path.read_text(encoding="utf-8")
        updated_wrapper = wrapper_text.replace("networkTimeout=10000", "networkTimeout=120000")
        if updated_wrapper != wrapper_text:
            wrapper_props_path.write_text(updated_wrapper, encoding="utf-8")

    root_gradle_path = android_dir / "build.gradle"
    root_gradle_text = root_gradle_path.read_text(encoding="utf-8")
    if "// MARSE_BUILD_TOOLS_PATCH" not in root_gradle_text:
        prefix = "" if root_gradle_text.endswith("\n") else "\n"
        patch = (
            f"{prefix}\n"
            'subprojects { afterEvaluate { proj -> if (proj.hasProperty("android")) { '
            f'proj.android.buildToolsVersion = "{BUILD_TOOLS_VERSION}" }} }} }}\n'
            "// MARSE_BUILD_TOOLS_PATCH\n"
        )
        root_gradle_path.write_text(root_gradle_text + patch, encoding="utf-8")

    app_gradle_path = android_dir / "app" / "build.gradle"
    app_gradle_text = app_gradle_path.read_text(encoding="utf-8")
    if "// MARSE_SIGNING_PATCH" not in app_gradle_text:
        android_open, android_close = _find_block_span(app_gradle_text, r"\bandroid\s*\{")
        bt_open, bt_close = _find_block_span(
            app_gradle_text[: android_close + 1],
            r"\bbuildTypes\s*\{",
            android_open,
        )
        _, rel_close = _find_block_span(
            app_gradle_text[: bt_close + 1],
            r"\brelease\s*\{",
            bt_open,
        )

        release_signing_line = (
            '\n            if (System.getenv("MARSE_KEYSTORE_PATH")) '
            "{ signingConfig signingConfigs.release }\n        "
        )
        signing_configs_block = (
            "\n    signingConfigs { release { "
            'if (System.getenv("MARSE_KEYSTORE_PATH")) { '
            'storeFile file(System.getenv("MARSE_KEYSTORE_PATH")); '
            'storePassword System.getenv("MARSE_KEYSTORE_PASS"); '
            'keyAlias System.getenv("MARSE_KEYSTORE_ALIAS"); '
            'keyPassword System.getenv("MARSE_KEYSTORE_PASS") '
            "} } }\n"
        )

        patched = (
            app_gradle_text[:rel_close]
            + release_signing_line
            + app_gradle_text[rel_close:]
        )
        patched = (
            patched[: android_open + 1]
            + signing_configs_block
            + patched[android_open + 1 :]
        )
        suffix = "" if patched.endswith("\n") else "\n"
        patched = f"{patched}{suffix}// MARSE_SIGNING_PATCH\n"
        app_gradle_path.write_text(patched, encoding="utf-8")


def build_apk(jdk_dir: Path, sdk_proxy: Path, ks_info: dict) -> Path:
    env = os.environ.copy()
    env["JAVA_HOME"] = str(jdk_dir)
    env["ANDROID_HOME"] = str(sdk_proxy)
    env["ANDROID_SDK_ROOT"] = str(sdk_proxy)
    env["MARSE_KEYSTORE_PATH"] = ks_info["path"]
    env["MARSE_KEYSTORE_PASS"] = ks_info["store_pass"]
    env["MARSE_KEY_ALIAS"] = ks_info["key_alias"]
    env["MARSE_KEYSTORE_ALIAS"] = ks_info["key_alias"]
    env["MARSE_KEY_PASS"] = ks_info["key_pass"]

    subprocess.run(
        ["npx.cmd", "cap", "sync", "android"],
        cwd=ROOT,
        env=env,
        check=True,
    )

    android_dir = ROOT / "android"
    gradlew_bat = android_dir / "gradlew.bat"
    subprocess.run(
        [str(gradlew_bat), "assembleRelease", "--no-daemon"],
        cwd=android_dir,
        env=env,
        check=True,
    )

    built_apk = (
        android_dir
        / "app"
        / "build"
        / "outputs"
        / "apk"
        / "release"
        / "app-release.apk"
    )
    if not built_apk.is_file():
        raise FileNotFoundError(f"Expected release APK was not produced at {built_apk}")

    dist_dir = ROOT / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    out_apk = dist_dir / "MarseCatalog.apk"
    shutil.copy2(built_apk, out_apk)

    apksigner_bat = sdk_proxy / "build-tools" / BUILD_TOOLS_VERSION / "apksigner.bat"
    subprocess.run(
        [str(apksigner_bat), "verify", "--verbose", str(out_apk)],
        env=env,
        check=True,
    )

    return out_apk


def publish_ota(repo_url: str) -> None:
    app_dir = ROOT / "app"
    if not app_dir.is_dir():
        raise FileNotFoundError(f"App directory not found: {app_dir}")

    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp_dir:
        tmp_path = Path(tmp_dir)
        shutil.copytree(app_dir, tmp_path, dirs_exist_ok=True)
        (tmp_path / ".nojekyll").write_text("", encoding="utf-8")

        git_commands = [
            ["git", "init"],
            ["git", "checkout", "-B", "gh-pages"],
            ["git", "config", "user.name", "Marse Catalog Builder"],
            ["git", "config", "user.email", "ancenter912-oss@users.noreply.github.com"],
            ["git", "add", "-A"],
            ["git", "commit", "-m", "Update Marse catalog OTA"],
            ["git", "push", "--force", repo_url, "gh-pages:gh-pages"],
        ]
        for cmd in git_commands:
            subprocess.run(cmd, cwd=tmp_path, check=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Marse Catalog release APK and/or publish OTA.")
    parser.add_argument("--skip-apk", action="store_true", help="Skip building the Android release APK.")
    parser.add_argument("--publish-ota", action="store_true", help="Publish OTA web assets to gh-pages.")
    parser.add_argument("--repo", default=DEFAULT_REPO_URL, help="Git remote URL for OTA publishing.")
    args = parser.parse_args()

    if not args.skip_apk:
        jdk_dir, unity_sdk_dir = find_unity_android_toolchain()
        sdk_proxy = prepare_writable_sdk(unity_sdk_dir)
        generate_icons()
        ks_info = ensure_keystore(jdk_dir)
        patch_gradle_and_local_props(sdk_proxy)
        out_apk = build_apk(jdk_dir, sdk_proxy, ks_info)
        print(f"Release APK built and verified: {out_apk}")

    if args.publish_ota:
        publish_ota(args.repo)
        print(f"OTA published to {args.repo} (gh-pages)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
