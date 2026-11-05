/**
 * The app's own log: what it writes to the console, uncaught errors, and each activity's
 * step-by-step trace. A player sends it from Help (an app_log event: admin page → Audit log), or
 * deletes it there.
 *
 * Kept on the device sealed for the server's vault (sealed-log.js): lines wait in memory for a few
 * seconds, then are encrypted with this app open's key, which is never stored. So the device can't
 * read its own stored log, and only an organiser who unlocks phone logs can.
 * The device keeps the log from the start of the last 5 activities on (and 450 kB at most).
 *
 * Imported first by app.js, so it sees startup from the beginning.
 */

import { startSegment } from '@questconquer/platform/client';

const STORE = 'tc.appLog';         // { activity: activities started so far, segments: [{ tag, startedAt, segment }] }
const KEY_STORE = 'tc.appLogKey';  // the vault's public key { pem, kid } (public, so kept in the clear)
const KEEP_ACTIVITIES = 5;
const MAX_STORED_CHARS = 450000;   // under the server's 500 kB per report
const MAX_BUFFER = 300;            // lines kept in memory while there's no key yet
const FLUSH_LINES = 50;
const FLUSH_MS = 10000;
const MAX_LINE_CHARS = 300;

let buffer = [];        // [time, kind, sessionId, text] not sealed yet
let writer = null;      // this segment's sealer: its key is only in memory
let sessionId = null;   // the activity being recorded, if any
let chain = Promise.resolve();

const original = {};

function load(key) {
    try {
        return JSON.parse(localStorage.getItem(key));
    } catch (error) {
        return null;
    }
}

function save(key, value) {
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch (error) {
        return false;
    }
}

const readState = () => load(STORE) || { activity: 0, segments: [] };

// The last 5 activities on, within the size limit (oldest dropped first)
function saveState(state) {
    state.segments = state.segments.filter(s => s.tag > state.activity - KEEP_ACTIVITIES);
    while (JSON.stringify(state).length > MAX_STORED_CHARS) {
        if (state.segments.length > 1) state.segments.shift();
        else if (state.segments.length && state.segments[0].segment.batches.length) state.segments[0].segment.batches.shift();
        else break;
    }
    while (!save(STORE, state) && state.segments.length > 1) state.segments.shift();
}

// One task at a time, so batches are stored in order
function queue(task) {
    const run = chain.then(task);
    chain = run.catch(error => original.warn('App log:', error));
    return run;
}

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');

async function newSegment() {
    const key = load(KEY_STORE);
    if (!key) {
        writer = null;
        return;
    }
    writer = await startSegment(key, newId());
    const state = readState();
    state.segments.push({ tag: state.activity, startedAt: Date.now(), segment: writer.segment });
    saveState(state);
}

async function sealBuffer(retry = true) {
    if (!writer || !buffer.length) return;
    const entries = buffer;
    buffer = [];
    const batch = await writer.seal(entries);
    const state = readState();
    const stored = state.segments.find(s => s.segment.id === writer.segment.id);
    if (!stored) {
        // Dropped for space: carry on in a new segment (without storage, lines stay in memory only)
        buffer = [...entries, ...buffer].slice(-MAX_BUFFER);
        if (!retry) return;
        await newSegment();
        return sealBuffer(false);
    }
    stored.segment.batches.push({ ...batch, n: entries.length });
    saveState(state);
}

const flush = () => queue(sealBuffer).catch(() => {});

function describe(value) {
    if (value instanceof Error) return `${value.name}${value.code ? ` (${value.code})` : ''}: ${value.message}`;
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch (error) {
        return String(value);
    }
}

function record(kind, args) {
    const time = `${new Date().toISOString().slice(11, 23)} +${Math.round(performance.now())}ms`;
    buffer.push([time, kind, sessionId, args.map(describe).join(' ').slice(0, MAX_LINE_CHARS)]);
    if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
    if (writer && buffer.length >= FLUSH_LINES) flush();
}

for (const level of ['log', 'info', 'warn', 'error']) {
    original[level] = console[level].bind(console);
    console[level] = (...args) => {
        record(level, args);
        original[level](...args);
    };
}
window.addEventListener('error', e => record('uncaught', [e.error || e.message]));
window.addEventListener('unhandledrejection', e => record('unhandled', [e.reason]));
setInterval(flush, FLUSH_MS);
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
window.addEventListener('pagehide', flush);

// Activity traces used to wait unsealed in local storage: none are kept now
try {
    Object.keys(localStorage).filter(k => k.startsWith('tc.trace.')).forEach(k => localStorage.removeItem(k));
} catch (error) { /* no storage */ }

queue(newSegment).catch(() => {});

/**
 * The vault's public key from the server (audit.logKey()): kept for next time, and a new
 * segment if the key changed
 */
export function useLogKey({ pem, kid }) {
    const known = load(KEY_STORE);
    if (known && known.kid === kid && known.pem === pem && writer) return;
    save(KEY_STORE, { pem, kid });
    queue(async () => {
        await newSegment();
        await sealBuffer();
    }).catch(() => {});
}

// An activity's steps (the recording trace): a new activity starts a new segment and counts towards the 5 kept
export function startActivity(id) {
    queue(async () => {
        await sealBuffer();
        const state = readState();
        state.activity++;
        saveState(state);
        sessionId = id;
        await newSegment();
    }).catch(() => {});
}

export function resumeActivity(id) {
    sessionId = id;
}

export function trace(message) {
    if (sessionId) record('trace', [message]);
}

export function endActivity(outcome) {
    trace(outcome);
    sessionId = null;
}

// Everything kept, sealed, for sending; then forgetSent(ids) once the server has it
export function sealedLogs() {
    return queue(async () => {
        await sealBuffer();
        return readState().segments.map(s => s.segment);
    });
}

export function forgetSent(ids) {
    return queue(async () => {
        const state = readState();
        state.segments = state.segments.filter(s => !ids.includes(s.segment.id));
        saveState(state);
        if (!writer || ids.includes(writer.segment.id)) await newSegment();
    });
}

// Help → delete the logs on this phone
export function clearLogs() {
    return queue(async () => {
        buffer = [];
        const state = readState();
        state.segments = [];
        saveState(state);
        await newSegment();
    });
}
