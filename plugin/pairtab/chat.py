"""The side panel as a Hermes platform: the documented `register_platform` adapter.

The adapter dials the native host's private channel (it listens nowhere and starts no program), proves
it can read the chat key, and then carries the owner's panel messages into gateway sessions.

What a panel message can never do: it is sent with `allow_gateway_control=False`, so it is never a
command and never answers an approval. Approvals have their own message, sent by a button.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import re
import secrets
from collections import deque

from agent.i18n import t
from gateway.config import Platform, PlatformConfig
from gateway.platforms.base import BasePlatformAdapter, MessageEvent, MessageType, ProcessingOutcome, SendResult
from gateway.platforms.base_exec_approval import ExecApprovalPrompt

from . import ipc, panel
from .bridge import VERSION, home, live_host
from .configure import PLATFORM, approvals_mode, chosen

logger = logging.getLogger(__name__)

TEXT_LIMIT = 20_000
COMMAND_LIMIT = 8000
CONVERSATION = re.compile(r"[a-z0-9-]{1,40}")
HINT = (
    "You are talking with the owner in the side panel of their browser. Plain text, short paragraphs, lists, "
    "`code` and links are shown; tables, images and HTML are not. Put words copied from a web page in a "
    "> quote. You cannot send files here. " + panel.RULES)

# The two answers Hermes sends by itself, after queueing, for a /steer it could not deliver at once.
_QUEUED_ACKS = ("gateway.steer.queued_starting", "gateway.steer.queued_no_agent")


def proof(key: bytes, role: str, nonce: str) -> str:
    return hmac.new(key, f"{role}:{nonce}".encode(), hashlib.sha256).hexdigest()


class PanelAdapter(BasePlatformAdapter):
    # The only sender is the owner: the extension takes messages from its own side panel and
    # nowhere else, and the channel is this user's private socket.
    authorization_is_upstream = True
    SUPPORTS_MESSAGE_EDITING = False

    def __init__(self, config: PlatformConfig, agent: str, allowed: bool):
        super().__init__(config, Platform(PLATFORM))
        self.agent, self.allowed = agent, allowed
        self._task: asyncio.Task | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._jobs: set[asyncio.Task] = set()
        self._busy: set[str] = set()
        self._stopped: set[str] = set()
        self._approvals: dict[str, tuple[str, str, str | None, dict]] = {}  # id: conversation, session, request, card
        self._questions: dict[str, tuple[str, dict]] = {}  # clarify id: conversation, card
        self._unsent: deque[dict] = deque(maxlen=100)
        self._sweeper: asyncio.Task | None = None

    # ── the channel ──

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        if self.allowed and (not self._task or self._task.done()):
            self._task = asyncio.get_running_loop().create_task(self._run())
        self._mark_connected()
        return True

    async def disconnect(self) -> None:
        if self._sweeper:
            self._sweeper.cancel()
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
        self._task = None
        self._mark_disconnected()

    async def _run(self) -> None:
        delay = 0.2
        while True:
            try:
                if await self._serve():
                    delay = 0.2
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("pairtab chat: %s", exc)
            finally:
                if self._writer:
                    self._writer.close()
                    self._writer = None
            await asyncio.sleep(delay)
            delay = min(delay * 2, 5)

    async def _serve(self) -> bool:
        host = live_host()
        if not host:
            return False
        theirs = str(host.get("browser", {}).get("extensionVersion", ""))
        if theirs.split(".")[:2] != VERSION.split(".")[:2]:
            logger.warning("pairtab chat: extension %s does not match plugin %s", theirs, VERSION)
            await asyncio.sleep(30)
            return False
        key = (home() / "chat.key").read_bytes().strip()
        if len(key) < 64:
            logger.warning("pairtab chat: the chat key is too short to use; delete %s", home() / "chat.key")
            await asyncio.sleep(30)
            return False
        reader, writer = await self._dial(host)
        try:
            nonce = secrets.token_hex(16)
            writer.write(self._line({"type": "chat_hello", "agent": self.agent, "nonce": nonce}))
            challenge = json.loads(await asyncio.wait_for(reader.readline(), 15))
            if not hmac.compare_digest(str(challenge.get("proof")), proof(key, "host", nonce)):
                logger.warning("pairtab chat: the host could not prove it has the chat key")
                return False
            writer.write(self._line({"type": "chat_auth", "proof": proof(key, "adapter", str(challenge["nonce"]))}))
            self._writer = writer
            self._tell_mode()
            # Anything still unanswered is asked again; an old answer is never replayed.
            for conversation in self._busy:
                self._emit({"type": "chat_state", "conversation": conversation, "state": "working"})
            for _conv, _session, _request, card in self._approvals.values():
                self._emit(card)
            for _conv, card in self._questions.values():
                self._emit(card)
            while self._unsent:
                self._emit(self._unsent.popleft())
            while line := await reader.readline():
                message = json.loads(line)
                job = asyncio.get_running_loop().create_task(self._receive(message))
                self._jobs.add(job)
                job.add_done_callback(self._jobs.discard)
            return True
        finally:
            writer.close()

    @staticmethod
    async def _dial(host: dict) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        """The host's Unix socket, or its loopback port with both sides proven (see ipc.py)."""
        limit = 4 * 1024 * 1024
        if "socket" in host:
            return await asyncio.open_unix_connection(host["socket"], limit=limit)
        port, key, nonce = ipc.address(host), ipc.read_key(home()), secrets.token_hex(16)
        reader, writer = await asyncio.open_connection(ipc.LOOPBACK, port, limit=limit)
        try:
            writer.write(ipc.hello(nonce))
            challenge = await asyncio.wait_for(reader.readline(), ipc.HANDSHAKE_SECONDS)
            writer.write(ipc.answer(key, port, nonce, challenge))
        except BaseException:
            writer.close()
            raise
        return reader, writer

    def _tell_mode(self) -> None:
        """So the panel can say when commands run without a card. Read, never written."""
        self._emit({"type": "chat_mode", "approvals": approvals_mode()})

    @staticmethod
    def _line(message: dict) -> bytes:
        return (json.dumps(message) + "\n").encode()

    def _emit(self, message: dict) -> None:
        if self._writer and not self._writer.is_closing():
            self._writer.write(self._line(message))
        elif message["type"] in ("chat_reply", "chat_state", "chat_request_done"):
            self._unsent.append(message)

    # ── from the panel ──

    async def _receive(self, message: dict) -> None:
        try:
            kind = message.get("type")
            if kind == "chat_refused":
                logger.warning("pairtab chat: the browser refused this agent: %s", message.get("error"))
                return
            if kind == "chat_answer":
                self._answer(str(message.get("id")), message.get("choice"))
                return
            conversation = str(message.get("conversation") or "")
            if not CONVERSATION.fullmatch(conversation):
                return
            if kind == "chat_send":
                text = message.get("text")
                if isinstance(text, str) and text.strip():
                    self._tell_mode()  # it may have changed since the adapter connected
                    panel.note(conversation, message.get("tab"))
                    await self._send_in(conversation, text[:TEXT_LIMIT], str(message.get("id")))
            elif kind == "chat_stop":
                await self._stop(conversation)
        except Exception:
            logger.exception("pairtab chat: could not handle a panel message")
            conversation = str(message.get("conversation") or "")
            self._busy.discard(conversation)
            self._emit({"type": "chat_state", "conversation": conversation, "state": "error",
                        "detail": "Hermes could not take the message. See the gateway log."})

    def toolsets_for_source(self, source):
        return panel.toolsets()

    def _source(self, conversation: str):
        return self.build_source(chat_id=f"panel-{conversation}", chat_name="Side panel", chat_type="dm",
                                 user_id="owner", user_name="Owner")

    def _is_busy(self, conversation: str) -> bool:
        if conversation in self._busy:
            return True
        # A queued follow-up can run without telling the adapter; a plain message then would interrupt it.
        return self._gateway_runs(self._source(conversation))

    def _gateway_runs(self, source) -> bool:
        runner = getattr(self, "gateway_runner", None)
        check = getattr(runner, "_is_session_running", None)
        key = getattr(runner, "_session_key_for_source", None)
        return bool(check and key and check(key(source)))

    async def _command(self, conversation: str, text: str) -> None:
        """A command built here, from the Stop button or a message to a busy agent, never from typed text."""
        event = MessageEvent(text=text, message_type=MessageType.COMMAND, source=self._source(conversation))
        event._pairtab_command = True
        await self.handle_message(event)

    async def _dispatch_inline_reply(self, event: MessageEvent, *, log_cmd=None) -> None:
        """Hermes' acknowledgement of our own command is not part of the conversation. Only that
        one answer is dropped: a turn Hermes starts because of the command replies as usual."""
        if not getattr(event, "_pairtab_command", False):
            await super()._dispatch_inline_reply(event, log_cmd=log_cmd)
            return
        response = await self._message_handler(event)
        # No longer a command: Hermes ran the words as a turn of their own, and this is its reply.
        if not event.get_command():
            content = self._unwrap_ephemeral(response)[0]
            if content:
                await self.send(event.source.chat_id, content)

    async def _send_in(self, conversation: str, text: str, message_id: str) -> None:
        from approval.clarify_gateway import resolve_gateway_clarify

        for asked in [cid for cid, (conv, _card) in self._questions.items() if conv == conversation]:
            self._questions.pop(asked)
            answered = resolve_gateway_clarify(asked, text)
            self._emit({"type": "chat_request_done", "id": asked})
            # False: nobody is waiting any more, so this is a message like any other.
            if answered:
                self._emit({"type": "chat_ack", "id": message_id, "how": "answer"})
                return
        if self._is_busy(conversation):
            # Read after the current step. If the turn is only starting, or just ended, Hermes queues
            # the rest as a message of its own that may run commands: the lead-in means what was
            # typed can never start one, or be a bare "yes".
            self._emit({"type": "chat_ack", "id": message_id, "how": "after_step"})
            await self._command(conversation, f"/steer (side panel) {text}")
            return
        self._stopped.discard(conversation)
        self._busy.add(conversation)
        self._emit({"type": "chat_ack", "id": message_id, "how": "started"})
        self._emit({"type": "chat_state", "conversation": conversation, "state": "working"})
        await self.handle_message(MessageEvent(text=text, message_type=MessageType.TEXT,
                                               source=self._source(conversation), allow_gateway_control=False))

    async def _stop(self, conversation: str) -> None:
        self._stopped.add(conversation)
        for aid in [a for a, entry in self._approvals.items() if entry[0] == conversation]:
            self._answer(aid, "deny")
        for cid in [c for c, entry in self._questions.items() if entry[0] == conversation]:
            self._questions.pop(cid)
            self._emit({"type": "chat_request_done", "id": cid})
        await self._command(conversation, "/stop")
        self._busy.discard(conversation)
        self._emit({"type": "chat_state", "conversation": conversation, "state": "stopped"})

    def _answer(self, request_id: str, choice) -> None:
        """A button's answer. The panel is told what became of it, so nothing is recorded as
        allowed unless Hermes was still waiting for it."""
        entry = self._approvals.get(request_id)
        if entry and (choice not in ("once", "deny") or choice == "once" and not entry[3]["allow"]):
            return
        outcome = "expired"
        if entry:
            from approval.gate import resolve_gateway_approval

            _conversation, session_key, request, _card = self._approvals.pop(request_id)
            # Without its request id an answer could land on another request: refuse it.
            if request and resolve_gateway_approval(session_key, choice, request_id=request):
                outcome = "allowed" if choice == "once" else "denied"
        self._emit({"type": "chat_request_done", "id": request_id, "outcome": outcome})

    def _expire(self) -> None:
        """Removes the cards of requests Hermes no longer waits for (timed out or withdrawn)."""
        if not self._approvals:
            return
        from approval.gate import has_pending_request

        for aid, (_conversation, session_key, request, _card) in list(self._approvals.items()):
            if not has_pending_request(session_key, request):
                del self._approvals[aid]
                self._emit({"type": "chat_request_done", "id": aid, "outcome": "expired"})

    async def _sweep(self) -> None:
        while self._approvals:
            await asyncio.sleep(1)
            self._expire()

    # ── from Hermes ──

    @staticmethod
    def _conversation(chat_id: str) -> str:
        return str(chat_id).removeprefix("panel-")

    async def send(self, chat_id: str, content: str, reply_to=None, metadata=None) -> SendResult:
        message_id = secrets.token_hex(8)
        conversation = self._conversation(chat_id)
        if content in [t(key) for key in _QUEUED_ACKS]:
            return SendResult(success=True, message_id=message_id)
        if conversation not in self._stopped and content:
            self._emit({"type": "chat_reply", "conversation": conversation, "text": content[:TEXT_LIMIT * 4]})
        return SendResult(success=True, message_id=message_id)

    async def send_typing(self, chat_id: str, metadata=None) -> None:
        return None

    async def get_chat_info(self, chat_id: str) -> dict:
        return {"name": "Side panel", "type": "dm"}

    async def _send_exec_approval_prompt(self, prompt: ExecApprovalPrompt) -> SendResult:
        """Hermes' documented hook for native approval buttons. The panel offers Deny and Allow once
        only, and Deny only when the command cannot be shown whole."""
        aid = f"a_{secrets.token_hex(8)}"
        conversation = self._conversation(prompt.chat_id)
        command = str(prompt.command)
        card = {"type": "chat_request", "conversation": conversation, "id": aid, "kind": "command",
                "command": command[:COMMAND_LIMIT], "why": str(prompt.description)[:600],
                "allow": "once" in prompt.choices and len(command) <= COMMAND_LIMIT}
        if len(command) > COMMAND_LIMIT:
            card["cut"] = len(command) - COMMAND_LIMIT
        self._approvals[aid] = (conversation, prompt.session_key, prompt.request_id, card)
        self._emit(card)
        if not self._sweeper or self._sweeper.done():
            self._sweeper = asyncio.get_running_loop().create_task(self._sweep())
        return SendResult(success=True, message_id=aid)

    async def send_clarify(self, chat_id: str, question: str, choices, clarify_id: str, session_key: str,
                           metadata=None) -> SendResult:
        from approval.clarify_gateway import mark_awaiting_text

        mark_awaiting_text(clarify_id)
        conversation = self._conversation(chat_id)
        text = str(question)
        if choices:
            text += "\n\n" + "\n".join(f"{n}. {choice}" for n, choice in enumerate(choices, 1))
        card = {"type": "chat_reply", "conversation": conversation, "text": text}
        self._questions[clarify_id] = (conversation, card)
        self._emit(card)
        return SendResult(success=True, message_id=clarify_id)

    async def on_processing_start(self, event: MessageEvent) -> None:
        if event.get_command():
            return
        conversation = self._conversation(event.source.chat_id)
        self._busy.add(conversation)
        self._emit({"type": "chat_state", "conversation": conversation, "state": "working"})

    async def on_processing_complete(self, event: MessageEvent, outcome: ProcessingOutcome) -> None:
        if event.get_command():
            return
        conversation = self._conversation(event.source.chat_id)
        if self._gateway_runs(event.source):
            return  # a follow-up is running
        self._busy.discard(conversation)
        for cid in [c for c, entry in self._questions.items() if entry[0] == conversation]:
            self._questions.pop(cid)
        if conversation in self._stopped:
            state = "stopped"
        else:
            state = "error" if outcome == ProcessingOutcome.FAILURE else "idle"
        self._emit({"type": "chat_state", "conversation": conversation, "state": state})


def register(ctx, agent_name) -> None:
    """A profile takes part only when its config enables `platforms.pairtab`."""
    ctx.register_platform(
        name=PLATFORM, label="PairTab side panel",
        adapter_factory=lambda config: PanelAdapter(config, agent_name(), chosen()),
        check_fn=lambda: True, is_connected=lambda config: chosen(),
        max_message_length=TEXT_LIMIT * 4, display_tier="minimal", platform_hint=HINT, emoji="🌐")
