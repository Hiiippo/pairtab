"""Native messaging host. Chrome starts it when the extension connects.

It relays messages between Hermes (over a private Unix socket; on Windows an authenticated port
on 127.0.0.1, see ipc.py) and the extension (over stdin/stdout) and writes the audit log. It
starts no programs, listens nowhere else and reads no files besides its own log, run folder and
keys. Standard library only, Python 3.9+.

A client is either a browser client (`hello`, tool calls) or a side panel chat adapter
(`chat_hello`, both sides prove they can read the chat key), never both. Nothing one client
sends is ever passed to another client.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import socket
import struct
import sys
import threading
import time
from pathlib import Path

# The launcher runs this file with -I, which leaves its folder off the import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ipc  # noqa: E402
import osplat  # noqa: E402

VERSION = "0.10.3"
CHUNK_CHARS = 256 * 1024
FRAME_LIMIT = 1024 * 1024 - 1024  # Chrome drops messages over 1 MB from a host
LINE_LIMIT = 32 * 1024 * 1024
AUDIT_ROTATE = 5 * 1024 * 1024
AUDIT_KEYS = ("agent", "actor", "session", "site", "action", "label", "class", "result", "approval", "textLength", "raised")


home = osplat.browser_home


def private_dir(path: Path) -> Path:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    # Windows: the folder's access list is set by the installer and checked by the doctor.
    if path.is_symlink() or not osplat.WINDOWS and info.st_uid != os.getuid():
        raise SystemExit(f"{path} is not a private folder of this user")
    os.chmod(path, 0o700)
    return path


def shared_key(base: Path, name: str = "chat.key") -> bytes:
    """A key shared with this user's Hermes, or nothing if the file does not hold a whole one."""
    path = base / name
    if not path.exists():
        # Written aside and linked into place, so no other host can ever read half a key.
        tmp = base / f"{name}.{os.getpid()}.{secrets.token_hex(4)}"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w") as handle:
                handle.write(secrets.token_hex(32))
            os.link(tmp, path)
        except FileExistsError:
            pass  # another host was first
        finally:
            tmp.unlink()
    os.chmod(path, 0o600)
    key = path.read_bytes().strip()
    if len(key) < 64:
        print(f"the key in {path} is too short and cannot be used: delete the file", file=sys.stderr)
        return b""
    return key


def proof(key: bytes, role: str, nonce: str) -> str:
    return hmac.new(key, f"{role}:{nonce}".encode(), hashlib.sha256).hexdigest()


class Host:
    def __init__(self) -> None:
        self.run = private_dir(private_dir(home()) / "run")
        self.key = shared_key(home())
        self.tcp = ipc.use_tcp()
        self.ipc_key = shared_key(home(), ipc.KEY_FILE) if self.tcp else b""
        if self.tcp and not self.ipc_key:
            raise SystemExit("Without a whole ipc.key nothing could be authenticated.")
        self.port = 0
        self.logs = private_dir(home() / "logs")
        self.clients: dict[int, socket.socket] = {}
        self.opened: set[int] = set()
        self.next_cid = 1
        self.out_lock = threading.Lock()
        self.client_lock = threading.Lock()
        self.chunk_id = 0
        self.audit_failed = False
        self.socket_path = self.run / f"{os.getpid()}.sock"
        self.info_path = self.run / f"{os.getpid()}.json"
        self.info = {"pid": os.getpid(), "startedAt": int(time.time() * 1000),
                     "hostVersion": VERSION, "testMode": os.environ.get("HB_TEST_MODE") == "1"}
        for stale in self.run.iterdir():
            if stale.stem.isdigit() and not osplat.alive(int(stale.stem)):
                try:
                    stale.unlink(missing_ok=True)
                except OSError:
                    pass  # Windows: someone is reading it

    # ── towards the extension ──

    def frame(self, text: str) -> None:
        body = text.encode("utf-8")
        with self.out_lock:
            sys.stdout.buffer.write(struct.pack("=I", len(body)) + body)
            sys.stdout.buffer.flush()

    def to_extension(self, message: dict) -> None:
        # ASCII only, so characters and bytes are the same count and chunks stay under the limit.
        text = json.dumps(message)
        if len(text) < FRAME_LIMIT:
            self.frame(text)
            return
        with self.client_lock:
            self.chunk_id += 1
            chunk_id = str(self.chunk_id)
        total = -(-len(text) // CHUNK_CHARS)
        for i in range(total):
            self.frame(json.dumps({"t": "chunk", "id": chunk_id, "i": i, "n": total,
                                   "d": text[i * CHUNK_CHARS:(i + 1) * CHUNK_CHARS]}))

    def write_info(self) -> None:
        tmp = self.info_path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as handle:
            json.dump(self.info, handle)
        for attempt in range(50):
            try:
                os.replace(tmp, self.info_path)
                return
            except PermissionError:  # Windows: a client has the old one open for a moment
                if attempt == 49:
                    raise
                time.sleep(0.02)

    def audit(self, entry: dict) -> None:
        path = self.logs / "audit.jsonl"
        try:
            if path.stat().st_size > AUDIT_ROTATE:
                os.replace(path, path.with_suffix(".jsonl.1"))
        except OSError:
            pass  # not there yet, or (Windows) open in another program: rotated another time
        line = {"time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                **{k: entry[k] for k in AUDIT_KEYS if entry.get(k) is not None}}
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(line, ensure_ascii=False) + "\n")
        except OSError as exc:  # a full disk, say: the agents stay connected and the owner is told
            if not self.audit_failed:
                self.audit_failed = True
                print(f"the audit log cannot be written: {exc}", file=sys.stderr)
                self.to_extension({"t": "audit_failed", "reason": exc.strerror or type(exc).__name__})
        else:
            self.audit_failed = False

    def on_extension(self, message: dict) -> None:
        kind = message.get("t")
        if kind == "msg":
            self.to_client(message["cid"], message["msg"])
        elif kind == "info":
            self.info["browser"] = message["browser"]
            self.write_info()
        elif kind == "audit":
            self.audit(message["entry"])

    # ── towards Hermes ──

    def to_client(self, cid: int, message: dict) -> None:
        with self.client_lock:
            sock = self.clients.get(cid)
        if sock:
            try:
                sock.sendall((json.dumps(message) + "\n").encode("utf-8"))
            except OSError:
                pass  # its reader thread notices and cleans up

    def serve_chat(self, cid: int, reader, hello: dict) -> None:
        agent, nonce = hello.get("agent"), secrets.token_hex(16)
        if not self.key or not isinstance(agent, str) or not 0 < len(agent) <= 80:
            return
        self.to_client(cid, {"type": "chat_challenge", "nonce": nonce,
                             "proof": proof(self.key, "host", str(hello.get("nonce")))})
        answer = json.loads(reader.readline(4096))
        if answer.get("type") != "chat_auth" or not hmac.compare_digest(
                str(answer.get("proof")).encode(), proof(self.key, "adapter", nonce).encode()):
            return
        self.opened.add(cid)
        self.to_extension({"t": "chat", "cid": cid, "msg": {"type": "chat_agent", "agent": agent}})
        while True:
            line = reader.readline(LINE_LIMIT)
            if not line.endswith(b"\n"):
                return
            message = json.loads(line)
            if str(message.get("type")).startswith("chat_") and message.get("type") != "chat_agent":
                self.to_extension({"t": "chat", "cid": cid, "msg": message})

    def serve_client(self, cid: int, sock: socket.socket) -> None:
        try:
            with sock.makefile("rb") as reader:
                if self.tcp and not ipc.accept(sock, reader, self.ipc_key, self.port):
                    return
                while True:
                    line = reader.readline(LINE_LIMIT)
                    if not line.endswith(b"\n"):
                        break
                    message = json.loads(line)
                    kind = message.get("type")
                    if kind == "chat_hello":
                        if cid not in self.opened:
                            self.serve_chat(cid, reader, message)
                        break
                    if kind == "info":
                        self.to_client(cid, {"type": "info", "id": message.get("id"), "info": self.info})
                    elif kind == "hello":
                        self.opened.add(cid)
                        self.to_extension({"t": "open", "cid": cid, "msg": message})
                    elif cid not in self.opened:
                        self.to_client(cid, {"type": "error", "id": message.get("id"), "error": "Send hello first."})
                    else:
                        self.to_extension({"t": "msg", "cid": cid, "msg": message})
        except (OSError, ValueError, AttributeError):
            pass
        finally:
            with self.client_lock:
                self.clients.pop(cid, None)
            sock.close()
            if cid in self.opened:
                self.opened.discard(cid)
                try:
                    self.to_extension({"t": "close", "cid": cid})
                except OSError:
                    pass

    def accept(self, server: socket.socket) -> None:
        while True:
            sock, _ = server.accept()
            with self.client_lock:
                cid, self.next_cid = self.next_cid, self.next_cid + 1
                self.clients[cid] = sock
            threading.Thread(target=self.serve_client, args=(cid, sock), daemon=True).start()

    def main(self) -> None:
        os.umask(0o077)
        if osplat.WINDOWS:
            import msvcrt

            # Text mode would turn every newline byte of a message into two.
            msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
            msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
        if self.tcp:
            server = socket.socket()
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):  # Windows: no other program may share the port
                server.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            server.bind((ipc.LOOPBACK, 0))
            self.port = self.info["port"] = server.getsockname()[1]
        else:
            self.socket_path.unlink(missing_ok=True)
            server = socket.socket(socket.AF_UNIX)
            server.bind(str(self.socket_path))
            os.chmod(self.socket_path, 0o600)
            self.info["socket"] = str(self.socket_path)
        server.listen(32)
        self.write_info()
        threading.Thread(target=self.accept, args=(server,), daemon=True).start()
        self.to_extension({"t": "host", "info": self.info})
        stream = sys.stdin.buffer
        try:
            while True:
                header = stream.read(4)
                if len(header) < 4:
                    break  # the browser closed the port
                body = stream.read(struct.unpack("=I", header)[0])
                try:
                    self.on_extension(json.loads(body))
                except (ValueError, KeyError, TypeError) as exc:
                    print(f"bad message from the extension: {exc}", file=sys.stderr)
        finally:
            self.socket_path.unlink(missing_ok=True)
            self.info_path.unlink(missing_ok=True)


if __name__ == "__main__":
    import signal

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    Host().main()
