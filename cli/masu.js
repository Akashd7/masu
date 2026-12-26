#!/usr/bin/gjs -m
// SPDX-License-Identifier: GPL-2.0-or-later
// `masu` terminal command, installed by the .deb package. It uses the same
// code as the extension (lib/usage.js) and writes the same cache file, so the
// top bar updates when you run it. Demo data (MASU_DEMO=1) is only printed.

import GLib from 'gi://GLib';
import System from 'system';

const UUID = 'masu@akashd7.github.io';
const HELP = `masu: multi-Claude usage tracker

  masu               fetch and print a summary
  masu --json        fetch and print the raw JSON
  masu --detect      list the Claude accounts found on this computer
  masu --version     print the version
  MASU_DEMO=1 masu   made-up data, for screenshots (never saved)`;

function findLibrary() {
    const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
    const candidates = [
        GLib.build_filenamev([here, '..', 'extension', 'lib', 'usage.js']), // source checkout
        GLib.build_filenamev([here, '..', 'share', 'gnome-shell', 'extensions', UUID, 'lib', 'usage.js']), // <prefix>/bin
        GLib.build_filenamev(['/usr/share/gnome-shell/extensions', UUID, 'lib', 'usage.js']),
        GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', UUID, 'lib', 'usage.js']),
    ];
    const path = candidates.find(p => GLib.file_test(p, GLib.FileTest.EXISTS));
    if (!path)
        throw new Error('Masu is not installed (lib/usage.js not found)');
    return GLib.filename_to_uri(GLib.canonicalize_filename(path, null), null);
}

function when(epoch, format = '%a %H:%M') {
    return GLib.DateTime.new_from_unix_local(epoch).format(format);
}

function printSummary(data, fmtDelta) {
    const now = Date.now() / 1000;
    if (data.demo)
        print('(demo data)\n');
    if (!data.accounts.length)
        print('No Claude accounts configured. Run `masu --detect`, or open Masu settings.');
    for (const a of data.accounts) {
        let head = `${a.name}  ${a.email || ''}  [${a.plan || '-'}]`;
        if (a.error)
            head += `   ! ${a.error}${a.error_at ? ` ${when(a.error_at, '%H:%M')}` : ''}`;
        print(head);
        for (const l of a.limits) {
            let line = `   ${l.label.padEnd(24)} ${l.percent.toFixed(1).padStart(5)}%   `;
            if (!l.resets_at)
                line += 'reset time unknown';
            else if (l.approx)
                line += `resets ~${when(l.resets_from || l.resets_at)}-${when(l.resets_at, '%H:%M')} (est., in <= ${fmtDelta(l.resets_at - now)})`;
            else
                line += `resets ${when(l.resets_at)} (in ${fmtDelta(l.resets_at - now)})`;
            print(line);
        }
        if (a.extra) {
            const x = a.extra;
            const limit = x.limit !== null ? ` / ${x.limit.toFixed(2)}` : '';
            print(`   Extra usage: ${x.used.toFixed(2)}${limit} ${x.currency}`);
        }
        print('');
    }
}

async function main(args) {
    if (args.includes('--help') || args.includes('-h')) {
        print(HELP);
        return 0;
    }
    const {MasuClient, VERSION, fmtDelta} = await import(findLibrary());
    if (args.includes('--version')) {
        print(`masu ${VERSION}`);
        return 0;
    }
    const client = new MasuClient();
    try {
        if (args.includes('--detect')) {
            print(JSON.stringify(await client.detectAccounts(), null, 2));
            return 0;
        }
        const {data, text} = await client.collect({force: true});
        if (args.includes('--json'))
            print(text.trimEnd());
        else
            printSummary(data, fmtDelta);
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
