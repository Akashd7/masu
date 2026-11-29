#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Print release notes (GitHub) or a Debian changelog for VERSION, from CHANGELOG.md.

usage: release-notes.py VERSION                     GitHub release body
       release-notes.py --debian-changelog VERSION  debian/changelog entry
"""
import email.utils
import os
import re
import sys
import textwrap
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UUID = "masu@akashd7.github.io"


def section(version):
    text = open(os.path.join(ROOT, "CHANGELOG.md"), encoding="utf-8").read()
    m = re.search(r"^## \[%s\][^\n]*\n(.*?)(?=^## \[|\Z)" % re.escape(version), text, re.S | re.M)
    if not m:
        sys.exit("CHANGELOG.md has no section for %s" % version)
    return m.group(1).strip()


def github(version):
    return f"""{section(version)}

## Install

**Ubuntu / Debian** (GNOME 46 or newer)

```bash
sudo apt install ./masu_{version}_all.deb
```

**Other distributions**

```bash
gnome-extensions install --force {UUID}.shell-extension.zip
```

Then **log out and back in** (GNOME on Wayland loads new extensions at login) and turn on **Masu** in the Extensions app, or run `gnome-extensions enable {UUID}`.

Check the download against `SHA256SUMS` with `sha256sum -c SHA256SUMS --ignore-missing`.

Unofficial; not affiliated with Anthropic.
"""


def debian(version):
    items = []
    for line in section(version).splitlines():
        line = line.strip()
        if line.startswith(("- ", "* ")):
            items.append(textwrap.fill(re.sub(r"[*`]", "", line[2:]), width=79,
                                       initial_indent="  * ", subsequent_indent="    "))
    epoch = int(os.environ.get("SOURCE_DATE_EPOCH", time.time()))
    date = email.utils.formatdate(epoch, localtime=False, usegmt=False).replace("-0000", "+0000")
    body = "\n".join(items) or "  * Release %s." % version
    return (f"masu ({version}) unstable; urgency=medium\n\n{body}\n\n"
            f" -- Akash D <9077629+Akashd7@users.noreply.github.com>  {date}\n")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["--debian-changelog"]:
        sys.stdout.write(debian(args[1]))
    elif args:
        sys.stdout.write(github(args[0]))
    else:
        sys.exit(__doc__)
