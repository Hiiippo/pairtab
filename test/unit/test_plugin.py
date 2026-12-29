"""Plugin, client and native host without a browser. Run: python3 -m unittest discover -s test/unit"""
from __future__ import annotations

import importlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "plugin" / "pairtab"

spec = importlib.util.spec_from_file_location("hb", PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
hb = importlib.util.module_from_spec(spec)
sys.modules["hb"] = hb
spec.loader.exec_module(hb)
tool, bridge = hb.tool, sys.modules["hb.bridge"]


def scratch() -> Path:
    base = Path(os.environ.get("HB_TEST_TMP") or ROOT / ".testrun")
    base.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix="u-", dir=base))


class FakeBridge:
    def __init__(self, image=False):
        self.calls, self.image = [], image

    def call(self, name, args, ctx, interrupted=None, repeatable=False):
        self.calls.append((name, args, ctx, repeatable))
        if args.get("action") == "screenshot" and self.image:
            return {"content": [{"type": "image", "data": "AAAA", "mimeType": "image/jpeg"}]}
        if args.get("ref") == "ref_bad":
            return {"isError": True, "content": [{"type": "text", "text": "Error: stale"}]}
        return {"content": [{"type": "text", "text": name}]}


def run(actions, bridge_=None, vision=True, upload_dirs=()):
    return tool.run({"actions": actions}, bridge_ or FakeBridge(), task="t", attended=True, vision=vision,
                    upload_dirs=list(upload_dirs))


class ToolTest(unittest.TestCase):
    def test_actions_run_in_order_and_stop_at_the_first_failure(self):
        fake = FakeBridge()
        out = json.loads(run([{"action": "open", "url": "a.test"}, {"action": "click", "ref": "ref_bad"},
                              {"action": "text"}], fake))
        self.assertFalse(out["ok"])
        self.assertEqual([c[0] for c in fake.calls], ["navigate", "pointer"])
        self.assertIn("Stopped at action 2 of 3", out["log"][-1])

    def test_only_reading_calls_are_repeatable(self):
        fake = FakeBridge()
        run([{"action": "text"}, {"action": "click", "ref": "ref_1"}, {"action": "open", "url": "a.test"}], fake)
        self.assertEqual([c[3] for c in fake.calls], [True, False, False])

    def test_type_with_a_ref_stops_when_something_lay_on_the_field(self):
        class Covered(FakeBridge):
            def call(self, name, args, ctx, interrupted=None, repeatable=False):
                out = super().call(name, args, ctx, interrupted, repeatable)
                if args.get("action") == "left_click":
                    out["structured"] = {"covered": True}
                return out
        fake = Covered()
        out = json.loads(run([{"action": "type", "ref": "ref_1", "text": "x"}], fake))
        self.assertFalse(out["ok"])
        self.assertEqual([c[1]["action"] for c in fake.calls], ["left_click"])
        self.assertIn("nothing was typed", out["log"][-1])

    def test_screenshot_is_an_image_for_vision_and_text_without(self):
        seen = run([{"action": "screenshot"}], FakeBridge(image=True))
        self.assertTrue(seen["_multimodal"])
        self.assertEqual(seen["content"][1]["type"], "image_url")
        blind = FakeBridge(image=True)
        out = run([{"action": "screenshot"}], blind, vision=False)
        self.assertIn("cannot see images", out)
        self.assertEqual(blind.calls[-1][0], "outline_page")

    def test_sign_in_waits_in_the_extension_and_is_not_repeated(self):
        fake = FakeBridge()
        run([{"action": "sign_in", "what": "card", "tab": 7}], fake)
        self.assertEqual([(c[0], c[1], c[3]) for c in fake.calls],
                         [("sign_in", {"kind": "card", "seconds": 120, "tabId": 7}, False)])

    def test_uploads_only_from_allowed_folders(self):
        base = scratch()
        (base / "ok").mkdir()
        (base / "ok" / "a.txt").write_text("a")
        (base / "secret.txt").write_text("s")
        paths = [base / "secret.txt", base / "ok" / ".." / "secret.txt"]
        try:
            os.symlink(base / "secret.txt", base / "ok" / "link")
            paths.append(base / "ok" / "link")
        except OSError:  # Windows without the right to make links
            pass
        for path in paths:
            fake = FakeBridge()
            out = run([{"action": "upload", "ref": "ref_1", "paths": [str(path)]}], fake, upload_dirs=[base / "ok"])
            self.assertIn("not in a folder", out)
            self.assertEqual(fake.calls, [])
        fake = FakeBridge()
        run([{"action": "upload", "ref": "ref_1", "paths": [str(base / "ok" / "a.txt")]}], fake, upload_dirs=[base / "ok"])
        self.assertEqual(fake.calls[0][1]["files"][0]["name"], "a.txt")
        self.assertIn("not in a folder", run([{"action": "upload", "ref": "r", "paths": [str(base / "ok" / "a.txt")]}]))

    def test_bad_input_is_explained(self):
        self.assertIn("non-empty", run([]))
        self.assertIn("Unknown action", run([{"action": "evaluate"}]))
        self.assertIn("needs `x`", run([{"action": "click"}]))

    def test_no_schema_field_can_confirm_a_sensitive_action(self):
        fields = tool.SCHEMA["parameters"]["properties"]["actions"]["items"]["properties"]
        self.assertNotIn("confirm", fields)
        fake = FakeBridge()
        run([{"action": "click", "ref": "ref_1", "confirm": True}], fake)
        self.assertNotIn("confirm", fake.calls[0][1])


class HostAndBridgeTest(unittest.TestCase):
    """The real native host, with this test playing the extension on its stdin and stdout."""

    def setUp(self):
        self.base = scratch()
        os.environ["PAIRTAB_HOME"] = str(self.base)
        os.environ["PAIRTAB_LAUNCH"] = "none"
        self.received = []
        self.host = subprocess.Popen([sys.executable, "-I", str(PLUGIN / "host.py")], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, env={**os.environ})
        self.addCleanup(self.stop_host)
        threading.Thread(target=self.extension, daemon=True).start()

    def stop_host(self):
        self.host.stdin.close()
        self.host.wait(10)
        self.host.stdout.close()
        shutil.rmtree(self.base, ignore_errors=True)

    def send(self, message):
        body = json.dumps(message).encode()
        self.host.stdin.write(struct.pack("=I", len(body)) + body)
        self.host.stdin.flush()

    def extension(self):
        chunks = {}
        while True:
            header = self.host.stdout.read(4)
            if len(header) < 4:
                return
            size = struct.unpack("=I", header)[0]
            assert size <= 1024 * 1024
            message = json.loads(self.host.stdout.read(size))
            if message["t"] == "chunk":
                parts = chunks.setdefault(message["id"], {})
                parts[message["i"]] = message["d"]
                if len(parts) < message["n"]:
                    continue
                message = json.loads("".join(parts[i] for i in range(message["n"])))
            self.received.append(message)
            if message["t"] == "host":
                self.send({"t": "info", "browser": {"extensionVersion": bridge.VERSION, "protocolVersion": 1}})
            elif message["t"] == "open":
                self.send({"t": "msg", "cid": message["cid"],
                           "msg": {"type": "hello", "id": message["msg"]["id"], "browser": {"extensionVersion": bridge.VERSION}}})
            elif message["t"] == "msg" and message["msg"]["type"] == "call":
                call = message["msg"]
                if call["tool"] == "slow":
                    continue
                self.send({"t": "audit", "entry": {"agent": "a", "action": call["tool"], "class": 0, "result": "ok",
                                                   "text": "never written"}})
                self.send({"t": "msg", "cid": message["cid"], "msg": {
                    "type": "result", "id": call["id"],
                    "result": {"content": [{"type": "text", "text": str(len(call["args"].get("blob", "")))}]}}})

    def test_relay_chunking_audit_and_permissions(self):
        client = bridge.Bridge("s", "a")
        self.addCleanup(client.close)
        out = client.call("x", {"blob": "é" * 700_000}, {})
        self.assertEqual(out["content"][0]["text"], "700000")
        log = self.base / "logs" / "audit.jsonl"
        for _ in range(100):
            if log.exists() and log.read_text():
                break
            time.sleep(0.05)
        self.assertNotIn("never written", log.read_text())
        if os.name == "nt":  # no modes there: the folder's access list is what counts
            return
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)
        run_dir = self.base / "run"
        self.assertEqual(run_dir.stat().st_mode & 0o777, 0o700)
        sock = next(run_dir.glob("*.sock"), None)
        if sock:
            self.assertEqual(sock.stat().st_mode & 0o777, 0o600)

    def test_the_end_of_a_turn_disconnects_only_that_conversation(self):
        ended, other = bridge.Bridge("hermes:a:s1", "a"), bridge.Bridge("hermes:a:s2", "a")
        hb._bridges.update({("a", "s1"): ended, ("a", "s2"): other})
        self.addCleanup(hb._bridges.clear)
        self.addCleanup(other.close)
        self.addCleanup(ended.close)
        ended.call("x", {}, {})
        other.call("x", {}, {})
        hooks = {}
        hb.register(type("Ctx", (), {"register_tool": lambda *a, **k: None, "register_cli_command": lambda *a, **k: None,
                                     "register_system_prompt_section": lambda *a, **k: None,
                                     "register_hook": lambda self, name, fn: hooks.__setitem__(name, fn)})())
        hooks["on_session_end"](session_id="s1", completed=True)
        self.assertIsNone(ended.sock)
        self.assertIsNotNone(other.sock)
        for _ in range(100):
            if any(m["t"] == "close" for m in self.received):
                break
            time.sleep(0.05)
        self.assertEqual(sum(m["t"] == "close" for m in self.received), 1)
        ended.call("x", {}, {})  # the next turn reconnects by itself

    def test_only_a_turn_that_ended_well_and_used_the_browser_is_reported_finished(self):
        hb._bridges.clear()
        self.addCleanup(hb._bridges.clear)
        sent = lambda: [m["msg"]["tool"] for m in self.received if m.get("msg", {}).get("type") == "call"]
        client = bridge.Bridge("hermes:a:s1", "a")
        self.addCleanup(client.close)
        hb._bridges[("a", "s1")] = client
        for ending in ({"completed": False}, {"completed": True, "failed": True},
                       {"completed": True, "interrupted": True}, {}):
            client.call("x", {}, {})
            hb.turn_ended(session_id="s1", **ending)
            self.assertIsNone(client.sock)
        hb.turn_ended(session_id="s1", completed=True)  # a turn without the browser
        time.sleep(0.2)
        self.assertNotIn("_turn_end", sent())
        client.call("x", {}, {})
        hb.turn_ended(session_id="s1", completed=True)
        self.assertEqual(sent().count("_turn_end"), 1)

    def test_interrupt_sends_cancel(self):
        client = bridge.Bridge("s", "a")
        started = time.monotonic()
        with self.assertRaises(bridge.Interrupted):
            client.call("slow", {}, {}, interrupted=lambda: time.monotonic() - started > 0.5)
        for _ in range(100):
            if any(m.get("msg", {}).get("type") == "cancel" for m in self.received):
                return
            time.sleep(0.05)
        self.fail("no cancel reached the extension")

    def test_version_mismatch_is_named(self):
        old, bridge.VERSION = bridge.VERSION, "9.9.0"
        try:
            client = bridge.Bridge("s", "a")
            self.addCleanup(client.close)
            # The fake extension answers with the patched version, so patch what it claims instead.
            bridge.VERSION = old
            client.call("x", {}, {})
            client.close()
            bridge.VERSION = "9.9.0"
            original = self.send
            self.send = lambda m: original(json.loads(json.dumps(m).replace("9.9.0", old)))
            with self.assertRaisesRegex(bridge.BrowserUnavailable, "does not match"):
                client.call("x", {}, {})
        finally:
            bridge.VERSION = old


class TcpHostAndBridgeTest(HostAndBridgeTest):
    """The same over the Windows channel: a port on 127.0.0.1 where both sides prove they hold ipc.key."""

    def setUp(self):
        patch = mock.patch.dict(os.environ, {"PAIRTAB_IPC": "tcp"})
        patch.start()
        self.addCleanup(patch.stop)
        super().setUp()

    def info(self) -> dict:
        for _ in range(100):
            found = bridge.live_host(self.base)
            if found:
                return found
            time.sleep(0.05)
        self.fail("no host")

    def test_a_port_is_used_and_nothing_is_heard_without_the_key(self):
        info, ipc = self.info(), bridge.ipc
        self.assertNotIn("socket", info)
        self.assertNotIn("key", json.dumps(info).lower())
        hello = b'{"type":"hello","id":1,"session":{"id":"x","name":"x"}}\n'
        wrong = b'{"type":"auth","nonce":"n"}\n{"type":"auth_ok","proof":"00"}\n'
        for first in (hello, wrong + hello, b"GET / HTTP/1.1\r\nHost: x\r\n\r\n"):
            with socket.create_connection((ipc.LOOPBACK, info["port"]), timeout=5) as sock:
                sock.sendall(first)
                while sock.recv(4096):  # ends when the host hangs up
                    pass
        time.sleep(0.2)
        self.assertEqual([m["t"] for m in self.received], ["host"], "nothing reached the extension")
        ipc.connect(info, self.base).close()

    def test_a_proof_is_good_for_one_port_only_and_an_impostor_is_dropped(self):
        ipc, key = bridge.ipc, b"k" * 64
        challenge = json.dumps({"type": "auth", "nonce": "m", "proof": ipc.proof(key, "host", 1111, "n")}).encode()
        self.assertIn(b"auth_ok", ipc.answer(key, 1111, "n", challenge))
        with self.assertRaises(ConnectionError):
            ipc.answer(key, 2222, "n", challenge)  # passed on from another port
        (self.base / "other").mkdir()
        (self.base / "other" / ipc.KEY_FILE).write_text("x" * 64)
        with self.assertRaises(ConnectionError):
            ipc.connect(self.info(), self.base / "other")


class AgentNameTest(unittest.TestCase):
    """Agents of one name share tabs and Stop: a failed lookup refuses the call instead of guessing."""

    def modules(self, profile=lambda: "builder", config=lambda: {}):
        cli = types.ModuleType("hermes_cli")
        cfg, profiles = types.ModuleType("hermes_cli.config"), types.ModuleType("hermes_cli.profiles")
        cfg.load_config, profiles.get_active_profile_name = config, profile
        return mock.patch.dict(sys.modules, {"hermes_cli": cli, "hermes_cli.config": cfg, "hermes_cli.profiles": profiles})

    def test_names(self):
        for profile, name in (("builder", "builder"), ("default", "hermes"), ("custom", "hermes")):
            with self.modules(profile=lambda: profile):
                self.assertEqual(hb.agent_name({}), name)

    def test_a_lookup_error_refuses_the_call(self):
        def broken():
            raise OSError("unreadable")

        for kwargs in ({"profile": broken}, {"profile": lambda: ""}, {"config": broken}):
            with self.modules(**kwargs), mock.patch.object(hb, "Bridge") as made, self.assertLogs("hb", "WARNING"):
                out = json.loads(hb.handle({"actions": [{"action": "text"}]}, session_id="s"))
            self.assertIn("cannot tell which agent", out["error"])
            made.assert_not_called()


class NoBrowserTest(unittest.TestCase):
    def test_a_clear_error_and_nothing_launched_before_install(self):
        base = scratch()
        os.environ["PAIRTAB_HOME"] = str(base)
        os.environ.pop("PAIRTAB_LAUNCH", None)
        try:
            self.assertFalse(bridge.launch_chrome(["/usr/bin/false"]))
            client = bridge.Bridge("s", "a", wait_s=0.3)
            with self.assertRaisesRegex(bridge.BrowserUnavailable, "not connected.*No other browser"):
                client.call("x", {}, {})
        finally:
            os.environ["PAIRTAB_LAUNCH"] = "none"
            shutil.rmtree(base, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
