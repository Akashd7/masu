#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Masu: multi-Claude usage tracker (data helper).

Collects session and weekly usage for every configured Claude account and writes
it to ~/.cache/masu/usage.json, which the GNOME Shell extension renders.

Sources
  Claude Code login   <config_dir>/.credentials.json -> GET api.anthropic.com/api/oauth/usage
  Claude desktop app  ~/.config/Claude/plan-usage-history.json (samples the app records itself)

Read-only by design: login tokens are read from disk, sent only to api.anthropic.com,
and never written, refreshed, copied or logged.

Usage
  masu               fetch and print a summary
  masu --json        fetch and print the raw JSON
  masu --detect      print the Claude accounts found on this computer
  masu --update      fetch and write the cache quietly (used by the extension)
  MASU_DEMO=1 masu   made-up data, for screenshots and testing
"""
import glob
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime

__version__ = "1.0.0"

HOME = os.path.expanduser("~")
CONFIG_HOME = os.environ.get("XDG_CONFIG_HOME") or os.path.join(HOME, ".config")
CACHE_HOME = os.environ.get("XDG_CACHE_HOME") or os.path.join(HOME, ".cache")
CFG_PATH = os.path.join(CONFIG_HOME, "masu", "config.json")
OUT_PATH = os.path.join(CACHE_HOME, "masu", "usage.json")
DESKTOP_DIR = os.path.join(CONFIG_HOME, "Claude")
USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
USER_AGENT = "masu/%s (+https://github.com/akashd7/masu)" % __version__

WEEK = 7 * 86400
SESSION = 5 * 3600
MIN_GAP = 50          # seconds between API calls per account (timer path)
MIN_GAP_FORCED = 15   # "Refresh now"

DEFAULTS = {
    "version": 1,
    "accounts": [],
    "interval_sec": 180,
    "panel_metric": "session",       # session | weekly | highest
    "panel_show_reset": False,
    "desktop_widget": True,
    "desktop_position": "top-right",  # top-right | top-left | bottom-right | bottom-left
    "warn_at": 60,
    "crit_at": 85,
}


class NotLoggedIn(Exception):
    pass


class LoginExpired(Exception):
    pass


# ---------------------------------------------------------------- helpers

def tilde(path):
    path = os.path.abspath(os.path.expanduser(path))
    return "~" + path[len(HOME):] if path == HOME or path.startswith(HOME + os.sep) else path


def atomic_write_json(path, obj, mode=0o644):
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(obj, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def parse_iso(s):
    """ISO 8601 -> epoch seconds. Tolerates 'Z' and any number of fraction digits (Python 3.8+)."""
    if not s:
        return None
    s = s.replace("Z", "+00:00")
    s = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1) + "000000")[:6], s)
    try:
        return int(datetime.fromisoformat(s).timestamp())
    except ValueError:
        return None


def fmt_delta(sec):
    sec = max(0, int(sec))
    d, r = divmod(sec, 86400)
    h, r = divmod(r, 3600)
    m = r // 60
    return "%dd %dh" % (d, h) if d else ("%dh %dm" % (h, m) if h else "%dm" % m)


def account_key(acc):
    return ("desktop:" if acc.get("desktop_app") else "") + tilde(acc.get("config_dir") or "~/.claude")


def profile_path(config_dir):
    # The default dir keeps its profile at ~/.claude.json; a CLAUDE_CONFIG_DIR keeps it inside.
    if os.path.realpath(config_dir) == os.path.realpath(os.path.join(HOME, ".claude")):
        return os.path.join(HOME, ".claude.json")
    return os.path.join(config_dir, ".claude.json")


def read_oauth(config_dir):
    creds = read_json(os.path.join(config_dir, ".credentials.json"))
    oauth = (creds or {}).get("claudeAiOauth") or {}
    if not oauth.get("accessToken"):
        raise NotLoggedIn("not logged in")
    return oauth


# ---------------------------------------------------------------- config / detection

def short_letter(name, taken):
    base = next((c.upper() for c in name if c.isalnum()), "A")
    cand, n = base, 2
    while cand in taken:
        cand, n = "%s%d" % (base, n), n + 1
    taken.add(cand)
    return cand


def detect_accounts():
    """Claude accounts on this computer: Claude Code login dirs + the Claude desktop app."""
    found, seen_dirs, seen_uuids, taken = [], set(), set(), set()
    dirs = [os.path.join(HOME, ".claude")]
    if os.environ.get("CLAUDE_CONFIG_DIR"):
        dirs.append(os.path.expanduser(os.environ["CLAUDE_CONFIG_DIR"]))
    dirs += sorted(glob.glob(os.path.join(HOME, ".claude-*")))
    dirs += sorted(glob.glob(os.path.join(CONFIG_HOME, "claude-*")))
    for d in dirs:
        real = os.path.realpath(d)
        if real in seen_dirs or not os.path.isfile(os.path.join(d, ".credentials.json")):
            continue
        seen_dirs.add(real)
        try:
            oauth = read_oauth(d)
        except NotLoggedIn:
            continue
        uuid = oauth.get("accountUuid")
        if uuid and uuid in seen_uuids:
            continue
        seen_uuids.add(uuid)
        base = os.path.basename(d.rstrip("/")).lstrip(".")
        name = "Claude Code" if real == os.path.realpath(dirs[0]) else (
            re.sub(r"^claude[-_]?", "", base).replace("-", " ").replace("_", " ").strip().title() or base)
        found.append({"name": name, "short": short_letter(name, taken), "config_dir": tilde(d),
                      "desktop_app": False, "enabled": True})

    if os.path.isfile(os.path.join(DESKTOP_DIR, "plan-usage-history.json")):
        uuid = (read_json(os.path.join(DESKTOP_DIR, "config.json"), {}) or {}).get("lastKnownAccountUuid")
        if not uuid or uuid not in seen_uuids:
            found.append({"name": "Claude Desktop", "short": short_letter("Desktop", taken),
                          "config_dir": "~/.claude-desktop", "desktop_app": True, "enabled": True})
    return found


def load_config():
    cfg = read_json(CFG_PATH)
    if not isinstance(cfg, dict):
        cfg = dict(DEFAULTS, accounts=detect_accounts())
        try:
            atomic_write_json(CFG_PATH, cfg)
        except OSError:
            pass
    for k, v in DEFAULTS.items():
        cfg.setdefault(k, v)
    return cfg


# ---------------------------------------------------------------- Claude Code source (API)

def plan_label(oauth):
    sub = (oauth.get("subscriptionType") or "").strip()
    tier = oauth.get("rateLimitTier") or ""
    mult = next(("Max " + m for m in ("20x", "5x") if tier.endswith(m)), "")
    sub = sub.capitalize() if sub else ""
    if sub and mult and sub.lower() != "max":
        return "%s · %s" % (sub, mult)
    return mult or sub or None


def parse_limits(u):
    out = []
    for lim in u.get("limits") or []:
        kind = lim.get("kind")
        if kind == "session":
            label = "Session (5h)"
        elif kind == "weekly_all":
            label = "Weekly · all models"
        elif kind == "weekly_scoped":
            sc = lim.get("scope") or {}
            name = next((sc[p]["display_name"] for p in ("model", "surface")
                         if isinstance(sc.get(p), dict) and sc[p].get("display_name")), None)
            label = "Weekly · %s" % name if name else "Weekly · scoped"
        else:
            label = (kind or "limit").replace("_", " ").capitalize()
        out.append({"key": kind, "label": label, "percent": float(lim.get("percent") or 0),
                    "resets_at": parse_iso(lim.get("resets_at")), "approx": False})
    if out:
        return out
    for key, label in (("five_hour", "Session (5h)"), ("seven_day", "Weekly · all models"),
                       ("seven_day_opus", "Weekly · Opus"), ("seven_day_sonnet", "Weekly · Sonnet")):
        v = u.get(key)
        if isinstance(v, dict) and v.get("utilization") is not None:
            out.append({"key": key, "label": label, "percent": float(v["utilization"]),
                        "resets_at": parse_iso(v.get("resets_at")), "approx": False})
    return out


def parse_extra(u):
    s = u.get("spend") or {}
    if not s.get("enabled"):
        return None
    used, lim = s.get("used") or {}, s.get("limit") or {}
    exp = 10 ** int(used.get("exponent", 2) or 2)
    return {"currency": used.get("currency", "USD"), "used": (used.get("amount_minor") or 0) / exp,
            "limit": lim["amount_minor"] / exp if lim.get("amount_minor") is not None else None}


def fetch_api(token):
    req = urllib.request.Request(USAGE_URL, headers={
        "Authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


# ---------------------------------------------------------------- Claude desktop app source

def _drop_intervals(samples, key, min_drop):
    """(t_before, t_after) in seconds around every fall in usage, i.e. a reset happened in between."""
    out, prev = [], None
    for s in samples:
        v = s["u"].get(key)
        if v is None:
            continue
        t = s["t"] / 1000
        if prev and (v < prev[1] - min_drop or (prev[1] > 0 and v == 0)):
            out.append((prev[0], t))
        prev = (t, v)
    return out


def _weekly_phase(intervals):
    """Weekly limits reset at a fixed time each week. Overlay the observed reset intervals modulo a
    week and return (lo, hi) of the tightest window that most of them agree on."""
    iv = [(a, b) for a, b in intervals if b - a < 3 * 86400]
    best = None
    for _, p in iv:
        cover = []
        for a, b in iv:
            k = -((p - a) // WEEK)          # ceil((a - p) / WEEK)
            if p + k * WEEK <= b:
                cover.append((a - k * WEEK, b - k * WEEK))
        lo, hi = max(c[0] for c in cover), min(c[1] for c in cover)
        score = (len(cover), -(hi - lo))
        if best is None or score > best[0]:
            best = (score, lo, hi)
    return (best[1], best[2]) if best else None


def desktop_usage():
    hist = read_json(os.path.join(DESKTOP_DIR, "plan-usage-history.json"))
    samples = [s for s in (hist or {}).get("samples") or [] if isinstance(s.get("u"), dict) and s.get("t")]
    if not samples:
        raise NotLoggedIn("no usage recorded by the Claude desktop app yet")
    org = samples[-1].get("org")
    samples = [s for s in samples if s.get("org") == org]
    last, now = samples[-1], time.time()
    limits = []

    fh = last["u"].get("fh")
    if fh is not None:
        lo = hi = None
        if fh > 0:   # the 5h window began at the first sample after zero / a drop / a >5h gap
            for i in range(len(samples) - 1, 0, -1):
                cur, prv = samples[i], samples[i - 1]
                cv, pv = cur["u"].get("fh", 0), prv["u"].get("fh", 0)
                if pv == 0 or cv < pv - 2 or (cur["t"] - prv["t"]) / 1000 > SESSION:
                    lo, hi = prv["t"] / 1000 + SESSION, cur["t"] / 1000 + SESSION
                    break
            if hi is not None and hi < now:
                lo = hi = None
        limits.append({"key": "session", "label": "Session (5h)", "percent": float(fh),
                       "resets_at": int(hi) if hi else None, "resets_from": int(lo) if lo else None,
                       "approx": True})

    sd = last["u"].get("sd")
    if sd is not None:
        lo = hi = None
        phase = _weekly_phase(_drop_intervals(samples, "sd", 3))
        if phase:
            n = (now - phase[1]) // WEEK + 1    # next occurrence after now
            lo, hi = phase[0] + n * WEEK, phase[1] + n * WEEK
        limits.append({"key": "weekly_all", "label": "Weekly · all models", "percent": float(sd),
                       "resets_at": int(hi) if hi else None, "resets_from": int(lo) if lo else None,
                       "approx": True})

    t_last = last["t"] / 1000
    note = None
    if now - t_last > 40 * 60:
        note = "desktop app closed · last sample " + time.strftime(
            "%H:%M" if now - t_last < 20 * 3600 else "%a %H:%M", time.localtime(t_last))
    return limits, int(t_last), note


# ---------------------------------------------------------------- per-account fetch

def new_result(acc):
    return {"key": account_key(acc), "name": acc.get("name") or "Claude", "short": acc.get("short") or "",
            "config_dir": tilde(acc.get("config_dir") or "~/.claude"), "desktop_app": bool(acc.get("desktop_app")),
            "email": None, "plan": None, "source": "api", "ok": False, "stale": False, "error": None,
            "logged_in": True, "limits": [], "extra": None, "fetched_at": None, "retry_at": None,
            "fail_count": 0}


def from_desktop(res, error_prefix=None):
    try:
        limits, sampled, note = desktop_usage()
    except NotLoggedIn as e:
        res.update(error=str(e), logged_in=False, source="desktop")
        return res
    res.update(ok=True, source="desktop", limits=limits, fetched_at=sampled, plan=res["plan"] or "desktop app",
               stale=bool(note), logged_in=True,
               error=" · ".join(x for x in (error_prefix, note) if x) or None)
    return res


def keep_previous(res, prev, error):
    res["error"] = error
    if prev and prev.get("limits"):
        res.update(limits=prev["limits"], extra=prev.get("extra"), fetched_at=prev.get("fetched_at"),
                   plan=res["plan"] or prev.get("plan"), stale=True, ok=True)
    return res


def fetch_account(acc, prev, force=False):
    res = new_result(acc)
    cdir = os.path.expanduser(acc.get("config_dir") or "~/.claude")
    prof = read_json(profile_path(cdir), {}) or {}
    res["email"] = (prof.get("oauthAccount") or {}).get("emailAddress")
    desktop = res["desktop_app"]
    now = time.time()

    try:
        oauth = read_oauth(cdir)
    except NotLoggedIn:
        if desktop:
            return from_desktop(res)
        res.update(error="not logged in", logged_in=False)
        return res

    if desktop:
        want = (read_json(os.path.join(DESKTOP_DIR, "config.json"), {}) or {}).get("lastKnownAccountUuid")
        if want and oauth.get("accountUuid") and oauth["accountUuid"] != want:
            return from_desktop(res, "Claude Code login here is a different account")
    res["plan"] = plan_label(oauth)

    if (oauth.get("expiresAt") or 0) / 1000 <= now:
        msg = "login expired · open Claude Code once to refresh it"
        return from_desktop(res, msg) if desktop else keep_previous(res, prev, msg)

    if prev and prev.get("source") == "api":
        res["fail_count"] = prev.get("fail_count") or 0
        if (prev.get("retry_at") or 0) > now:
            res["retry_at"] = prev["retry_at"]
            msg = "rate-limited · next try " + time.strftime("%H:%M", time.localtime(prev["retry_at"]))
            return keep_previous(res, prev, msg)
        gap = MIN_GAP_FORCED if force else MIN_GAP
        if prev.get("ok") and not prev.get("stale") and prev.get("fetched_at") and now - prev["fetched_at"] < gap:
            prev = dict(prev)
            prev.update(name=res["name"], short=res["short"], email=res["email"] or prev.get("email"))
            return prev

    try:
        u = fetch_api(oauth["accessToken"])
        res.update(ok=True, limits=parse_limits(u), extra=parse_extra(u), fetched_at=int(now), fail_count=0)
        return res
    except urllib.error.HTTPError as e:
        if e.code == 429:
            res["fail_count"] += 1
            res["retry_at"] = int(now + min(1800, 300 * 2 ** (res["fail_count"] - 1)))
            msg = "rate-limited · next try " + time.strftime("%H:%M", time.localtime(res["retry_at"]))
        elif e.code == 401:
            msg = "login rejected · sign in again with Claude Code"
        else:
            msg = "usage service error (HTTP %d)" % e.code
    except (urllib.error.URLError, TimeoutError, OSError):
        msg = "offline"
    except (ValueError, KeyError, TypeError) as e:
        msg = "unexpected response (%s)" % type(e).__name__
    return from_desktop(res, msg) if desktop else keep_previous(res, prev, msg)


# ---------------------------------------------------------------- demo data

def demo_accounts():
    n = int(time.time())

    def lim(key, label, pct, secs, approx=False, span=0):
        return {"key": key, "label": label, "percent": float(pct), "resets_at": n + secs,
                "resets_from": n + secs - span if approx else None, "approx": approx}

    base = {"stale": False, "error": None, "logged_in": True, "extra": None, "fetched_at": n,
            "retry_at": None, "fail_count": 0, "ok": True}
    return [
        dict(base, key="~/.claude", name="Work", short="W", config_dir="~/.claude", desktop_app=False,
             email="you@company.example", plan="Team · Max 5x", source="api",
             limits=[lim("session", "Session (5h)", 34, 2 * 3600 + 17 * 60),
                     lim("weekly_all", "Weekly · all models", 18, 3 * 86400 + 5 * 3600),
                     lim("weekly_scoped", "Weekly · Opus", 6, 3 * 86400 + 5 * 3600)]),
        dict(base, key="desktop:~/.claude-desktop", name="Personal", short="P", config_dir="~/.claude-desktop",
             desktop_app=True, email=None, plan="desktop app", source="desktop", fetched_at=n - 420,
             limits=[lim("session", "Session (5h)", 91, 48 * 60, True, 15 * 60),
                     lim("weekly_all", "Weekly · all models", 67, 86400 + 4 * 3600, True, 14 * 60)]),
    ]


# ---------------------------------------------------------------- main

def collect(force=False):
    cfg = load_config()
    prev_data = read_json(OUT_PATH, {}) or {}
    prev = {a.get("key"): a for a in prev_data.get("accounts") or [] if isinstance(a, dict)}
    demo = bool(os.environ.get("MASU_DEMO"))
    if demo:
        accounts = demo_accounts()
    else:
        accounts = []
        for acc in cfg["accounts"]:
            if acc.get("enabled", True) is False:
                continue
            try:
                accounts.append(fetch_account(acc, prev.get(account_key(acc)), force))
            except Exception as e:  # never let one account break the widget
                r = new_result(acc)
                r["error"] = "internal error (%s)" % type(e).__name__
                accounts.append(r)
    out = {"version": __version__, "updated_at": int(time.time()), "demo": demo, "accounts": accounts}
    atomic_write_json(OUT_PATH, out)
    return out


def print_summary(out):
    now = time.time()
    if out.get("demo"):
        print("(demo data)\n")
    if not out["accounts"]:
        print("No Claude accounts configured. Run `masu --detect`, or open Masu settings.")
    for a in out["accounts"]:
        head = "%s  %s  [%s]" % (a["name"], a.get("email") or "", a.get("plan") or "-")
        print(head + ("   ! " + a["error"] if a.get("error") else ""))
        for l in a["limits"]:
            line = "   %-24s %5.1f%%   " % (l["label"], l["percent"])
            at = l.get("resets_at")
            if not at:
                line += "reset time unknown"
            elif l.get("approx"):
                frm = l.get("resets_from") or at
                line += "resets ~%s-%s (est., in <= %s)" % (
                    time.strftime("%a %H:%M", time.localtime(frm)), time.strftime("%H:%M", time.localtime(at)),
                    fmt_delta(at - now))
            else:
                line += "resets %s (in %s)" % (time.strftime("%a %H:%M", time.localtime(at)), fmt_delta(at - now))
            print(line)
        if a.get("extra"):
            x = a["extra"]
            lim = " / %.2f" % x["limit"] if x.get("limit") is not None else ""
            print("   Extra usage: %.2f%s %s" % (x["used"], lim, x["currency"]))
        print()


def main(argv):
    if "--version" in argv:
        print("masu", __version__)
        return 0
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    if "--detect" in argv:
        print(json.dumps(detect_accounts(), indent=2, ensure_ascii=False))
        return 0
    out = collect(force="--force" in argv or "--update" not in argv)
    if "--update" in argv:
        return 0
    if "--json" in argv:
        print(json.dumps(out, indent=2, ensure_ascii=False))
    else:
        print_summary(out)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
