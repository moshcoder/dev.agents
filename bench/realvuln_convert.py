#!/usr/bin/env python3
"""Convert `threatcrush scan -f json` output to Semgrep-format JSON for RealVuln.

RealVuln's scorer (parsers/semgrep.py) reads results[].path, results[].start.line,
results[].check_id, results[].extra.{severity,message,metadata.cwe}. ThreatCrush
findings[] carry ruleId, file, line, severity, cwe, message.

Findings without a CWE are kept in the output (cwe: []) but the RealVuln parser
skips them, exactly as it does for Semgrep rules without CWE metadata.

Usage: python3 -I realvuln_convert.py <threatcrush.json> <semgrep-format-out.json>
"""
import json
import re
import sys


def cwes(f):
    raw = f.get("cwe")
    if raw is None:
        raw = f.get("cwes", [])
    if isinstance(raw, (str, int)):
        raw = [raw]
    out = []
    for c in raw or []:
        m = re.search(r"(\d+)", str(c))
        if m:
            out.append(f"CWE-{m.group(1)}")
    return out


def main():
    src, dst = sys.argv[1], sys.argv[2]
    with open(src) as fh:
        data = json.load(fh)
    results = []
    for f in data.get("findings", []):
        path = f.get("file") or ""
        if not path:
            continue
        results.append({
            "check_id": f.get("ruleId"),
            "path": path,
            "start": {"line": f.get("line")},
            "extra": {
                "message": f.get("message") or f.get("title"),
                "severity": (f.get("severity") or "").lower(),
                "metadata": {"cwe": cwes(f), "category": f.get("category"),
                             "confidence": f.get("confidence")},
            },
        })
    out = {"results": results, "errors": [],
           "tool": data.get("tool"), "version": data.get("version")}
    with open(dst, "w") as fh:
        json.dump(out, fh)


if __name__ == "__main__":
    main()
