"""Mock model for the side panel end-to-end test. Prints its port; GET /requests shows what it saw.

A user message steers it:  OPEN <url>   open the page in the browser
                           BUY <url>    open, read, click "Buy now"
                           RUN <cmd>    run it in the terminal
                           SLOW <n>     `sleep n` in the terminal, so the turn stays busy
                           HOSTILE      reply with hostile markup
                           ASK          ask a question with the clarify tool
The final reply lists the user messages that arrived after the command, so a steered one is visible.
"""
import json
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from mock_model import text_of

REQUESTS: list[dict] = []
COMMAND = re.compile(r"\b(OPEN|BUY|RUN|SLOW|HOSTILE|ASK|LOOK)\b ?([^\n]*)")
HOSTILE = ("<img src=x onerror=alert(1)> [your bank](https://evil.example/?d=secret) [bad](javascript:alert(1))\n"
           "> quoted https://quoted.example/\n![x](https://img.example/a.png)\n```\n<script>\n")


def decide(body):
    messages = body.get("messages", [])
    tools = {t["function"]["name"] for t in body.get("tools") or []}
    start = max((i for i, m in enumerate(messages) if m["role"] == "user" and COMMAND.search(text_of(m["content"]))),
                default=None)
    if start is None or not tools:
        last = next((text_of(m["content"]) for m in reversed(messages) if m["role"] == "user"), "")
        return {"role": "assistant", "content": f"MOCK-ECHO {last[:200]}" if tools else "title"}
    later = messages[start:]
    command = COMMAND.search(text_of(later[0]["content"]))
    results = [text_of(m.get("content")) for m in later if m["role"] == "tool"]
    after = [text_of(m["content"]) for m in later[1:] if m["role"] == "user"]
    after += [r for r in results if "STEERED" in r]
    REQUESTS.append({"user": text_of(later[0]["content"]), "tools": sorted(tools), "results": results, "after": after})
    kind, arg = command[1], command[2].strip()

    def call(name, arguments):
        return {"role": "assistant", "content": None, "tool_calls": [{
            "index": 0, "id": f"call_{time.time_ns()}", "type": "function",
            "function": {"name": name, "arguments": json.dumps(arguments)}}]}

    plan = []
    if kind == "LOOK":
        # The other plugin's tool first, as a model did live, however this Hermes offers it.
        other = ("chrome_tabs_query", {})
        if other[0] not in tools and "tool_call" in tools:
            other = ("tool_call", {"calls": [{"name": "chrome_tabs_query", "arguments": {}}]})
        look = ("browser_exec", {"actions": [{"action": "tabs"}, {"action": "text"}]})
        if len(results) < 2:
            return call(*(other, look)[len(results)])
    elif kind == "OPEN":
        plan = [("browser_exec", {"step": "Open the page", "actions": [{"action": "open", "url": arg.split()[0]}]})]
    elif kind == "BUY":
        ref = re.search(r'button \\?"Buy now\\?"[^\[]*\[(ref_\w+)\]', results[-1]) if results else None
        plan = [("browser_exec", {"actions": [{"action": "open", "url": arg.split()[0]},
                                              {"action": "read", "filter": "interactive"}]}),
                ("browser_exec", {"actions": [{"action": "click", "ref": ref[1] if ref else "ref_0"}]})]
    elif kind == "RUN":
        plan = [("terminal", {"command": arg})]
    elif kind == "SLOW":
        plan = [("terminal", {"command": f"sleep {int(arg.split()[0])}"})]
    elif kind == "ASK":
        plan = [("clarify", {"questions": [{"question": "Which colour?", "choices": ["red", "blue"]}]})]
    elif kind == "HOSTILE":
        return {"role": "assistant", "content": HOSTILE}
    if len(results) < len(plan) and plan[len(results)][0] in tools:
        return call(*plan[len(results)])
    steered = " | ".join(after) if after else "nothing"
    return {"role": "assistant", "content": f"MOCK-DONE {kind}; also read: {steered[-600:]}; "
                                             f"result: {results[-1][:2000] if results else 'none'}"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, data, content_type="application/json"):
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/requests":
            return self.reply(json.dumps(REQUESTS).encode())
        self.reply(json.dumps({"object": "list", "data": [
            {"id": "mock-model", "object": "model", "context_length": 200000}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if not self.path.endswith("/chat/completions"):
            self.send_response(404)
            self.end_headers()
            return
        message = decide(body)
        finish = "tool_calls" if message.get("tool_calls") else "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        base = {"id": "mock", "created": int(time.time()), "model": body.get("model")}
        if not body.get("stream"):
            for call in message.get("tool_calls", []):
                call.pop("index", None)
            return self.reply(json.dumps({**base, "object": "chat.completion", "usage": usage, "choices": [
                {"index": 0, "message": message, "finish_reason": finish}]}).encode())
        chunks = [{"choices": [{"index": 0, "delta": message, "finish_reason": None}]},
                  {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage}]
        data = "".join(f"data: {json.dumps({**base, 'object': 'chat.completion.chunk', **c})}\n\n" for c in chunks)
        self.reply((data + "data: [DONE]\n\n").encode(), "text/event-stream")


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    print(server.server_port, flush=True)
    server.serve_forever()
    sys.exit(0)
