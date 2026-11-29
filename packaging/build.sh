#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Build dist/masu_<version>_all.deb, dist/masu@akashd7.github.io.shell-extension.zip and SHA256SUMS.
# Needs: python3, dpkg-deb, zip, gzip.
set -euo pipefail
cd "$(dirname "$(realpath "$0")")/.."
ROOT=$PWD
UUID=masu@akashd7.github.io
VERSION=$(python3 -c 'import json; print(json.load(open("extension/metadata.json"))["version-name"])')
FETCH_VERSION=$(python3 extension/masu_fetch.py --version | awk '{print $2}')
[ "$VERSION" = "$FETCH_VERSION" ] || { echo "version mismatch: metadata $VERSION, masu_fetch.py $FETCH_VERSION" >&2; exit 1; }
DIST=$ROOT/dist
BUILD=$ROOT/build
rm -rf "$DIST" "$BUILD"
mkdir -p "$DIST" "$BUILD"
FILES=(metadata.json extension.js prefs.js stylesheet.css masu_fetch.py icons/masu.svg icons/masu-symbolic.svg)
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}

# ---- GNOME extension zip (installable with `gnome-extensions install`)
STAGE=$BUILD/zip
mkdir -p "$STAGE"
for f in "${FILES[@]}"; do install -D -m 0644 "extension/$f" "$STAGE/$f"; done
chmod 0755 "$STAGE/masu_fetch.py"
install -m 0644 LICENSE "$STAGE/LICENSE"
find "$STAGE" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
(cd "$STAGE" && find . -type f | LC_ALL=C sort | sed 's|^\./||' | zip -q -X -@ "$DIST/$UUID.shell-extension.zip")

# ---- Debian package
PKG=$BUILD/deb
EXT=$PKG/usr/share/gnome-shell/extensions/$UUID
DOC=$PKG/usr/share/doc/masu
for f in "${FILES[@]}"; do install -D -m 0644 "extension/$f" "$EXT/$f"; done
chmod 0755 "$EXT/masu_fetch.py"
mkdir -p "$PKG/usr/bin" "$DOC" "$PKG/DEBIAN"
ln -s "../share/gnome-shell/extensions/$UUID/masu_fetch.py" "$PKG/usr/bin/masu"
install -m 0644 README.md "$DOC/README.md"
cat > "$DOC/copyright" <<EOF
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: masu
Source: https://github.com/akashd7/masu

Files: *
Copyright: 2026 Akash D
License: GPL-2.0-or-later
 This program is free software; you can redistribute it and/or modify it
 under the terms of the GNU General Public License as published by the Free
 Software Foundation; either version 2 of the License, or (at your option)
 any later version.
 .
 On Debian systems, the full text of the GNU General Public License version 2
 can be found in /usr/share/common-licenses/GPL-2.
EOF
python3 packaging/release-notes.py --debian-changelog "$VERSION" | gzip -9n > "$DOC/changelog.gz"
find "$PKG" -type d -exec chmod 0755 {} +
find "$PKG" -type f -exec chmod 0644 {} +
chmod 0755 "$EXT/masu_fetch.py"
SIZE=$(du -sk --exclude=DEBIAN "$PKG" | cut -f1)
sed -e "s/@VERSION@/$VERSION/" -e "s/@SIZE@/$SIZE/" packaging/control.in > "$PKG/DEBIAN/control"
find "$PKG" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$DIST/masu_${VERSION}_all.deb" >/dev/null

(cd "$DIST" && sha256sum masu_*.deb ./*.zip | sed 's| \./| |' > SHA256SUMS)
ls -l "$DIST"
cat "$DIST/SHA256SUMS"
