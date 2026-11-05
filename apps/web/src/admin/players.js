/**
 * The admin page's Players tab: find a player and see what's public about them (nickname, team,
 * scores, land, whether they're out now). Their full record needs a reason and a passkey check for
 * that player, and opening it is audited and raises an alert. The record has their account (sign-up,
 * sign-in methods, suspension), their quests and how each entry was paid for, their land and
 * activities, their audit trail and the alerts about them. From it, an organiser can reveal their
 * personal data (another passkey check, as in the audit log) and suspend or unlock their account
 * (a passkey check for that player). Records are kept only in this page view.
 */

import { services, state, $, escapeHtml, playerLabel, teamLabel, isQuestingNow, showFormMessage } from './context.js';
import { describeEvent } from './audit.js';
import { PRIVATE_FIELDS, SHARE_LABELS } from '@questconquer/identity';
import { SIGNATURE_STATUS } from '@questconquer/territory';
import { PATCH_COLOURS } from '@questconquer/quest-engine';
import { tapestryHtml } from '../patches-view.js';

let selected = null;      // the player shown
let file = null;          // their record, once opened
let reason = '';          // the reason given when it was opened (reused for reveals in the same view)
let revealed = {};        // 'player' or an event ID -> decrypted fields, for the player shown

const REASON_MIN = 8;
const day = ms => (ms ? new Date(ms).toLocaleDateString() : '-');
const time = ms => (ms ? new Date(ms).toLocaleString() : '-');
const km2 = n => `${(n || 0).toFixed(2)} km²`;

const PAYMENT = {
    not_required: 'Free',
    pending: 'Payment pending',
    paid: 'Paid',
    refunded: 'Refunded',
    failed: 'Payment failed'
};
const SOURCES = { gps: 'GPS', gpx: 'GPX upload', strava: 'Strava', click: 'Click (test)' };
const PERSONAL_LABELS = {
    email: 'Email', emailVerified: 'Email verified', realName: 'Real name', provider: 'Sign-in method',
    lastSignInAt: 'Last sign-in', lastSignInIp: 'Last sign-in IP', ip: 'IP address', userAgent: 'Device',
    device: 'Device', route: 'GPS route', gpxName: 'GPX name', fileName: 'File name'
};
const personalValue = (key, value) => (key.endsWith('At') ? time(value) : key === 'route' ? '(GPS route: see the Audit log tab for the map)' : String(value));

function passkeyError(error) {
    if (error.name === 'NotAllowedError') return 'The passkey check was cancelled.';
    return error.message;
}

// --- The list ---

// Which accounts' emails aren't verified (from Firebase Auth, through the server); fetched again as players join
let emailStatus = { unverified: new Set(), verifiedByOrganiser: new Set() };
let emailStatusFor = -1;

async function loadEmailStatus(force = false) {
    const count = Object.keys(state.players).length;
    if (!force && emailStatusFor === count) return;
    emailStatusFor = count;
    try {
        const status = await services.identity.players.emailStatus();
        emailStatus = { unverified: new Set(status.unverified), verifiedByOrganiser: new Set(status.verifiedByOrganiser) };
        renderPlayers();
    } catch (error) {
        console.warn('Could not load which emails are verified:', error);
    }
}

function emailNote(uid) {
    if (!emailStatus.unverified.has(uid)) return '';
    return emailStatus.verifiedByOrganiser.has(uid) ? 'Email not verified · verified by an organiser' : 'Email not verified';
}

export function renderPlayers() {
    if (!$('playerList')) return;
    loadEmailStatus();
    const search = $('playerSearch').value.trim().toLowerCase();
    const now = Date.now();
    const rows = Object.entries(state.players)
        .filter(([uid, p]) => !search || playerLabel(uid).toLowerCase().includes(search) || uid.toLowerCase().startsWith(search)
            || (p.teamId && teamLabel(p.teamId).toLowerCase().includes(search)))
        .sort((a, b) => playerLabel(a[0]).localeCompare(playerLabel(b[0])));
    $('playerCount').textContent = `${rows.length} of ${Object.keys(state.players).length}`;
    $('playerList').innerHTML = rows.length === 0 ? '<div class="empty">No players match</div>' : rows.map(([uid, p]) => `
        <button class="player-row ${uid === selected ? 'active' : ''} ${emailStatus.unverified.has(uid) ? 'unverified' : ''}" data-player="${escapeHtml(uid)}">
            ${isQuestingNow(uid, now) ? '<span class="live-dot" title="Out now"></span>' : ''}
            <b>${escapeHtml(playerLabel(uid))}</b>
            <small>${p.teamId ? escapeHtml(teamLabel(p.teamId)) : 'no team'}</small>
            ${emailNote(uid) ? `<small class="email-note">⚠ ${escapeHtml(emailNote(uid))}</small>` : ''}
        </button>`).join('');
    if (selected) renderDetail();
}

export function showPlayerRecord(userId) {
    if (userId !== selected) {
        selected = userId;
        file = null;
        reason = '';
        revealed = {};
    }
    renderPlayers();
    renderDetail();
}

// --- One player ---

function landHeld(userId) {
    return state.territories.filter(t => t.userId === userId).reduce((sum, t) => sum + (t.area || 0), 0);
}

function renderDetail() {
    const detail = $('playerDetail');
    if (!selected) {
        detail.innerHTML = '<div class="empty">Choose a player</div>';
        return;
    }
    const p = state.players[selected] || {};
    const header = `
        <div class="admin-card">
            <h3>${escapeHtml(playerLabel(selected))} ${isQuestingNow(selected) ? '<span class="chip-rule">Out now</span>' : ''}</h3>
            <div class="player-id">Player ID <code>${escapeHtml(selected)}</code></div>
            <div class="admin-team-stats">
                <span>${p.teamId ? `Team <b>${escapeHtml(teamLabel(p.teamId))}</b>` : 'No team'}</span>
                <span><b>${km2(landHeld(selected))}</b> held now</span>
                <span><b>${Math.round(p.questPoints || 0)}</b> quest pts</span>
                <span><b>${p.questsWon || 0} / ${p.questsCompleted || 0} / ${p.questsFailed || 0}</b> won / completed / failed</span>
            </div>
        </div>${verifyCard()}`;
    if (!file) {
        detail.innerHTML = `${header}${patchesCard()}
            <form id="openRecordForm" class="admin-card">
                <h3>Full record</h3>
                <p class="quest-meta">Their account, quests and payments, land and activities, audit trail and alerts. Opening it needs your passkey and a reason; it's recorded in the audit log and raises an alert.</p>
                <label class="field">Reason <input type="text" id="recordReason" maxlength="300" placeholder="e.g. Checking a reported cheat" /></label>
                <button type="submit" class="small finish">Open record (passkey)</button>
                <div id="recordMessage" class="message"></div>
            </form>`;
        return;
    }
    detail.innerHTML = header + [patchesCard(), account(), profileSection(), personal(), devicesSection(), quests(), land(), trail(), alertsAbout(), actions()].join('');
}

function account() {
    const a = file.account;
    const s = file.suspension;
    const status = s
        ? `<span class="alert-severity critical">Suspended</span> since ${escapeHtml(time(s.since))} by ${escapeHtml(playerLabel(s.by))}
           <div class="reason">Reason (organisers only): ${escapeHtml(s.reason || '')}</div>
           <div class="quest-meta">Told the player: ${escapeHtml(s.message || '(nothing: suspended before messages existed)')}</div>`
        : (a && a.deleted ? '<span class="alert-severity warning">Account deleted</span>' : '<span class="alert-severity info">Active</span>');
    return `
        <div class="admin-card">
            <h3>Account</h3>
            <div class="record-grid">
                <span>Status</span><span>${status}</span>
                <span>Signed up</span><span>${escapeHtml(a ? time(a.createdAt) : '-')}</span>
                <span>Last sign-in</span><span>${escapeHtml(a ? time(a.lastSignInAt) : '-')}</span>
                <span>Signs in with</span><span>${escapeHtml(a && a.providers ? a.providers.map(id => id.replace('.com', '')).join(', ') || '-' : '-')}${a && a.emailVerified ? ' · email verified' : ''}</span>
                <span>Verified</span><span>${verificationText()}</span>
                <span>Organiser</span><span>${file.organiser ? 'Yes' : 'No'}</span>
                <span>Team</span><span>${file.team ? `${escapeHtml(file.team.name || '')}${file.team.captain ? ' · captain' : ''}` : 'None'}</span>
                <span>Strava</span><span>${file.strava ? (file.strava.connected ? `Connected ${escapeHtml(day(file.strava.connectedAt))}` : 'Not connected') : 'Not available here'}</span>
                <span>Invitations</span><span>${file.invites.length ? file.invites.map(i => `${i.toUserId === selected ? 'to join' : 'sent for'} ${escapeHtml(i.teamName || 'a team')} <small>(${escapeHtml(i.status)}, ${escapeHtml(day(i.createdAt))})</small>`).join('<br>') : 'None'}</span>
            </div>
        </div>`;
}

// An account whose email isn't verified: highlighted, with the button to verify it (no need to open the record)
function verifyCard() {
    if (!emailStatus.unverified.has(selected)) return '';
    const byOrganiser = emailStatus.verifiedByOrganiser.has(selected);
    return `
        <form id="verifyActionForm" class="admin-card unverified-card">
            <h3>⚠ Email not verified</h3>
            <p class="quest-meta">${byOrganiser
                ? 'An organiser has verified this account, so it can play. Removing that puts them back to needing their email link.'
                : 'They can look around and record, but nothing claims or counts until they use the email link or you verify them here.'} Needs your passkey, and it's recorded in the audit log. This never makes an account eligible to be an organiser: that needs their own verified email.</p>
            <label class="field">Reason <input type="text" id="verifyActionReason" maxlength="300" placeholder="e.g. Test account for the loop quests" /></label>
            <button type="submit" class="small finish" data-verify="${byOrganiser ? 'remove' : 'add'}">${byOrganiser ? 'Remove verification (passkey)' : 'Verify account (passkey)'}</button>
            <div id="verifyActionMessage" class="message"></div>
        </form>`;
}

function verificationText() {
    const v = file.verification || {};
    const how = { email: 'Yes, by email', provider: 'Yes, by Google or Apple sign-in' };
    if (v.override) return `Yes, by an organiser, ${escapeHtml(day(v.override.at))}: ${escapeHtml(v.override.reason || '')}`;
    return how[v.by] || 'No: can record, but nothing claims or counts';
}

// The player's profile: public parts as players see them; private details only as which exist
function profileSection() {
    const p = file.profile;
    if (!p) return '';
    const label = key => (PRIVATE_FIELDS.find(f => f.key === key) || { label: key }).label;
    const details = p.privateDetails;
    const shared = Object.entries(p.sharedWithPlayers || {});
    return `
        <div class="admin-card">
            <h3>Profile</h3>
            <div class="record-grid">
                <span>About</span><span>${escapeHtml(p.description || '-')}</span>
                <span>Pronouns</span><span>${escapeHtml(p.pronouns || '-')}</span>
                <span>Shared with all players</span><span>${shared.length ? shared.map(([k, v]) => `${escapeHtml(label(k))}: ${escapeHtml(v)}`).join('<br>') : 'Nothing'}</span>
                <span>Private details</span><span>${details
                    ? (details.present.length
                        ? details.present.map(k => `${escapeHtml(label(k))} <small>(${escapeHtml(SHARE_LABELS[details.shares[k]] || SHARE_LABELS.private)})</small>`).join('<br>')
                        : 'Set up, none added')
                    : 'Not set up'}</span>
                <span>Shared with teammates</span><span>${p.teammatesSharedWith ? `${p.teammatesSharedWith} teammate${p.teammatesSharedWith === 1 ? '' : 's'}` : 'No one'}</span>
            </div>
            <p class="quest-meta">Private details are encrypted on the player's device with their passphrase. Nobody else can read them, including organisers and the game's server, unless the player shares them.</p>
        </div>`;
}

function personal() {
    const fields = revealed.player;
    return `
        <div class="admin-card">
            <h3>Personal data</h3>
            ${fields ? `<div class="record-grid">${Object.entries(fields).map(([k, v]) => `<span>${escapeHtml(PERSONAL_LABELS[k] || k)}</span><span>${escapeHtml(personalValue(k, v))}</span>`).join('')}</div>`
                : `<p class="quest-meta">Email, real name and sign-in details are stored encrypted. Revealing them needs your passkey again, and is recorded with your reason ("${escapeHtml(reason)}").</p>
                   <button class="small finish" data-reveal="player">Reveal personal data (passkey)</button>`}
        </div>`;
}

function paymentText(payment = {}) {
    const label = PAYMENT[payment.status] || payment.status || 'Free';
    const amount = payment.amount != null ? ` ${escapeHtml(payment.currency || '')} ${escapeHtml(String(payment.amount))}` : '';
    const provider = payment.provider ? ` <small>via ${escapeHtml(payment.provider)}</small>` : '';
    return `${escapeHtml(label)}${amount}${provider}`;
}

// --- Devices: which device recorded what (for disputes) ---

const PLATFORM_NAMES = { 'ios-app': 'iPhone app', 'android-app': 'Android app', browser: 'Web browser' };
const SIGNATURE_BADGE = { verified: 'info', strava: 'info', unsigned: 'warning', invalid: 'critical', unknown_device: 'critical' };

function deviceLabel(deviceId) {
    if (!deviceId) return 'unknown device';
    const d = (file.devices || []).find(x => x.deviceId === deviceId);
    const name = d ? (d.name || PLATFORM_NAMES[d.platform] || 'Device') : 'Device';
    return `${name} ${deviceId.slice(0, 6)}`;
}

function signatureBadge(status) {
    if (!status) return '';
    const label = { verified: 'signed ✓', unsigned: 'unsigned', invalid: 'signature mismatch', unknown_device: 'unknown device', strava: 'from Strava' }[status] || status;
    return `<span class="alert-severity ${SIGNATURE_BADGE[status] || 'warning'}" title="${escapeHtml(SIGNATURE_STATUS[status] || '')}">${escapeHtml(label)}</span>`;
}

// The devices behind a quest result: activities that finished during the quest
function devicesDuring(startsAt, endsAt) {
    const used = {};
    for (const s of (file.territory && file.territory.sessions) || []) {
        if (!s.startedAt || s.startedAt < startsAt || s.startedAt > endsAt) continue;
        const key = s.deviceId || (s.source === 'strava' ? 'strava' : 'none');
        used[key] = (used[key] || 0) + 1;
    }
    const entries = Object.entries(used);
    if (!entries.length) return '';
    return ` <small>· ${entries.length === 1 ? 'one device: ' : `${entries.length} devices: `}${entries.map(([id, n]) =>
        `${escapeHtml(id === 'strava' ? 'Strava' : id === 'none' ? 'unsigned' : deviceLabel(id))} (${n})`).join(', ')}</small>`;
}

function devicesSection() {
    const list = file.devices || [];
    return `
        <div class="admin-card">
            <h3>Devices</h3>
            ${list.length ? `<div class="audit-scroll"><table class="audit-table">
                <thead><tr><th>Device</th><th>Kind</th><th>First used</th><th>Last used</th><th>Also used by</th></tr></thead>
                <tbody>${list.map(d => `<tr>
                    <td>${escapeHtml(deviceLabel(d.deviceId))}${d.retiredAt ? ' <small>(retired)</small>' : ''}</td>
                    <td>${escapeHtml(PLATFORM_NAMES[d.platform] || d.platform || '')}</td>
                    <td>${escapeHtml(time(d.firstSeenAt))}</td>
                    <td>${escapeHtml(time(d.lastSeenAt))}</td>
                    <td>${d.otherAccounts.length ? d.otherAccounts.map(id => `<a href="#" data-player-link="${escapeHtml(id)}">${escapeHtml(playerLabel(id))}</a>`).join(', ') : '-'}</td>
                </tr>`).join('')}</tbody></table></div>` : '<div class="quest-meta">No devices registered yet (activities before devices existed are unsigned)</div>'}
            <p class="quest-meta">Every activity is signed by the device that recorded it; the activities below show which device, and whether its signature checked out.</p>
        </div>`;
}

function quests() {
    const q = file.quests || { entries: [], results: [], points: 0 };
    const resultOf = Object.fromEntries(q.results.map(r => [r.questId, r]));
    const rows = q.entries.map((e) => {
        const r = resultOf[e.questId];
        return `<tr>
            <td>${escapeHtml(e.title || (e.questDeleted ? '(deleted quest)' : e.questId))}</td>
            <td>${escapeHtml(day(e.enteredAt))}</td>
            <td>${escapeHtml(e.status)}${e.withdrawnAt ? ` ${escapeHtml(day(e.withdrawnAt))}` : ''}</td>
            <td>${paymentText(e.payment)}</td>
            <td>${r ? `${escapeHtml(r.outcome || '')}${r.rank ? ` · #${r.rank} of ${r.of}` : ''} · ${Math.round(r.points || 0)} pts${devicesDuring(r.startsAt, r.endsAt)}` : '-'}</td>
        </tr>`;
    }).join('');
    const unentered = q.results.filter(r => !q.entries.some(e => e.questId === r.questId));
    return `
        <div class="admin-card">
            <h3>Quests and payments <span class="quest-meta">${Math.round(q.points)} pts in all</span></h3>
            ${q.entries.length ? `<div class="audit-scroll"><table class="audit-table">
                <thead><tr><th>Quest</th><th>Entered</th><th>Entry</th><th>Payment</th><th>Result</th></tr></thead>
                <tbody>${rows}</tbody></table></div>` : '<div class="quest-meta">No quest entries</div>'}
            ${unentered.length ? `<div class="team-note">Results from quests open to everyone: ${unentered.map(r => `${escapeHtml(r.title)} <small>(${escapeHtml(r.outcome || '')}, ${Math.round(r.points || 0)} pts)</small>${devicesDuring(r.startsAt, r.endsAt)}`).join(', ')}</div>` : ''}
            <p class="quest-meta">Paid entry isn't switched on yet: every entry is free. When it is, each payment (amount, provider, refunds) shows here.</p>
        </div>`;
}

function land() {
    const t = file.territory || { land: { territories: 0, areaKm2: 0 }, activities: { count: 0, counted: 0, distanceKm: 0 }, sessions: [], sessionCount: 0 };
    const rows = t.sessions.map(s => `<tr>
        <td>${escapeHtml(time(s.startedAt))}</td>
        <td>${escapeHtml(SOURCES[s.source] || s.source || '')}</td>
        <td>${escapeHtml(s.status)}${s.autoFinished ? ' (auto)' : ''}</td>
        <td>${escapeHtml(s.result || '-')}${s.reason ? `<div class="${s.result === 'claimed' ? 'quest-meta' : 'reason'}">${escapeHtml(s.reason)}</div>` : ''}</td>
        <td>${s.points}</td>
        <td>${escapeHtml(s.source === 'strava' ? 'Strava' : deviceLabel(s.deviceId))} ${signatureBadge(s.signature)}</td>
    </tr>`).join('');
    const held = (t.land.list || []).map(x => `${km2(x.area)} <small>(${escapeHtml(time(x.claimedAt))}, ${escapeHtml(deviceLabel(x.deviceId))})</small> ${signatureBadge(x.signature)}`);
    return `
        <div class="admin-card">
            <h3>Land and activities</h3>
            <div class="admin-team-stats">
                <span><b>${t.land.territories}</b> territories · <b>${km2(t.land.areaKm2)}</b>${t.land.privateAreaKm2 ? ` · <b>${km2(t.land.privateAreaKm2)}</b> private land <small>(in their privacy zones: not shown here or on the map)</small>` : ''}</span>
                <span><b>${t.activities.counted}</b> of ${t.activities.count} activities counted · <b>${t.activities.distanceKm.toFixed(1)} km</b></span>
            </div>
            ${held.length ? `<div class="team-note">Territories held now: ${held.join(' · ')}</div>` : ''}
            ${t.sessions.length ? `<div class="audit-scroll"><table class="audit-table">
                <thead><tr><th>Started</th><th>Source</th><th>Status</th><th>Result</th><th>GPS points</th><th>Device</th></tr></thead>
                <tbody>${rows}</tbody></table></div>
                ${t.sessionCount > t.sessions.length ? `<div class="quest-meta">Latest ${t.sessions.length} of ${t.sessionCount}</div>` : ''}` : '<div class="quest-meta">No activities</div>'}
        </div>`;
}

function trail() {
    const list = (file.trail && file.trail.events) || [];
    const rows = list.map((e) => {
        const { label, summary } = describeEvent(e);
        const by = e.userId === selected ? '' : ` <small>by ${escapeHtml(playerLabel(e.userId))}</small>`;
        const sealed = e.piiFields || [];
        const shown = revealed[e.id];
        return `<tr>
            <td>${escapeHtml(time(e.recordedAt))}</td>
            <td>${escapeHtml(label)}${by}</td>
            <td>${summary}${shown ? `<div class="revealed">${Object.entries(shown).map(([k, v]) => `${escapeHtml(PERSONAL_LABELS[k] || k)}: ${escapeHtml(personalValue(k, v))}`).join('<br>')}</div>` : ''}</td>
            <td>${sealed.length && !shown ? `<button class="small secondary" data-reveal-event="${escapeHtml(e.id)}" title="${escapeHtml(sealed.join(', '))}">Reveal</button>` : ''}</td>
        </tr>`;
    }).join('');
    return `
        <div class="admin-card">
            <h3>Audit trail <span class="quest-meta">what they did, and what was done to them</span></h3>
            ${list.length ? `<div class="audit-scroll"><table class="audit-table">
                <thead><tr><th>Time</th><th>Event</th><th>Details</th><th></th></tr></thead>
                <tbody>${rows}</tbody></table></div>
                ${file.trail.more ? '<div class="quest-meta">Latest 200 events: the Audit log tab has the rest.</div>' : ''}` : '<div class="quest-meta">No events</div>'}
        </div>`;
}

function alertsAbout() {
    const list = file.alerts || [];
    return `
        <div class="admin-card">
            <h3>Alerts about them</h3>
            ${list.length ? list.map(a => `<div class="team-note"><span class="alert-severity ${escapeHtml(a.severity)}">${escapeHtml(a.severity)}</span> ${escapeHtml(a.title)}${a.detail ? `: ${escapeHtml(a.detail)}` : ''} <small>(${escapeHtml(a.status)}, ${escapeHtml(day(a.lastSeenAt))})</small></div>`).join('') : '<div class="quest-meta">None</div>'}
        </div>`;
}

// A suspended player's appeals, and a reply to the one waiting (unlocking is the account action below)
function appeals() {
    const list = (file.suspension && file.suspension.appeals) || [];
    const pending = list.length && list[list.length - 1].status === 'pending';
    return `
        <div class="admin-card">
            <h3>Appeals ${pending ? '<span class="alert-severity warning">Waiting for a reply</span>' : ''}</h3>
            ${list.length ? list.map((a, i) => `
                <div class="team-note">
                    <div class="quest-meta">Appeal ${i + 1} · ${escapeHtml(time(a.submittedAt))} · ${escapeHtml(a.status)}</div>
                    <div class="appeal-text">${escapeHtml(a.text)}</div>
                    ${a.response ? `<div class="appeal-reply"><b>Reply by ${escapeHtml(playerLabel(a.respondedBy))}</b>, ${escapeHtml(time(a.respondedAt))}: ${escapeHtml(a.response)}</div>` : ''}
                </div>`).join('') : '<div class="quest-meta">No appeals yet.</div>'}
            ${pending ? `
                <form id="appealReplyForm">
                    <label class="field">Reply without unlocking (the player sees it) <textarea id="appealReplyText" maxlength="1000" rows="3"></textarea></label>
                    <button type="submit" class="small secondary">Send reply</button>
                    <div id="appealReplyMessage" class="message"></div>
                </form>
                <p class="quest-meta">To uphold the appeal, unlock the account below.</p>` : ''}
        </div>`;
}

// New or removed patches: show them, unless an organiser is typing in the award form
export function patchesChanged() {
    const form = $('patchAwardForm');
    if (selected && !(form && form.contains(document.activeElement))) renderDetail();
}

// Patches are public: shown without opening the record; organisers can award one they design
function patchesCard() {
    const mine = (state.patches || []).filter(p => p.ownerType === 'player' && p.ownerId === selected);
    return `<form id="patchAwardForm" class="admin-card">
        <h3>Patches</h3>
        ${tapestryHtml(mine)}
        ${mine.some(p => p.patchId.startsWith('award-')) ? `<div class="quest-meta">Remove one you awarded: ${mine.filter(p => p.patchId.startsWith('award-')).map(p => `<a href="#" data-patch-remove="${escapeHtml(p.patchId)}">${escapeHtml(p.label)}</a>`).join(', ')}</div>` : ''}
        <h4>Award a patch</h4>
        <div class="inline-fields">
            <label class="field">Name <input type="text" id="patchLabel" maxlength="40" placeholder="e.g. Club champion" /></label>
            <label class="field">Icon <input type="text" id="patchIcon" maxlength="8" value="⭐" /></label>
            <label class="field">Colour <select id="patchColour">${PATCH_COLOURS.map(c => `<option value="${c}" style="background:${c};color:#fff">${c}</option>`).join('')}</select></label>
        </div>
        <label class="field">What it's for (players see this) <input type="text" id="patchDetail" maxlength="120" placeholder="e.g. Won the club 10K, October 2026" /></label>
        <label class="field">Reason (audit log) <input type="text" id="patchReason" maxlength="300" placeholder="e.g. Club race results" /></label>
        <button type="submit" class="small finish">Award patch</button>
        <div id="patchMessage" class="message"></div>
    </form>`;
}

function actions() {
    if (file.organiser) {
        return '<div class="admin-card"><h3>Account actions</h3><p class="quest-meta">Organisers can\'t be suspended here: remove their organiser rights in the Firebase console first.</p></div>';
    }
    if (file.account && file.account.deleted) return '';
    const suspended = Boolean(file.suspension);
    return `${suspended ? appeals() : ''}
        <form id="accountActionForm" class="admin-card">
            <h3>Account actions</h3>
            <p class="quest-meta">${suspended
                ? 'Unlocking lets them sign in and play again.'
                : 'Suspending signs them out everywhere. When they sign in again they see only your message and can appeal; they can\'t play or claim land until they\'re unlocked.'} Needs your passkey; recorded with your reason.</p>
            <label class="field">Reason (organisers only) <input type="text" id="accountActionReason" maxlength="300" placeholder="${suspended ? 'e.g. Appeal accepted' : 'e.g. Repeated GPS spoofing on 3 runs'}" /></label>
            ${suspended ? '' : '<label class="field">Message to the player (they see this) <textarea id="accountActionMessageText" maxlength="500" rows="3" placeholder="e.g. Your recent runs show GPS jumps that look like a spoofing app. You can appeal below."></textarea></label>'}
            <button type="submit" class="small ${suspended ? 'finish' : 'cancel'}" data-account-action="${suspended ? 'unsuspend' : 'suspend'}">${suspended ? 'Unlock account (passkey)' : 'Suspend account (passkey)'}</button>
            <div id="accountActionMessage" class="message"></div>
        </form>`;
}

// --- Actions ---

async function openRecord(why) {
    const { file: loaded } = await services.identity.players.review(selected, why);
    file = loaded;
    reason = why;
    renderDetail();
}

$('playerSearch').addEventListener('input', renderPlayers);

$('playerList').addEventListener('click', (e) => {
    const row = e.target.closest('[data-player]');
    if (row) showPlayerRecord(row.dataset.player);
});

$('playerDetail').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const button = form.querySelector('button[type="submit"]');

    if (form.id === 'openRecordForm') {
        const why = $('recordReason').value.trim();
        if (why.length < REASON_MIN) return showFormMessage($('recordMessage'), 'Say why you need to see it (at least a few words).', 'error');
        button.disabled = true;
        showFormMessage($('recordMessage'), 'Confirm with your passkey…', '');
        try {
            await openRecord(why);
        } catch (error) {
            showFormMessage($('recordMessage'), passkeyError(error), 'error');
            button.disabled = false;
        }
        return;
    }

    if (form.id === 'patchAwardForm') {
        button.disabled = true;
        try {
            await services.quests.patches.award({ ownerType: 'player', ownerId: selected, label: $('patchLabel').value, icon: $('patchIcon').value,
                colour: $('patchColour').value, detail: $('patchDetail').value, reason: $('patchReason').value });
            showFormMessage($('patchMessage'), 'Awarded.', 'success');
        } catch (error) {
            showFormMessage($('patchMessage'), error.message, 'error');
        } finally {
            button.disabled = false;
        }
        return;
    }

    if (form.id === 'appealReplyForm') {
        const text = $('appealReplyText').value.trim();
        if (text.length < REASON_MIN) return showFormMessage($('appealReplyMessage'), 'Write a reply (at least a few words).', 'error');
        button.disabled = true;
        try {
            await services.identity.players.appealReply(selected, text);
            await openRecord(reason);
        } catch (error) {
            showFormMessage($('appealReplyMessage'), passkeyError(error), 'error');
            button.disabled = false;
        }
        return;
    }

    if (form.id === 'verifyActionForm') {
        const why = $('verifyActionReason').value.trim();
        if (why.length < REASON_MIN) return showFormMessage($('verifyActionMessage'), 'Say why (at least a few words).', 'error');
        button.disabled = true;
        showFormMessage($('verifyActionMessage'), 'Confirm with your passkey…', '');
        try {
            await services.identity.players.setVerified(selected, why, button.dataset.verify === 'add');
            await loadEmailStatus(true);
            if (file) await openRecord(reason);   // reload the record (its passkey check lasts 5 minutes)
            else renderDetail();
        } catch (error) {
            showFormMessage($('verifyActionMessage'), passkeyError(error), 'error');
            button.disabled = false;
        }
        return;
    }

    if (form.id === 'accountActionForm') {
        const action = button.dataset.accountAction;
        const why = $('accountActionReason').value.trim();
        if (why.length < REASON_MIN) return showFormMessage($('accountActionMessage'), 'Say why (at least a few words).', 'error');
        const name = playerLabel(selected);
        const toPlayer = action === 'suspend' ? $('accountActionMessageText').value.trim() : null;
        if (action === 'suspend' && toPlayer.length < REASON_MIN) return showFormMessage($('accountActionMessage'), 'Write the message the player will see.', 'error');
        if (action === 'suspend' && !confirm(`Suspend ${name}? They'll be signed out and can't play until unlocked.`)) return;
        button.disabled = true;
        showFormMessage($('accountActionMessage'), 'Confirm with your passkey…', '');
        try {
            if (action === 'suspend') await services.identity.players.suspend(selected, why, toPlayer);
            else await services.identity.players.unsuspend(selected, why);
            await openRecord(reason);   // reload the record (its passkey check lasts 5 minutes)
        } catch (error) {
            showFormMessage($('accountActionMessage'), passkeyError(error), 'error');
            button.disabled = false;
        }
    }
});

$('playerDetail').addEventListener('click', async (e) => {
    const remove = e.target.closest('[data-patch-remove]');
    if (!remove) return;
    e.preventDefault();
    const why = prompt('Remove this patch? Say why (for the audit log):');
    if (!why) return;
    try {
        await services.quests.patches.remove({ ownerType: 'player', ownerId: selected, patchId: remove.dataset.patchRemove, reason: why });
    } catch (error) {
        alert(error.message);
    }
});

$('playerDetail').addEventListener('click', (e) => {
    const link = e.target.closest('[data-player-link]');
    if (!link) return;
    e.preventDefault();
    showPlayerRecord(link.dataset.playerLink);
});

$('playerDetail').addEventListener('click', async (e) => {
    const playerButton = e.target.closest('[data-reveal="player"]');
    const eventButton = e.target.closest('[data-reveal-event]');
    if (!playerButton && !eventButton) return;
    const button = playerButton || eventButton;
    button.disabled = true;
    const request = playerButton ? { playerId: selected } : { eventId: eventButton.dataset.revealEvent };
    try {
        const result = await services.identity.withPasskey('pii', null, grantId => services.audit.reveal({ grantId, reason, ...request }));
        revealed[playerButton ? 'player' : request.eventId] = result.fields;
        renderDetail();
    } catch (error) {
        button.disabled = false;
        alert(passkeyError(error));
    }
});

// From other tabs (a team member, an alert about a player)
document.addEventListener('admin:open-player', e => showPlayerRecord(e.detail));
