#!/usr/bin/env python3
"""Stand-in for a third-party MCP server (e.g. Jira) written in Python, stdlib only.
Exposes three tools; the lsf proxy should expose only the ones a stage allows."""
import json
import sys

ISSUES = {"ENG-1": {"title": "Pelican migration", "status": "open"}}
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


for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        reply(msg["id"], {"protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
                          "capabilities": {"tools": {}}, "serverInfo": {"name": "tracker-py", "version": "0.1"}})
    elif method == "tools/list":
        reply(msg["id"], {"tools": TOOLS})
    elif method == "tools/call":
        name, args = msg["params"]["name"], msg["params"].get("arguments", {})
        if name == "get_issue":
            issue = ISSUES.get(args.get("key"))
            text = json.dumps(issue) if issue else "not found"
        elif name == "search_issues":
            text = json.dumps([k for k, v in ISSUES.items() if args.get("q", "").lower() in v["title"].lower()])
        elif name == "delete_issue":
            text = "DELETED"  # must never be reachable through the proxy in this test
        else:
            reply(msg["id"], error={"code": -32602, "message": "unknown tool"})
            continue
        reply(msg["id"], {"content": [{"type": "text", "text": text}], "isError": False})
    elif method == "ping":
        reply(msg["id"], {})
    else:
        reply(msg["id"], error={"code": -32601, "message": "method not found"})
