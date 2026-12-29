"""`chat` and `set` without Hermes: its config reader and writer are stood in for (JSON for YAML).
test/e2e/install.e2e.mjs runs the same commands with the real ones.
Run: python3 -m unittest discover -s test/unit"""
from __future__ import annotations

import ast
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("hb_configure", ROOT / "plugin" / "pairtab" / "configure.py")
configure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(configure)


def parse(value):
    """As hermes_cli.toolset_validation.parse_platform_toolsets_value."""
    if isinstance(value, str) and value.strip().startswith("["):
        try:
            value = ast.literal_eval(value.strip())
        except (ValueError, SyntaxError):
            return None
    return value if isinstance(value, list) else None


class Terminal(io.StringIO):
    def isatty(self):
        return True


class ConfigureTest(unittest.TestCase):
    def setUp(self):
        base = Path(os.environ.get("HB_TEST_TMP") or ROOT / ".testrun")
        base.mkdir(parents=True, exist_ok=True)
        self.base = Path(tempfile.mkdtemp(prefix="c-", dir=base)).resolve()
        self.addCleanup(shutil.rmtree, self.base, True)
        self.home = self.base / "home"
        self.config = self.home / ".hermes" / "config.yaml"
        self.config.parent.mkdir(parents=True)
        self.write({"model": "m"})
        cfg = types.ModuleType("hermes_cli.config")
        cfg.get_config_path = lambda: self.config
        cfg.is_managed = lambda: False
        cfg.require_writable_config = lambda path: json.loads(path.read_text())
        cfg.atomic_config_replace = lambda path, data: path.write_text(json.dumps(data))
        cfg.load_config = lambda: json.loads(self.config.read_text())
        validation = types.ModuleType("hermes_cli.toolset_validation")
        validation.parse_platform_toolsets_value = parse
        for patch in (mock.patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"),
                                                    "hermes_cli.config": cfg,
                                                    "hermes_cli.toolset_validation": validation}),
                      mock.patch.object(Path, "home", lambda: self.home)):
            patch.start()
            self.addCleanup(patch.stop)

    def write(self, data):
        self.config.write_text(json.dumps(data))

    def read(self):
        return json.loads(self.config.read_text())

    def entry(self):
        return self.read().get("plugins", {}).get("entries", {}).get("pairtab", {})

    def backups(self):
        folder = self.config.parent / "backups" / "pairtab"
        return [p for _, _, p in configure._backups(folder)] if folder.exists() else []

    def run_set(self, key, values, answer="yes", terminal=True):
        """The command as a person, or an agent's shell, would run it. Returns what was asked."""
        asked = []

        def ask(question):
            asked.append(question)
            return answer

        stream = Terminal if terminal else io.StringIO
        with mock.patch.object(sys, "stdin", stream()), redirect_stdout(stream()), mock.patch("builtins.input", ask):
            configure.set_option(key, values)
        return asked

    def folder(self, *parts):
        made = self.home.joinpath(*parts)
        made.mkdir(parents=True, exist_ok=True)
        return made

    def test_upload_dirs_and_agent_name_need_a_typed_yes_on_a_terminal(self):
        uploads = str(self.folder("Uploads"))
        for key, value in (("upload_dirs", uploads), ("agent_name", "other")):
            before = self.config.read_text()
            for options in ({"terminal": False}, {"answer": "y"}, {"answer": ""}):
                with self.assertRaisesRegex(SystemExit, "Nothing was changed"):
                    self.run_set(key, [value], **options)
                self.assertEqual(self.config.read_text(), before)
            self.assertIn(key, self.run_set(key, [value])[0])
            self.assertIn(key, self.entry())
            self.assertEqual(self.run_set(key, [value], terminal=False), [])  # no change, nothing to ask
            with self.assertRaises(SystemExit):
                self.run_set(key, [], terminal=False)  # removing changes the name or the folders too
            self.run_set(key, [])
            self.assertNotIn(key, self.entry())

    def test_vision_and_chat_stay_non_interactive(self):
        self.assertEqual(self.run_set("vision", ["off"], terminal=False), [])
        with redirect_stdout(io.StringIO()):
            configure.chat("on")
        self.assertTrue(self.read()["platforms"]["pairtab"]["enabled"])

    def test_hidden_folders_hermes_and_wide_folders_are_refused(self):
        linked = []
        try:
            os.symlink(self.folder(".ssh"), self.home / "Innocent")
            linked.append(self.home / "Innocent")
        except OSError:  # Windows without the right to make links
            pass
        (self.home / ".hermes" / "cache").mkdir()
        bad = [self.home / ".ssh", self.folder(".config", "app"), self.folder("work", ".git"), *linked,
               self.home / ".hermes", self.home / ".hermes" / "cache", self.home, self.base, Path(self.home.anchor)]
        for folder in bad:
            with self.assertRaises(SystemExit, msg=str(folder)):
                self.run_set("upload_dirs", [str(folder)])
            self.assertEqual(self.entry(), {}, str(folder))

    def test_a_hermes_home_elsewhere_is_refused_too(self):
        self.config = self.folder("hermes-data", "profiles", "work") / "config.yaml"
        self.write({})
        for folder in (self.home / "hermes-data", self.config.parent):
            with self.assertRaises(SystemExit):
                self.run_set("upload_dirs", [str(folder)])
        self.run_set("upload_dirs", [str(self.folder("Uploads"))])

    def test_revoke_takes_back_only_the_consent(self):
        ours = {"allow_tool_override": True, "granted_capabilities": ["tools.override"],
                "capabilities_consent": {"hash": "h"}, "agent_name": "a"}
        self.write({"plugins": {"entries": {"pairtab": ours, "other": {"allow_tool_override": True}}}})
        with redirect_stdout(io.StringIO()):
            configure.revoke()
        self.assertEqual(self.entry(), {"agent_name": "a"})
        self.assertTrue(self.read()["plugins"]["entries"]["other"]["allow_tool_override"])

    def test_a_private_folder_that_is_not_there_is_no_error(self):
        shutil.rmtree(self.home / ".hermes")
        self.config = self.folder("data") / "config.yaml"
        self.write({})
        with self.assertRaises(SystemExit):
            self.run_set("upload_dirs", [str(self.config.parent)])
        self.assertIn("upload_dirs", self.run_set("upload_dirs", [str(self.folder("Uploads"))])[0])

    def test_chat_on_copies_a_toolset_list_saved_as_text(self):
        for saved in (["web"], '["web"]'):
            self.write({"platform_toolsets": {"cli": saved}})
            with redirect_stdout(io.StringIO()):
                configure.chat("on")
            self.assertEqual(self.read()["platform_toolsets"]["pairtab"], ["web"])

    def test_chat_on_stops_when_the_cli_toolsets_cannot_be_read(self):
        for toolsets in ({"cli": "web"}, {"cli": '["web"'}, {"cli": None}, "[]"):
            self.write({"platform_toolsets": toolsets})
            before = self.config.read_text()
            with self.assertRaisesRegex(SystemExit, "Nothing was changed"), redirect_stdout(io.StringIO()):
                configure.chat("on")
            self.assertEqual(self.config.read_text(), before)

    def test_only_the_last_ten_backups_are_kept(self):
        folder = self.config.parent / "backups" / "pairtab"
        folder.mkdir(parents=True)
        (folder / "my-own-copy").write_text("keep")
        with mock.patch.object(configure.time, "strftime", lambda _: "20260101T000000"), redirect_stdout(io.StringIO()):
            for i in range(25):
                self.write({"i": i})
                configure.edit(lambda c: c.__setitem__("x", 1))
        self.assertEqual([json.loads(p.read_text())["i"] for p in self.backups()], list(range(15, 25)))
        self.assertTrue((folder / "my-own-copy").exists())
        if os.name != "nt":
            self.assertEqual(self.backups()[-1].stat().st_mode & 0o777, 0o600)

    def test_appdata_is_refused_on_windows(self):
        uploads = self.folder("AppData", "Roaming", "app")
        with mock.patch.object(sys, "platform", "win32"):
            with self.assertRaises(SystemExit):
                self.run_set("upload_dirs", [str(uploads)])
        self.assertEqual(self.entry(), {})
    def test_migrate_moves_what_was_said_under_the_old_name_and_nothing_else(self):
        old = {"allow_tool_override": True, "granted_capabilities": ["tools.override"],
               "capabilities_consent": {"hash": "h"}, "agent_name": "a", "vision": "off"}
        home = {"platform": "hermes_browser", "chat_id": "panel"}
        self.write({"approvals": {"mode": "off"},
                    "plugins": {"enabled": ["hermes-browser", "pairtab"], "disabled": ["hermes-browser-extension"],
                                "entries": {"hermes-browser": old, "other": {"allow_tool_override": True}}},
                    "platforms": {"hermes_browser": {"enabled": False, "home_channel": home}},
                    "platform_toolsets": {"cli": ["web"], "hermes_browser": ["web"]}})
        with redirect_stdout(io.StringIO()):
            configure.migrate()
        moved = self.read()
        self.assertEqual(moved, {
            "approvals": {"mode": "off"},
            "plugins": {"enabled": ["pairtab"], "disabled": ["hermes-browser-extension"],
                        "entries": {"other": {"allow_tool_override": True},
                                    "pairtab": {"agent_name": "a", "vision": "off"}}},
            "platforms": {"pairtab": {"enabled": False, "home_channel": {"platform": "pairtab", "chat_id": "panel"}}},
            "platform_toolsets": {"cli": ["web"], "pairtab": ["web"]}})
        with redirect_stdout(io.StringIO()) as out:
            configure.migrate()
        self.assertIn("needed no change", out.getvalue())
        self.assertEqual(self.read(), moved)

    def test_migrate_leaves_a_switched_off_plugin_off(self):
        self.write({"plugins": {"enabled": ["pairtab"], "disabled": ["hermes-browser"]}})
        with redirect_stdout(io.StringIO()):
            configure.migrate()
        self.assertEqual(self.read(), {"plugins": {"enabled": [], "disabled": ["pairtab"]}})


if __name__ == "__main__":
    unittest.main()
