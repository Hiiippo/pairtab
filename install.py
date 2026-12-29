"""One command to install, update and remove PairTab. Run it through install.sh (macOS,
Linux) or install.ps1 (Windows), or directly with Python 3.9 or newer.

    install.py [install]   build, set up the Chrome side and the Hermes profiles you choose, check
    install.py update      `git pull --ff-only`, then install
    install.py uninstall   remove it from every profile and from this computer

It never reads or writes any approval setting, restarts nothing and clicks nothing in Chrome. The one
permission it needs (replacing `browser_exec`) is Hermes' own question, or your --allow-tool-override.
"""
from __future__ import annotations

import argparse
import filecmp
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PLUGIN = ROOT / "plugin" / "pairtab"
sys.path.insert(0, str(PLUGIN))

import installer  # noqa: E402
import legacy  # noqa: E402
import osplat  # noqa: E402
from bridge import VERSION, home, live_host  # noqa: E402
from configure import RESTART_HELP  # noqa: E402

PROFILE_NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
IGNORED = shutil.ignore_patterns("__pycache__", "*.pyc")
KEEP_PLUGIN_BACKUPS = 3
CHROME_MINIMUM = 125
NODE_MINIMUM = 20


class Stop(SystemExit):
    pass


def say(text: str = "") -> None:
    print(text, flush=True)


def interactive(args) -> bool:
    return not args.yes and sys.stdin.isatty() and sys.stdout.isatty()


def ask(question: str) -> str:
    try:
        return input(question).strip()
    except EOFError:
        return ""


# ── prerequisites ──

class Hermes:
    def __init__(self, program: str):
        self.program = program

    def run(self, *args: str, show: bool = False, answer: bool = False) -> subprocess.CompletedProcess:
        """`show`: its output goes to the terminal. `answer`: it may ask the person at the keyboard."""
        options: dict = {} if answer else {"stdin": subprocess.DEVNULL}
        if not show and not answer:
            options.update(capture_output=True, text=True, encoding="utf-8", errors="replace")
        return subprocess.run([self.program, *args], check=False, timeout=None if answer else 900, **options)

    def root(self) -> Path:
        """Hermes' data folder (the default profile's), from Hermes itself."""
        result = self.run("-p", "default", "config", "path")
        for line in reversed((result.stdout or "").splitlines()):
            if line.strip().endswith("config.yaml"):
                return Path(line.strip()).parent
        raise Stop(f"`hermes config path` named no config.yaml:\n{result.stdout}{result.stderr}")


def find_hermes() -> Hermes:
    program = os.environ.get("HERMES_BIN") or shutil.which("hermes")
    if not program:
        raise Stop("Hermes Agent was not found on PATH. Install it, run `hermes setup`, open a new terminal and "
                   "try again: https://hermes-agent.nousresearch.com/docs/getting-started/installation")
    return Hermes(program)


def node_tools(hermes_root: Path) -> tuple[str, str, dict]:
    """node and npm: yours from PATH, else the ones Hermes brought along."""
    bundled = [folder for pattern in ("tools/node-*/bin", "tools/node-*")
               for folder in sorted(glob.glob(str(hermes_root / pattern)), reverse=True)]
    for path in (os.environ.get("PATH", ""), os.pathsep.join(bundled)):
        node, npm = shutil.which("node", path=path), shutil.which("npm", path=path)
        if not node or not npm:
            continue
        found = subprocess.run([node, "--version"], capture_output=True, text=True, check=False).stdout
        major = re.match(r"v(\d+)", found or "")
        if major and int(major[1]) >= NODE_MINIMUM:
            env = dict(os.environ, PATH=os.pathsep.join([str(Path(node).parent), os.environ.get("PATH", "")]))
            return node, npm, env
    raise Stop(f"Node.js {NODE_MINIMUM} or newer (with npm) is needed to build the extension: https://nodejs.org")


def chrome_version(browser: str, program: str) -> int:
    """The major version, or 0 when it cannot be told."""
    try:
        if sys.platform == "darwin":
            import plistlib

            with open(Path(program).parents[1] / "Info.plist", "rb") as handle:
                text = str(plistlib.load(handle).get("CFBundleShortVersionString"))
        elif osplat.WINDOWS:
            import winreg

            vendor = r"Google\Chrome" if browser == "chrome" else "Chromium"
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"Software\{vendor}\BLBeacon") as key:
                text = str(winreg.QueryValueEx(key, "version")[0])
        else:
            text = subprocess.run([program, "--version"], capture_output=True, text=True, timeout=30,
                                  check=False).stdout
        return int(re.search(r"(\d+)\.\d+", text)[1])
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        return 0


def check_chrome(browser: str) -> str:
    program = osplat.chrome_program(browser)
    name = "Google Chrome" if browser == "chrome" else "Chromium"
    if not program:
        say(f"WARNING: {name} was not found. It is needed, version {CHROME_MINIMUM} or newer.")
    elif 0 < chrome_version(browser, program) < CHROME_MINIMUM:
        raise Stop(f"{name} {CHROME_MINIMUM} or newer is needed. Update it first.")
    if sys.platform.startswith("linux") and program.startswith("/snap/"):
        say("WARNING: a Snap or Flatpak browser cannot start the native host. Use a .deb or .rpm package.")
    return program


def build(node_npm: tuple[str, str, dict]) -> None:
    _node, npm, env = node_npm
    for command in ([npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], [npm, "run", "build"]):
        say(f"$ npm {' '.join(command[1:])}")
        if subprocess.run(command, cwd=ROOT, env=env, check=False).returncode:
            raise Stop("The build failed; nothing was installed.")


# ── profiles ──

def profiles(root: Path) -> dict[str, Path]:
    found = {"default": root}
    named = root / "profiles"
    if named.is_dir():
        found.update({p.name: p for p in sorted(named.iterdir())
                      if p.is_dir() and PROFILE_NAME.fullmatch(p.name) and p.name != "default"})
    return found


def plugin_folder(profile: Path) -> Path:
    return profile / "plugins" / "pairtab"


def parse_profiles(text: str, names: list[str]) -> list[str]:
    """Names or numbers, separated by commas or spaces; `all` or `none`."""
    words = [w for w in re.split(r"[,\s]+", text.strip().lower()) if w]
    if words == ["all"]:
        return list(names)
    if words == ["none"]:
        return []
    chosen = []
    for word in words:
        if word.isdigit() and 0 < int(word) <= len(names):
            word = names[int(word) - 1]
        if word not in names:
            raise Stop(f"There is no Hermes profile {word!r}. There are: {', '.join(names)}.")
        if word not in chosen:
            chosen.append(word)
    return chosen


def select(args, names: list[str], installed: list[str]) -> list[str]:
    """The profiles to add it to. Those that already have it are updated whatever is chosen."""
    if args.profiles is not None:
        return parse_profiles(args.profiles, names)
    fallback = [] if installed else ["default"]
    if not interactive(args):
        return fallback
    say("\nHermes profiles:")
    for number, name in enumerate(names, 1):
        say(f"  {number}. {name}{'   (has PairTab; it will be updated)' if name in installed else ''}")
    default = "only update those" if installed else "default"
    answer = ask(f"Add it to which? Numbers or names, `all` or `none` [{default}]: ")
    return parse_profiles(answer, names) if answer else fallback


def same_tree(a: Path, b: Path) -> bool:
    def files(top: Path) -> list[str]:
        return sorted(str(p.relative_to(top)) for p in top.rglob("*") if p.is_file() and "__pycache__" not in p.parts)

    return files(a) == files(b) and all(filecmp.cmp(a / f, b / f, shallow=False) for f in files(a))


def set_aside(folder: Path, profile: Path) -> Path:
    backups = profile / "backups" / "pairtab"
    backups.mkdir(parents=True, exist_ok=True)
    target = backups / f"plugin-{time.strftime('%Y%m%dT%H%M%S')}-{time.time_ns() % 1_000_000:06d}"
    os.replace(folder, target)
    for old in sorted(backups.glob("plugin-*"))[:-KEEP_PLUGIN_BACKUPS]:
        shutil.rmtree(old, ignore_errors=True)
    return target


def copy_plugin(profile: Path) -> bool:
    """Puts this version into the profile. False when it is there already."""
    target = plugin_folder(profile)
    if target.is_dir() and same_tree(PLUGIN, target):
        return False
    # Made beside `plugins` and moved in whole: a running Hermes never sees half of it.
    staging = profile / "pairtab.new"
    shutil.rmtree(staging, ignore_errors=True)
    shutil.copytree(PLUGIN, staging, ignore=IGNORED)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        set_aside(target, profile)
    os.replace(staging, target)
    return True


def enable(args, hermes: Hermes, name: str, profile: Path) -> bool:
    config, saved = profile / "config.yaml", profile / "config.yaml.before-pairtab"
    if config.exists() and not saved.exists():
        shutil.copy2(config, saved)
    command = ["-p", name, "plugins", "enable", "pairtab"]
    if args.allow_tool_override:
        return hermes.run(*command, "--allow-tool-override", show=True).returncode == 0
    if interactive(args):
        say(f"\nProfile {name}: Hermes now asks whether this plugin may replace its browser tool. Type y and Enter,\n"
            "or Hermes keeps its own browser.")
        return hermes.run(*command, answer=True).returncode == 0
    say(f"Profile {name}: not asked, so Hermes keeps its own browser tool unless it was allowed before.\n"
        "  Run this again with --allow-tool-override, or run it in a terminal without --yes.")
    return hermes.run(*command, show=True).returncode == 0


# ── Chrome ──

def quietly(*command: str, text: str | None = None) -> bool:
    try:
        return subprocess.run(command, input=text, text=True, check=False, timeout=15, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def copy_to_clipboard(text: str) -> bool:
    if sys.platform == "darwin":
        return quietly("pbcopy", text=text)
    if osplat.WINDOWS:
        return quietly(os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "clip.exe"), text=text)
    return any(shutil.which(c[0]) and quietly(*c, text=text) for c in (["wl-copy"], ["xclip", "-selection", "clipboard"]))


def open_things(folder: Path, chrome: str) -> None:
    """The extension's folder in the file manager and Chrome at its extensions page. Chrome may ignore
    a chrome:// address given from outside, so it is printed too."""
    try:
        if osplat.WINDOWS:
            os.startfile(str(folder))  # type: ignore[attr-defined]
        else:
            quietly("open" if sys.platform == "darwin" else "xdg-open", str(folder))
    except OSError:
        pass
    if not chrome:
        return
    quiet = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    try:
        if sys.platform == "darwin":
            subprocess.run(["open", "-a", str(Path(chrome).parents[2]), "chrome://extensions"], check=False,
                           timeout=15, **quiet)
        else:
            subprocess.Popen([chrome, "chrome://extensions"], start_new_session=True, **quiet)
    except (OSError, subprocess.SubprocessError):
        pass


def running_version() -> str:
    host = live_host()
    return str(host.get("browser", {}).get("extensionVersion", "")) if host else ""


def connect_chrome(args, chrome: str, changed: bool) -> bool:
    """Gets this version of the extension running in Chrome. True once it is."""
    folder = home() / "extension"
    version = running_version()
    if version and (version != VERSION or changed):
        why = installer.reload_extension()
        if not why:
            say("Asked the extension to reload itself with the new files (no click needed).")
            time.sleep(2)
        else:
            say(f"The extension was not reloaded: {why}\n  Press the reload button on PairTab in "
                "chrome://extensions.")
    elif not version:
        copied = not args.no_open and copy_to_clipboard(str(folder))
        moved = legacy.moved()
        say("\nThese clicks are yours; Chrome lets no program do them:\n"
            "  1. In Chrome, open  chrome://extensions  (type it if the page did not open).\n"
            "  2. Turn on Developer mode (top right) and keep it on.\n"
            + ("     Do NOT press Remove on the old extension: that deletes its settings (your site rules and the\n"
               "     accepted notice). Loading the new folder replaces it and keeps them.\n" if moved else "") +
            "  3. Press Load unpacked and choose this folder"
            f"{' (its path is on your clipboard' + (', Cmd+Shift+G to paste it)' if sys.platform == 'darwin' else ')') if copied else ''}:\n"
            f"       {folder}\n"
            + ("  4. Check that the list now shows PairTab for Hermes in place of the old one.\n" if moved else
               "  4. Pin PairTab for Hermes (puzzle icon), click it, read the notice and press Accept.\n") +
            "Already added it? Open Chrome, and check that it is switched on.")
        if not args.no_open:
            open_things(folder, chrome)
    wait = args.wait if args.wait is not None else (900 if interactive(args) else 0)
    deadline, told = time.monotonic() + wait, False
    try:
        while running_version() != VERSION:
            if time.monotonic() >= deadline:
                return False
            if not told:
                say("Waiting for Chrome to connect (Ctrl+C to skip)…")
                told = True
            time.sleep(0.5)
    except KeyboardInterrupt:
        say("\nSkipped.")
        return False
    say(f"Chrome is connected, extension {VERSION}.")
    return True


# ── commands ──

def install(args) -> int:
    say(f"PairTab {VERSION}")
    hermes = find_hermes()
    root = hermes.root()
    browser = args.browser or installer.default_browser()
    chrome = check_chrome(browser)
    every = profiles(root)
    old = [name for name, path in every.items() if legacy.old_plugin(path).is_dir()]
    installed = [name for name, path in every.items() if plugin_folder(path).is_dir() or name in old]
    chosen = select(args, list(every), installed)
    chat = args.chat
    if chat is None and chosen and interactive(args):
        chat = True if ask("Turn on side panel chat for them? It needs the Hermes gateway. [y/N] ").lower() \
            in ("y", "yes") else None

    if not args.no_build:
        build(node_tools(root))
    extension = ROOT / "dist" / "extension"
    before = home() / "extension"
    changed = not (before.is_dir() and extension.is_dir() and same_tree(before, extension))
    manifest_dir = args.manifest_dir or osplat.manifest_dir(browser, home())
    register = args.manifest_dir is None
    old_manifest = legacy.manifest_path(args.manifest_dir, browser)
    moving = legacy.present(old_manifest)
    if moving:  # the old extension is what Chrome has now: added permissions are asked about here too
        installer.accept_permissions(extension, legacy.old_home() / "extension", args.allow_new_permissions,
                                     interactive(args))
    if installer.install(manifest_dir, extension, browser, register, args.allow_new_permissions, interactive(args)):
        return 1
    backup = legacy.backup_folder() if moving or old else None
    if backup:
        say(f"\nReplacing hermes-browser, the old name. What it had is kept in {backup}")
    if moving:
        legacy.retire_chrome_side(backup, old_manifest, browser, register)

    problems = []
    disabled = lambda name: hermes.run("-p", name, "config", "get", "plugins.disabled").stdout
    for name, path in every.items():
        if name not in chosen and name not in installed:
            continue
        if name in old:
            legacy.keep_config(backup, name, path)
        say(f"Profile {name}: {'plugin copied' if copy_plugin(path) else 'plugin already up to date'}")
        if name not in chosen and name not in old:
            continue
        off = name in old and name not in chosen and legacy.switched_off(disabled(name))
        if off:  # only enabled for long enough to move its settings: nothing is asked and nothing granted
            enabled = hermes.run("-p", name, "plugins", "enable", "pairtab").returncode == 0
        else:
            enabled = enable(args, hermes, name, path)
        if not enabled:
            problems.append(f"profile {name}: the plugin could not be enabled")
        elif name in old and hermes.run("-p", name, "pairtab", "migrate", show=True).returncode:
            problems.append(f"profile {name}: its chat switch and settings could not be moved")
        else:
            if name in old:
                legacy.retire_plugin(backup, name, path)
            if off:
                say(f"Profile {name}: the old plugin was switched off, so PairTab is too.")
            elif name in chosen and chat is not None and hermes.run(
                    "-p", name, "pairtab", "chat", "on" if chat else "off", show=True).returncode:
                problems.append(f"profile {name}: chat could not be turned {'on' if chat else 'off'}")

    if not connect_chrome(args, chrome, changed):
        problems.append(f"Chrome is not connected with extension {VERSION} yet")

    say("\nChecks:")
    with_plugin = [name for name, path in every.items() if plugin_folder(path).is_dir()]
    extra = [] if register else ["--manifest-dir", str(manifest_dir)]
    if not with_plugin and installer.doctor(manifest_dir, browser, register):
        problems.append("the checks above")
    for name in with_plugin:
        if name not in chosen and legacy.switched_off(disabled(name), "pairtab"):
            continue  # a switched off plugin has no command to check it with
        say(f"profile {name}:")
        if hermes.run("-p", name, "pairtab", "doctor", *extra, show=True).returncode:
            problems.append(f"profile {name}: the checks above")

    say("\nNext: if you run the gateway, restart it when no agent is mid-task:\n"
        f"{RESTART_HELP}\n"
        "Then start new Hermes sessions. In the extension's Settings, block the sites agents must never touch.")
    if problems:
        say("\nNot finished:\n  - " + "\n  - ".join(problems) + "\nRun the same command again once that is solved.")
        return 1
    say("\nDone.")
    return 0


def update(args, rest: list[str]) -> int:
    git = shutil.which("git")
    if not git or not (ROOT / ".git").exists():
        raise Stop("Update needs git and a git clone. Get the new version yourself, then run the installer.")
    say("$ git pull --ff-only")
    if subprocess.run([git, "-C", str(ROOT), "pull", "--ff-only"], check=False).returncode:
        raise Stop("git pull failed (local changes, or no upstream). Nothing was installed.")
    # The pulled installer, not this one, does the rest.
    return subprocess.run([sys.executable, str(ROOT / "install.py"), "install", *rest], check=False).returncode


def uninstall(args) -> int:
    if not args.yes:
        if not interactive(args):
            raise Stop("Uninstall without a terminal needs --yes.")
        say("First press Stop all in the side panel and switch PairTab off in chrome://extensions.")
        if ask("Remove PairTab from every profile and this computer? [y/N] ").lower() not in ("y", "yes"):
            raise Stop("Nothing was changed.")
    try:
        hermes = find_hermes()
        every = profiles(hermes.root())
    except Stop as exc:
        say(f"WARNING: {exc}\nThe Hermes profiles are left as they are.")
        every = {}
    revoke = args.revoke_consent
    if not revoke and interactive(args):
        revoke = ask("Also remove your consent that lets it replace the browser tool? [y/N] ").lower() in ("y", "yes")
    problems, kept = [], []
    for name, path in every.items():
        if not plugin_folder(path).is_dir():
            continue
        # Chat and consent first: those commands go with the plugin. They fail on a disabled one.
        done = []
        if hermes.run("-p", name, "pairtab", "chat", "off").returncode:
            problems.append(f"profile {name}: chat could not be turned off (platforms.pairtab in its "
                            "config.yaml may still be on)")
        else:
            done.append("chat off")
        if revoke and not hermes.run("-p", name, "pairtab", "revoke").returncode:
            done.append("consent removed")
        else:
            kept.append(name)
            if revoke:
                problems.append(f"profile {name}: the consent could not be removed (plugins.entries.pairtab "
                                "in its config.yaml)")
        if hermes.run("-p", name, "plugins", "disable", "pairtab").returncode:
            problems.append(f"profile {name}: the plugin could not be disabled (it is still listed as enabled)")
        else:
            done.append("plugin disabled")
        done.append(f"its folder moved to {set_aside(plugin_folder(path), path)}")
        say(f"Profile {name}: {', '.join(done)}")
    browser = args.browser or installer.installed_browser()
    manifest_dir = args.manifest_dir or osplat.manifest_dir(browser, home())
    installer.uninstall(manifest_dir, args.purge, browser, args.manifest_dir is None)
    say(f"If you run the gateway, restart it:\n{RESTART_HELP}\n"
        "A config.yaml.before-pairtab copy stays in each profile's folder.")
    if kept:
        say(f"The consent to replace the browser tool stays in: {', '.join(kept)}. It does nothing without the "
            "plugin,\nbut a later install has it without asking.")
    if problems:
        say("\nNot finished:\n  - " + "\n  - ".join(problems))
        return 1
    return 0


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="install", description="Install, update or remove PairTab.")
    p.add_argument("command", nargs="?", default="install", choices=["install", "update", "uninstall"])
    p.add_argument("--profiles", help="comma separated names, `all` or `none` (default: ask)")
    chat = p.add_mutually_exclusive_group()
    chat.add_argument("--chat", action="store_true", default=None, help="turn side panel chat on for them")
    chat.add_argument("--no-chat", dest="chat", action="store_false", help="turn it off for them")
    p.add_argument("--yes", action="store_true", help="ask nothing")
    p.add_argument("--allow-tool-override", action="store_true",
                   help="let the plugin replace Hermes' browser_exec in the chosen profiles, without the question")
    p.add_argument("--browser", choices=osplat.BROWSERS, help="default: chrome")
    p.add_argument("--wait", type=int, help="seconds to wait for Chrome (default: 900, with --yes 0)")
    p.add_argument("--no-open", action="store_true", help="do not open the folder or Chrome")
    p.add_argument("--no-build", action="store_true", help="use the extension already in dist/")
    p.add_argument("--purge", action="store_true", help="uninstall: also delete the audit log")
    p.add_argument("--revoke-consent", action="store_true",
                   help="uninstall: also remove your consent to replace the browser tool")
    p.add_argument("--allow-new-permissions", action="store_true",
                   help="accept Chrome permissions this version of the extension adds")
    p.add_argument("--manifest-dir", type=Path, help=argparse.SUPPRESS)  # tests: not the real browser's folder
    return p


def main(argv: list[str]) -> int:
    args = parser().parse_args(argv)
    try:
        if args.command == "update":
            return update(args, [a for a in argv if a != "update"])
        return uninstall(args) if args.command == "uninstall" else install(args)
    except KeyboardInterrupt:
        say("\nInterrupted. Running the same command again is safe.")
        return 130


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
