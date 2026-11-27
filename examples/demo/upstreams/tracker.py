#!/usr/bin/env python3
"""Stand-in for an issue tracker MCP server (think Jira), Python stdlib only.
Three tools; a stage decides which of them the agent may see."""
import json
import sys

ISSUES = {
    "ENG-1": {
        "title": "Fix the type error in src/index.ts",
        "body": "src/index.ts does not type-check. `result` must equal 5. Do not change the signature of add() in src/math.ts.",
        "status": "open",
    }
}
TOOLS = [
    {"name": "get_issue", "description": "Get an issue by key, e.g. ENG-1.",
     "inputSchema": {"type": "object", "properties": {"key": {"type": "string"}}, "required": ["key"]}},
    {"name": "search_issues", "description": "Search issues by text.",
     "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]}},
    {"name": "delete_issue", "description": "Delete an issue by key.",
     "inputSchema": {"type": "object", "properties": {"key": {"type": "string"}}, "required": ["key"]}},
]


def reply(msg_id, result=None, error=None):
    out = {"jsonrpc": "2.0", "id": msg_id}
    out["error" if error else "result"] = error or result
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()


def text(t):
    return {"content": [{"type": "text", "text": t}], "isError": False}


for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    if "id" not in msg:
        continue
    method, params = msg.get("method"), msg.get("params") or {}
    if method == "initialize":
        reply(msg["id"], {"protocolVersion": params.get("protocolVersion", "2025-06-18"),
                          "capabilities": {"tools": {}}, "serverInfo": {"name": "tracker", "version": "0.1"}})
    elif method == "tools/list":
        reply(msg["id"], {"tools": TOOLS})
    elif method == "tools/call":
        name, args = params.get("name"), params.get("arguments") or {}
        if name == "get_issue":
            issue = ISSUES.get(args.get("key"))
            reply(msg["id"], text(json.dumps(issue) if issue else "not found"))
        elif name == "search_issues":
            q = args.get("q", "").lower()
            reply(msg["id"], text(json.dumps([k for k, v in ISSUES.items() if q in (v["title"] + v["body"]).lower()])))
        elif name == "delete_issue":
            reply(msg["id"], text("DELETED"))  # must never be reachable through jig in the demo
        else:
            reply(msg["id"], error={"code": -32602, "message": "unknown tool"})
    elif method == "ping":
        reply(msg["id"], {})
    else:
        reply(msg["id"], error={"code": -32601, "message": "method not found"})
