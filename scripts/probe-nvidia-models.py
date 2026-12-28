"""Probe every chat model visible to an NVIDIA API key for tool calling.

Usage: pass the key on stdin, never as an argument or in a file, e.g.
  printf %s "$NVIDIA_API_KEY" | python3 scripts/probe-nvidia-models.py
Lists models for the key, filters out embedding/rerank/guard-type models,
then sends each remaining candidate one tool-calling request in parallel
(5 workers, 25s timeout) and prints results fastest first.
"""
import sys, json, urllib.request, urllib.error, time, concurrent.futures

key = sys.stdin.read().strip()
assert key.startswith("nvapi-"), "pass NVIDIA key on stdin"

def get_models():
    req = urllib.request.Request(
        "https://integrate.api.nvidia.com/v1/models",
        headers={"Authorization": "Bearer " + key},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return [m["id"] for m in json.load(r).get("data", [])]

SKIP = ("embed", "rerank", "clip", "detector", "guard", "gliner", "retriever", "parse", "transcribe")
models = [m for m in get_models() if not any(s in m for s in SKIP)]
print(f"chat candidates: {len(models)}", flush=True)

tool = {
    "type": "function",
    "function": {
        "name": "get_order",
        "description": "Get order by id",
        "parameters": {
            "type": "object",
            "properties": {"order_id": {"type": "integer"}},
            "required": ["order_id"],
        },
    },
}

def probe(m):
    body = json.dumps({
        "model": m,
        "messages": [{"role": "user", "content": "Use get_order for order 1041."}],
        "tools": [tool],
        "tool_choice": "auto",
        "max_tokens": 128,
        "temperature": 0,
    }).encode()
    req = urllib.request.Request(
        "https://integrate.api.nvidia.com/v1/chat/completions",
        data=body,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            d = json.load(r)
            code = r.status
        msg = d["choices"][0]["message"]
        tc = msg.get("tool_calls") or []
        kind = "tool:" + tc[0]["function"]["name"] if tc else "text"
        return (m, code, round(time.time() - t, 2), kind)
    except urllib.error.HTTPError as e:
        return (m, e.code, round(time.time() - t, 2), "http")
    except Exception as e:
        return (m, type(e).__name__, round(time.time() - t, 2), str(e)[:50])

with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
    results = list(ex.map(probe, models))
for r in sorted(results, key=lambda x: (x[1] != 200, x[2])):
    print(r, flush=True)
