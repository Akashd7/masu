#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Boot an invisible GNOME Shell with Masu enabled (demo data), take screenshots,
# and fail if the extension does not load cleanly.
#
# usage: tests/headless-test.sh <outdir> [--src <extension dir>] [--prefs]
#   --src    test this source folder (copied into a private XDG_DATA_HOME);
#            without it the system-installed extension (from the .deb) is tested
#   --prefs  also open the settings window and screenshot it
#
# MASU_TEST_DEMO="" uses your real accounts instead of demo data.
# MASU_TEST_SCREEN=1600x700 sets the size of the invisible screen (default 1600x900).
# Nothing touches your real session: the shell gets its own XDG dirs, runtime
# dir, D-Bus session and the keyfile GSettings backend.
set -u
OUT=$(realpath -m "$1"); shift
SRC=""; PREFS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC=$(realpath "$2"); shift 2 ;;
    --prefs) PREFS=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
HERE=$(dirname "$(realpath "$0")")
UUID=masu@akashd7.github.io
T="$OUT/env"
rm -rf "$T" "$OUT/shots" "$OUT/shell.log"
mkdir -p "$T/data/gnome-shell/extensions" "$T/config/glib-2.0/settings" "$T/cache" "$OUT/shots"
mkdir -p -m 700 "$T/run"
[ -n "$SRC" ] && cp -r "$SRC" "$T/data/gnome-shell/extensions/$UUID"
# Optional Masu settings for the run (e.g. card position for screenshots). The demo run
# switches "This computer" on by default, so that block is drawn and checked too.
SYSTEM=0
if [ -n "${MASU_TEST_CONFIG:-}" ]; then
  install -D -m 0644 "$MASU_TEST_CONFIG" "$T/config/masu/config.json"
elif [ -n "${MASU_TEST_DEMO-1}" ]; then
  mkdir -p "$T/config/masu"
  echo '{"system_stats": true}' > "$T/config/masu/config.json"
  SYSTEM=1
fi
cp -r "$HERE/shot-helper" "$T/data/gnome-shell/extensions/shot-helper@masu.test"
cat > "$T/config/glib-2.0/settings/keyfile" <<EOF
[org/gnome/shell]
enabled-extensions=['$UUID', 'shot-helper@masu.test']
disable-user-extensions=false
welcome-dialog-last-shown-version='999'

[org/gnome/desktop/interface]
color-scheme='prefer-dark'
clock-format='24h'
EOF

HELP=$(gnome-shell --help 2>&1)
FLAGS=(--headless --virtual-monitor "${MASU_TEST_SCREEN:-1600x900}" --wayland-display=masu-test-0)
grep -q -- '--wayland ' <<<"$HELP" && FLAGS+=(--wayland)
grep -q -- '--no-x11' <<<"$HELP" && FLAGS+=(--no-x11)
echo "gnome-shell $(gnome-shell --version 2>/dev/null) ${FLAGS[*]}"

env -u WAYLAND_DISPLAY -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS \
  XDG_RUNTIME_DIR="$T/run" XDG_DATA_HOME="$T/data" XDG_CONFIG_HOME="$T/config" XDG_CACHE_HOME="$T/cache" \
  GSETTINGS_BACKEND=keyfile MASU_DEMO="${MASU_TEST_DEMO-1}" SHOT_DIR="$OUT/shots" SHOT_UUID="$UUID" SHOT_PREFS="$PREFS" \
  timeout 100 dbus-run-session -- gnome-shell "${FLAGS[@]}" > "$OUT/shell.log" 2>&1 &
PID=$!
for _ in $(seq 1 95); do [ -f "$OUT/shots/done" ] && break; sleep 1; done
sleep 1
kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null
# A killed shell leaves a crash marker that disables extensions at next login.
rm -f "${XDG_RUNTIME_DIR:-/nonexistent}/gnome-shell-disable-extensions" "$T/run/gnome-shell-disable-extensions"

ls -la "$OUT/shots"
grep -E "JS ERROR|JS WARNING|$UUID|\[masu\]|SHOT|Gjs-CRITICAL" "$OUT/shell.log" | head -60
FAIL=0
if grep -A12 -E "JS ERROR|Gjs-CRITICAL" "$OUT/shell.log" | grep -q -E "$UUID|masu"; then
  echo "FAIL: JavaScript errors from Masu (see shell.log)"; FAIL=1
fi
if [ ! -f "$OUT/shots/result.json" ]; then
  echo "FAIL: shell did not finish the test run"; exit 1
fi
python3 - "$OUT/shots/result.json" "$PREFS" "$SYSTEM" <<'EOF' || FAIL=1
import json, sys
r = json.load(open(sys.argv[1]))
print("result:", r)
problems = []
if r.get("state") != 1: problems.append("extension state %r (want 1 = enabled)" % r.get("state"))
if r.get("error"): problems.append("extension error: %s" % r["error"])
if not r.get("indicator"): problems.append("top-bar indicator missing")
if not r.get("labels"): problems.append("no account labels in the top bar")
if sys.argv[2] == "1" and not r.get("prefs_window"): problems.append("settings window did not open")
m = r.get("menu") or {}
if not m: problems.append("menu was not measured")
elif m["last_row_bottom"] > m["screen_bottom"]: problems.append("menu runs off the screen: last row ends at %s, screen at %s" % (m["last_row_bottom"], m["screen_bottom"]))
elif m["list_shown"] < m["list_height"] and not m.get("scrolled_to_end"): problems.append("account list is cut off but does not scroll to its end: %r" % m)
if sys.argv[3] == "1":
    s = r.get("system") or {}
    ram, cpu = (s.get("reading") or {}).get("ram"), (s.get("reading") or {}).get("cpu")
    if not ram or not 0 < ram["percent"] <= 100: problems.append("This computer: no RAM reading (%r)" % ram)
    if not cpu or not 0 <= cpu["percent"] <= 100: problems.append("This computer: no CPU reading (%r)" % cpu)
    if s.get("blocks") != 2: problems.append("This computer: want the block in the menu and on the card, got %r" % s.get("blocks"))
    if not all(t.endswith("%") for t in s.get("ram_labels") or [""]): problems.append("This computer: RAM label %r" % s.get("ram_labels"))
for p in problems: print("FAIL:", p)
sys.exit(1 if problems else 0)
EOF
[ "$FAIL" = 0 ] && echo "PASS" || exit 1
