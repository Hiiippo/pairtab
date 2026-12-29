"""What differs between macOS, Linux and Windows: the user's folder, private files, live processes
and where Chrome looks for the native host. Standard library only, Python 3.9+. The installer
copies this file next to the native host.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

WINDOWS = sys.platform == "win32"
# Windows: SYSTEM, the Administrators group and the owner-rights entry may also read. All three can
# take any file of this user anyway.
TRUSTED_SIDS = {"SY", "BA", "OW", "S-1-5-18", "S-1-5-32-544", "S-1-3-4"}


def user_home() -> Path:
    """The account's own folder, not $HOME: Hermes gives some processes a per-profile one, and all
    profiles share one browser."""
    if WINDOWS:
        import ctypes

        buffer = ctypes.create_unicode_buffer(32768)
        if ctypes.windll.shell32.SHGetFolderPathW(None, 0x28, None, 0, buffer) == 0 and buffer.value:  # CSIDL_PROFILE
            return Path(buffer.value)
        return Path.home()
    import pwd

    return Path(pwd.getpwuid(os.getuid()).pw_dir)


def browser_home() -> Path:
    return Path(os.environ.get("PAIRTAB_HOME") or user_home() / ".pairtab")


def alive(pid: int) -> bool:
    """Whether a process runs. Never os.kill(pid, 0) on Windows: signal 0 is CTRL_C_EVENT there."""
    if pid <= 0:
        return False
    if WINDOWS:
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # access denied: it exists, and is someone else's
        try:
            code = wintypes.DWORD()
            return bool(kernel.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259  # STILL_ACTIVE
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _system32(name: str) -> str:
    # By full path: Windows would otherwise look in the current folder first.
    return os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", name)


def current_sid() -> str:
    out = subprocess.run([_system32("whoami.exe"), "/user", "/fo", "csv", "/nh"], capture_output=True,
                         timeout=60, check=True).stdout.decode("ascii", "replace")
    found = re.search(r"S-1-[0-9-]+", out)
    if not found:
        raise OSError("cannot tell which Windows account this is")
    return found[0]


def mkdir_private(path: Path) -> None:
    """A folder of our own. Windows: without a mode, because Python 3.12.4+ turns 0o700 into an
    access list of its own, which from an elevated prompt shuts this user's normal programs out."""
    if WINDOWS:
        path.mkdir(parents=True, exist_ok=True)
    else:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)


def _icacls(path: Path, *args: str) -> None:
    subprocess.run([_system32("icacls.exe"), str(path), *args], capture_output=True, timeout=60, check=True)


def inherit_access(path: Path) -> None:
    """Windows: drop `path`'s own access entries, so that it has just those of the folder above."""
    if WINDOWS:
        _icacls(path, "/reset")


def make_private(path: Path) -> None:
    """Only this user may use `path`. On Windows: call it on folders; files inside inherit."""
    if not WINDOWS:
        os.chmod(path, 0o700 if path.is_dir() else 0o600)
        return
    rights = "(OI)(CI)F" if path.is_dir() else "F"
    # /grant:r replaces only the entries of those it names: another account's would stay.
    _icacls(path, "/reset")
    _icacls(path, "/inheritance:r", "/grant:r", f"*{current_sid()}:{rights}", f"*S-1-5-18:{rights}")


def sddl_private(sddl: str, sid: str) -> bool:
    """Whether a folder's access list (SDDL, the same in every Windows language) lets in nobody but
    this user and the system."""
    dacl = sddl.split("D:", 1)
    if len(dacl) < 2 or "NO_ACCESS_CONTROL" in dacl[1]:
        return False  # no list at all means everyone
    entries = re.findall(r"\(([^)]*)\)", dacl[1].split("S:", 1)[0])
    # Windows writes the built-in Administrator account (RID 500) as LA.
    mine = {sid, "LA"} if sid.endswith("-500") else {sid}
    for entry in entries:
        fields = entry.split(";")
        if len(fields) < 6:
            return False
        if fields[0] != "D" and fields[5] not in mine and fields[5] not in TRUSTED_SIDS:
            return False
    return bool(entries)


def is_private(path: Path) -> bool:
    try:
        if not WINDOWS:
            info = path.stat()
            return info.st_uid == os.getuid() and not info.st_mode & 0o077
        with tempfile.TemporaryDirectory() as scratch:
            saved = Path(scratch) / "acl"
            subprocess.run([_system32("icacls.exe"), str(path), "/save", str(saved)], capture_output=True,
                           timeout=60, check=True)
            return sddl_private(saved.read_bytes().decode("utf-16"), current_sid())
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


# ── Chrome ──

BROWSERS = ("chrome", "chromium")


def manifest_dir(browser: str, base: Path, platform: str = sys.platform) -> Path:
    """Where the native messaging manifest file goes. On Windows Chrome finds it through the
    registry, so it lives in our own folder."""
    if platform == "win32":
        return base
    if platform == "darwin":
        name = "Google/Chrome" if browser == "chrome" else "Chromium"
        return user_home() / "Library" / "Application Support" / name / "NativeMessagingHosts"
    if platform.startswith("linux"):
        config = os.environ.get("CHROME_CONFIG_HOME") or os.environ.get("XDG_CONFIG_HOME")
        root = Path(config) if config else user_home() / ".config"
        return root / ("google-chrome" if browser == "chrome" else "chromium") / "NativeMessagingHosts"
    raise SystemExit(f"{platform} is not supported: macOS, Linux and Windows are.")


def registry_key(browser: str, host: str) -> str:
    vendor = r"Google\Chrome" if browser == "chrome" else "Chromium"
    return rf"Software\{vendor}\NativeMessagingHosts\{host}"


def registry_read(browser: str, host: str) -> str:
    """Windows: the manifest path registered for this user, or ""."""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, registry_key(browser, host)) as key:
            return str(winreg.QueryValueEx(key, "")[0])
    except OSError:
        return ""


def registry_write(browser: str, host: str, manifest: str) -> None:
    import winreg

    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, registry_key(browser, host)) as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, manifest)


def registry_delete(browser: str, host: str) -> None:
    import winreg

    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, registry_key(browser, host))
    except OSError:
        pass


def chrome_program(browser: str = "chrome") -> str:
    """The browser's program, or "" when it is not found."""
    import shutil

    if sys.platform == "darwin":
        name = "Google Chrome" if browser == "chrome" else "Chromium"
        for root in (Path("/Applications"), user_home() / "Applications"):
            program = root / f"{name}.app" / "Contents" / "MacOS" / name
            if program.exists():
                return str(program)
        return ""
    if WINDOWS:
        import winreg

        exe = "chrome.exe" if browser == "chrome" else "chromium.exe"
        for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
            try:
                with winreg.OpenKey(hive, rf"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe}") as key:
                    found = str(winreg.QueryValueEx(key, "")[0]).strip('"')
                if os.path.isfile(found):
                    return found
            except OSError:
                pass
        return ""
    names = ("google-chrome-stable", "google-chrome") if browser == "chrome" else ("chromium", "chromium-browser")
    return next((found for found in map(shutil.which, names) if found), "")
