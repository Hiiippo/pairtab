"""What differs per system, the installer and the one command, without a browser or Hermes. Runs on
macOS, Linux and Windows: python3 -m unittest discover -s test/unit"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "plugin" / "pairtab"

spec = importlib.util.spec_from_file_location("hb_install", ROOT / "install.py")
install = importlib.util.module_from_spec(spec)
spec.loader.exec_module(install)  # puts the plugin folder on the path
installer, osplat = install.installer, install.osplat

# A stand-in `hermes`: records what it is asked and answers `config path`.
FAKE_HERMES = """import json, os, sys
args = sys.argv[1:]
with open(os.environ["FAKE_LOG"], "a") as log:
    log.write(json.dumps(args) + "\\n")
if args[-2:] == ["config", "path"]:
    print(os.path.join(os.environ["FAKE_ROOT"], "config.yaml"))
"""


def scratch(test: unittest.TestCase) -> Path:
    base = Path(os.environ.get("HB_TEST_TMP") or ROOT / ".testrun")
    base.mkdir(parents=True, exist_ok=True)
    made = Path(tempfile.mkdtemp(prefix="p-", dir=base)).resolve()
    test.addCleanup(shutil.rmtree, made, True)
    return made


class SystemTest(unittest.TestCase):
    def test_where_each_system_keeps_the_manifest(self):
        home = Path("/h")
        with mock.patch.object(osplat, "user_home", lambda: home), mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(osplat.manifest_dir("chrome", home / "b", "darwin"),
                             home / "Library/Application Support/Google/Chrome/NativeMessagingHosts")
            self.assertEqual(osplat.manifest_dir("chrome", home / "b", "linux"),
                             home / ".config/google-chrome/NativeMessagingHosts")
            self.assertEqual(osplat.manifest_dir("chromium", home / "b", "linux"),
                             home / ".config/chromium/NativeMessagingHosts")
            self.assertEqual(osplat.manifest_dir("chrome", home / "b", "win32"), home / "b")
            with self.assertRaises(SystemExit):
                osplat.manifest_dir("chrome", home, "sunos5")
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": "/x"}):
            self.assertEqual(osplat.manifest_dir("chrome", home, "linux"), Path("/x/google-chrome/NativeMessagingHosts"))
        self.assertEqual(osplat.registry_key("chrome", "a.b"), r"Software\Google\Chrome\NativeMessagingHosts\a.b")

    def test_a_live_process_and_a_dead_one(self):
        self.assertTrue(osplat.alive(os.getpid()))
        self.assertFalse(osplat.alive(0))
        self.assertFalse(osplat.alive(2**30))

    def test_only_this_user_and_the_system_make_a_windows_folder_private(self):
        me = "S-1-5-21-1-2-3-1001"
        mine = f"name\r\nD:PAI(A;OICI;FA;;;{me})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)\r\n"
        self.assertTrue(osplat.sddl_private(mine, me))
        for other in ("(A;;FR;;;WD)", "(A;OICI;FA;;;BU)", "(A;;FR;;;S-1-5-21-1-2-3-1002)", "(XA;;FA;;;AU;(x))"):
            self.assertFalse(osplat.sddl_private(mine.strip() + other, me), other)
        for broken in ("", "D:", "D:NO_ACCESS_CONTROL", "O:BA"):
            self.assertFalse(osplat.sddl_private(broken, me), broken)
        self.assertTrue(osplat.sddl_private("D:PAI(A;OICI;FA;;;LA)", "S-1-5-21-1-2-3-500"))
        self.assertFalse(osplat.sddl_private("D:PAI(A;OICI;FA;;;LA)", me))

    def test_a_private_folder_is_private(self):
        folder = scratch(self) / "f"
        folder.mkdir()
        osplat.make_private(folder)
        self.assertTrue(osplat.is_private(folder))

    def test_the_launchers(self):
        unix = installer.launcher_text("/usr/bin/python3", Path("/h/it's here"), "linux")
        self.assertTrue(unix.startswith("#!/bin/sh\n"))
        self.assertIn("-I ", unix)
        windows = installer.launcher_text(r"C:\100%\python.exe", Path("x"), "win32")
        self.assertIn('"C:\\100%%\\python.exe" -I "%~dp0host.py" %*\r\n', windows)
        self.assertIn('set "PAIRTAB_HOME=%~dp0.."', windows)

    def test_a_second_extension_id_is_one_line(self):
        first = f"chrome-extension://{installer.EXTENSION_ID}/"
        self.assertEqual(installer.allowed_origins(), [first])
        with mock.patch.object(installer, "EXTENSION_IDS", (installer.EXTENSION_ID, "a" * 32)):
            self.assertEqual(installer.allowed_origins(), [first, f"chrome-extension://{'a' * 32}/"])
        for bad in ("short", "z" * 32, "*"):
            with self.assertRaises(SystemExit, msg=bad):
                installer.allowed_origins([bad])


class Findings(unittest.TestCase):
    """What the pre-publish check found in 0.8.1."""

    def extension(self, base: Path, name: str, **manifest) -> Path:
        folder = base / name
        folder.mkdir(parents=True)
        (folder / "manifest.json").write_text(json.dumps(manifest))
        return folder

    def test_a_python_path_the_launcher_cannot_hold_changes_nothing(self):
        base = scratch(self)
        new = self.extension(base, "new")
        old = self.extension(base / "browser", "extension", version="old")
        with mock.patch.dict(os.environ, {"PAIRTAB_HOME": str(base / "browser")}), \
                mock.patch.object(installer, "python_for_host", lambda: "/p\udcff/python3"), \
                self.assertRaisesRegex(SystemExit, "Nothing was installed"):
            installer.install(base / "manifests", new, register=False)
        self.assertEqual(json.loads((old / "manifest.json").read_text()), {"version": "old"})
        self.assertFalse((base / "browser" / "host").exists())
        self.assertFalse((base / "manifests").exists())

    def test_added_permissions_are_asked_about_before_anything_is_copied(self):
        base = scratch(self)
        old = self.extension(base, "old", permissions=["tabs"])
        new = self.extension(base, "new", permissions=["tabs", "history"], host_permissions=["<all_urls>"])
        out = io.StringIO()
        with redirect_stdout(out), self.assertRaisesRegex(SystemExit, "--allow-new-permissions"):
            installer.accept_permissions(new, old, accepted=False, ask=False)
        self.assertIn("<all_urls>\n  history", out.getvalue())
        with redirect_stdout(io.StringIO()):
            installer.accept_permissions(new, old, accepted=True, ask=False)
            for answer, accepted in (("y", True), ("", False), ("n", False)):
                with mock.patch("builtins.input", lambda _: answer), \
                        mock.patch.object(sys, "stdin", mock.Mock(isatty=lambda: True)), \
                        mock.patch.object(sys.stdout, "isatty", lambda: True):
                    if accepted:
                        installer.accept_permissions(new, old, accepted=False, ask=True)
                    else:
                        with self.assertRaisesRegex(SystemExit, "nothing was installed"):
                            installer.accept_permissions(new, old, accepted=False, ask=True)
        # Fewer permissions, the same ones, and a first install: nothing to ask.
        installer.accept_permissions(old, new, accepted=False, ask=False)
        installer.accept_permissions(new, base / "nothing", accepted=False, ask=False)

    def test_windows_access_list_is_reset_before_it_is_set(self):
        folder = scratch(self)
        ran = []
        with mock.patch.object(osplat, "WINDOWS", True), mock.patch.object(osplat, "current_sid", lambda: "S-1-5-21-9"), \
                mock.patch.object(osplat.subprocess, "run", lambda command, **_: ran.append(command[2:])):
            osplat.make_private(folder)
            osplat.inherit_access(folder)
        self.assertEqual(ran, [["/reset"], ["/inheritance:r", "/grant:r", "*S-1-5-21-9:(OI)(CI)F",
                                            "*S-1-5-18:(OI)(CI)F"], ["/reset"]])

    def test_windows_folders_are_made_without_a_mode(self):
        base = scratch(self)
        made = []
        with mock.patch.object(Path, "mkdir", lambda self, *args, **kwargs: made.append(kwargs)):
            with mock.patch.object(osplat, "WINDOWS", True):
                osplat.mkdir_private(base / "w")
            with mock.patch.object(osplat, "WINDOWS", False):
                osplat.mkdir_private(base / "u")
        self.assertNotIn("mode", made[0])
        self.assertEqual(made[1]["mode"], 0o700)


class Legacy(unittest.TestCase):
    def test_the_old_folder_is_looked_for_beside_the_new_one(self):
        # So that a run with PAIRTAB_HOME elsewhere never touches the account's real ~/.hermes-browser.
        with mock.patch.dict(os.environ, {"PAIRTAB_HOME": os.path.join("x", "new")}):
            os.environ.pop("HERMES_BROWSER_HOME", None)
            self.assertEqual(install.legacy.old_home(), Path("x") / ".hermes-browser")

    def test_only_exactly_the_old_plugin_counts_as_switched_off(self):
        self.assertTrue(install.legacy.switched_off("- hermes-browser\n"))
        self.assertFalse(install.legacy.switched_off("- hermes-browser-extension\n"))
        self.assertFalse(install.legacy.switched_off(""))


class Installed(unittest.TestCase):
    def setUp(self):
        self.base = scratch(self)
        self.root = self.base / "data"
        (self.root / "profiles" / "work").mkdir(parents=True)
        self.config = self.root / "config.yaml"
        self.config.write_text("approvals:\n  mode: manual\n")
        self.source = self.base / "source"
        extension = self.source / "dist" / "extension"
        extension.mkdir(parents=True)
        (extension / "manifest.json").write_text(json.dumps({"version": install.VERSION}))
        (self.base / "fake.py").write_text(FAKE_HERMES)
        if os.name == "nt":
            program = self.base / "hermes.cmd"
            program.write_text(f'@"{sys.executable}" "{self.base / "fake.py"}" %*\r\n')
        else:
            program = self.base / "hermes"
            program.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{self.base / "fake.py"}" "$@"\n')
            program.chmod(0o755)
        self.log = self.base / "log"
        self.manifests = self.base / "manifests"
        for patch in (mock.patch.dict(os.environ, {
                "HERMES_BIN": str(program), "PAIRTAB_HOME": str(self.base / "browser"),
                "FAKE_LOG": str(self.log), "FAKE_ROOT": str(self.root)}),
                      mock.patch.object(install, "ROOT", self.source),
                      mock.patch.object(install, "check_chrome", lambda browser: "")):
            patch.start()
            self.addCleanup(patch.stop)

    def run_it(self, *args):
        self.log.write_text("")
        out = io.StringIO()
        with redirect_stdout(out):
            code = install.main([*args, "--manifest-dir", str(self.manifests)])
        asked = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertNotIn("approvals", json.dumps(asked))
        return code, out.getvalue(), asked

    def install(self, *args):
        return self.run_it(*args, "--yes", "--no-build", "--no-open")

    def plugin(self, *parts) -> Path:
        return self.root.joinpath(*parts, "plugins", "pairtab")

    def enables(self, asked):
        return [a for a in asked if "enable" in a]

    def test_install_update_and_uninstall(self):
        code, out, asked = self.install()
        self.assertEqual(code, 1, "no Chrome here, and the result says so")
        self.assertIn("Chrome is not connected", out)
        self.assertIn("Load unpacked", out)
        self.assertTrue((self.plugin() / "plugin.yaml").exists())
        self.assertFalse(self.plugin("profiles", "work").exists())
        # Without the flag the tool override is never granted on anyone's behalf.
        self.assertEqual(self.enables(asked), [["-p", "default", "plugins", "enable", "pairtab"]])
        self.assertEqual(self.config.read_text(), "approvals:\n  mode: manual\n")
        base = self.base / "browser"
        for name in installer.HOST_FILES:
            self.assertTrue((base / "host" / name).exists(), name)
        manifest = json.loads((self.manifests / f"{installer.HOST_NAME}.json").read_text())
        self.assertEqual(manifest["path"], str(installer.launcher_path(base)))
        self.assertEqual(manifest["allowed_origins"], installer.allowed_origins())
        failed = [what for ok, what, _ in installer.checks(self.manifests, register=False) if not ok]
        self.assertEqual(failed, ["Chrome is connected"])

        # A plain rerun updates what is there and enables nothing again.
        (self.plugin() / "plugin.yaml").write_text("old")
        _code, out, asked = self.install()
        self.assertEqual(self.enables(asked), [])
        self.assertNotEqual((self.plugin() / "plugin.yaml").read_text(), "old")
        self.assertEqual(len(list((self.root / "backups" / "pairtab").glob("plugin-*"))), 1)

        _code, _out, asked = self.install("--profiles", "work", "--chat", "--allow-tool-override")
        self.assertEqual(self.enables(asked),
                         [["-p", "work", "plugins", "enable", "pairtab", "--allow-tool-override"]])
        self.assertIn(["-p", "work", "pairtab", "chat", "on"], asked)
        self.assertNotIn(["-p", "default", "pairtab", "chat", "on"], asked)

        with self.assertRaisesRegex(SystemExit, "needs --yes"):
            self.run_it("uninstall")
        code, out, asked = self.run_it("uninstall", "--yes")
        self.assertEqual(code, 0, out)
        self.assertIn("consent to replace the browser tool stays in: default, work", out)
        self.assertNotIn("revoke", json.dumps(asked))
        for profile in ((), ("profiles", "work")):
            self.assertFalse(self.plugin(*profile).exists())
        self.assertIn(["-p", "work", "plugins", "disable", "pairtab"], asked)
        self.assertFalse((base / "host").exists())
        self.assertFalse((self.manifests / f"{installer.HOST_NAME}.json").exists())

    def test_uninstall_can_take_the_consent_back(self):
        self.install()
        code, out, asked = self.run_it("uninstall", "--yes", "--revoke-consent")
        self.assertEqual(code, 0, out)
        self.assertIn("consent removed", out)
        self.assertNotIn("browser tool stays in", out)
        words = [a[2:] for a in asked if a[:2] == ["-p", "default"] and a[2] != "config"]
        self.assertEqual(words, [["pairtab", "chat", "off"], ["pairtab", "revoke"],
                                 ["plugins", "disable", "pairtab"]])

    def test_uninstall_says_what_did_not_work(self):
        self.install()
        (self.base / "fake.py").write_text(FAKE_HERMES + "if args[-1] != 'path':\n    sys.exit(1)\n")
        code, out, _asked = self.run_it("uninstall", "--yes", "--revoke-consent")
        self.assertEqual(code, 1, out)
        for said in ("chat could not be turned off", "the consent could not be removed",
                     "the plugin could not be disabled"):
            self.assertIn(said, out)
        self.assertNotIn("chat off,", out)
        self.assertNotIn("plugin disabled", out)
        self.assertNotIn("consent removed", out)

    def test_an_unknown_profile_stops_before_anything_changes(self):
        with self.assertRaisesRegex(SystemExit, "no Hermes profile 'nope'"):
            self.install("--profiles", "nope")
        self.assertFalse((self.base / "browser").exists())
        self.assertFalse(self.plugin().exists())

    def test_choosing_profiles(self):
        names = ["default", "a", "b"]
        self.assertEqual(install.parse_profiles("all", names), names)
        self.assertEqual(install.parse_profiles("none", names), [])
        self.assertEqual(install.parse_profiles("2, b 2", names), ["a", "b"])
        with self.assertRaises(SystemExit):
            install.parse_profiles("9", names)


if __name__ == "__main__":
    unittest.main()
