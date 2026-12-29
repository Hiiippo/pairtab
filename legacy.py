"""Moves an installation of hermes-browser 0.6-0.8, the name before PairTab, out of the way.
Used by install.py only.

Everything old goes into one private folder, ~/.pairtab/backups/hermes-browser-<time>:

    home/               the old ~/.hermes-browser: extension, native host, keys, audit log
    native-host.json    the old native messaging manifest; native-host.path says where it was
    profiles/<name>/    config.yaml as it was, and the old plugin folder

No approval setting is read or written, and the consent to replace the browser tool is not carried
over: it was given to another plugin id, so Hermes asks for it again.
"""
from __future__ import annotations

import os
import re
import shutil
import time
from pathlib import Path

import installer
import osplat
from bridge import home

OLD = "hermes-browser"
OLD_HOST = "dev.hermesbrowser.host"


def old_home() -> Path:
    """Beside the new folder, so that a PAIRTAB_HOME elsewhere (a test) never reaches the real one."""
    return Path(os.environ.get("HERMES_BROWSER_HOME") or home().parent / f".{OLD}")


def old_plugin(profile: Path) -> Path:
    return profile / "plugins" / OLD


def switched_off(disabled: str, plugin: str = OLD) -> bool:
    """Whether `hermes config get plugins.disabled` lists the plugin. Exactly it: there are others
    whose names begin the same way."""
    return re.search(rf"(?<![\w-]){plugin}(?![\w-])", disabled or "") is not None


def manifest_path(manifest_dir: Path | None, browser: str) -> Path:
    """Where the old native messaging manifest is. `manifest_dir`: the installer's --manifest-dir."""
    return (manifest_dir or osplat.manifest_dir(browser, old_home())) / f"{OLD_HOST}.json"


def present(manifest: Path) -> bool:
    """Whether the old Chrome side is still there."""
    return manifest.exists() or old_home().is_dir() and old_home().resolve() != home().resolve()


def moved() -> bool:
    """Whether an old extension was replaced on this computer, so Chrome may still hold it."""
    return any(home().glob(f"backups/{OLD}-*/home/extension/manifest.json"))


def backup_folder() -> Path:
    folder = home() / "backups" / f"{OLD}-{time.strftime('%Y%m%dT%H%M%S')}-{time.time_ns() % 1_000_000:06d}"
    osplat.mkdir_private(folder.parent)
    osplat.mkdir_private(folder)
    return folder


def keep_config(backup: Path, name: str, profile: Path) -> None:
    """A copy of the profile's config as it is, before anything touches it."""
    target = backup / "profiles" / name
    target.mkdir(parents=True, exist_ok=True)
    if (profile / "config.yaml").exists():
        shutil.copy2(profile / "config.yaml", target / "config.yaml")


def retire_plugin(backup: Path, name: str, profile: Path) -> Path:
    target = backup / "profiles" / name / "plugin"
    shutil.move(str(old_plugin(profile)), str(target))
    return target


def retire_chrome_side(backup: Path, manifest: Path, browser: str, register: bool) -> None:
    """The old manifest, registry entry and folder. The audit log is also copied to the new one."""
    old = old_home()
    if manifest.exists():
        if installer._inside(str(installer.read_json(manifest).get("path", "")), old):
            shutil.copy2(manifest, backup / "native-host.json")
            (backup / "native-host.path").write_text(str(manifest) + "\n", encoding="utf-8")
            manifest.unlink()
            print(f"Removed the old native host manifest {manifest}")
        else:
            print(f"Left {manifest}: it does not point into {old}")
    if osplat.WINDOWS and register and osplat.registry_read(browser, OLD_HOST) == str(manifest):
        osplat.registry_delete(browser, OLD_HOST)
        print("Removed the old registry entry")
    if not old.is_dir() or old.resolve() == home().resolve():
        return
    for log in (old / "logs").glob("audit.jsonl*"):
        if not (home() / "logs" / log.name).exists():
            shutil.copy2(log, home() / "logs" / log.name)
    shutil.rmtree(old / "run", ignore_errors=True)  # sockets and process notes of a running old host
    try:
        shutil.move(str(old), str(backup / "home"))
        print(f"Moved {old} to {backup / 'home'}")
    except OSError as exc:  # Windows: the running old host holds it
        print(f"Left {old}: it could not be moved ({exc}). Delete it once Chrome has PairTab.")
