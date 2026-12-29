"""How Hermes reaches the native host on this computer.

macOS and Linux: a Unix socket in a folder only the user can enter. Windows, where Python has no
Unix sockets: a TCP port on 127.0.0.1 that any local program can dial, so both sides first prove
they can read the private key file `ipc.key`. The proof names the port, so it cannot be passed on
from another one. PAIRTAB_IPC=tcp makes a host use the second way anywhere (tests).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import socket
import sys
from pathlib import Path

LOOPBACK = "127.0.0.1"
KEY_FILE = "ipc.key"
HANDSHAKE_SECONDS = 10


def use_tcp() -> bool:
    return sys.platform == "win32" or os.environ.get("PAIRTAB_IPC") == "tcp"


def proof(key: bytes, role: str, port: int, nonce: str) -> str:
    return hmac.new(key, f"ipc-{role}:{port}:{nonce}".encode(), hashlib.sha256).hexdigest()


def read_key(base: Path) -> bytes:
    key = (base / KEY_FILE).read_bytes().strip()
    if len(key) < 64:
        raise ConnectionError(f"the key in {base / KEY_FILE} is too short: delete the file")
    return key


def _matches(given, expected: str) -> bool:
    return hmac.compare_digest(str(given).encode(), expected.encode())


def _line(message: dict) -> bytes:
    return (json.dumps(message) + "\n").encode()


# ── the dialling side ──

def hello(nonce: str) -> bytes:
    return _line({"type": "auth", "nonce": nonce})


def answer(key: bytes, port: int, nonce: str, challenge: bytes) -> bytes:
    """Our proof, once the host has given its own."""
    said = json.loads(challenge)
    if said.get("type") != "auth" or not _matches(said.get("proof"), proof(key, "host", port, nonce)):
        raise ConnectionError("what answered on that port could not prove it is our native host")
    return _line({"type": "auth_ok", "proof": proof(key, "client", port, str(said.get("nonce")))})


def address(info: dict) -> int:
    port = info.get("port")
    if not isinstance(port, int) or not 0 < port < 65536:
        raise ConnectionError("the native host named no usable port")
    return port


def connect(info: dict, base: Path) -> socket.socket:
    """A connected, authenticated socket to the host that wrote `info`."""
    if "socket" in info:
        sock = socket.socket(socket.AF_UNIX)
        try:
            sock.connect(info["socket"])
        except OSError:
            sock.close()
            raise
        return sock
    port, key, nonce = address(info), read_key(base), secrets.token_hex(16)
    sock = socket.create_connection((LOOPBACK, port), timeout=HANDSHAKE_SECONDS)
    try:
        sock.sendall(hello(nonce))
        challenge = b""
        while not challenge.endswith(b"\n"):
            data = sock.recv(4096)
            if not data or len(challenge) > 4096:
                raise ConnectionError("the native host ended the handshake")
            challenge += data
        sock.sendall(answer(key, port, nonce, challenge))
        sock.settimeout(None)
    except (OSError, ValueError, AttributeError):
        sock.close()
        raise ConnectionError("could not authenticate with the native host") from None
    return sock


# ── the host's side ──

def accept(sock: socket.socket, reader, key: bytes, port: int) -> bool:
    """Whether the program that dialled holds the key. Nothing else it says is read before."""
    sock.settimeout(HANDSHAKE_SECONDS)
    said = json.loads(reader.readline(4096))
    if said.get("type") != "auth":
        return False
    nonce = secrets.token_hex(16)
    sock.sendall(_line({"type": "auth", "nonce": nonce, "proof": proof(key, "host", port, str(said.get("nonce")))}))
    reply = json.loads(reader.readline(4096))
    if reply.get("type") != "auth_ok" or not _matches(reply.get("proof"), proof(key, "client", port, nonce)):
        return False
    sock.settimeout(None)
    return True
