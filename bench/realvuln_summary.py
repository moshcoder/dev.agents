#!/usr/bin/env python3
"""Summarise a RealVuln dashboard.py JSON for threatcrush vs semgrep.

Writes summary.json next to the input and prints a text table.
Usage: python3 -I realvuln_summary.py <dashboard.json> [cwe-families.json]
"""
import json
import os
import sys

SCANNERS = ("threatcrush", "semgrep")


def f3(tp, fp, fn):
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    return p, r, (10 * p * r / (9 * p + r) if p + r else 0.0)


def main():
    path = sys.argv[1]
    d = json.load(open(path))
    agg, tabs, grid = d["aggregates"], d.get("tab_aggregates", {}), d["grid"]
    out = {"benchmark_version": d.get("benchmark_version"),
           "matcher_version": d.get("matcher_version"),
           "repos_in_grid": len(grid), "scanners": {}}

    for s in SCANNERS:
        a = agg.get(s, {})
        fam = {}
        for repo, row in grid.items():
            c = row.get(s)
            if not c:
                continue
            for k, v in (c.get("per_family") or {}).items():
                b = fam.setdefault(k, {"label": v.get("label", k), "tp": 0, "fp": 0, "fn": 0})
                for x in ("tp", "fp", "fn"):
                    b[x] += v.get(x, 0)
        for b in fam.values():
            b["recall"] = round(b["tp"] / (b["tp"] + b["fn"]), 4) if b["tp"] + b["fn"] else 0.0
        out["scanners"][s] = {
            "repos_scored": a.get("repos_scored"), "repos_total": a.get("repos_total"),
            "strict_micro": a.get("strict_micro"), "micro": a.get("micro"),
            "macro_f2": (a.get("macro") or {}).get("f2_score"),
            "per_tab_strict_micro": {k: (v.get(s) or {}).get("strict_micro") for k, v in tabs.items()},
            "per_family_scored_repos": dict(sorted(fam.items(), key=lambda kv: -(kv[1]["tp"] + kv[1]["fn"]))),
        }

    # Head-to-head on repos BOTH scanners produced results for.
    both = [r for r, row in grid.items() if row.get("threatcrush") and row.get("semgrep")]
    h2h = {"repos": len(both)}
    for s in SCANNERS:
        tp = sum(grid[r][s]["tp"] for r in both)
        fp = sum(grid[r][s]["fp"] for r in both)
        fn = sum(grid[r][s]["fn"] for r in both)
        p, r_, f = f3(tp, fp, fn)
        h2h[s] = {"tp": tp, "fp": fp, "fn": fn, "precision": round(p, 4),
                  "recall": round(r_, 4), "f3_score": round(f * 100, 1)}
    out["head_to_head_common_repos"] = h2h

    dst = os.path.join(os.path.dirname(os.path.abspath(path)), "summary.json")
    json.dump(out, open(dst, "w"), indent=2)

    print(f"RealVuln {out['benchmark_version']} matcher={out['matcher_version']} repos={len(grid)}")
    print(f"{'scanner':<12} {'mode':<13} {'repos':>7} {'TP':>5} {'FP':>6} {'FN':>6} {'Prec':>6} {'Rec':>6} {'F2':>5} {'F3':>5} {'wF3':>5}")
    for s in SCANNERS:
        o = out["scanners"][s]
        for mode in ("strict_micro", "micro"):
            m = o[mode] or {}
            print(f"{s:<12} {mode:<13} {str(o['repos_scored'])+'/'+str(o['repos_total']):>7} "
                  f"{m.get('tp',0):>5} {m.get('fp',0):>6} {m.get('fn',0):>6} "
                  f"{m.get('precision',0)*100:>6.1f} {m.get('recall',0)*100:>6.1f} "
                  f"{m.get('f2_score',0):>5.1f} {m.get('f3_score',0):>5.1f} {m.get('cvss_f3_score',0):>5.1f}")
    print("\nStrict F3 per tab:")
    for k in sorted(tabs):
        row = "  ".join(f"{s}={((out['scanners'][s]['per_tab_strict_micro'].get(k) or {}).get('f3_score', 0)):.1f}" for s in SCANNERS)
        print(f"  {k:<22} {row}")
    print(f"\nHead-to-head on {h2h['repos']} repos both scanned:")
    for s in SCANNERS:
        print(f"  {s:<12} {h2h[s]}")
    print("\nthreatcrush per CWE family (scored repos): tp/fn recall")
    for k, b in list(out["scanners"]["threatcrush"]["per_family_scored_repos"].items()):
        print(f"  {b['label'][:40]:<40} {b['tp']:>4}/{b['tp']+b['fn']:<5} {b['recall']*100:5.1f}%")


if __name__ == "__main__":
    main()
