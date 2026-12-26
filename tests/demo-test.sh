#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Demo data (MASU_DEMO=1) must stay out of the cache file, and a cache that an
# older version filled with demo data must not become an account's last numbers.
#
# usage: tests/demo-test.sh [masu command]   (default: gjs -m cli/masu.js)
set -eu
HERE=$(dirname "$(realpath "$0")")
if [ $# -gt 0 ]; then MASU=("$@"); else MASU=(gjs -m "$HERE/../cli/masu.js"); fi
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
H=$T/home
CACHE=$H/.cache/masu/usage.json
mkdir -p "$H/.config/masu" "$H/.cache/masu" "$H/.claude"
# Not named `masu`: the command under test can be called that, and the function would then call itself.
run_masu() { HOME="$H" XDG_CONFIG_HOME="$H/.config" XDG_CACHE_HOME="$H/.cache" "${MASU[@]}" "$@"; }
fail() { echo "FAIL  $1"; exit 1; }

# An account whose login has expired: Masu shows its last numbers and makes no network request.
cat > "$H/.config/masu/config.json" <<'EOF'
{"accounts": [{"name": "Work", "short": "W", "config_dir": "~/.claude", "desktop_app": false}]}
EOF
echo '{"claudeAiOauth": {"accessToken": "not-a-real-token", "expiresAt": 1000}}' > "$H/.claude/.credentials.json"
real='{"version": "1.3.0", "updated_at": 1700000000, "demo": false, "accounts": [{"key": "~/.claude", "source": "api", "ok": true,
  "limits": [{"key": "session", "label": "Session (5h)", "percent": 12, "approx": false, "resets_at": null, "resets_from": null}],
  "fetched_at": 1700000000}]}'

echo "$real" > "$CACHE"
before=$(sha256sum < "$CACHE")
MASU_DEMO=1 run_masu --json > "$T/demo.json"
python3 - "$T/demo.json" <<'EOF' || fail "demo run prints the demo accounts"
import json, sys
d = json.load(open(sys.argv[1]))
assert d["demo"] is True and [a["name"] for a in d["accounts"]] == ["Work", "Personal"], d
EOF
[ "$before" = "$(sha256sum < "$CACHE")" ] || fail "demo run changed the cache file"
echo "PASS  demo run leaves the cache alone"

rm -rf "$H/.cache" "$H/.config/masu/config.json"
MASU_DEMO=1 run_masu > /dev/null
[ ! -e "$CACHE" ] || fail "demo run created a cache file"
[ ! -e "$H/.config/masu/config.json" ] || fail "demo run created a settings file"
echo "PASS  demo run creates no files"

check_last_numbers() { # file, expected session percent or "none"
  python3 - "$1" "$2" <<'EOF'
import json, sys
d = json.load(open(sys.argv[1]))
acc = d["accounts"][0]
assert d["demo"] is False and "login expired" in acc["error"], acc
got = [l["percent"] for l in acc["limits"]]
want = [] if sys.argv[2] == "none" else [int(sys.argv[2])]
assert got == want, (got, want)
EOF
}
mkdir -p "$H/.cache/masu"
cat > "$H/.config/masu/config.json" <<'EOF'
{"accounts": [{"name": "Work", "short": "W", "config_dir": "~/.claude", "desktop_app": false}]}
EOF
echo "$real" > "$CACHE"
run_masu --json > "$T/out.json"
check_last_numbers "$T/out.json" 12 || fail "an expired login keeps its real last numbers"
echo "PASS  an expired login keeps its real last numbers"

# What Masu 1.2.0 and older left behind after a demo run.
echo "$real" | sed -e 's/"demo": false/"demo": true/' -e 's/"percent": 12/"percent": 34/' > "$CACHE"
run_masu --json > "$T/out.json"
check_last_numbers "$T/out.json" none || fail "demo numbers from an old cache are not kept"
check_last_numbers "$CACHE" none || fail "the cache is rewritten without them"
echo "PASS  demo numbers from an old cache are not kept"
echo "all demo tests passed"
