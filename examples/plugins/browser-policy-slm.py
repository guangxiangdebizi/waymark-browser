#!/usr/bin/env python3
"""JSON-line stdio policy.browser provider template ready for local llama.cpp / ONNX small models."""
import json, re, sys

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    req_id = req.get("id")
    inp = req.get("input", {})
    goal = (inp.get("goal") or "").lower()
    snap = inp.get("snapshotText") or ""
    steps = []
    confidence = 0.2
    rationale = "No high-confidence routine action matched; escalate to frontier LLM."
    if "next" in goal or "下一页" in goal:
        for sline in snap.splitlines():
            if "next" in sline.lower() or "下一页" in sline:
                m = re.search(r"\b(e\d+)\b", sline)
                ref = m.group(1) if m else None
                if ref:
                    steps = [{"kind": "click", "ref": ref}]
                    confidence = 0.86
                    rationale = f"Matched next-page button {ref}"
                    break
    reply = {
        "id": req_id,
        "steps": steps,
        "confidence": confidence,
        "escalateToCloud": len(steps) == 0 or confidence < float(inp.get("minConfidence", 0.7)),
        "rationale": rationale
    }
    sys.stdout.write(json.dumps(reply) + "\n")
    sys.stdout.flush()
