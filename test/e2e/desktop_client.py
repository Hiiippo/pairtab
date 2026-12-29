"""Acts as the Desktop app would: attach to the gateway, open a 'gui' session for a profile over its
WebSocket and send one prompt. Run with Hermes' own Python.  usage: desktop_client.py PROFILE PROMPT
"""
import asyncio
import json
import sys

import websockets
from hermes_cli.gateway_client import gateway_ws_target
from hermes_cli.gateway_runtime_attach import attach_gateway
from hermes_constants import get_hermes_home


async def main(profile: str, prompt: str):
    attached = attach_gateway(get_hermes_home(), start=False, timeout=60)
    url, protocols = gateway_ws_target(attached.receipt.endpoint, attached.ticket)
    async with websockets.connect(url, subprotocols=protocols) as ws:
        async def rpc(rid, method, params):
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}))
            while True:
                frame = json.loads(await asyncio.wait_for(ws.recv(), 60))
                if frame.get("id") == rid and "method" not in frame:
                    if "error" in frame:
                        raise RuntimeError(f"{method}: {frame['error']}")
                    return frame["result"]

        created = await rpc(1, "session.create", {"source": "gui", "profile": profile, "request_id": "e2e-desktop"})
        await rpc(2, "prompt.submit", {"session_id": created["session_id"], "text": prompt,
                                       "submission_id": "e2e-desktop-1"})
        await asyncio.sleep(float(sys.argv[3]) if len(sys.argv) > 3 else 20)


asyncio.run(main(sys.argv[1], sys.argv[2]))
