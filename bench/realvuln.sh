#!/bin/sh
# Score the ThreatCrush CLI on the RealVuln benchmark (github.com/kolega-ai/Real-Vuln-Benchmark).
#
#   sh realvuln.sh <workdir> [repo-slug ...]
#
# Env: THREATCRUSH (default: threatcrush), TC_ARGS (extra scan flags, default none),
#      SCAN_TIMEOUT seconds per repo (default 1800), BENCH_REF (git ref, default main).
#
# Steps: clone benchmark -> clone_repos.py (pinned commits) -> threatcrush scan -f json
# per repo -> convert to Semgrep JSON in scan-results/<repo>/threatcrush/results.json
# -> score with the benchmark's own dashboard.py (default matcher, strict micro F3 is
# the headline) alongside the published semgrep results -> print summary.
# Target repos are untrusted data: nothing in them is executed; Python runs with -I.
set -eu

[ $# -ge 1 ] || { echo "usage: $0 <workdir> [repo-slug ...]" >&2; exit 2; }
WORK=$1; shift
HERE=$(cd "$(dirname "$0")" && pwd)
TC=${THREATCRUSH:-threatcrush}
TC_ARGS=${TC_ARGS:-}
SCAN_TIMEOUT=${SCAN_TIMEOUT:-1800}
mkdir -p "$WORK"
WORK=$(cd "$WORK" && pwd)
B=$WORK/bench
OUT=$WORK/results
mkdir -p "$OUT/raw" "$OUT/logs"

if [ ! -d "$B/.git" ]; then
  git clone --depth 1 ${BENCH_REF:+--branch "$BENCH_REF"} \
    https://github.com/kolega-ai/Real-Vuln-Benchmark "$B"
fi
git -C "$B" rev-parse HEAD > "$OUT/bench-commit.txt"
"$TC" --version > "$OUT/threatcrush-version.txt" 2>&1 || true

# 1. Fetch target repos at their pinned commits (the benchmark's own script).
if [ $# -gt 0 ]; then
  python3 -I "$B/clone_repos.py" --repo "$@" > "$OUT/logs/clone.log" 2>&1 || true
  SLUGS=$*
else
  python3 -I "$B/clone_repos.py" > "$OUT/logs/clone.log" 2>&1 || true
  SLUGS=$(ls "$B/ground-truth")
fi

# 2. Scan each repo.
t0=$(date +%s)
: > "$OUT/scan-times.tsv"
for slug in $SLUGS; do
  root=$B/repos/$slug
  [ -d "$root" ] || { echo "missing $slug (clone failed)" >&2; continue; }
  if [ -f "$root/xvna.zip" ]; then              # README: extract, GT paths are relative to xvna/
    [ -d "$root/xvna" ] || (cd "$root" && unzip -q -o xvna.zip)
    root=$root/xvna
  fi
  raw=$OUT/raw/$slug.json
  dst=$B/scan-results/$slug/threatcrush
  mkdir -p "$dst"
  s=$(date +%s)
  # shellcheck disable=SC2086
  if timeout "$SCAN_TIMEOUT" "$TC" scan "$root" -f json -o "$raw" $TC_ARGS \
       > "$OUT/logs/$slug.log" 2>&1 && [ -s "$raw" ]; then
    python3 -I "$HERE/realvuln_convert.py" "$raw" "$dst/results.json"
    st=ok
  else
    rm -f "$dst/results.json"; st=fail
  fi
  e=$(date +%s)
  printf '%s\t%s\t%s\n' "$slug" "$st" "$((e - s))" >> "$OUT/scan-times.tsv"
  echo "$st $((e - s))s $slug"
done
t1=$(date +%s)
echo "scan wall time: $((t1 - t0))s" | tee "$OUT/scan-wall.txt"

# 3. Score with the benchmark's scorer (same code that builds realvuln.com/dashboard.json).
if [ $# -gt 0 ]; then REPO_ARGS="--repos $SLUGS"; else REPO_ARGS=""; fi
# shellcheck disable=SC2086
python3 -I "$B/dashboard.py" --scanners threatcrush semgrep $REPO_ARGS \
  --json "$OUT/dashboard-threatcrush.json" > "$OUT/logs/score.log" 2>&1
python3 -I "$HERE/realvuln_summary.py" "$OUT/dashboard-threatcrush.json" "$B/config/cwe-families.json" \
  | tee "$OUT/summary.txt"
cp "$OUT/summary.json" "$OUT/summary-$(date +%Y%m%d).json" 2>/dev/null || true
