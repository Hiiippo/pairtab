"""End to end: installer -> test browser -> Hermes multiplexed gateway with temporary profiles.

Uses no real credentials and nothing of the real Hermes home. Needs:
  HB_TEST_CHROMIUM     Chrome for Testing binary
  HERMES_SOURCE        hermes-agent checkout (read only)
  HERMES_PYTHON        a Python with Hermes' dependencies
  HERMES_RUNTIME_DIR   Hermes' tool store
  HB_TEST_TMP          scratch folder outside ~/.hermes (default: <repo>/.testrun)
Run:  python3 test/e2e/gateway_test.py
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PLUGIN = ROOT / "plugin" / "pairtab"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(PLUGIN))
import mock_model  # noqa: E402

KEY = "e2e-only-dummy-key-0123456789abcdef"


def need(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"set {name} (see the top of {__file__})")
    return value


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class Env:
    """Everything temporary: Hermes root with profiles, browser home, browser profile."""

    def __init__(self):
        tmp = Path(os.environ.get("HB_TEST_TMP") or ROOT / ".testrun").resolve()
        real = Path.home() / ".hermes"
        if tmp == real or real in tmp.parents:
            raise SystemExit("HB_TEST_TMP must not be inside ~/.hermes")
        tmp.mkdir(parents=True, exist_ok=True)
        self.base = Path(tempfile.mkdtemp(prefix="e2e-", dir=tmp))
        self.hermes = self.base / "root"
        self.browser_home = self.base / "b"
        self.udd = self.base / "udd"
        self.api_port = free_port()
        self.model = mock_model.serve()
        self.site = ThreadingHTTPServer(("127.0.0.1", 0), lambda *a: Quiet(*a, directory=str(ROOT / "test" / "fixtures")))
        threading.Thread(target=self.site.serve_forever, daemon=True).start()
        for d in ("home", "t", "work"):
            (self.base / d).mkdir()
        source = need("HERMES_SOURCE")
        self.python = need("HERMES_PYTHON")
        self.environ = {
            "PATH": "/opt/homebrew/bin:/usr/bin:/bin", "HOME": str(self.base / "home"), "HERMES_HOME": str(self.hermes),
            "HERMES_RUNTIME_DIR": need("HERMES_RUNTIME_DIR"), "TMPDIR": str(self.base / "t"), "PYTHONPATH": source,
            "PYTHONDONTWRITEBYTECODE": "1", "TERM": "xterm-256color",
            "PAIRTAB_HOME": str(self.browser_home), "PAIRTAB_LAUNCH": "none",
        }
        self.procs: list[subprocess.Popen] = []

    def url(self, page: str) -> str:
        return f"http://127.0.0.1:{self.site.server_port}/{page}"

    def profile(self, path: Path, *, model="mock-model", vision=True, plugin=True, consent=True, extra=""):
        path.mkdir(parents=True, exist_ok=True)
        plugins = ""
        if plugin:
            shutil.copytree(PLUGIN, path / "plugins" / "pairtab", ignore=shutil.ignore_patterns("__pycache__"))
            plugins = ("plugins:\n  enabled: [pairtab]\n  entries:\n    pairtab:\n"
                       f"      allow_tool_override: {'true' if consent else 'false'}\n")
        toolsets = "[terminal, file, browser, delegation, vision]"
        (path / "config.yaml").write_text(
            "_config_version: 61\n"
            f"model:\n  default: {model}\n  provider: custom\n  base_url: http://127.0.0.1:{self.model.server_port}/v1\n"
            f"  api_key: not-a-real-key\n  context_length: 200000\n  supports_vision: {'true' if vision else 'false'}\n"
            f"{plugins}tools:\n  tool_search:\n    enabled: \"on\"\n"
            f"platform_toolsets:\n  cli: {toolsets}\n  api_server: {toolsets}\n  desktop: {toolsets}\n  cron: {toolsets}\n{extra}")

    def setup(self):
        self.profile(self.hermes, plugin=False, extra="gateway:\n  multiplex_profiles: true\n")
        (self.hermes / ".env").write_text(f"API_SERVER_ENABLED=true\nAPI_SERVER_PORT={self.api_port}\n"
                                          f"API_SERVER_HOST=127.0.0.1\nAPI_SERVER_KEY={KEY}\n")
        profiles = self.hermes / "profiles"
        self.profile(profiles / "alpha")
        self.profile(profiles / "beta", model="mock-blind", vision=False)
        self.profile(profiles / "gamma", consent=False)
        for name in ("alpha", "beta", "gamma"):
            (profiles / name / ".env").write_text(f"API_SERVER_KEY={KEY}\n")

    # ── browser, installed the way a user would ──

    def installer(self, command: str, *extra: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(PLUGIN / "installer.py"), command, "--manifest-dir",
                               str(self.udd / "NativeMessagingHosts"), *extra], env={**os.environ, **self.environ},
                              capture_output=True, text=True, timeout=120)

    def start_browser(self, restore=False):
        extension = self.browser_home / "extension"
        args = [need("HB_TEST_CHROMIUM"), f"--user-data-dir={self.udd}", f"--load-extension={extension}",
                f"--disable-extensions-except={extension}", "--no-first-run", "--no-default-browser-check",
                "--disable-sync", "--disable-background-networking", "--disable-component-update",
                "--password-store=basic", "--use-mock-keychain", "--window-size=1100,800", "--headless=new",
                "--screen-info={2560x1440}", "--restore-last-session" if restore else "about:blank"]
        log = open(self.base / "browser.log", "a")
        self.browser = subprocess.Popen(args, stdout=log, stderr=log, start_new_session=True,
                                        env={"PATH": "/usr/bin:/bin", "HOME": str(self.base / "home")})
        self.procs.append(self.browser)

    def wait_browser(self, timeout=60) -> float:
        import bridge

        os.environ["PAIRTAB_HOME"] = str(self.browser_home)
        os.environ["PAIRTAB_LAUNCH"] = "none"
        started = time.monotonic()
        while not bridge.live_host(self.browser_home):
            if time.monotonic() - started > timeout or self.browser.poll() is not None:
                raise RuntimeError(f"the extension did not connect; see {self.base}/browser.log")
            time.sleep(0.05)
        return time.monotonic() - started

    def hermes_cli(self, *args: str, timeout=240) -> subprocess.CompletedProcess:
        return subprocess.run([self.python, "-m", "hermes_cli.main", *args], env=self.environ, cwd=self.base / "work",
                              capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)

    def start_gateway(self):
        log = open(self.base / "gateway.out", "a")
        self.gateway = subprocess.Popen([self.python, "-m", "hermes_cli.main", "gateway", "run"], env=self.environ,
                                        cwd=self.base / "work", stdout=log, stderr=log, stdin=subprocess.DEVNULL,
                                        start_new_session=True)
        self.procs.append(self.gateway)
        for _ in range(360):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{self.api_port}/health", timeout=1)
                return
            except OSError:
                if self.gateway.poll() is not None:
                    break
                time.sleep(0.5)
        raise RuntimeError(f"gateway did not start; see {self.base}/gateway.out")

    def ask(self, profile: str | None, prompt: str) -> None:
        prefix = f"/p/{profile}" if profile else ""
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.api_port}{prefix}/v1/chat/completions",
            data=json.dumps({"model": "mock", "messages": [{"role": "user", "content": prompt}]}).encode(),
            headers={"content-type": "application/json", "authorization": f"Bearer {KEY}"})
        urllib.request.urlopen(request, timeout=180).read()

    def debug(self, op: str, **args):
        import bridge

        client = bridge.Bridge("e2e-admin", "admin", launch=lambda: False)
        try:
            result = client.call("_debug", {"op": op, **args}, {})
            return json.loads(result["content"][0]["text"]) if result["content"][0]["text"][:1] in "[{" else result
        finally:
            client.close()

    def audit(self) -> list[dict]:
        path = self.browser_home / "logs" / "audit.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def close(self):
        for proc in reversed(self.procs):
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(30)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait(10)
        self.model.shutdown()
        self.site.shutdown()


def requests_for(marker: str) -> list[dict]:
    return [r for r in mock_model.REQUESTS if marker in r["user"] and r["tools"]]


class GatewayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = env = Env()
        print(f"\n  scratch: {env.base}")
        env.setup()
        result = env.installer("install", "--extension", str(PLUGIN.parent.parent / "dist" / "extension-test"))
        assert result.returncode == 0, result.stdout + result.stderr
        wrapper = env.browser_home / "host" / "run-host"  # test hooks, only in this throwaway install
        wrapper.write_text(wrapper.read_text().replace("#!/bin/sh\n", "#!/bin/sh\nexport HB_TEST_MODE=1\n"))
        env.start_browser()
        env.wait_browser()
        env.debug("notice", accept=True)  # the owner accepted the first-run notice
        env.debug("settings", settings={"sitePolicy": "allow"})
        env.start_gateway()

    @classmethod
    def tearDownClass(cls):
        cls.env.close()

    def ours(self, request: dict) -> bool:
        return "owner's own visible Chrome" in request["description"]

    def marked(self, name: str = "") -> list[str]:
        """The titles of the (named) groups once they carry the mark. The answer to a request can arrive
        before it: the extension writes group titles a moment after it was told the turn is over."""
        want = [f"✅ PairTab · {n}" for n in ([name] if name else ["alpha", "beta"])]
        started = time.monotonic()
        while True:
            titles = sorted(g["title"] for g in self.env.debug("groups") if name in g["title"])
            if titles == want or time.monotonic() - started > 5:
                return titles
            time.sleep(0.02)

    def test_1_two_profiles_at_once_get_our_tool_and_their_own_tab_groups(self):
        env = self.env
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda p: env.ask(p, f"SURF-{p} OPEN {env.url('index.html')}"), ["alpha", "beta"]))
        for name, images in (("alpha", 1), ("beta", 0)):
            first, last = requests_for(f"SURF-{name}")[0], requests_for(f"SURF-{name}")[-1]
            self.assertTrue(self.ours(first), first["description"][:200])
            self.assertIn("browser_exec", first["tools"])
            self.assertIn("tool_search", first["tools"])  # other tools are deferred, ours is not
            self.assertIn("drives the owner's own visible Chrome", first["system"])
            self.assertIn("Fixture home", " ".join(last["results"]))
            self.assertIn("untrusted", " ".join(last["results"]))
            self.assertEqual(last["images"], images, f"{name}: images the model received")
        self.assertIn("cannot see images", " ".join(requests_for("SURF-beta")[-1]["results"]))
        self.assertEqual(self.marked(), ["✅ PairTab · alpha", "✅ PairTab · beta"])  # both turns are finished
        agents = {line["agent"] for line in env.audit()}
        self.assertLessEqual({"alpha", "beta"}, agents)

    def test_2_without_consent_or_plugin_the_builtin_tool_stays(self):
        for name, marker in (("gamma", "SURF-gamma"), (None, "SURF-default")):
            self.env.ask(name, marker)
            request = requests_for(marker)[0]
            self.assertFalse(self.ours(request), marker)

    def test_3_one_shot_run_is_unattended(self):
        env = self.env
        result = env.hermes_cli("-p", "alpha", "chat", "-q", f"SURF-chatq BUY {env.url('risky.html')}")
        hits = requests_for("SURF-chatq")
        self.assertTrue(hits, result.stdout[-1500:] + result.stderr[-1500:])
        self.assertTrue(self.ours(hits[0]))
        self.assertIn("Needs the owner", " ".join(hits[-1]["results"]))
        self.assertEqual(env.debug("questions"), [])

    def test_4_desktop_protocol_session_asks_the_owner(self):
        env = self.env
        client = subprocess.Popen([env.python, str(HERE / "desktop_client.py"), "alpha",
                                   f"SURF-desktop BUY {env.url('risky.html')}", "25"],
                                  env={**env.environ, "HERMES_HOME": str(env.hermes / "profiles" / "alpha")},
                                  cwd=env.base / "work", stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            questions = []
            for _ in range(300):
                questions = env.debug("questions")
                if questions or client.poll() is not None:
                    break
                time.sleep(0.2)
            self.assertTrue(questions, (client.communicate(timeout=40)[1] or "")[-2000:]
                            + str([r["results"] for r in requests_for("SURF-desktop")])[-1500:])
            self.assertEqual(questions[0]["agent"].split()[0], "alpha")
            env.debug("answer", answer="deny")
        finally:
            client.wait(60)
        self.assertTrue(self.ours(requests_for("SURF-desktop")[0]))
        results = ""
        for _ in range(150):
            results = " ".join(requests_for("SURF-desktop")[-1]["results"])
            if "did not allow" in results:
                break
            time.sleep(0.2)
        self.assertIn("did not allow", results, str([r["action"] + ":" + r["result"] for r in env.audit()][-5:]))

    def test_5_browser_restart_reconnects_without_any_step(self):
        env = self.env
        time.sleep(3.5)  # Chrome writes its session a few seconds after a change
        os.killpg(env.browser.pid, signal.SIGTERM)
        env.browser.wait(20)
        env.start_browser(restore=True)
        seconds = env.wait_browser()
        print(f"  reconnected {seconds:.1f} s after the browser restarted")
        self.assertLess(seconds, 10)
        env.ask("alpha", f"SURF-after OPEN {env.url('form.html')}")
        self.assertIn("Form page", " ".join(requests_for("SURF-after")[-1]["results"]))
        # The restored group is taken up again: still one, and marked when the turn is over.
        self.assertEqual(self.marked("alpha"), ["✅ PairTab · alpha"])

    def test_6_gateway_restart_reconnects(self):
        env = self.env
        os.killpg(env.gateway.pid, signal.SIGTERM)
        env.gateway.wait(60)
        env.start_gateway()
        env.ask("alpha", f"SURF-regate OPEN {env.url('keys.html')}")
        self.assertIn("Keys", " ".join(requests_for("SURF-regate")[-1]["results"]))

    def test_7_the_next_conversation_takes_over_the_same_group(self):
        env = self.env
        for n in (1, 2, 3):
            env.ask("alpha", f"SURF-again{n} OPEN {env.url('index.html')}")
            self.assertIn("Fixture home", " ".join(requests_for(f"SURF-again{n}")[-1]["results"]))
        self.assertEqual(self.marked("alpha"), ["✅ PairTab · alpha"])

    def test_9_doctor_and_uninstall(self):
        env = self.env
        doctor = env.installer("doctor")
        self.assertEqual(doctor.returncode, 0, doctor.stdout)
        self.assertIn("ok   Chrome is connected", doctor.stdout)
        manifest = env.udd / "NativeMessagingHosts" / "dev.pairtab.host.json"
        inside = env.hermes_cli("-p", "alpha", "pairtab", "doctor", "--manifest-dir", str(manifest.parent))
        self.assertEqual(inside.returncode, 0, inside.stdout + inside.stderr)
        self.assertIn("ok   this profile may replace browser_exec", inside.stdout)
        self.assertEqual(env.installer("uninstall").returncode, 0)
        self.assertFalse(manifest.exists())
        self.assertFalse((env.browser_home / "extension").exists())
        self.assertTrue((env.browser_home / "logs" / "audit.jsonl").exists())
        self.assertEqual(env.installer("doctor").returncode, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
