#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Masu for COSMIC (Pop!_OS 24.04 and later): installs Masu as a plugin for
# cbar, the scriptable COSMIC panel applet by Alexandre Prates.
#
#   curl -fsSL https://raw.githubusercontent.com/akashd7/masu/main/integrations/cosmic/install.sh | bash
#
# Installs for your user only:
#   ~/.local/share/masu/                Masu's data code and terminal command
#   ~/.local/bin/masu                   the `masu` command
#   ~/.config/cbar/plugins/masu.3m.js   the panel plugin
#   cbar, if it is not installed yet (from its latest GitHub release)
# gjs and the Soup 3 bindings are installed with apt if missing (asks for your password).
# Run it again to update. MASU_REF=<tag or branch> picks a version.
set -euo pipefail

REF="${MASU_REF:-main}"
RAW="https://raw.githubusercontent.com/akashd7/masu/${REF}"
# cbar's installer, pinned to the commit that was reviewed for Masu.
CBAR_INSTALLER="https://raw.githubusercontent.com/alexandreprates/cbar/e7ece911382d420bcafe2445ec703122953a0931/scripts/install-latest.sh"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/masu"
BIN="$HOME/.local/bin"
PLUGINS="${CBAR_PLUGIN_DIR:-$HOME/.config/cbar/plugins}"
CBAR_CONFIG="$HOME/.config/cbar/config.json"
PLUGIN=masu.3m.js

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

fetch() { # <path in the repo> <destination>
  mkdir -p "$(dirname "$2")"
  if [ -n "${MASU_SOURCE_DIR:-}" ]; then # local checkout, for testing
    cp "$MASU_SOURCE_DIR/$1" "$2"
  else
    curl -fsSL "$RAW/$1" -o "$2"
  fi
}

have_gjs() {
  command -v gjs >/dev/null 2>&1 &&
    gjs -c "imports.gi.versions.Soup = '3.0'; imports.gi.Soup;" >/dev/null 2>&1
}

for cmd in curl python3; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required command: $cmd" >&2; exit 1; }
done

# 1. gjs (GNOME's JavaScript runtime) with Soup 3, which Masu's data code uses.
if ! have_gjs; then
  say "Installing gjs and gir1.2-soup-3.0 (needs your password)"
  sudo apt-get install -y gjs gir1.2-soup-3.0
  have_gjs || { echo "gjs with Soup 3 is still not available" >&2; exit 1; }
fi

# 2. cbar
NEW_CBAR=0
if ! command -v cbar >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/cbar" ]; then
  say "Installing cbar (COSMIC panel applet, github.com/alexandreprates/cbar)"
  curl -fsSL "$CBAR_INSTALLER" | bash
  NEW_CBAR=1
fi

# 3. Masu
say "Installing Masu ($REF)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fetch extension/lib/usage.js "$tmp/masu/extension/lib/usage.js"
fetch cli/masu.js "$tmp/masu/cli/masu.js"
fetch LICENSE "$tmp/masu/LICENSE"
fetch "integrations/cosmic/$PLUGIN" "$tmp/$PLUGIN"
grep -q "^export const VERSION" "$tmp/masu/extension/lib/usage.js" ||
  { echo "Downloaded files look wrong; nothing was changed." >&2; exit 1; }

mkdir -p "$(dirname "$DATA")" "$BIN" "$PLUGINS"
rm -rf "$DATA.new"
cp -r "$tmp/masu" "$DATA.new"
chmod 0755 "$DATA.new/cli/masu.js"
rm -rf "$DATA"
mv "$DATA.new" "$DATA"
printf '#!/bin/sh\nexec gjs -m "%s/cli/masu.js" "$@"\n' "$DATA" > "$BIN/masu"
chmod 0755 "$BIN/masu"
install -m 0755 "$tmp/$PLUGIN" "$PLUGINS/$PLUGIN"

# 4. cbar shows every plugin until you pick some. Pick Masu plus any of your own
#    plugins (not cbar's showcase examples), so the panel stays tidy.
python3 - "$CBAR_CONFIG" "$PLUGINS" "$PLUGIN" <<'EOF'
import json, os, sys
path, plugin_dir, name = sys.argv[1:4]
try:
    with open(path) as f:
        cfg = json.load(f)
except (OSError, ValueError):
    cfg = {}
enabled = cfg.get("enabled_plugins")
if enabled is None:
    enabled = [p for p in os.listdir(plugin_dir)
               if not p.startswith("showcase-") and os.access(os.path.join(plugin_dir, p), os.X_OK)]
if name not in enabled:
    enabled.append(name)
cfg["enabled_plugins"] = sorted(set(enabled))
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path + ".tmp", "w") as f:
    json.dump(cfg, f, indent=2)
os.replace(path + ".tmp", path)
EOF

# 5. First run: finds your Claude accounts and shows their usage.
say "Your Claude accounts"
"$BIN/masu" || true

say "Done."
if [ "$NEW_CBAR" = 1 ]; then
  cat <<'EOF'
Add cbar to your panel: COSMIC Settings → Desktop → Panel → Configure panel applets
→ Add applet → cbar. If cbar is not in the list yet, log out and back in first.
EOF
else
  echo "If cbar is already in your panel, log out and back in once so it loads the Masu plugin."
fi
cat <<EOF

Settings: ~/.config/masu/config.json (or "Edit settings" in the popup)
Terminal: masu
Update:   run this installer again
Remove:   rm -rf "$DATA" "$BIN/masu" "$PLUGINS/$PLUGIN"
EOF
