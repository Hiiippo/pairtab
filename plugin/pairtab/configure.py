"""The settings a user would otherwise edit by hand: `hermes -p <profile> pairtab chat|set`.

Changes one profile's config.yaml through Hermes' own writer, which keeps other keys and comments,
after copying the file to <profile>/backups/pairtab/. It never writes `approvals`.
"""
from __future__ import annotations

import copy
import logging
import os
import re
import shutil
import sys
import time
from pathlib import Path

logger = logging.getLogger(__name__)

PLATFORM = "pairtab"
# What this was called before 0.9.0: `migrate` moves a profile's config over.
OLD_PLUGIN, OLD_PLATFORM = "hermes-browser", "hermes_browser"
VISION = ("auto", "on", "off")
KEEP_BACKUPS = 10
BACKUP_NAME = re.compile(r"config\.yaml\.(\d{8}T\d{6})(?:-(\d+))?")
# `hermes gateway restart` restarts the current profile's own gateway. Where one gateway serves
# several profiles, a named profile's restart only reconnects that profile and keeps the old code.
RESTART_HELP = ("    hermes gateway restart              one profile with its own gateway\n"
                "    hermes -p default gateway restart   one gateway serving several profiles\n"
                "  A profile with `gateway.standalone: true` has its own: hermes -p <profile> gateway restart")
# What Hermes records when you let a plugin replace a built-in tool.
CONSENT = ("allow_tool_override", "granted_capabilities", "capabilities_consent")
# Who may share tabs and Stop, and what may be uploaded: a person says yes to these.
CONFIRMED = ("agent_name", "upload_dirs")


def approvals_mode() -> str:
    """This profile's effective `approvals.mode`, only ever read: manual, smart, off or unknown."""
    try:
        from approval.context import _get_approval_mode

        return str(_get_approval_mode())
    except Exception:
        return "unknown"


def _section(parent: dict, key: str) -> dict:
    value = parent.get(key)
    if value is None:
        value = parent[key] = {}
    if not isinstance(value, dict):
        raise SystemExit(f"`{key}` in config.yaml is not a mapping, so nothing was changed. Fix it first.")
    return value


def _backup(path: Path) -> Path:
    folder = path.parent / "backups" / "pairtab"
    # Not osplat.mkdir_private: this file is also loaded on its own. Windows: no mode (see there).
    folder.mkdir(parents=True, exist_ok=True, **({} if sys.platform == "win32" else {"mode": 0o700}))
    stamp = time.strftime("%Y%m%dT%H%M%S")
    # One past the newest of this second: a pruned name is not used again.
    n = 1 + max((number for when, number, _ in _backups(folder) if when == stamp), default=0)
    target = folder / (f"config.yaml.{stamp}" if n == 1 else f"config.yaml.{stamp}-{n}")
    os.close(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    shutil.copyfile(path, target)
    for _, _, old in _backups(folder)[:-KEEP_BACKUPS]:
        old.unlink(missing_ok=True)
    return target


def _backups(folder: Path) -> list[tuple[str, int, Path]]:
    """Our own backups, oldest first. Other files in the folder are left alone."""
    found = ((BACKUP_NAME.fullmatch(p.name), p) for p in folder.iterdir())
    return sorted((m[1], int(m[2] or 1), p) for m, p in found if m)


def _confirm(question: str) -> None:
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit("This needs your yes, typed in a terminal. Run it there yourself. Nothing was changed.")
    try:
        answer = input(f"{question}\nType yes to go on: ")
    except (EOFError, KeyboardInterrupt):
        answer = ""
    if answer.strip().lower() != "yes":
        raise SystemExit("Not confirmed. Nothing was changed.")


def edit(change, question: str | None = None) -> bool:
    """Applies `change` to the profile's config. False, and nothing written, if it changes nothing.
    With a `question`, a person at a terminal has to say yes first."""
    from hermes_cli.config import (atomic_config_replace, get_config_path, is_managed, require_writable_config)

    if is_managed():
        raise SystemExit("This Hermes installation manages its own config, so nothing was changed.")
    path = Path(get_config_path())
    before = dict(require_writable_config(path))  # refuses a file that cannot be read or parsed
    after = copy.deepcopy(before)
    change(after)
    if after == before:
        return False
    if question:
        _confirm(question)
    if path.exists():
        print(f"Backup: {_backup(path)}")
    atomic_config_replace(path, after)
    print(f"Changed: {path}")
    return True


def _platform_blocks(config: dict) -> list[dict]:
    """Where Hermes also reads this platform from, besides `platforms`."""
    gateway = config.get("gateway")
    nested = gateway.get("platforms") if isinstance(gateway, dict) else None
    block = nested.get(PLATFORM) if isinstance(nested, dict) else None
    return [block] if isinstance(block, dict) else []


def _turn_on(config: dict) -> None:
    block = _section(_section(config, "platforms"), PLATFORM)
    block["enabled"] = True
    block.setdefault("home_channel", {"platform": PLATFORM, "chat_id": "panel", "name": "Side panel"})
    for other in _platform_blocks(config):
        if "enabled" in other:
            other["enabled"] = True
    # The panel gets the tools the CLI was given, never more. Without a list, Hermes' default applies.
    toolsets = config.get("platform_toolsets")
    if toolsets is None or isinstance(toolsets, dict) and (PLATFORM in toolsets or "cli" not in toolsets):
        return
    cli = None
    if isinstance(toolsets, dict):
        from hermes_cli.toolset_validation import parse_platform_toolsets_value

        cli = parse_platform_toolsets_value(toolsets["cli"])  # older Hermes saved the list as text
    if cli is None:
        raise SystemExit("Cannot read `platform_toolsets.cli` in config.yaml, so the panel could get more tools "
                         "than the CLI. Nothing was changed. Fix it with `hermes tools` first.")
    toolsets[PLATFORM] = list(cli)


def _turn_off(config: dict) -> None:
    platforms = config.get("platforms")
    blocks = [platforms.get(PLATFORM) if isinstance(platforms, dict) else None, *_platform_blocks(config)]
    for block in blocks:
        if isinstance(block, dict) and "enabled" in block:
            block["enabled"] = False


def _profile() -> str:
    try:
        from hermes_cli.profiles import get_active_profile_name

        return get_active_profile_name() or "default"
    except Exception:
        return "default"


def chosen() -> bool:
    """Whether this profile's own config.yaml turns the panel on. Hermes also asks `is_connected`
    about a trial config with `enabled` already set, so only the file counts."""
    try:
        from hermes_cli.config import load_config

        config = load_config()
        blocks = [(config.get("platforms") or {}).get(PLATFORM), *_platform_blocks(config)]
        said = [b["enabled"] for b in blocks if isinstance(b, dict) and "enabled" in b]
        return bool(said) and all(value is True for value in said)
    except Exception:
        logger.warning("pairtab chat: cannot read the profile's config, so chat stays off", exc_info=True)
        return False


def chat(value: str) -> int:
    profile = _profile()
    if value == "status":
        print(f"Side panel chat for profile {profile}: {'on' if chosen() else 'off'}")
        print(f"approvals.mode: {approvals_mode()}")
        return 0
    changed = edit(_turn_on if value == "on" else _turn_off)
    print(f"Side panel chat is {value} for profile {profile}{'' if changed else ' already'}.")
    if value == "on" and approvals_mode() != "manual":
        print(f"Note: approvals.mode is {approvals_mode()}, so some commands this agent runs do so without "
              "asking. PairTab does not change that setting. Browser actions are still asked about.")
    if changed:
        print(f"Restart the gateway when no agent is mid-task:\n{RESTART_HELP}")
    return 0


def _migrate(config: dict) -> None:
    """Moves what a profile's config says about the plugin under its old name. Consent is not moved:
    it was given to another plugin id, so Hermes asks for it itself. `approvals` is not looked at."""
    plugins = config.get("plugins")
    if isinstance(plugins, dict):
        entries = plugins.get("entries")
        if isinstance(entries, dict) and OLD_PLUGIN in entries:
            old = entries.pop(OLD_PLUGIN)
            kept = {k: v for k, v in old.items() if k not in CONSENT} if isinstance(old, dict) else {}
            if kept:
                new = _section(entries, "pairtab")
                for key, value in kept.items():
                    new.setdefault(key, value)
        enabled, disabled = plugins.get("enabled"), plugins.get("disabled")
        was_off = isinstance(disabled, list) and OLD_PLUGIN in disabled
        for names in (enabled, disabled):
            if isinstance(names, list) and OLD_PLUGIN in names:
                names.remove(OLD_PLUGIN)
        if was_off:  # switched off before, so it stays off
            if isinstance(enabled, list) and "pairtab" in enabled:
                enabled.remove("pairtab")
            if "pairtab" not in disabled:
                disabled.append("pairtab")
    parents = [config.get("platforms"), config.get("platform_toolsets")]
    parents += [outer.get("platforms") for outer in (config.get("gateway"), config.get("display"))
                if isinstance(outer, dict)]
    for parent in parents:
        if not isinstance(parent, dict) or OLD_PLATFORM not in parent:
            continue
        value = parent.pop(OLD_PLATFORM)
        home = value.get("home_channel") if isinstance(value, dict) else None
        if isinstance(home, dict) and home.get("platform") == OLD_PLATFORM:
            home["platform"] = PLATFORM
        parent.setdefault(PLATFORM, value)


def migrate() -> int:
    """For the installer: this profile's chat switch and settings, from the name used before 0.9.0."""
    changed = edit(_migrate)
    print(f"Settings of profile {_profile()} {'moved to PairTab' if changed else 'needed no change'}.")
    return 0


def revoke() -> int:
    """Takes back the consent to replace the browser tool, for this profile. Uninstall offers it."""
    def change(config: dict) -> None:
        entry = ((config.get("plugins") or {}).get("entries") or {}).get("pairtab")
        if isinstance(entry, dict):
            for key in CONSENT:
                entry.pop(key, None)

    removed = edit(change)
    print(f"The consent to replace the browser tool is {'removed' if removed else 'not there'} "
          f"for profile {_profile()}.")
    return 0


def _inside(folder: Path, other: Path) -> bool:
    """Whether `folder` is `other` or below it, also when the letters' case differs (macOS)."""
    # `folder` itself need not exist (AppData under a test home, ~/.hermes with Hermes elsewhere).
    return other.exists() and any(p.exists() and os.path.samefile(p, other) for p in (folder, *folder.parents))


def _refuse_private(folder: Path) -> None:
    """Hidden folders and Hermes' own hold keys and settings; a folder above home holds everything."""
    from hermes_cli.config import get_config_path

    home = Path.home().resolve()
    if folder == Path(folder.anchor) or _inside(home, folder):
        raise SystemExit(f"{folder} holds far more than you mean to share. Name a folder of its own.")
    profile = Path(get_config_path()).parent.resolve()
    root = profile.parent.parent if profile.parent.name == "profiles" else profile
    relative = folder.relative_to(home) if folder.is_relative_to(home) else folder
    # Windows keeps keys, cookies and Hermes itself under AppData, which no dot marks as hidden.
    private = [home / ".hermes", root, *([home / "AppData"] if sys.platform == "win32" else [])]
    if any(part.startswith(".") for part in relative.parts) or any(
            _inside(folder, p) or _inside(p, folder) for p in private):
        raise SystemExit(f"{folder} is hidden or belongs to Hermes, which is where keys and settings are kept. "
                         "Name an ordinary folder. Nothing was changed.")


def set_option(key: str, values: list[str]) -> int:
    """agent_name NAME | vision auto|on|off | upload_dirs DIR...; no value removes the setting."""
    value: object
    if key == "upload_dirs":
        folders = [Path(v).expanduser().resolve() for v in values]
        for folder in folders:
            if not folder.is_dir():
                raise SystemExit(f"Not a folder: {folder}. Nothing was changed.")
            _refuse_private(folder)
        value = [str(f) for f in folders]
    elif len(values) > 1:
        raise SystemExit(f"{key} takes one value.")
    else:
        value = values[0].strip() if values else ""
        if key == "vision" and value and value not in VISION:
            raise SystemExit(f"vision is one of: {', '.join(VISION)}.")
        if key == "agent_name" and len(value) > 80:
            raise SystemExit("agent_name is at most 80 characters.")

    def change(config: dict) -> None:
        if value:
            _section(_section(_section(config, "plugins"), "entries"), "pairtab")[key] = value
            return
        entry = ((config.get("plugins") or {}).get("entries") or {}).get("pairtab")
        if isinstance(entry, dict):
            entry.pop(key, None)

    question = None
    if key in CONFIRMED:
        shown = ", ".join(value) if isinstance(value, list) else value
        question = (f"Set {key} to {shown!r}" if value else f"Remove {key}") + f" for profile {_profile()}?"
    changed = edit(change, question)
    print(f"{key} is {'set' if value else 'removed'}{'' if changed else ' already'} for profile {_profile()}.")
    if changed:
        print("It applies to new sessions.")
    return 0
