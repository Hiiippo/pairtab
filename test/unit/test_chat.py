"""The panel adapter without Hermes: only the few Hermes names it imports are stood in for.
test/e2e/chat.e2e.mjs runs it inside the real gateway.
Run: python3 -m unittest discover -s test/unit"""
from __future__ import annotations

import asyncio
import enum
import importlib.util
import json
import os
import shutil
import socket
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "plugin" / "pairtab"
ACKS = {"gateway.steer.queued_starting": "Agent still starting — queued.",
        "gateway.steer.queued_no_agent": "No active agent — queued."}


class MessageType(enum.Enum):
    TEXT = "text"
    COMMAND = "command"


class MessageEvent:
    def __init__(self, text, message_type=MessageType.TEXT, source=None, allow_gateway_control=True):
        self.text, self.message_type, self.source = text, message_type, source

    def get_command(self):
        return self.text.split()[0][1:] if self.text.startswith("/") else None


class BasePlatformAdapter:
    """A busy session: a command is answered inline, as Hermes does."""

    def __init__(self, config, platform):
        self._message_handler = None

    def build_source(self, **kwargs):
        return types.SimpleNamespace(**kwargs)

    async def handle_message(self, event):
        if event.message_type == MessageType.COMMAND:
            await self._dispatch_inline_reply(event)
        else:
            await self._message_handler(event)

    async def _dispatch_inline_reply(self, event, *, log_cmd=None):
        content = self._unwrap_ephemeral(await self._message_handler(event))[0]
        if content:
            await self.send(event.source.chat_id, content)

    def _unwrap_ephemeral(self, response):
        return response, 0


class Gate:
    """Stands for approval.gate and approval.clarify_gateway: what is still being waited for."""

    def __init__(self):
        self.pending, self.resolved = set(), []

    def has_pending_request(self, session_key, request_id):
        return request_id in self.pending

    def resolve_gateway_approval(self, session_key, choice, request_id=None):
        self.resolved.append((choice, request_id))
        # As Hermes: without an id the oldest request of the session is taken.
        found = request_id if request_id else next(iter(self.pending), None)
        if found not in self.pending:
            return 0
        self.pending.remove(found)
        return 1

    def resolve_gateway_clarify(self, clarify_id, response):
        if clarify_id not in self.pending:
            return False
        self.pending.remove(clarify_id)
        return True


def module(name, **names):
    made = types.ModuleType(name)
    made.__dict__.update(names)
    return made


gate = Gate()
STUBS = {
    "agent": module("agent"),
    "agent.i18n": module("agent.i18n", t=lambda key, **_: ACKS[key]),
    "gateway": module("gateway"),
    "gateway.config": module("gateway.config", Platform=str, PlatformConfig=object),
    "gateway.platforms": module("gateway.platforms"),
    "gateway.platforms.base": module(
        "gateway.platforms.base", BasePlatformAdapter=BasePlatformAdapter, MessageEvent=MessageEvent,
        MessageType=MessageType, ProcessingOutcome=enum.Enum("ProcessingOutcome", "SUCCESS FAILURE"),
        SendResult=lambda **kwargs: types.SimpleNamespace(**kwargs)),
    "gateway.platforms.base_exec_approval": module("gateway.platforms.base_exec_approval", ExecApprovalPrompt=object),
    "approval": module("approval"),
    "approval.gate": module("approval.gate", has_pending_request=gate.has_pending_request,
                            resolve_gateway_approval=gate.resolve_gateway_approval),
    "approval.clarify_gateway": module("approval.clarify_gateway",
                                       resolve_gateway_clarify=gate.resolve_gateway_clarify,
                                       mark_awaiting_text=lambda cid: True),
}


def load(name):
    package = "hbc"
    if package not in sys.modules:
        spec = importlib.util.spec_from_file_location(package, PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
        sys.modules[package] = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sys.modules[package])
    return importlib.import_module(f"{package}.{name}")


with mock.patch.dict(sys.modules, STUBS):
    chat = load("chat")
    host = load("host")


class AdapterTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        patch = mock.patch.dict(sys.modules, STUBS)
        patch.start()
        self.addCleanup(patch.stop)
        gate.pending.clear()
        gate.resolved.clear()
        self.adapter = chat.PanelAdapter(None, "alpha", True)
        self.out = []
        self.adapter._emit = self.out.append

    def of(self, kind):
        return [m for m in self.out if m["type"] == kind]

    async def ask(self, request_id, command="rm -rf x"):
        gate.pending.add(request_id or "unnamed")
        await self.adapter._send_exec_approval_prompt(types.SimpleNamespace(
            chat_id="panel-c1", session_key="s", request_id=request_id, command=command, description="delete",
            choices=["once", "deny"]))
        if getattr(self.adapter, "_sweeper", None):
            self.addCleanup(self.adapter._sweeper.cancel)
        return self.of("chat_request")[-1]

    async def test_a_message_queued_behind_the_first_still_gets_its_reply(self):
        """Finding 2: what Hermes starts because of /steer must not inherit its silence."""
        jobs = []

        async def hermes(event):
            if event.get_command() != "steer":
                return None

            async def later(content):
                await asyncio.sleep(0)
                await self.adapter.send("panel-c1", content)

            # As with a turn still starting: Hermes queues the words, then confirms by itself.
            jobs.append(asyncio.create_task(later(ACKS["gateway.steer.queued_starting"])))
            jobs.append(asyncio.create_task(later("the reply to the second message")))
            return None

        self.adapter._message_handler = hermes
        await self.adapter._send_in("c1", "first", "1")
        await self.adapter._send_in("c1", "second", "2")
        await asyncio.gather(*jobs)
        self.assertEqual([m["text"] for m in self.of("chat_reply")], ["the reply to the second message"])

    async def test_the_answer_to_our_own_command_is_not_shown_but_a_turns_reply_is(self):
        async def acknowledges(event):
            return "Steer queued."

        self.adapter._message_handler = acknowledges
        await self.adapter._command("c1", "/steer (side panel) x")
        self.assertEqual(self.of("chat_reply"), [])

        async def runs_it(event):
            event.text = "x"  # Hermes found no run to steer and made the words a turn
            return "done"

        self.adapter._message_handler = runs_it
        await self.adapter._command("c1", "/steer x")
        self.assertEqual([m["text"] for m in self.of("chat_reply")], ["done"])

    async def test_an_expired_question_does_not_swallow_the_next_message(self):
        """Finding 3."""
        seen = []

        async def hermes(event):
            seen.append(event.text)

        self.adapter._message_handler = hermes
        await self.adapter.send_clarify("panel-c1", "Delete it?", [], "q1", "s")  # never pending: timed out
        await self.adapter._send_in("c1", "do NOT delete that", "1")
        self.assertEqual(seen, ["do NOT delete that"])
        self.assertEqual(self.of("chat_ack")[-1]["how"], "started")

    async def test_an_expired_request_is_removed_and_never_reported_as_allowed(self):
        """Finding 3."""
        card = await self.ask("r1")
        gate.pending.clear()
        self.adapter._answer(card["id"], "once")
        self.assertEqual(self.of("chat_request_done")[-1], {"type": "chat_request_done", "id": card["id"], "outcome": "expired"})
        card = await self.ask("r2")
        gate.pending.clear()
        for _ in range(30):
            if self.of("chat_request_done")[-1]["id"] == card["id"]:
                break
            await asyncio.sleep(0.1)
        self.assertEqual(self.of("chat_request_done")[-1], {"type": "chat_request_done", "id": card["id"], "outcome": "expired"})
        self.assertEqual(self.adapter._approvals, {})

    async def test_a_waiting_request_is_confirmed(self):
        card = await self.ask("r1")
        self.adapter._answer(card["id"], "once")
        self.assertEqual(self.of("chat_request_done")[-1]["outcome"], "allowed")

    async def test_an_answer_with_no_request_id_is_refused(self):
        """Finding 3."""
        card = await self.ask(None)
        self.adapter._answer(card["id"], "once")
        self.assertEqual(gate.resolved, [])
        self.assertEqual(self.of("chat_request_done")[-1]["outcome"], "expired")

    async def test_a_command_too_long_to_send_says_how_much_is_missing(self):
        """Finding 1."""
        card = await self.ask("r1", "x" * (chat.COMMAND_LIMIT + 5))
        self.assertEqual((card["cut"], card["allow"]), (5, False))

    async def test_the_adapter_reaches_a_loopback_host_only_with_the_key(self):
        """The Windows channel (ipc.py), as the gateway dials it."""
        base = scratch()
        self.addCleanup(shutil.rmtree, base, True)
        key, ipc, seen = b"k" * 64, chat.ipc, []
        (base / ipc.KEY_FILE).write_bytes(key)

        async def serve(reader, writer):
            nonce = json.loads(await reader.readline())["nonce"]
            writer.write((json.dumps({"type": "auth", "nonce": "m",
                                      "proof": ipc.proof(key, "host", port, nonce)}) + "\n").encode())
            seen.append(json.loads(await reader.readline() or b"{}"))
            writer.close()

        server = await asyncio.start_server(serve, ipc.LOOPBACK, 0)
        self.addCleanup(server.close)
        port = server.sockets[0].getsockname()[1]
        with mock.patch.object(chat, "home", lambda: base):
            _reader, writer = await chat.PanelAdapter._dial({"port": port})
            self.addCleanup(writer.close)
            for _ in range(100):
                if seen:
                    break
                await asyncio.sleep(0.01)
            self.assertEqual(seen, [{"type": "auth_ok", "proof": ipc.proof(key, "client", port, "m")}])
            (base / ipc.KEY_FILE).write_bytes(b"x" * 64)
            with self.assertRaises(ConnectionError):
                await chat.PanelAdapter._dial({"port": port})

    async def test_a_short_chat_key_is_refused_by_the_adapter(self):
        """Finding 5."""
        base = scratch()
        self.addCleanup(shutil.rmtree, base, True)
        (base / "chat.key").write_text("")
        connect = mock.AsyncMock(side_effect=AssertionError("connected with an empty key"))
        with mock.patch.object(chat, "home", lambda: base), mock.patch.object(chat.asyncio, "sleep", mock.AsyncMock()), \
             mock.patch.object(chat.PanelAdapter, "_dial", connect), \
             mock.patch.object(chat, "live_host", lambda: {"socket": "s", "browser": {"extensionVersion": chat.VERSION}}), \
             self.assertLogs(chat.logger, "WARNING"):
            self.assertFalse(await self.adapter._serve())


def scratch() -> Path:
    base = Path(os.environ.get("HB_TEST_TMP") or ROOT / ".testrun")
    base.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix="k-", dir=base))


class ChatKeyTest(unittest.TestCase):
    """Finding 5."""

    def setUp(self):
        self.base = scratch()
        self.addCleanup(shutil.rmtree, self.base, True)

    def test_the_key_file_never_exists_without_its_key(self):
        there = []
        real = host.secrets.token_hex

        def token(n):
            if n == 32:
                there.append((self.base / "chat.key").exists())
            return real(n)

        with mock.patch.object(host.secrets, "token_hex", token):
            key = host.shared_key(self.base)
        self.assertEqual(there, [False])
        self.assertEqual(len(key), 64)
        if os.name != "nt":
            self.assertEqual((self.base / "chat.key").stat().st_mode & 0o777, 0o600)
        self.assertEqual(host.shared_key(self.base), key)
        self.assertEqual(os.listdir(self.base), ["chat.key"])

    def test_a_short_key_gives_no_chat(self):
        for text in ("", "abc"):
            (self.base / "chat.key").write_text(text)
            with mock.patch("sys.stderr"):
                self.assertEqual(host.shared_key(self.base), b"", text)
            made = host.Host.__new__(host.Host)
            made.key, sent = b"", []
            made.to_client = lambda cid, message: sent.append(message)
            made.serve_chat(1, None, {"agent": "alpha", "nonce": "n"})
            self.assertEqual(sent, [])


if __name__ == "__main__":
    unittest.main()
