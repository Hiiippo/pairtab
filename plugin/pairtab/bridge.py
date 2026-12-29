"""Client for the native host socket: connects by itself, reconnects after browser or host restarts."""
from __future__ import annotations

import json
import os
import select
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Callable

try:
    from . import ipc, osplat
except ImportError:  # next to the installer, run as a script
    import ipc
    import osplat

VERSION = "0.10.1"


class BrowserUnavailable(RuntimeError):
    pass


class Interrupted(RuntimeError):
    pass


home = osplat.browser_home


def live_host(base: Path | None = None) -> dict | None:
    """The newest running native host that has an extension behind it."""
    best = None
    for info in ((base or home()) / "run").glob("*.json"):
        try:
            data = json.loads(info.read_text())
            if not osplat.alive(int(data["pid"])):
                continue
        except (OSError, ValueError, KeyError, TypeError):
            continue  # being written, removed or left over
        if data.get("browser") and (best is None or data["startedAt"] > best["startedAt"]):
            best = data
    return best


def launch_chrome(command: list[str] | None = None) -> bool:
    """Start Chrome in the background when it is closed. Only after `install` has been run."""
    override = os.environ.get("PAIRTAB_LAUNCH")
    if override == "none" or not (home() / "install.json").exists():
        return False
    options: dict = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    wait = command is not None or sys.platform == "darwin"  # `open` returns; the browser itself does not
    if command is None:
        try:
            browser = json.loads((home() / "install.json").read_text()).get("browser") or "chrome"
        except (OSError, ValueError, AttributeError):
            browser = "chrome"
        if sys.platform == "darwin":
            command = ["/usr/bin/open", "-g", "-b", "com.google.Chrome" if browser == "chrome" else "org.chromium.Chromium"]
        else:
            program = osplat.chrome_program(browser)
            if not program:
                return False
            command = [program]
            if osplat.WINDOWS:
                startup = subprocess.STARTUPINFO()
                startup.dwFlags, startup.wShowWindow = subprocess.STARTF_USESHOWWINDOW, 7  # minimized, not focused
                options.update(startupinfo=startup,
                               creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
            elif os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
                options["start_new_session"] = True
            else:
                return False  # a service without a desktop session cannot open a window
    try:
        if wait:
            subprocess.run(command, check=False, timeout=15, **options)
        else:
            subprocess.Popen(command, **options)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return True


class Bridge:
    """One agent conversation's connection. Calls are serialized."""

    def __init__(self, session_id: str, agent: str, launch: Callable[[], bool] = launch_chrome, wait_s: float = 10,
                 conversation: str = ""):
        self.spec = {"id": session_id, "name": agent, "persistent": True, "resume": True}
        if conversation:
            # A side panel conversation sees the tab of its panel and takes over nobody else's.
            self.spec.update(conversation=conversation, resume=False)
        self.agent, self.launch, self.wait_s = agent, launch, wait_s
        self.sock: socket.socket | None = None
        self.buffer = b""
        self.seq = 0
        self.lock = threading.Lock()

    def close(self) -> None:
        if self.sock:
            self.sock.close()
        self.sock, self.buffer = None, b""

    def release(self, finished: bool = False) -> None:
        """The turn is over: disconnect, so the next session of this agent may take the tabs over.
        `finished` (it ended well) marks the tab group first; only if this turn used the browser."""
        if self.lock.acquire(blocking=False):  # held: a call is running, so the turn is not over
            try:
                if finished and self.sock and not self._dead():
                    try:
                        self._request({"type": "call", "tool": "_turn_end", "args": {}, "ctx": {}}, 5)
                    except (OSError, ValueError):
                        pass  # no mark; the turn's own result is not affected
                self.close()
            finally:
                self.lock.release()

    def _dead(self) -> bool:
        readable, _, _ = select.select([self.sock], [], [], 0)
        if not readable:
            return False
        try:
            return not self.sock.recv(1, socket.MSG_PEEK)
        except OSError:
            return True

    def _connect(self) -> None:
        deadline = time.monotonic() + self.wait_s
        launched = False
        while True:
            host = live_host()
            if host:
                try:
                    sock = ipc.connect(host, home())
                    break
                except OSError:
                    pass  # just gone; the next look finds its successor
            elif not launched:
                launched = True
                self.launch()
            if time.monotonic() > deadline:
                raise BrowserUnavailable(
                    "Chrome with the PairTab extension is not connected. Ask the owner to open Chrome and "
                    "check that the extension is enabled (`hermes pairtab doctor`). No other browser was used.")
            time.sleep(0.1)
        self.sock, self.buffer = sock, b""
        reply = self._request({"type": "hello", "session": self.spec,
                               "client": {"name": "hermes", "kind": "plugin", "version": VERSION,
                                          "pid": os.getpid(), "agent": self.agent}}, 30)
        if reply.get("type") != "hello":
            self.close()
            raise BrowserUnavailable(f"The browser refused the connection: {reply.get('error')}")
        theirs = str(reply.get("browser", {}).get("extensionVersion", ""))
        if theirs.split(".")[:2] != VERSION.split(".")[:2]:
            self.close()
            raise BrowserUnavailable(f"Extension version {theirs} does not match plugin version {VERSION}. "
                                     "Build the plugin's version, run its installer.py install, and reload the "
                                     "extension in chrome://extensions.")

    def _send(self, message: dict) -> None:
        self.sock.sendall((json.dumps(message) + "\n").encode())

    def _request(self, message: dict, timeout: float, interrupted: Callable[[], bool] = lambda: False) -> dict:
        self.seq += 1
        request_id = self.seq
        self._send({**message, "id": request_id})
        deadline = time.monotonic() + timeout
        while True:
            while b"\n" in self.buffer:
                line, self.buffer = self.buffer.split(b"\n", 1)
                reply = json.loads(line)
                if reply.get("id") == request_id:
                    return reply
            if interrupted():
                self.seq += 1
                self._send({"type": "cancel", "id": self.seq})
                self.close()
                raise Interrupted("Interrupted; the browser action was cancelled.")
            if time.monotonic() > deadline:
                raise ConnectionError("the browser did not answer in time")
            if select.select([self.sock], [], [], 0.1)[0]:
                data = self.sock.recv(1 << 20)
                if not data:
                    raise ConnectionError("the browser closed the connection")
                self.buffer += data

    def call(self, tool: str, args: dict, ctx: dict, interrupted: Callable[[], bool] = lambda: False,
             repeatable: bool = False) -> dict:
        """One extension call. A dead connection is re-opened before sending. After sending, only
        calls that are safe to repeat are retried: a click that may have happened is not."""
        with self.lock:
            for attempt in (0, 1):
                if self.sock and self._dead():
                    self.close()
                if not self.sock:
                    self._connect()
                try:
                    reply = self._request({"type": "call", "tool": tool, "args": args, "ctx": ctx}, 210, interrupted)
                except (OSError, ConnectionError, ValueError) as exc:
                    self.close()
                    if repeatable and not attempt:
                        continue
                    raise BrowserUnavailable(f"Lost the browser during this action ({exc}). It was not retried, "
                                             "so look at the page before repeating it.") from exc
                if reply.get("code") == "no_session" and not attempt:
                    self.close()
                    continue
                if reply.get("type") == "error":
                    return {"isError": True, "content": [{"type": "text", "text": "Error: " + reply.get("error", "")}]}
                return reply["result"]
        raise BrowserUnavailable("The browser session could not be opened.")
