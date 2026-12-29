"""Mock OpenAI-compatible model for the Hermes end-to-end test. Records what each request offered.

The last user message steers it:  OPEN <url>   open the page and take a screenshot
                                  BUY <url>    open, read, click the "Buy now" ref
"""
import json
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REQUESTS: list[dict] = []


def text_of(content):
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
    return content or ""


def decide(body):
    messages = body.get("messages", [])
    tools = {t["function"]["name"]: t["function"] for t in body.get("tools") or []}
    users = [text_of(m["content"]) for m in messages if m["role"] == "user"]
    results = [text_of(m.get("content")) for m in messages if m["role"] == "tool"]
    images = sum(p.get("type") == "image_url" for m in messages if isinstance(m.get("content"), list) for p in m["content"])
    system = " ".join(text_of(m["content"]) for m in messages if m["role"] == "system")
    REQUESTS.append({"user": users[-1] if users else "", "tools": sorted(tools), "results": results, "images": images,
                     "description": tools.get("browser_exec", {}).get("description", ""), "system": system})
    prompt = users[-1] if users else ""
    done = {"role": "assistant", "content": "MOCK-DONE"}
    command = re.search(r"\b(OPEN|BUY) (http\S+)", prompt)
    if not command or "browser_exec" not in tools:
        return done
    kind, url = command[1], command[2]
    if kind == "OPEN":
        plan = [{"step": "Open and look", "actions": [{"action": "open", "url": url}, {"action": "screenshot"}]}]
    else:
        ref = re.search(r'button \\?"Buy now\\?"[^\[]*\[(ref_\w+)\]', results[-1]) if results else None
        plan = [{"actions": [{"action": "open", "url": url}, {"action": "read", "filter": "interactive"}]},
                {"actions": [{"action": "click", "ref": ref[1] if ref else "ref_0"}]}]
    if len(results) >= len(plan):
        return done
    return {"role": "assistant", "content": None, "tool_calls": [
        {"index": 0, "id": f"call_{time.time_ns()}", "type": "function",
         "function": {"name": "browser_exec", "arguments": json.dumps(plan[len(results)])}}]}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, data, content_type="application/json"):
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply(json.dumps({"object": "list", "data": [
            {"id": name, "object": "model", "context_length": 200000} for name in ("mock-model", "mock-blind")]}).encode())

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
            self.reply(json.dumps({**base, "object": "chat.completion", "usage": usage, "choices": [
                {"index": 0, "message": message, "finish_reason": finish}]}).encode())
            return
        chunks = [{"choices": [{"index": 0, "delta": message, "finish_reason": None}]},
                  {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage}]
        data = "".join(f"data: {json.dumps({**base, 'object': 'chat.completion.chunk', **c})}\n\n" for c in chunks)
        self.reply((data + "data: [DONE]\n\n").encode(), "text/event-stream")


def serve() -> ThreadingHTTPServer:
    import threading

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
