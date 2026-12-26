// SPDX-License-Identifier: GPL-2.0-or-later
// Tests for lib/system.js (RAM, swap and CPU of this computer) on made-up /proc files.
//
// usage: gjs -m tests/system-test.js [path to lib/system.js]
//        (default: the one in this source checkout)

import GLib from 'gi://GLib';
import System from 'system';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const library = System.programArgs[0] || GLib.build_filenamev([here, '..', 'extension', 'lib', 'system.js']);
const GB_KB = 1024 * 1024;
let failures = 0;

function check(name, got, want) {
    const a = JSON.stringify(got);
    const b = JSON.stringify(want);
    if (a !== b) {
        failures++;
        print(`FAIL  ${name}\n      got  ${a}\n      want ${b}`);
    }
}

function meminfo({total = 16 * GB_KB, available = 0.3, swapTotal = 16 * GB_KB, swapFree = 0.6} = {}) {
    return `MemTotal:       ${total} kB\nMemFree:          200000 kB\nMemAvailable:   ${Math.floor(total * available)} kB\n` +
        `SwapTotal:      ${swapTotal} kB\nSwapFree:       ${Math.floor(swapTotal * swapFree)} kB\nHugePages_Total:       0\n`;
}

function testParsing(lib) {
    const {ram, swap} = lib.parseMemory(meminfo());
    check('ram total', ram.total, 16 * 1024 ** 3);
    check('ram percent', ram.percent, 70);
    check('swap percent', swap.percent, 40);
    check('no swap', lib.parseMemory(meminfo({swapTotal: 0})).swap, null);
    check('garbage meminfo', lib.parseMemory('garbage\n'), null);
    check('missing meminfo', lib.parseMemory(null), null);
    check('old kernel without MemAvailable', lib.parseMemory('MemTotal: 1000 kB\nMemFree: 250 kB\n').ram.percent, 75);

    check('wait', lib.parseWait('some avg10=1.50 avg60=0.42 avg300=1.00 total=123\nfull avg10=9.00 avg60=9.00 avg300=0.00 total=1\n'),
        {wait10: 1.5, wait60: 0.42});
    for (const bad of [null, '', 'full avg10=1 avg60=1\n', 'some avg10=x avg60=1\n', 'some avg10=250 avg60=1\n', 'some avg10=1\n'])
        check(`wait: ${JSON.stringify(bad)}`, lib.parseWait(bad), null);

    //                         user nice system idle iowait irq softirq steal guest
    check('cpu', lib.parseCpu('cpu  100 20 30 4000 500 6 7 8 999 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n'),
        {total: 100 + 20 + 30 + 4000 + 500 + 6 + 7 + 8, idle: 4500});
    check('cpu: other first line', lib.parseCpu('intr 5\n'), null);
    check('cpu: not numbers', lib.parseCpu('cpu a b c d e\n'), null);
    check('cpu: missing', lib.parseCpu(null), null);
}

function testLevels(lib) {
    const level = (ramPct, swapPct, wait) => lib.memoryLevel({percent: ramPct}, swapPct === null ? null : {percent: swapPct}, wait);
    check('full RAM is fine while nothing waits', level(93, 73, {wait10: 0.1, wait60: 0.5}), {level: 'ok', nearlyFull: false});
    check('waiting in the last 10 s', level(50, 10, {wait10: 6, wait60: 1}).level, 'warn');
    check('waiting in the last minute', level(50, 10, {wait10: 1, wait60: 25}).level, 'crit');
    check('nearly full, nothing waiting', level(92, 85, {wait10: 0, wait60: 0}), {level: 'warn', nearlyFull: true});
    check('all but gone', level(97, 95, {wait10: 0, wait60: 0}), {level: 'crit', nearlyFull: true});
    check('no swap, RAM all but gone', level(97, null, null), {level: 'crit', nearlyFull: true});
    check('no swap, kernel reports no waiting', level(70, null, null), {level: 'ok', nearlyFull: false});

    check('note: fine', lib.memoryNote({level: 'ok', nearlyFull: false, wait10: 0, wait60: 0}), '');
    check('note: recent', lib.memoryNote({level: 'warn', nearlyFull: false, wait10: 6.4, wait60: 1}), 'Programs waited for memory 6% of the last 10 seconds');
    check('note: minute', lib.memoryNote({level: 'crit', nearlyFull: true, wait10: 3, wait60: 33.25}), 'Programs waited for memory 33% of the last minute');
    check('note: full', lib.memoryNote({level: 'warn', nearlyFull: true, wait10: null, wait60: null}), 'RAM and swap are nearly full');
    check('note: none', lib.memoryNote(null), '');

    const MB = 1024 ** 2, GB = 1024 ** 3;
    check('sizes', [0, 49.6 * MB, 999.4 * MB, 1006 * MB, 13.24 * GB, 99.94 * GB, 99.96 * GB, 227.3 * GB].map(lib.fmtSize),
        ['0 MB', '50 MB', '999 MB', '1.0 GB', '13.2 GB', '99.9 GB', '100 GB', '227 GB']);
    check('of', [lib.fmtOf(8.1 * GB, 15.4 * GB), lib.fmtOf(512 * MB, 15.4 * GB), lib.fmtOf(100 * MB, 800 * MB)],
        ['8.1 of 15.4 GB', '512 MB of 15.4 GB', '100 of 800 MB']);
}

async function testMeter(lib) {
    const dir = GLib.Dir.make_tmp('masu-system-XXXXXX');
    GLib.mkdir_with_parents(GLib.build_filenamev([dir, 'pressure']), 0o755);
    const put = (name, text) => GLib.file_set_contents(GLib.build_filenamev([dir, name]), text);
    let now = 1000;
    let total = 10000, idle = 5000;
    // 4 cores at 100 ticks a second, `busy` being the share in use
    const pass = (seconds, busy) => {
        now += seconds;
        total += seconds * 400;
        idle += Math.round(seconds * 400 * (1 - busy));
        put('stat', `cpu  ${total - idle} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 0 0 0 0 0 0 0 0 0 0\n`);
    };
    try {
        put('meminfo', meminfo());
        put('pressure/memory', 'some avg10=0.00 avg60=0.42 avg300=1.00 total=123\n');
        pass(0, 0);
        const meter = new lib.SystemMeter(dir, () => now);

        const first = await meter.read();
        check('first reading: memory', [first.ram.percent, first.swap.percent, first.memory], [70, 40, {level: 'ok', nearlyFull: false, wait10: 0, wait60: 0.42}]);
        check('first reading: no CPU yet', first.cpu, null);
        pass(1, 1);
        check('one second is too short', (await meter.read()).cpu, null);
        pass(4, 0.2);
        check('five seconds', (await meter.read()).cpu, {percent: 36, seconds: 5, level: 'ok'});
        pass(5, 0.2);
        check('ten seconds', (await meter.read()).cpu, {percent: 28, seconds: 10, level: 'ok'});
        pass(5, 0.8);
        check('ten seconds, load rising', (await meter.read()).cpu, {percent: 50, seconds: 10, level: 'ok'});
        pass(5, 0.8);
        check('warn level', (await meter.read()).cpu, {percent: 80, seconds: 10, level: 'warn'});
        pass(5, 1);
        pass(5, 1);
        check('crit level', (await meter.read()).cpu, {percent: 100, seconds: 10, level: 'crit'});
        now += 20;
        check('counters stood still', (await meter.read()).cpu, null);
        pass(300, 0.1);
        check('after a long pause the old readings are dropped', (await meter.read()).cpu, null);
        pass(5, 0.1);
        check('and it starts again', (await meter.read()).cpu, {percent: 10, seconds: 5, level: 'ok'});

        put('meminfo', meminfo({available: 0.03, swapFree: 0.04}));
        put('pressure/memory', 'some avg10=41.50 avg60=33.25 avg300=1.00 total=123\n');
        const bad = await meter.read();
        check('trouble', [bad.ram.percent, bad.swap.percent, bad.memory], [97, 96, {level: 'crit', nearlyFull: true, wait10: 41.5, wait60: 33.25}]);

        GLib.unlink(GLib.build_filenamev([dir, 'pressure', 'memory']));
        put('meminfo', meminfo({swapTotal: 0}));
        const bare = await meter.read();
        check('no swap, no pressure file', [bare.swap, bare.memory], [null, {level: 'ok', nearlyFull: false, wait10: null, wait60: null}]);

        GLib.unlink(GLib.build_filenamev([dir, 'meminfo']));
        GLib.unlink(GLib.build_filenamev([dir, 'stat']));
        check('nothing readable', await meter.read(), {ram: null, swap: null, memory: null, cpu: null});
        meter.destroy();
    } finally {
        for (const name of ['meminfo', 'stat', 'pressure/memory', 'pressure', ''])
            GLib.remove(GLib.build_filenamev([dir, name]));
    }

    // This computer's real numbers: only that they are sane.
    const real = new lib.SystemMeter();
    const reading = await real.read();
    real.destroy();
    check('real RAM is read', reading.ram.percent > 0 && reading.ram.percent <= 100 && reading.ram.used <= reading.ram.total, true);
    check('real level is known', ['ok', 'warn', 'crit'].includes(reading.memory.level), true);
}

async function main() {
    const lib = await import(GLib.filename_to_uri(GLib.canonicalize_filename(library, null), null));
    testParsing(lib);
    testLevels(lib);
    await testMeter(lib);
}

const loop = new GLib.MainLoop(null, false);
main()
    .catch(e => {
        failures++;
        printerr(`system-test: ${e}\n${e.stack ?? ''}`);
    })
    .finally(() => loop.quit());
loop.run();
print(failures ? `${failures} system test(s) failed` : 'all system tests passed');
System.exit(failures ? 1 : 0);
