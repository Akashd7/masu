#!/usr/bin/gjs -m
// SPDX-License-Identifier: GPL-2.0-or-later
// Masu for COSMIC: a plugin for cbar (https://github.com/alexandreprates/cbar),
// the scriptable COSMIC panel applet. cbar runs this file every 3 minutes (the
// "3m" in its name) and shows what it prints: the first line in the panel,
// the lines after "---" in the popup.
//
// It uses the same data code as the GNOME extension (lib/usage.js), installed
// by integrations/cosmic/install.sh under ~/.local/share/masu.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

const REPO = 'https://github.com/akashd7/masu';
const COLORS = {ok: '#57e389', warn: '#ffa348', crit: '#ff6b6b'};
const DIM = '#8b949e';
const BAR_CELLS = 24;
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
<path fill="#2e3436" d="M1 4.75 L8 8.5 L8 14.75 L1 11 Z"/>
<path fill="#2e3436" fill-opacity="0.6" d="M8 8.5 L15 4.75 L15 11 L8 14.75 Z"/>
<path fill="#2e3436" fill-rule="evenodd" d="M8 1 L15 4.75 L8 8.5 L1 4.75 Z M8 2.75 L3.7 4.75 L8 6.75 L12.3 4.75 Z"/>
<path fill="#2e3436" fill-opacity="0.45" d="M5.3 5.5 L8 4.25 L10.7 5.5 L8 6.75 Z"/>
</svg>`;

function libraryUri() {
    const path = GLib.getenv('MASU_LIB') ||
        GLib.build_filenamev([GLib.get_user_data_dir(), 'masu', 'extension', 'lib', 'usage.js']);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        throw new Error(`Masu data code not found at ${path}. Run the Masu for COSMIC installer again.`);
    return GLib.filename_to_uri(path, null);
}

// ------------------------------------------------------------ cbar output

// cbar splits a line at the first "|" into text and key=value options, and
// reads one item per line.
function clean(text) {
    return String(text ?? '').replace(/\|/g, '/').replace(/[\r\n]+/g, ' ').trim();
}

function item(text, options = {}, depth = 0) {
    const opts = Object.entries(options)
        .filter(([, v]) => v !== undefined && v !== null && v !== false)
        .map(([k, v]) => {
            const value = String(v);
            return /\s/.test(value) ? `${k}='${value.replace(/'/g, '')}'` : `${k}=${value}`;
        });
    return `${'--'.repeat(depth)}${clean(text)}${opts.length ? ` | ${opts.join(' ')}` : ''}`;
}

function info(text, options = {}) {
    return item(text, {disabled: true, ...options}, 1);
}

// ------------------------------------------------------------ formatting

function use24h() {
    const forced = GLib.getenv('MASU_CLOCK');
    if (forced)
        return forced !== '12h';
    // COSMIC's clock setting; the panel clock defaults to 12-hour when it is not set.
    const path = GLib.build_filenamev([GLib.get_user_config_dir(), 'cosmic',
        'com.system76.CosmicAppletTime', 'v1', 'military_time']);
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return new TextDecoder().decode(bytes).trim() === 'true';
    } catch {
        return !(GLib.getenv('XDG_CURRENT_DESKTOP') || '').toUpperCase().includes('COSMIC');
    }
}

function makeFormatter(fmtDelta) {
    const h24 = use24h();
    const when = (epoch, withDay = true) => {
        const dt = GLib.DateTime.new_from_unix_local(epoch);
        const now = GLib.DateTime.new_now_local();
        const time = dt.format(h24 ? '%H:%M' : '%-l:%M %p');
        const today = dt.get_year() === now.get_year() && dt.get_day_of_year() === now.get_day_of_year();
        return today || !withDay ? time : `${dt.format('%a')} ${time}`;
    };
    const reset = lim => {
        const at = lim.resets_at;
        if (!at)
            return lim.approx ? 'reset time unknown' : '';
        const left = at - Date.now() / 1000;
        if (left <= 0)
            return lim.approx ? 'reset due, waiting for the desktop app' : 'reset, refreshing soon';
        if (!lim.approx)
            return `resets ${when(at)} · in ${fmtDelta(left)}`;
        const from = lim.resets_from || at;
        const range = at - from > 20 * 60 ? `${when(from)}–${when(at, false)}` : when(at);
        return `resets ~${range} (est.) · in ≤ ${fmtDelta(left)}`;
    };
    return {when, reset};
}

function level(pct, cfg) {
    if (pct >= Number(cfg.crit_at))
        return 'crit';
    return pct >= Number(cfg.warn_at) ? 'warn' : 'ok';
}

function bar(pct) {
    const filled = Math.max(0, Math.min(BAR_CELLS, Math.round(BAR_CELLS * pct / 100)));
    return '█'.repeat(filled) + '░'.repeat(BAR_CELLS - filled);
}

function panelLimit(acc, metric) {
    const limits = acc.limits || [];
    const highest = () => limits.reduce((a, l) => !a || l.percent > a.percent ? l : a, null);
    if (metric === 'highest')
        return highest();
    const keys = metric === 'weekly' ? ['weekly_all', 'seven_day'] : ['session', 'five_hour'];
    return limits.find(l => keys.includes(l.key)) || highest();
}

function loginCommand(dir) {
    return !dir || dir === '~/.claude' ? 'claude auth login' : `CLAUDE_CONFIG_DIR=${dir} claude auth login`;
}

// ------------------------------------------------------------ output

function render(data, cfg, client, fmtDelta) {
    const fmt = makeFormatter(fmtDelta);
    const accounts = data.accounts || [];
    const out = [];

    // Panel line: one letter and percentage per account, coloured by the worst one.
    const parts = [];
    let worst = 'ok';
    const rank = {ok: 0, warn: 1, crit: 2};
    for (const acc of accounts) {
        const short = acc.short || (acc.name || '?').charAt(0).toUpperCase();
        const lim = panelLimit(acc, cfg.panel_metric);
        if (acc.logged_in === false || !lim) {
            parts.push(`${short} –`);
            continue;
        }
        let text = `${short} ${Math.round(lim.percent)}%`;
        const left = lim.resets_at ? lim.resets_at - Date.now() / 1000 : 0;
        if (cfg.panel_show_reset && left > 0)
            text += ` ${lim.approx ? '~' : ''}${fmtDelta(left)}`;
        parts.push(text);
        const lv = level(lim.percent, cfg);
        if (rank[lv] > rank[worst])
            worst = lv;
    }
    out.push(item(parts.length ? parts.join('   ') : 'Masu', {
        templateImage: GLib.base64_encode(new TextEncoder().encode(ICON)),
        color: worst === 'ok' ? null : COLORS[worst],
        width: 380,
    }));
    out.push('---');

    if (!accounts.length) {
        out.push(item('No Claude accounts yet', {disabled: true}));
        out.push(info('Sign in with Claude Code (claude auth login), then press Detect accounts.', {color: DIM}));
    }

    for (const acc of accounts) {
        const showPlan = acc.plan && acc.source !== 'desktop';
        const head = showPlan ? `${acc.name} · ${acc.plan}` : acc.name;
        out.push(item(head, {disabled: true, size: 15}));
        if (acc.email)
            out.push(info(acc.email, {color: DIM, size: 12}));
        else if (acc.source === 'desktop' && acc.fetched_at && !acc.error)
            out.push(info(`from the Claude desktop app · ${fmt.when(acc.fetched_at)}`, {color: DIM, size: 12}));

        if (acc.logged_in === false) {
            if (acc.desktop_app) {
                out.push(info(acc.error || 'No data from the Claude desktop app yet', {color: COLORS.warn}));
            } else {
                out.push(info('Not signed in. Run in a terminal:', {color: COLORS.warn}));
                out.push(info(loginCommand(acc.config_dir), {color: DIM, size: 12}));
            }
            out.push('---');
            continue;
        }
        if (acc.error) {
            let text = acc.error;
            if (acc.error_at)
                text += ` ${fmt.when(acc.error_at)}`;
            if (acc.stale && acc.source !== 'desktop')
                text += ' · cached';
            out.push(info(text, {color: COLORS.warn, size: 12}));
        }
        for (const l of acc.limits || []) {
            const color = COLORS[level(l.percent, cfg)];
            out.push(info(`${l.label} · ${Math.round(l.percent)}%`, {color}));
            out.push(info(bar(l.percent), {color, size: 9}));
            const reset = fmt.reset(l);
            if (reset)
                out.push(info(reset, {color: DIM, size: 12}));
        }
        if (acc.extra) {
            const x = acc.extra;
            const lim = x.limit !== null && x.limit !== undefined ? ` / ${x.limit.toFixed(2)}` : '';
            out.push(info(`Extra usage: ${x.used.toFixed(2)}${lim} ${x.currency}`, {color: DIM, size: 12}));
        }
        out.push('---');
    }

    const updated = data.updated_at ? `Updated ${fmt.when(data.updated_at)}` : 'Not updated yet';
    out.push(item(`${updated}${data.demo ? ' · demo data' : ''}`, {disabled: true, color: DIM, size: 12}));
    out.push(item('Refresh now', {param1: 'refresh', refresh: true}));
    out.push(item('Detect accounts', {param1: 'detect', refresh: true}));
    out.push(item('Edit settings', {
        bash: '/bin/sh',
        param1: '-c',
        param2: 'command -v cosmic-edit >/dev/null && exec cosmic-edit "$0" || exec xdg-open "$0"',
        param3: client.paths.config,
    }));
    out.push(item('Usage on claude.ai', {href: 'https://claude.ai/settings/usage'}));
    out.push(item('About Masu', {href: REPO}));
    return out.join('\n');
}

function renderError(message) {
    return [
        item('Masu !', {color: COLORS.warn}),
        '---',
        item(message, {disabled: true, color: COLORS.warn}),
        item('Refresh now', {param1: 'refresh', refresh: true}),
        item('About Masu', {href: REPO}),
    ].join('\n');
}

// ------------------------------------------------------------ main

// print() converts text to the locale's charset and turns "·" and "█" into "?"
// when no UTF-8 locale is set, so write UTF-8 bytes to stdout directly.
async function writeOut(text) {
    let stream;
    try {
        const {default: GioUnix} = await import('gi://GioUnix');
        stream = new GioUnix.OutputStream({fd: 1, close_fd: false});
    } catch {
        stream = new Gio.UnixOutputStream({fd: 1, close_fd: false});
    }
    stream.write_all(new TextEncoder().encode(`${text}\n`), null);
    stream.flush(null);
}

async function main(args) {
    let lib;
    try {
        lib = await import(libraryUri());
    } catch (e) {
        await writeOut(renderError(e.message));
        return 0;
    }
    const {MasuClient, accountKey, fmtDelta} = lib;
    const client = new MasuClient();
    try {
        if (args[0] === 'detect') {
            // Add accounts found on this computer that are not in the settings yet.
            const cfg = await client.loadConfig();
            const have = new Set(cfg.accounts.map(accountKey));
            const taken = new Set(cfg.accounts.map(a => a.short));
            for (const acc of await client.detectAccounts()) {
                if (have.has(accountKey(acc)))
                    continue;
                let short = acc.short;
                for (let n = 2; taken.has(short); n++)
                    short = `${acc.short.charAt(0)}${n}`;
                taken.add(short);
                cfg.accounts.push({...acc, short});
            }
            await client.saveConfig(cfg);
            await client.collect({force: true});
            return 0;
        }
        if (args[0] === 'refresh') {
            await client.collect({force: true});
            return 0;
        }
        const cfg = await client.loadConfig();
        const {data} = await client.collect({force: false});
        await writeOut(render(data, cfg, client, fmtDelta));
        return 0;
    } catch (e) {
        await writeOut(renderError(`Could not read usage: ${e.message ?? e}`));
        return 0;
    } finally {
        client.destroy();
    }
}

let status = 0;
const loop = new GLib.MainLoop(null, false);
main(System.programArgs)
    .then(code => {
        status = code;
    })
    .catch(e => {
        printerr(`masu: ${e.message ?? e}`);
        status = 1;
    })
    .finally(() => loop.quit());
loop.run();
System.exit(status);
