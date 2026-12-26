// SPDX-License-Identifier: GPL-2.0-or-later
// RAM, swap and CPU use of this computer, for the optional "This computer"
// block in the menu and on the desktop card.
//
// Everything is read from /proc when asked for. Nothing is stored or sent
// anywhere, and nothing runs while the block is switched off.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {readFile} from './usage.js';

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;

const CPU_WINDOW = 10; // compare with the reading closest to this many seconds ago
const MIN_WINDOW = 2; // readings closer together than this give jumpy numbers
const MAX_WINDOW = 90; // older readings say nothing about now

const WAIT_WARN = 5; // percent of recent time in which programs waited for memory
const WAIT_CRIT = 20;
const CPU_WARN = 70; // percent
const CPU_CRIT = 90;

function percentOf(part, whole) {
    return whole > 0 ? Math.round(1000 * part / whole) / 10 : 0;
}

function levelOf(value, warn, crit) {
    if (value >= crit)
        return 'crit';
    return value >= warn ? 'warn' : 'ok';
}

/**
 * RAM and swap from the text of /proc/meminfo.
 *
 * Used RAM is what programs could not get back at once (total minus
 * MemAvailable), the same figure `free` and the system monitor show.
 *
 * @param {string|null} text - contents of /proc/meminfo
 * @returns {{ram: object, swap: object|null}|null} sizes in bytes; swap is null when there is none
 */
export function parseMemory(text) {
    const kb = {};
    for (const line of (text || '').split('\n')) {
        const m = /^(\w+):\s+(\d+)/.exec(line);
        if (m)
            kb[m[1]] = Number(m[2]);
    }
    const total = kb.MemTotal || 0;
    if (!total)
        return null;
    const available = Math.min(total, kb.MemAvailable ?? kb.MemFree ?? 0);
    const ram = {total: total * KB, used: (total - available) * KB, percent: percentOf(total - available, total)};
    let swap = null;
    if (kb.SwapTotal) {
        const used = Math.max(0, kb.SwapTotal - (kb.SwapFree || 0));
        swap = {total: kb.SwapTotal * KB, used: used * KB, percent: percentOf(used, kb.SwapTotal)};
    }
    return {ram, swap};
}

/**
 * How long programs waited for memory, from the text of /proc/pressure/memory.
 *
 * @param {string|null} text - contents of /proc/pressure/memory
 * @returns {{wait10: number, wait60: number}|null} percent of the last 10 and 60 seconds;
 *     null where the kernel does not report it
 */
export function parseWait(text) {
    const line = (text || '').split('\n').find(l => l.startsWith('some '));
    if (!line)
        return null;
    const wait10 = Number(/\bavg10=([\d.]+)/.exec(line)?.[1] ?? NaN);
    const wait60 = Number(/\bavg60=([\d.]+)/.exec(line)?.[1] ?? NaN);
    const valid = v => Number.isFinite(v) && v >= 0 && v <= 100;
    return valid(wait10) && valid(wait60) ? {wait10, wait60} : null;
}

/**
 * Processor time since boot from the text of /proc/stat, added up over all cores.
 *
 * @param {string|null} text - contents of /proc/stat
 * @returns {{total: number, idle: number}|null} in clock ticks; waiting for the disk counts as idle
 */
export function parseCpu(text) {
    const fields = (text || '').split('\n', 1)[0].trim().split(/\s+/);
    if (fields[0] !== 'cpu' || fields.length < 5)
        return null;
    // user nice system idle iowait irq softirq steal; the guest fields after them are already in user
    const values = fields.slice(1, 9).map(Number);
    if (values.some(v => !Number.isFinite(v)))
        return null;
    return {total: values.reduce((a, b) => a + b, 0), idle: values[3] + (values[4] || 0)};
}

/**
 * Colour level for RAM and swap.
 *
 * Linux fills RAM with caches on purpose, so fullness alone says little. The
 * level follows how long programs had to wait for memory, and also turns when
 * RAM and swap are both nearly gone.
 *
 * @param {object} ram - from parseMemory
 * @param {object|null} swap - from parseMemory
 * @param {object|null} wait - from parseWait
 * @returns {{level: string, nearlyFull: boolean}} level is ok, warn or crit
 */
export function memoryLevel(ram, swap, wait) {
    let level = wait ? levelOf(Math.max(wait.wait10, wait.wait60), WAIT_WARN, WAIT_CRIT) : 'ok';
    const freeRam = 100 - ram.percent;
    const freeSwap = swap ? 100 - swap.percent : 0;
    const nearlyFull = freeRam < 10 && freeSwap < 20;
    if (freeRam < 5 && freeSwap < 10)
        level = 'crit';
    else if (nearlyFull && level === 'ok')
        level = 'warn';
    return {level, nearlyFull};
}

/**
 * One line saying what is wrong with memory, or '' when nothing is.
 *
 * @param {object|null} memory - the `memory` part of a reading
 * @returns {string}
 */
export function memoryNote(memory) {
    if (!memory || memory.level === 'ok')
        return '';
    const recent = memory.wait10 > memory.wait60;
    const worst = Math.round(Math.max(memory.wait10 ?? 0, memory.wait60 ?? 0));
    if (worst >= 1)
        return `Programs waited for memory ${worst}% of the last ${recent ? '10 seconds' : 'minute'}`;
    return 'RAM and swap are nearly full';
}

/**
 * Format a size in bytes as "512 MB", "8.4 GB" or "227 GB".
 *
 * @param {number} bytes - size
 * @returns {string}
 */
export function fmtSize(bytes) {
    if (bytes >= 99.95 * GB)
        return `${Math.round(bytes / GB)} GB`;
    if (bytes >= 999.5 * MB)
        return `${(bytes / GB).toFixed(1)} GB`;
    return `${Math.round(bytes / MB)} MB`;
}

/**
 * Format "8.4 of 15.4 GB"; the unit is written once when both sizes share it.
 *
 * @param {number} part - bytes used
 * @param {number} whole - bytes in total
 * @returns {string}
 */
export function fmtOf(part, whole) {
    const a = fmtSize(part);
    const b = fmtSize(whole);
    return a.slice(-2) === b.slice(-2) ? `${a.slice(0, -3)} of ${b}` : `${a} of ${b}`;
}

export class SystemMeter {
    /**
     * @param {string} [proc] - folder to read instead of /proc (tests)
     * @param {Function} [clock] - seconds on a clock that never jumps (tests)
     */
    constructor(proc = '/proc', clock = () => GLib.get_monotonic_time() / 1e6) {
        this._proc = proc;
        this._clock = clock;
        this._readings = []; // earlier CPU counters, oldest first
        this.cancellable = new Gio.Cancellable();
    }

    destroy() {
        this.cancellable.cancel();
    }

    // CPU use between now and an earlier reading, ideally one from about CPU_WINDOW seconds ago.
    _cpuUse(now, times) {
        this._readings = this._readings.filter(r => now - r.at <= MAX_WINDOW);
        let base = null;
        for (const r of this._readings) {
            const age = now - r.at;
            if (age >= MIN_WINDOW && (!base || Math.abs(age - CPU_WINDOW) < Math.abs(now - base.at - CPU_WINDOW)))
                base = r;
        }
        const last = this._readings.at(-1);
        if (!last || now - last.at >= 1)
            this._readings.push({at: now, ...times});
        const spent = base ? times.total - base.total : 0;
        if (spent <= 0)
            return null;
        const percent = Math.min(100, Math.max(0, percentOf(spent - (times.idle - base.idle), spent)));
        return {percent, seconds: Math.round(now - base.at), level: levelOf(percent, CPU_WARN, CPU_CRIT)};
    }

    /**
     * One reading of this computer.
     *
     * @returns {Promise<{ram: object|null, swap: object|null, memory: object|null, cpu: object|null}>}
     *     parts that cannot be read are null; cpu is null until a second reading
     *     at least two seconds after the first
     */
    async read() {
        const path = name => GLib.build_filenamev([this._proc, name]);
        const [meminfo, pressure, stat] = await Promise.all([
            readFile(path('meminfo'), this.cancellable),
            readFile(path('pressure/memory'), this.cancellable),
            readFile(path('stat'), this.cancellable),
        ]);
        const mem = parseMemory(meminfo);
        const wait = parseWait(pressure);
        const times = parseCpu(stat);
        return {
            ram: mem?.ram ?? null,
            swap: mem?.swap ?? null,
            memory: mem ? {...memoryLevel(mem.ram, mem.swap, wait), wait10: wait?.wait10 ?? null, wait60: wait?.wait60 ?? null} : null,
            cpu: times ? this._cpuUse(this._clock(), times) : null,
        };
    }
}
