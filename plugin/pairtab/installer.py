"""The Chrome side on macOS, Linux and Windows: extension folder and native host; install, doctor
and uninstall.

    python3 plugin/pairtab/installer.py install | doctor | uninstall [--purge]

Most people run install.sh or install.ps1 instead, which call this and also set up the profiles.
These write only inside its own folder (~/.pairtab, or PAIRTAB_HOME) and one native
messaging registration, never Chrome's profile data or any Hermes configuration. The settings
commands (`hermes -p <profile> pairtab chat|set`, see configure.py) are the ones that edit a
config.
"""
from __future__ import annotations

import argparse
import json
import re
import os
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

HOST_NAME = "dev.pairtab.host"
# The extension IDs the native host answers to. The first is the unpacked build (from the key in
# manifest.json). Put a Chrome Web Store build's ID in STORE_EXTENSION_ID and run `install` again.
EXTENSION_ID = "hjibnamchomcbjgbfgpbfniamfpdlgjn"
STORE_EXTENSION_ID = ""
EXTENSION_IDS = (EXTENSION_ID, STORE_EXTENSION_ID)
HOST_FILES = ("host.py", "ipc.py", "osplat.py")
PLUGIN_DIR = Path(__file__).resolve().parent

try:
    from . import ipc, osplat
    from .bridge import VERSION, home, live_host
except ImportError:  # run as a script
    sys.path.insert(0, str(PLUGIN_DIR))
    import ipc
    import osplat
    from bridge import VERSION, home, live_host


def allowed_origins(ids=None) -> list[str]:
    ids = [i for i in (EXTENSION_IDS if ids is None else ids) if i]
    bad = [i for i in ids if not re.fullmatch(r"[a-p]{32}", i)]
    if bad:
        raise SystemExit(f"Not an extension ID: {', '.join(bad)}")
    return [f"chrome-extension://{i}/" for i in ids]


def installed_browser() -> str:
    """The browser `install` registered with."""
    browser = read_json(home() / "install.json").get("browser")
    return browser if browser in osplat.BROWSERS else default_browser()


def default_browser() -> str:
    """Google Chrome; on Linux, Chromium when that is what is there."""
    if sys.platform.startswith("linux") and not osplat.chrome_program("chrome") and osplat.chrome_program("chromium"):
        return "chromium"
    return "chrome"


def python_for_host() -> str:
    """Prefer the system Python: a Hermes environment can move when Hermes updates."""
    mine = sys.executable
    if osplat.WINDOWS and mine.lower().endswith("pythonw.exe"):
        mine = mine[:-len("pythonw.exe")] + "python.exe"
    for candidate in (mine,) if osplat.WINDOWS else ("/usr/bin/python3", mine):
        try:
            if subprocess.run([candidate, "-c", "import sys; assert sys.version_info >= (3, 9)"],
                              capture_output=True, timeout=60, check=False).returncode == 0:
                return candidate
        except (OSError, subprocess.TimeoutExpired):
            continue
    raise SystemExit("No Python 3.9 or newer found for the native host.")


def launcher_path(base: Path, platform: str = sys.platform) -> Path:
    return base / "host" / ("run-host.bat" if platform == "win32" else "run-host")


def launcher_text(python: str, base: Path, platform: str = sys.platform) -> str:
    """What Chrome starts. -I ignores PYTHON* variables and the user site folder."""
    if platform == "win32":
        # %~dp0 is the batch file's own folder, so the user's folder never has to be spelled here.
        return ("@echo off\r\nsetlocal\r\n"
                "set \"PAIRTAB_HOME=%~dp0..\"\r\n"
                f"\"{python.replace('%', '%%')}\" -I \"%~dp0host.py\" %*\r\n")
    return ("#!/bin/sh\n"
            f"export PAIRTAB_HOME={shlex.quote(str(base))}\n"
            f"exec {shlex.quote(python)} -I {shlex.quote(str(base / 'host' / 'host.py'))} \"$@\"\n")


def launcher_python(launcher: Path) -> str:
    """The Python a written launcher starts, or ""."""
    try:
        text = launcher.read_text(encoding="oem" if osplat.WINDOWS else "utf-8")
        if osplat.WINDOWS:
            return re.search(r'^"([^"]+)" -I ', text, re.MULTILINE)[1].replace("%%", "%")
        return shlex.split(re.search(r"^exec (.+)$", text, re.MULTILINE)[1])[0]
    except (OSError, ValueError, TypeError, IndexError):
        return ""


def read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _inside(path: str, base: Path) -> bool:
    return bool(path) and base in Path(path).parents


def permissions(extension: Path) -> set[str]:
    """What an extension folder's manifest may do."""
    manifest = read_json(extension / "manifest.json")
    found = {str(p) for key in ("permissions", "host_permissions") for p in manifest.get(key) or []}
    found |= {f"content script on {match}" for script in manifest.get("content_scripts") or []
              for match in script.get("matches") or []}
    return found


def accept_permissions(extension: Path, installed: Path, accepted: bool, ask: bool) -> None:
    """Chrome shows no prompt when an unpacked extension gains a permission, so we do. Stops
    unless the added ones are accepted. A first install has Chrome's own "Load unpacked"."""
    if not (installed / "manifest.json").exists():
        return
    added = sorted(permissions(extension) - permissions(installed))
    if not added:
        return
    print("This version of the extension adds these Chrome permissions:\n  " + "\n  ".join(added), flush=True)
    if accepted:
        return
    if ask and sys.stdin.isatty() and sys.stdout.isatty():
        try:
            if input("Install it with them? [y/N] ").strip().lower() in ("y", "yes"):
                return
        except EOFError:
            pass
        raise SystemExit("Not accepted, so nothing was installed.")
    raise SystemExit("Nothing was installed. To accept them, run it again with --allow-new-permissions.")


def launcher_bytes(python: str, base: Path, platform: str = sys.platform) -> bytes:
    """The launcher as it goes to disk: cmd.exe reads a batch file in the OEM code page."""
    try:
        return launcher_text(python, base, platform).encode("oem" if platform == "win32" else "utf-8")
    except UnicodeError:
        raise SystemExit(f"The path of this Python cannot be written into the launcher: {python}\n"
                         "Nothing was installed. Run the installer with a Python in a folder with a plain "
                         "English name, for example one from python.org installed for all users.") from None


def install(manifest_dir: Path, extension: Path, browser: str = "chrome", register: bool = True,
            accept_new: bool = False, ask: bool = True) -> int:
    """`register`: also tell Windows' registry where the manifest is (not with --manifest-dir).
    `accept_new`, `ask`: added Chrome permissions are accepted already, or may be asked about."""
    if not (extension / "manifest.json").exists():
        print(f"The extension is not built: {extension}. Run `npm ci && npm run build` first.")
        return 1
    base = home()
    # Everything that can refuse comes first: nothing is changed or removed before this.
    accept_permissions(extension, base / "extension", accept_new, ask)
    launcher = launcher_bytes(python_for_host(), base)
    folders = (base, base / "host", base / "run", base / "logs")
    for folder in folders:
        osplat.mkdir_private(folder)
    try:
        if osplat.WINDOWS:
            # The folders below the first inherit its access list, also ones that had their own.
            osplat.make_private(base)
            for folder in folders[1:]:
                osplat.inherit_access(folder)
        else:
            for folder in folders:
                osplat.make_private(folder)
    except subprocess.CalledProcessError:
        raise SystemExit(f"Windows did not let the access list of {base} be set. Delete that folder "
                         "(an administrator may have made it), then run the installer again.") from None
    target = base / "extension"
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(extension, target)
    for name in HOST_FILES:
        shutil.copy2(PLUGIN_DIR / name, base / "host" / name)
    wrapper = launcher_path(base)
    wrapper.write_bytes(launcher)
    wrapper.chmod(0o700)
    manifest = manifest_dir / f"{HOST_NAME}.json"
    content = {"name": HOST_NAME, "description": "PairTab native host", "path": str(wrapper),
               "type": "stdio", "allowed_origins": allowed_origins()}
    manifest_dir.mkdir(parents=True, exist_ok=True)
    if manifest.exists() and read_json(manifest) != content:
        backup = base / f"{HOST_NAME}.json.backup-{time.strftime('%Y%m%dT%H%M%S')}"
        shutil.copy2(manifest, backup)
        print(f"Previous manifest saved to {backup}")
    manifest.write_text(json.dumps(content, indent=2) + "\n", encoding="utf-8")
    if osplat.WINDOWS and register:
        before = osplat.registry_read(browser, HOST_NAME)
        if before and before != str(manifest):
            print(f"The registry pointed to {before}; it now points to {manifest}")
        osplat.registry_write(browser, HOST_NAME, str(manifest))
    (base / "install.json").write_text(
        json.dumps({"version": VERSION, "manifest": str(manifest), "browser": browser}) + "\n", encoding="utf-8")
    print(f"Installed {VERSION}.\n  native host: {manifest}\n  extension:   {target}")
    return 0


def checks(manifest_dir: Path, browser: str = "chrome", register: bool = True) -> list[tuple[bool, str, str]]:
    base = home()
    out = []

    def check(ok, what, fix=""):
        out.append((bool(ok), what, "" if ok else fix))

    file = manifest_dir / f"{HOST_NAME}.json"
    manifest = read_json(file)
    check(manifest, "native messaging manifest present", "run the installer")
    check(manifest.get("allowed_origins") == allowed_origins(), "manifest allows only our extension",
          "run the installer")
    if osplat.WINDOWS and register:
        check(osplat.registry_read(browser, HOST_NAME) == str(file), "registry points to the manifest",
              "run the installer")
    wrapper = Path(manifest.get("path") or "/nonexistent")
    python = launcher_python(wrapper)
    check(wrapper == launcher_path(base) and os.access(wrapper, os.X_OK) and python and os.path.isfile(python),
          "native host launcher runs", "run the installer")
    built = read_json(base / "extension" / "manifest.json")
    check(built.get("version") == VERSION, f"extension files are version {VERSION}",
          "run the installer, then reload the extension")
    check(base.is_dir() and osplat.is_private(base), f"{base} is private",
          "run the installer" if osplat.WINDOWS else f"chmod 700 {base}")
    host = live_host(base)
    check(host, "Chrome is connected", "open Chrome; load or enable the extension in chrome://extensions")
    if host:
        version = host.get("browser", {}).get("extensionVersion")
        check(version == VERSION, f"running extension version {version}", "reload the extension in chrome://extensions")
    return out


def doctor(manifest_dir: Path, browser: str = "chrome", register: bool = True) -> int:
    failed = 0
    for ok, what, fix in checks(manifest_dir, browser, register):
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {what}{'' if ok else ' -> ' + fix}")
    try:
        # First: outside Hermes' own Python this is what fails, and then nothing can be judged.
        from hermes_cli.config import load_config

        config = load_config()
    except ImportError:
        print("     Hermes settings not checked (run `hermes pairtab doctor` to include them)")
        return 1 if failed else 0
    try:
        from hermes_cli.plugin_capabilities import plugin_capability_granted

        granted = bool(plugin_capability_granted("pairtab", "tools.override", config))
    except ImportError:  # an older Hermes
        entry = ((config.get("plugins") or {}).get("entries") or {}).get("pairtab") or {}
        granted = bool(entry.get("allow_tool_override"))
    failed += not granted
    print(f"{'ok  ' if granted else 'FAIL'} this profile may replace browser_exec"
          f"{'' if granted else ' -> hermes -p <profile> plugins enable pairtab --allow-tool-override'}")
    return 1 if failed else 0


def reload_extension(timeout: float = 15) -> str:
    """Asks the connected extension to take the new files from disk. "" if it will, else why not."""
    host = live_host()
    if not host:
        return "Chrome is not connected."
    try:
        with ipc.connect(host, home()) as sock:
            sock.settimeout(timeout)
            reader = sock.makefile("rb")

            def ask(message: dict) -> dict:
                sock.sendall((json.dumps(message) + "\n").encode())
                line = reader.readline(1 << 20)
                if not line:
                    raise ConnectionError("the browser closed the connection")
                return json.loads(line)

            with reader:
                hello = ask({"type": "hello", "id": 1, "session": {"id": f"installer:{os.getpid()}", "name": "installer"},
                             "client": {"name": "installer", "kind": "installer", "version": VERSION,
                                        "pid": os.getpid(), "agent": "installer"}})
                if hello.get("type") != "hello":
                    return str(hello.get("error"))
                reply = ask({"type": "call", "id": 2, "tool": "_reload", "args": {}, "ctx": {}})
    except (OSError, ValueError) as exc:
        return str(exc)
    if reply.get("type") != "result":
        return "This running version cannot reload itself yet."
    result = reply["result"]
    return str(result["content"][0].get("text")) if result.get("isError") else ""


def uninstall(manifest_dir: Path, purge: bool, browser: str = "chrome", register: bool = True) -> int:
    base = home()
    manifest = manifest_dir / f"{HOST_NAME}.json"
    if manifest.exists():
        if _inside(str(read_json(manifest).get("path", "")), base):
            manifest.unlink()
            print(f"Removed {manifest}")
        else:
            print(f"Left {manifest}: it does not point into {base}")
    if osplat.WINDOWS and register and osplat.registry_read(browser, HOST_NAME) == str(manifest):
        osplat.registry_delete(browser, HOST_NAME)
        print("Removed the registry entry")
    for folder in ("extension", "host", "run"):
        shutil.rmtree(base / folder, ignore_errors=True)
    for name in ("install.json", "chat.key", ipc.KEY_FILE):
        (base / name).unlink(missing_ok=True)
    if purge:
        shutil.rmtree(base / "logs", ignore_errors=True)
    print(f"Removed the extension files and native host from {base}"
          f"{'' if purge else ' (audit log kept in logs/)'}.\nAlso remove the extension in chrome://extensions.")
    return 0


SETTINGS = ("agent_name", "vision", "upload_dirs")


def configure(command: str, values: list[str]) -> int:
    """`chat on|off|status`, `set KEY [VALUE...]`, `revoke` and `migrate`: these write one profile's
    config, so need Hermes."""
    try:
        import hermes_cli  # noqa: F401
        from . import configure as settings
    except ImportError:
        raise SystemExit(f"Run this through Hermes: hermes -p <profile> pairtab {command} ...") from None
    if command == "chat" and len(values) == 1 and values[0] in ("on", "off", "status"):
        return settings.chat(values[0])
    if command == "set" and values and values[0] in SETTINGS:
        return settings.set_option(values[0], values[1:])
    if command == "revoke" and not values:
        return settings.revoke()
    if command == "migrate" and not values:
        return settings.migrate()
    raise SystemExit("Use: chat on|off|status" if command == "chat"
                     else f"Use: set {'|'.join(SETTINGS)} [VALUE...]")


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("command", choices=["install", "doctor", "uninstall", "chat", "set", "revoke", "migrate"])
    parser.add_argument("--allow-new-permissions", action="store_true",
                        help="install: accept Chrome permissions this version adds")
    parser.add_argument("values", nargs="*", help="chat on|off|status, or set agent_name|vision|upload_dirs [VALUE...]")
    parser.add_argument("--manifest-dir", type=Path, help="folder for the native messaging manifest (default: the "
                        "browser's; with it, Windows' registry is left alone)")
    parser.add_argument("--browser", choices=osplat.BROWSERS, help="default: chrome")
    parser.add_argument("--extension", type=Path, default=PLUGIN_DIR.parent.parent / "dist" / "extension",
                        help="built extension folder")
    parser.add_argument("--purge", action="store_true", help="uninstall: also delete the audit log")


def main(args: argparse.Namespace) -> int:
    if args.command in ("chat", "set", "revoke", "migrate"):
        return configure(args.command, args.values)
    if args.values:
        raise SystemExit(f"{args.command} takes no further words: {' '.join(args.values)}")
    browser = args.browser or (default_browser() if args.command == "install" else installed_browser())
    manifest_dir = args.manifest_dir or osplat.manifest_dir(browser, home())
    register = args.manifest_dir is None
    if args.command == "install":
        code = install(manifest_dir, args.extension, browser, register, args.allow_new_permissions)
        if not code:
            print("\nOnce, in Chrome: open chrome://extensions, turn on Developer mode, choose Load unpacked, and pick\n"
                  f"{home() / 'extension'}. After an update, press the reload button on the extension there.")
    elif args.command == "doctor":
        code = doctor(manifest_dir, browser, register)
    else:
        code = uninstall(manifest_dir, args.purge, browser, register)
    if code:
        sys.exit(code)
    return code


if __name__ == "__main__":
    arguments = argparse.ArgumentParser(prog="pairtab")
    add_arguments(arguments)
    main(arguments.parse_args())
