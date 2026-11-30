#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Reset-time estimates for desktop-app accounts, on made-up usage history.
#
# usage: tests/estimate-test.sh [masu command]   (default: gjs -m cli/masu.js)
set -eu
HERE=$(dirname "$(realpath "$0")")
if [ $# -gt 0 ]; then MASU=("$@"); else MASU=(gjs -m "$HERE/../cli/masu.js"); fi
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

run_case() { # name, python that prints the samples JSON, python assertions
  local name=$1 gen=$2 check=$3
  rm -rf "$T/home"
  mkdir -p "$T/home/.config/Claude" "$T/home/.config/masu" "$T/home/.cache"
  python3 -c "$gen" > "$T/home/.config/Claude/plan-usage-history.json"
  cat > "$T/home/.config/masu/config.json" <<'EOF'
{"accounts": [{"name": "Desktop", "short": "D", "config_dir": "~/.claude-desktop", "desktop_app": true}]}
EOF
  HOME="$T/home" XDG_CONFIG_HOME="$T/home/.config" XDG_CACHE_HOME="$T/home/.cache" \
    "${MASU[@]}" --json > "$T/out.json"
  if python3 - "$T/out.json" <<EOF
import json, sys, time
now = time.time()
acc = json.load(open(sys.argv[1]))["accounts"][0]
lim = {l["key"]: l for l in acc["limits"]}
s = lim.get("session") or {}
def near(a, b, tol=120): return a is not None and abs(a - b) <= tol
$check
EOF
  then echo "PASS  $name"; else echo "FAIL  $name"; cat "$T/out.json"; exit 1; fi
}

# Used last night, app closed overnight, opened again an hour ago.
run_case "overnight gap" '
import json, time
now = time.time(); m = 60; S = []
for k in range(17): S.append((now - 15*3600 + k*15*m, 0))        # evening, idle
for k in range(12): S.append((now - 60*m + k*5*m, 3 + k // 3))    # this morning
print(json.dumps({"version": 2, "samples": [{"t": int(t*1000), "org": "o", "u": {"fh": v, "sd": 20}} for t, v in S]}))
' '
assert s["percent"] == 6, s
assert s["resets_from"] >= now - 5, ("reset range starts in the past", s)
assert near(s["resets_at"], now - 3600 + 5*3600), ("latest reset should be first use + 5h", s)
assert s["resets_from"] <= s["resets_at"], s
'

# Steady use with no gap: the window began between the last zero sample and the first used one.
run_case "short idle" '
import json, time
now = time.time(); m = 60; S = []
for k in range(8): S.append((now - 200*m + k*15*m, 0))
S.append((now - 80*m, 2))
for k in range(1, 6): S.append((now - 80*m + k*15*m, 2 + k))
print(json.dumps({"version": 2, "samples": [{"t": int(t*1000), "org": "o", "u": {"fh": v}} for t, v in S]}))
' '
assert near(s["resets_at"], now - 80*60 + 5*3600), s
assert near(s["resets_from"], now - 95*60 + 5*3600), s
'

# The window restarted without a visible drop (usage climbed past the old value).
run_case "silent restart" '
import json, time
now = time.time(); m = 60; S = [(now - 7*3600, 0)]
for k in range(25): S.append((now - 6*3600 - 45*m + k*15*m, 10 + k))
print(json.dumps({"version": 2, "samples": [{"t": int(t*1000), "org": "o", "u": {"fh": v}} for t, v in S]}))
' '
assert s["resets_at"] is None or s["resets_at"] >= now, s
assert s["resets_from"] is None or s["resets_from"] >= now - 5, s
'
echo "all estimate tests passed"
