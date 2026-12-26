// SPDX-License-Identifier: GPL-2.0-or-later
// Usage data for Masu, shared by the extension, the settings window and the
// `masu` command.
//
// Sources:
//   Claude Code login   <config_dir>/.credentials.json, then
//                       GET https://api.anthropic.com/api/oauth/usage
//   Claude desktop app  ~/.config/Claude/plan-usage-history.json, the usage
//                       samples the app records itself
//
// Login tokens are only read from disk and sent to api.anthropic.com. They are
// never written, refreshed, copied or logged.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

export const VERSION = '1.3.0';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const WEEK = 7 * 86400;
const SESSION = 5 * 3600;
const MIN_GAP = 50; // seconds between API calls per account
const MIN_GAP_FORCED = 15; // "Refresh now"

export const DEFAULTS = {
    version: 1,
    accounts: [],
    interval_sec: 180,
    panel_metric: 'session', // session | weekly | highest
    panel_show_reset: false,
    desktop_widget: true,
    desktop_position: 'top-right', // top-right | top-left | bottom-right | bottom-left
    warn_at: 60,
    crit_at: 85,
    hermes_integration: false, // show and switch the Claude Code login Hermes Agent uses
    system_stats: false, // RAM, swap and CPU of this computer in the menu and on the desktop card
};

// ---------------------------------------------------------------- helpers

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

/**
 * Read a file as text. Resolves to null if it is missing or unreadable.
 *
 * @param {string} path - file to read
 * @param {Gio.Cancellable} [cancellable] - optional cancellable
 * @returns {Promise<string|null>}
 */
export function readFile(path, cancellable = null) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (file, res) => {
            try {
                const [, bytes] = file.load_contents_finish(res);
                resolve(new TextDecoder().decode(bytes));
            } catch {
                resolve(null);
            }
        });
    });
}

async function readJson(path, cancellable) {
    const text = await readFile(path, cancellable);
    try {
        return text ? JSON.parse(text) : null;
    } catch {
        return null;
    }
}

/**
 * Replace a file's contents (atomically on local disks), creating parent folders.
 *
 * @param {string} path - file to write
 * @param {string} text - new contents
 * @param {Gio.Cancellable} [cancellable] - optional cancellable
 * @returns {Promise<void>}
 */
export function writeFile(path, text, cancellable = null) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    const bytes = new GLib.Bytes(new TextEncoder().encode(text));
    return new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).replace_contents_bytes_async(bytes, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable, (file, res) => {
                try {
                    file.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function listDirs(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).enumerate_children_async('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (file, res) => {
                let enumerator;
                try {
                    enumerator = file.enumerate_children_finish(res);
                } catch {
                    resolve([]);
                    return;
                }
                const names = [];
                const next = () => enumerator.next_files_async(100, GLib.PRIORITY_DEFAULT, cancellable, (en, r) => {
                    let infos = [];
                    try {
                        infos = en.next_files_finish(r);
                    } catch {}
                    if (!infos.length) {
                        en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                        resolve(names.sort());
                        return;
                    }
                    for (const info of infos) {
                        if (info.get_file_type() === Gio.FileType.DIRECTORY)
                            names.push(info.get_name());
                    }
                    next();
                });
                next();
            });
    });
}

function exists(path) {
    return GLib.file_test(path, GLib.FileTest.EXISTS);
}

function parseIso(s) {
    const dt = s ? GLib.DateTime.new_from_iso8601(s, null) : null;
    return dt ? dt.to_unix() : null;
}

function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
}

/**
 * Format a duration in seconds as "2d 5h", "3h 12m" or "45m".
 *
 * @param {number} sec - seconds
 * @returns {string}
 */
export function fmtDelta(sec) {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d)
        return `${d}d ${h}h`;
    return h ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Stable identifier of an account entry, used to match cached data.
 *
 * @param {object} acc - account from the config
 * @returns {string}
 */
export function accountKey(acc) {
    return `${acc.desktop_app ? 'desktop:' : ''}${acc.config_dir || '~/.claude'}`;
}

function shortLetter(name, taken) {
    const base = (name.match(/[\p{L}\p{N}]/u) || ['A'])[0].toUpperCase();
    let cand = base;
    for (let n = 2; taken.has(cand); n++)
        cand = `${base}${n}`;
    taken.add(cand);
    return cand;
}

// ---------------------------------------------------------------- API parsing

function planLabel(oauth) {
    const sub = capitalize((oauth.subscriptionType || '').trim());
    const tier = oauth.rateLimitTier || '';
    const mult = ['20x', '5x'].find(m => tier.endsWith(m));
    const max = mult ? `Max ${mult}` : '';
    if (sub && max && sub.toLowerCase() !== 'max')
        return `${sub} · ${max}`;
    return max || sub || null;
}

function parseLimits(u) {
    const out = [];
    for (const lim of u.limits || []) {
        let label;
        if (lim.kind === 'session') {
            label = 'Session (5h)';
        } else if (lim.kind === 'weekly_all') {
            label = 'Weekly · all models';
        } else if (lim.kind === 'weekly_scoped') {
            const scope = lim.scope || {};
            const name = scope.model?.display_name || scope.surface?.display_name;
            label = name ? `Weekly · ${name}` : 'Weekly · scoped';
        } else {
            label = capitalize((lim.kind || 'limit').replace(/_/g, ' '));
        }
        out.push({
            key: lim.kind,
            label,
            percent: Number(lim.percent) || 0,
            resets_at: parseIso(lim.resets_at),
            approx: false,
        });
    }
    if (out.length)
        return out;

    // Older responses only have flat fields.
    const legacy = [['five_hour', 'Session (5h)'], ['seven_day', 'Weekly · all models'],
        ['seven_day_opus', 'Weekly · Opus'], ['seven_day_sonnet', 'Weekly · Sonnet']];
    for (const [key, label] of legacy) {
        const v = u[key];
        if (v && typeof v === 'object' && v.utilization !== null && v.utilization !== undefined)
            out.push({key, label, percent: Number(v.utilization), resets_at: parseIso(v.resets_at), approx: false});
    }
    return out;
}

function parseExtra(u) {
    const s = u.spend || {};
    if (!s.enabled)
        return null;
    const used = s.used || {};
    const limit = s.limit || {};
    const scale = 10 ** Number(used.exponent ?? 2);
    return {
        currency: used.currency || 'USD',
        used: (used.amount_minor || 0) / scale,
        limit: limit.amount_minor !== null && limit.amount_minor !== undefined ? limit.amount_minor / scale : null,
    };
}

// ---------------------------------------------------------------- desktop app parsing

/**
 * Find (before, after) times around every drop in a usage series: a reset
 * happened somewhere in between.
 *
 * @param {object[]} samples - desktop app samples
 * @param {string} key - "fh" (session) or "sd" (weekly)
 * @param {number} minDrop - percentage points that count as a drop
 * @returns {number[][]}
 */
function dropIntervals(samples, key, minDrop) {
    const out = [];
    let prev = null;
    for (const s of samples) {
        const v = s.u[key];
        if (v === undefined || v === null)
            continue;
        const t = s.t / 1000;
        if (prev && (v < prev[1] - minDrop || (prev[1] > 0 && v === 0)))
            out.push([prev[0], t]);
        prev = [t, v];
    }
    return out;
}

/**
 * Weekly limits reset at a fixed time each week. Overlay the observed reset
 * intervals modulo one week and return the tightest window most of them share.
 *
 * @param {number[][]} intervals - from dropIntervals()
 * @returns {number[]|null} [lo, hi] in seconds, in the week of the last interval
 */
function weeklyPhase(intervals) {
    const iv = intervals.filter(([a, b]) => b - a < 3 * 86400);
    let best = null;
    for (const [, p] of iv) {
        const cover = [];
        for (const [a, b] of iv) {
            const k = Math.ceil((a - p) / WEEK);
            if (p + k * WEEK <= b)
                cover.push([a - k * WEEK, b - k * WEEK]);
        }
        const lo = Math.max(...cover.map(c => c[0]));
        const hi = Math.min(...cover.map(c => c[1]));
        const better = !best || cover.length > best.count ||
            (cover.length === best.count && hi - lo < best.hi - best.lo);
        if (better)
            best = {count: cover.length, lo, hi};
    }
    return best ? [best.lo, best.hi] : null;
}

function desktopLimits(samples, now) {
    const last = samples[samples.length - 1];
    const limits = [];

    const fh = last.u.fh;
    if (fh !== undefined && fh !== null) {
        let lo = null, hi = null;
        if (fh > 0) {
            // The current 5-hour window started after the last sample before it (zero usage, a drop
            // or a gap of over 5 hours) and no later than the first sample in it. It is still open at
            // the latest sample, so it also started less than 5 hours before that one.
            const lastT = last.t / 1000;
            for (let i = samples.length - 1; i > 0; i--) {
                const cur = samples[i], prv = samples[i - 1];
                const cv = cur.u.fh ?? 0, pv = prv.u.fh ?? 0;
                if (pv === 0 || cv < pv - 2 || (cur.t - prv.t) / 1000 > SESSION) {
                    lo = Math.max(prv.t / 1000, lastT - SESSION) + SESSION;
                    hi = cur.t / 1000 + SESSION;
                    if (lo > hi) // the window restarted without a visible drop
                        hi = lastT + SESSION;
                    break;
                }
            }
            if (hi !== null && hi < now)
                lo = hi = null;
            else if (lo !== null)
                lo = Math.max(lo, now);
        }
        limits.push({
            key: 'session', label: 'Session (5h)', percent: Number(fh), approx: true,
            resets_at: hi ? Math.floor(hi) : null, resets_from: lo ? Math.floor(lo) : null,
        });
    }

    const sd = last.u.sd;
    if (sd !== undefined && sd !== null) {
        let lo = null, hi = null;
        const phase = weeklyPhase(dropIntervals(samples, 'sd', 3));
        if (phase) {
            const n = Math.floor((now - phase[1]) / WEEK) + 1; // next occurrence after now
            lo = Math.max(phase[0] + n * WEEK, now);
            hi = phase[1] + n * WEEK;
        }
        limits.push({
            key: 'weekly_all', label: 'Weekly · all models', percent: Number(sd), approx: true,
            resets_at: hi ? Math.floor(hi) : null, resets_from: lo ? Math.floor(lo) : null,
        });
    }
    return limits;
}

// ---------------------------------------------------------------- results

function newResult(acc) {
    return {
        key: accountKey(acc),
        name: acc.name || 'Claude',
        short: acc.short || '',
        config_dir: acc.config_dir || '~/.claude',
        desktop_app: Boolean(acc.desktop_app),
        email: null,
        plan: null,
        source: 'api',
        ok: false,
        stale: false,
        error: null,
        error_at: null,
        logged_in: true,
        limits: [],
        extra: null,
        fetched_at: null,
        retry_at: null,
        fail_count: 0,
    };
}

function keepPrevious(res, prev, error, errorAt = null) {
    res.error = error;
    res.error_at = errorAt;
    if (prev?.limits?.length) {
        Object.assign(res, {
            limits: prev.limits, extra: prev.extra ?? null, fetched_at: prev.fetched_at ?? null,
            plan: res.plan || prev.plan || null, stale: true, ok: true,
        });
    }
    return res;
}

function demoAccounts() {
    const n = Math.floor(Date.now() / 1000);
    const lim = (key, label, percent, secs, approx = false, span = 0) => ({
        key, label, percent, approx, resets_at: n + secs, resets_from: approx ? n + secs - span : null,
    });
    const base = {
        stale: false, error: null, error_at: null, logged_in: true, extra: null, fetched_at: n,
        retry_at: null, fail_count: 0, ok: true,
    };
    return [
        {
            ...base, key: '~/.claude', name: 'Work', short: 'W', config_dir: '~/.claude', desktop_app: false,
            email: 'you@company.example', plan: 'Team · Max 5x', source: 'api',
            limits: [
                lim('session', 'Session (5h)', 34, 2 * 3600 + 17 * 60),
                lim('weekly_all', 'Weekly · all models', 18, 3 * 86400 + 5 * 3600),
                lim('weekly_scoped', 'Weekly · Opus', 6, 3 * 86400 + 5 * 3600),
            ],
        },
        {
            ...base, key: 'desktop:~/.claude-desktop', name: 'Personal', short: 'P',
            config_dir: '~/.claude-desktop', desktop_app: true, email: null, plan: 'desktop app',
            source: 'desktop', fetched_at: n - 420,
            limits: [
                lim('session', 'Session (5h)', 91, 48 * 60, true, 15 * 60),
                lim('weekly_all', 'Weekly · all models', 67, 86400 + 4 * 3600, true, 14 * 60),
            ],
        },
    ];
}

// ---------------------------------------------------------------- client

export class MasuClient {
    constructor() {
        const home = GLib.get_home_dir();
        const config = GLib.get_user_config_dir();
        this.paths = {
            home,
            config: GLib.build_filenamev([config, 'masu', 'config.json']),
            cache: GLib.build_filenamev([GLib.get_user_cache_dir(), 'masu', 'usage.json']),
            desktop: GLib.build_filenamev([config, 'Claude']),
            configHome: config,
        };
        this.cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({
            user_agent: `masu/${VERSION} (+https://github.com/akashd7/masu)`,
            timeout: 20,
        });
    }

    destroy() {
        this.cancellable.cancel();
        this._session.abort();
    }

    expand(path) {
        if (path === '~')
            return this.paths.home;
        return path.startsWith('~/') ? GLib.build_filenamev([this.paths.home, path.slice(2)]) : path;
    }

    tilde(path) {
        const abs = GLib.canonicalize_filename(this.expand(path), null);
        const home = this.paths.home;
        return abs === home || abs.startsWith(`${home}/`) ? `~${abs.slice(home.length)}` : abs;
    }

    _isDefaultDir(dir) {
        return GLib.canonicalize_filename(dir, null) ===
            GLib.canonicalize_filename(GLib.build_filenamev([this.paths.home, '.claude']), null);
    }

    _profilePath(dir) {
        // ~/.claude keeps its profile at ~/.claude.json; a CLAUDE_CONFIG_DIR keeps it inside.
        return this._isDefaultDir(dir)
            ? GLib.build_filenamev([this.paths.home, '.claude.json'])
            : GLib.build_filenamev([dir, '.claude.json']);
    }

    async _readOauth(dir) {
        const creds = await readJson(GLib.build_filenamev([dir, '.credentials.json']), this.cancellable);
        const oauth = creds?.claudeAiOauth;
        return oauth?.accessToken ? oauth : null;
    }

    async _desktopAccountUuid() {
        const cfg = await readJson(GLib.build_filenamev([this.paths.desktop, 'config.json']), this.cancellable);
        return cfg?.lastKnownAccountUuid ?? null;
    }

    // ------------------------------------------------------------ config

    async loadConfig() {
        let cfg = await readJson(this.paths.config, this.cancellable);
        if (!cfg || typeof cfg !== 'object') {
            cfg = {...DEFAULTS, accounts: await this.detectAccounts()};
            try {
                await this.saveConfig(cfg);
            } catch (e) {
                if (isCancelled(e))
                    throw e;
            }
        }
        return {...DEFAULTS, ...cfg, accounts: Array.isArray(cfg.accounts) ? cfg.accounts : []};
    }

    saveConfig(cfg) {
        return writeFile(this.paths.config, `${JSON.stringify(cfg, null, 2)}\n`, this.cancellable);
    }

    /**
     * Claude accounts on this computer: Claude Code login folders and the Claude desktop app.
     *
     * @returns {Promise<object[]>} account entries for the config
     */
    async detectAccounts() {
        const home = this.paths.home;
        const dirs = [GLib.build_filenamev([home, '.claude'])];
        const envDir = GLib.getenv('CLAUDE_CONFIG_DIR');
        if (envDir)
            dirs.push(this.expand(envDir));
        for (const name of await listDirs(home, this.cancellable)) {
            if (name.startsWith('.claude-'))
                dirs.push(GLib.build_filenamev([home, name]));
        }
        for (const name of await listDirs(this.paths.configHome, this.cancellable)) {
            if (name.startsWith('claude-'))
                dirs.push(GLib.build_filenamev([this.paths.configHome, name]));
        }

        const found = [];
        const seenDirs = new Set(), seenUuids = new Set(), taken = new Set();
        for (const dir of dirs) {
            const canon = GLib.canonicalize_filename(dir, null);
            if (seenDirs.has(canon))
                continue;
            seenDirs.add(canon);
            // eslint-disable-next-line no-await-in-loop
            const oauth = await this._readOauth(dir);
            if (!oauth || (oauth.accountUuid && seenUuids.has(oauth.accountUuid)))
                continue;
            seenUuids.add(oauth.accountUuid);
            const base = GLib.path_get_basename(canon).replace(/^\./, '');
            const words = base.replace(/^claude[-_]?/, '').split(/[-_ ]+/).filter(Boolean);
            const name = this._isDefaultDir(dir)
                ? 'Claude Code'
                : words.map(capitalize).join(' ') || base;
            found.push({name, short: shortLetter(name, taken), config_dir: this.tilde(dir), desktop_app: false, enabled: true});
        }

        if (exists(GLib.build_filenamev([this.paths.desktop, 'plan-usage-history.json']))) {
            const uuid = await this._desktopAccountUuid();
            if (!uuid || !seenUuids.has(uuid)) {
                found.push({
                    name: 'Claude Desktop', short: shortLetter('Desktop', taken),
                    config_dir: '~/.claude-desktop', desktop_app: true, enabled: true,
                });
            }
        }
        return found;
    }

    // ------------------------------------------------------------ sources

    _getJson(url, token) {
        return new Promise((resolve, reject) => {
            const msg = Soup.Message.new('GET', url);
            msg.request_headers.append('Authorization', `Bearer ${token}`);
            msg.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
            msg.request_headers.append('Accept', 'application/json');
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this.cancellable, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    const status = msg.get_status();
                    if (status !== Soup.Status.OK) {
                        const err = new Error(`HTTP ${status}`);
                        err.status = status;
                        throw err;
                    }
                    resolve(JSON.parse(new TextDecoder().decode(bytes.get_data())));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    async _fromDesktop(res, errorPrefix = null) {
        const hist = await readJson(GLib.build_filenamev([this.paths.desktop, 'plan-usage-history.json']), this.cancellable);
        let samples = (hist?.samples || []).filter(s => s && s.t && s.u && typeof s.u === 'object');
        res.source = 'desktop';
        if (!samples.length) {
            res.error = 'no usage recorded by the Claude desktop app yet';
            res.logged_in = false;
            return res;
        }
        const org = samples[samples.length - 1].org;
        samples = samples.filter(s => s.org === org);
        const now = Date.now() / 1000;
        const sampled = Math.floor(samples[samples.length - 1].t / 1000);
        const closed = now - sampled > 40 * 60;
        const parts = [errorPrefix, closed ? 'desktop app closed · last sample' : null].filter(Boolean);
        Object.assign(res, {
            ok: true, logged_in: true, limits: desktopLimits(samples, now), fetched_at: sampled,
            plan: res.plan || 'desktop app', stale: closed,
            error: parts.join(' · ') || null, error_at: closed ? sampled : null,
        });
        return res;
    }

    async _fetchAccount(acc, prev, force) {
        const res = newResult(acc);
        const dir = this.expand(acc.config_dir || '~/.claude');
        const profile = await readJson(this._profilePath(dir), this.cancellable);
        res.email = profile?.oauthAccount?.emailAddress ?? null;
        const now = Date.now() / 1000;

        const oauth = await this._readOauth(dir);
        if (!oauth) {
            if (res.desktop_app)
                return this._fromDesktop(res);
            res.error = 'not logged in';
            res.logged_in = false;
            return res;
        }
        if (res.desktop_app) {
            const want = await this._desktopAccountUuid();
            if (want && oauth.accountUuid && oauth.accountUuid !== want)
                return this._fromDesktop(res, 'Claude Code login here is a different account');
        }
        res.plan = planLabel(oauth);

        if ((oauth.expiresAt || 0) / 1000 <= now) {
            const msg = 'login expired · open Claude Code once to refresh it';
            return res.desktop_app ? this._fromDesktop(res, msg) : keepPrevious(res, prev, msg);
        }

        if (prev?.source === 'api') {
            res.fail_count = prev.fail_count || 0;
            if ((prev.retry_at || 0) > now) {
                res.retry_at = prev.retry_at;
                return res.desktop_app
                    ? this._fromDesktop(res, 'rate-limited')
                    : keepPrevious(res, prev, 'rate-limited · next try', prev.retry_at);
            }
            const gap = force ? MIN_GAP_FORCED : MIN_GAP;
            if (prev.ok && !prev.stale && prev.fetched_at && now - prev.fetched_at < gap)
                return {...prev, name: res.name, short: res.short, email: res.email || prev.email};
        }

        try {
            const u = await this._getJson(USAGE_URL, oauth.accessToken);
            Object.assign(res, {
                ok: true, limits: parseLimits(u), extra: parseExtra(u), fetched_at: Math.floor(now), fail_count: 0,
            });
            return res;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            let msg, at = null;
            if (e.status === 429) {
                res.fail_count += 1;
                res.retry_at = Math.floor(now + Math.min(1800, 300 * 2 ** (res.fail_count - 1)));
                msg = 'rate-limited · next try';
                at = res.retry_at;
            } else if (e.status === 401) {
                msg = 'login rejected · sign in again with Claude Code';
            } else if (e.status) {
                msg = `usage service error (HTTP ${e.status})`;
            } else if (e instanceof SyntaxError) {
                msg = 'unexpected response from the usage service';
            } else {
                msg = 'offline';
            }
            if (res.desktop_app)
                return this._fromDesktop(res, msg.replace(' · next try', ''));
            return keepPrevious(res, prev, msg, at);
        }
    }

    /**
     * Fetch every enabled account and write ~/.cache/masu/usage.json.
     *
     * With MASU_DEMO set, the made-up accounts are returned and the cache file
     * is left alone, so they never replace or mix with real numbers.
     *
     * @param {object} [options] - options
     * @param {boolean} [options.force] - user-requested refresh (shorter minimum gap)
     * @returns {Promise<{data: object, text: string}>} the data and its JSON text (what is written
     *     to the cache, except in demo mode)
     */
    async collect({force = false} = {}) {
        const demo = Boolean(GLib.getenv('MASU_DEMO'));
        let accounts = [];
        if (demo) {
            accounts = demoAccounts();
        } else {
            const cfg = await this.loadConfig();
            const prevData = await readJson(this.paths.cache, this.cancellable);
            // Masu 1.2.0 and older wrote demo data to the cache. Never keep it as an account's last numbers.
            const prevAccounts = prevData?.demo ? [] : prevData?.accounts || [];
            const prev = new Map(prevAccounts.filter(a => a?.key).map(a => [a.key, a]));
            for (const acc of cfg.accounts) {
                if (acc.enabled === false)
                    continue;
                try {
                    // eslint-disable-next-line no-await-in-loop
                    accounts.push(await this._fetchAccount(acc, prev.get(accountKey(acc)), force));
                } catch (e) {
                    if (isCancelled(e))
                        throw e;
                    const r = newResult(acc);
                    r.error = `internal error (${e.name || 'Error'})`;
                    accounts.push(r);
                }
            }
        }
        const data = {version: VERSION, updated_at: Math.floor(Date.now() / 1000), demo, accounts};
        const text = `${JSON.stringify(data, null, 2)}\n`;
        if (!demo)
            await writeFile(this.paths.cache, text, this.cancellable);
        return {data, text};
    }
}
