/**
 * Territory Conquest audit log: the Audit log tab of admin.html.
 * Shows the events log by player: who did what, and why an activity failed to save a territory.
 *
 * The log comes from the server's audit API (every page read is itself logged). Events are
 * hash-chained by the server; this page re-checks the chain for what it has loaded. Personal data
 * (email, real name, IP address, device, GPS routes) is stored encrypted: revealing it needs a
 * reason and the organiser's passkey, and every reveal is logged.
 */

import L from 'leaflet';
import { verifyChain } from '@questconquer/platform';
import { TerritoryLib } from '@questconquer/territory';
import { services, state, $, escapeHtml } from './context.js';

const PAGE_SIZE = 500;

let events = [];          // newest first
// players and teams (names) are kept up to date by admin.js, in state
let cursor = null;        // recordedAt of the oldest event loaded
let grant = null;         // { grantId, expiresAt } from the last passkey check
const revealed = {};      // event or player ID -> decrypted fields (this page view only)
const appLogs = {};       // app_log event ID -> its opened segments (this page view only)
let appLogsUnlocked = false;   // phone logs unlocked for this organiser session (the server decides)
let selectedId = null;
let detailMap = null;
let detailLayer = null;

const EVENT_LABELS = {
    sign_in: 'Signed in',
    activity_start: 'Started activity',
    activity_cancel: 'Cancelled activity',
    activity_finish: 'Finished activity',
    activity_resume: 'Resumed activity',
    team_create: 'Created team',
    team_change: 'Changed team',
    team_change_failed: 'Team change failed',
    quest_publish: 'Published quest',
    quest_end: 'Ended quest',
    quest_delete: 'Deleted quest',
    gpx_check: 'Checked GPX file',
    settings_change: 'Changed settings',
    team_invite: 'Invited a player',
    team_remove_member: 'Removed a member',
    team_captain: 'Handed over captaincy',
    team_policy: 'Changed who can join',
    team_dissolve: 'Dissolved team',
    quest_activity: 'Quest during an activity',
    quest_enter: 'Entered quest',
    quest_withdraw: 'Withdrew from quest',
    quest_created: 'Published quest',
    quest_changed: 'Changed quest',
    quest_deleted: 'Deleted quest',
    nickname_change: 'Changed nickname',
    admin_granted: '⚠ Organiser rights granted',
    admin_removed: '⚠ Organiser rights removed',
    admin_refused: '⚠ Organiser refused: email not verified',
    direct_db_change: '⚠ Database changed outside the tools',
    server_record_change: 'Record written by the game\'s tools',
    passkey_added: '⚠ Passkey added',
    passkey_removed: '⚠ Passkey removed',
    step_up: 'Confirmed with passkey',
    step_up_failed: '⚠ Passkey check failed',
    pii_reveal: '⚠ Viewed personal data',
    audit_view: 'Read the audit log',
    player_review: 'Opened a player\'s record',
    player_suspended: '⚠ Suspended a player',
    player_unsuspended: '⚠ Unlocked a player',
    account_verified: '⚠ Verified an account',
    account_unverified: '⚠ Removed account verification',
    account_deleted: 'Deleted their account',
    passkey_enrolment_opened: '⚠ Passkey enrolment opened',
    admin_changed: 'Organiser record changed',
    alert_update: 'Updated an alert',
    team_admin_dissolve: 'Dissolved a team (organiser)',
    nickname_refused: 'Nickname refused',
    nickname_cleared: 'Nickname cleared',
    strava_connected: 'Connected Strava',
    strava_disconnected: 'Disconnected Strava',
    strava_import: 'Imported from Strava',
    recording_trace: 'Recording trace (device)',
    app_log: 'Sent app logs (device)',
    app_logs_unlocked: '⚠ Unlocked phone logs',
    appeal_submitted: '⚠ Appealed a suspension',
    feedback_submitted: 'Sent tester feedback',
    appeal_rejected: 'Replied to an appeal'
};

const DB_CHANGE_HOW = { service_account: 'a service account', authenticated: 'a signed-in user', unauthenticated: 'no signed-in user', api_key: 'an API key', system: 'the system', unknown: 'the Firebase console or a tool' };

const STEP_UP_PURPOSES = {
    pii: 'to view personal data', passkey: 'to manage passkeys', organiser: 'to open the organiser tools',
    review: 'to open a player\'s record', account: 'to suspend or unlock a player'
};

const MODE_LABELS = { gps: 'GPS', click: 'Click (test)', gpx: 'GPX upload' };

const GPX_VERDICTS = {
    ok: { label: 'Claimable', css: 'ok' },
    fails_rules: { label: 'Fails rules', css: 'fail' },
    cannot_claim: { label: 'Can\'t claim', css: 'fail' },
    unreadable: { label: 'Unreadable', css: 'fail' }
};

const QUEST_RESULTS = {
    counted: { label: 'Counted', css: 'ok' },
    no_progress: { label: 'Nothing gained', css: '' },
    not_eligible: { label: 'Not eligible', css: 'fail' },
    not_entered: { label: 'Not joined', css: 'fail' }
};

const OUTCOMES = {
    claimed: { label: 'Claimed', css: 'ok' },
    rejected: { label: 'Rejected', css: 'fail' },
    too_fast: { label: 'Too fast', css: 'fail' },
    expired: { label: 'Over 8h', css: 'fail' },
    error: { label: 'Save error', css: 'fail' }
};

// Plain-language explanations for Firebase error codes on failed saves
const ERROR_HINTS = {
    'permission-denied': 'The database refused the write. Usually the security rules (firestore.rules) are out of date, or the player\'s sign-in had expired.',
    'unavailable': 'The device couldn\'t reach Firebase (offline, poor signal, or a Firebase outage).',
    'deadline-exceeded': 'The save took too long, usually a slow or dropped connection.',
    'resource-exhausted': 'A Firebase quota was hit (free-plan limits).',
    'unauthenticated': 'The player wasn\'t signed in when saving.',
    'invalid-argument': 'The data sent was rejected as invalid, which points to an app bug.',
    'failed-precondition': 'Firebase rejected the write because of the database\'s state, which points to an app bug.'
};

function isFailure(e) {
    return (OUTCOMES[e.result] && OUTCOMES[e.result].css === 'fail') || e.type.endsWith('_failed') ||
        (e.type === 'gpx_check' && e.verdict !== 'ok');
}

// Security-relevant events (organiser rights, passkeys, personal data)
function isSensitive(e) {
    return e.severity === 'high' || ['pii_reveal', 'admin_granted', 'admin_removed'].includes(e.type);
}

function playerName(id) {
    return (state.players[id] && state.players[id].name) || id;
}

// Who an event row is about: a former player once they've deleted their account
const eventPlayer = e => (e.detailsRemovedAt ? 'Former player' : playerName(e.userId));

function teamName(id) {
    return id ? ((state.teams[id] && state.teams[id].name) || id) : 'no team';
}

function formatTime(ms) {
    return new Date(ms).toLocaleString();
}

function formatDuration(seconds) {
    if (seconds == null) return '-';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// --- Loading ---

async function startAudit() {
    await reload();
}

async function reload() {
    events = [];
    cursor = null;
    await loadMore();
}

async function loadMore() {
    try {
        const page = await services.audit.page({ limit: PAGE_SIZE, before: cursor });
        events.push(...page.events);
        if (page.events.length) cursor = page.events[page.events.length - 1].recordedAt;
        $('loadMore').hidden = !page.more;
        $('loadedInfo').textContent = `${events.length} events loaded, newest first. Reading the log is itself logged.`;
        await renderChain(page.head);
    } catch (error) {
        $('loadedInfo').textContent = 'Failed to load events: ' + error.message;
    }
    renderFilters();
    render();
}

// Re-check the hash chain for what's loaded
async function renderChain(head) {
    const check = await verifyChain(events);
    const waiting = events.filter(e => !e.sealed).length;
    const el = $('chainStatus');
    if (!check.ok) {
        el.className = 'chain-status bad';
        el.innerHTML = `⚠ The audit log has been tampered with: ${check.problems.slice(0, 5).map(p => `#${p.seq} ${escapeHtml(p.problem)}`).join('; ')}`;
        return;
    }
    el.className = 'chain-status ok';
    el.textContent = check.checked
        ? `✓ Chain intact for events #${check.firstSeq}–#${check.lastSeq} (of ${head.seq}; ${head.exportedThrough} copied to the locked archive)${waiting ? `. ${waiting} newer event${waiting === 1 ? '' : 's'} will be sealed within 5 minutes.` : '.'}`
        : `${waiting} event${waiting === 1 ? '' : 's'} waiting to be sealed (within 5 minutes).`;
}

$('refreshBtn').addEventListener('click', reload);
$('loadMore').addEventListener('click', loadMore);
['filterUser', 'filterType', 'filterOutcome'].forEach(id => $(id).addEventListener('change', render));
$('filterText').addEventListener('input', render);

// --- Filters ---

function renderFilters() {
    const userSelect = $('filterUser');
    const typeSelect = $('filterType');
    const currentUser = userSelect.value;
    const currentType = typeSelect.value;

    const counts = {};
    events.forEach(e => counts[e.userId] = (counts[e.userId] || 0) + 1);
    userSelect.innerHTML = '<option value="">All players</option>' + Object.keys(counts)
        .sort((a, b) => playerName(a).localeCompare(playerName(b)))
        .map(id => `<option value="${escapeHtml(id)}">${escapeHtml(playerName(id))} (${counts[id]})</option>`)
        .join('');
    userSelect.value = counts[currentUser] ? currentUser : '';

    const types = [...new Set(events.map(e => e.type))].sort();
    typeSelect.innerHTML = '<option value="">All events</option>' + types
        .map(type => `<option value="${escapeHtml(type)}">${escapeHtml(EVENT_LABELS[type] || type)}</option>`)
        .join('');
    typeSelect.value = types.includes(currentType) ? currentType : '';
}

function filteredEvents() {
    const user = $('filterUser').value;
    const type = $('filterType').value;
    const outcome = $('filterOutcome').value;
    const text = $('filterText').value.trim().toLowerCase();
    return events.filter((e) => {
        if (user && e.userId !== user) return false;
        if (type && e.type !== type) return false;
        if (outcome === 'failures' && !isFailure(e)) return false;
        if (outcome === 'claims' && e.result !== 'claimed') return false;
        if (text) {
            const haystack = `${playerName(e.userId)} ${e.userId} ${e.reason || ''} ${e.errorCode || ''} ${e.territoryId || ''} ${e.title || ''} ${e.id}`.toLowerCase();
            if (!haystack.includes(text)) return false;
        }
        return true;
    });
}

// --- Rendering ---

function render() {
    renderSummary();
    const rows = filteredEvents();
    $('eventCount').textContent = `(${rows.length})`;
    $('eventTable').querySelector('tbody').innerHTML = rows.length === 0
        ? '<tr><td colspan="5" class="empty">No events match</td></tr>'
        : rows.map(e => `
            <tr data-id="${e.id}" class="${e.id === selectedId ? 'selected' : ''} ${isFailure(e) || isSensitive(e) ? 'failure' : ''}">
                <td>${escapeHtml(formatTime(e.timestamp))}</td>
                <td>${escapeHtml(eventPlayer(e))}</td>
                <td>${escapeHtml(EVENT_LABELS[e.type] || e.type)}</td>
                <td>${e.detailsRemovedAt ? '' : outcomeBadge(e)}</td>
                <td>${e.detailsRemovedAt ? escapeHtml(e.summary || '') : summaryText(e)}</td>
            </tr>`).join('');
}

function outcomeBadge(e) {
    if (e.type === 'team_change_failed') return '<span class="badge-outcome fail">Failed</span>';
    if (e.type === 'gpx_check') {
        const verdict = GPX_VERDICTS[e.verdict];
        return verdict ? `<span class="badge-outcome ${verdict.css}">${verdict.label}</span>` : '';
    }
    const outcome = e.type === 'quest_activity' ? QUEST_RESULTS[e.questResult] : OUTCOMES[e.result];
    return outcome ? `<span class="badge-outcome ${outcome.css}">${outcome.label}</span>` : '';
}

function summaryText(e) {
    switch (e.type) {
        case 'activity_finish': {
            const facts = `${(e.distanceKm || 0).toFixed(2)} km · ${formatDuration(e.durationS)} · ${MODE_LABELS[e.mode] || e.mode}`;
            return isFailure(e)
                ? `${facts}<div class="reason">${escapeHtml(e.reason || 'No reason recorded')}${e.errorCode ? ` <code>${escapeHtml(e.errorCode)}</code>` : ''}</div>`
                : `${facts} · ${(e.claimArea || 0).toFixed(2)} km² ${escapeHtml(e.claimType || '')}`;
        }
        case 'activity_cancel':
            return `${(e.distanceKm || 0).toFixed(2)} km · ${formatDuration(e.durationS)}`;
        case 'activity_start':
            return e.mode === 'click' ? 'test mode' : 'GPS';
        case 'team_create':
            return escapeHtml(e.teamName);
        case 'team_change':
            return `${escapeHtml(teamName(e.fromTeamId))} → ${escapeHtml(e.toTeamName || teamName(e.toTeamId))}`;
        case 'team_change_failed':
            return `<div class="reason">${escapeHtml(e.reason)}</div>`;
        case 'quest_publish':
        case 'quest_delete':
            return escapeHtml(e.title || e.questId);
        case 'quest_end':
            return escapeHtml(e.questId);
        case 'sign_in':
            return escapeHtml(e.provider || '');
        case 'settings_change':
            return e.values
                ? Object.entries(e.values).filter(([k]) => !['updatedAt', 'updatedBy'].includes(k)).map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v.from)} → ${escapeHtml(v.to)}`).join(', ')
                : `Minimum loop perimeter: ${escapeHtml(e.from)} → ${escapeHtml(e.to)} km`;
        case 'quest_created':
        case 'quest_changed':
        case 'quest_deleted':
            return `${escapeHtml(e.title || e.questId)}${e.action === 'changed' ? ` · ${escapeHtml((e.changedFields || []).join(', '))}` : ''}`;
        case 'quest_activity': {
            const passed = e.markersPassed ? ` · markers passed: ${e.markersPassed.length ? escapeHtml(e.markersPassed.join(' → ')) : 'none'}` : '';
            const gained = e.questResult === 'counted' ? ` · ${escapeHtml(e.valueText || '')}` : '';
            return `${escapeHtml(e.title || e.questId)}${gained}${passed}${e.reason ? `<div class="reason">${escapeHtml(e.reason)}</div>` : ''}`;
        }
        case 'quest_enter':
        case 'quest_withdraw':
            return escapeHtml(e.title || e.questId);
        case 'team_invite':
            return escapeHtml(playerName(e.invitedUserId));
        case 'team_remove_member':
            return escapeHtml(playerName(e.removedUserId));
        case 'team_captain':
            return `→ ${escapeHtml(playerName(e.newCaptainId))}`;
        case 'nickname_change':
            return `${escapeHtml(e.from || '(none)')} → ${escapeHtml(e.to || '(none)')}`;
        case 'admin_granted':
        case 'admin_removed':
        case 'admin_changed':
            return `${escapeHtml(playerName(e.targetUserId))} · by ${escapeHtml(actorText(e))}${e.roles ? ` · ${escapeHtml(e.roles.join(', '))}` : ''}${e.reason ? `<div class="reason">${escapeHtml(e.reason)}</div>` : ''}`;
        case 'direct_db_change':
        case 'server_record_change':
            return `${escapeHtml(e.collection)} · ${escapeHtml(e.action)} · ${escapeHtml(playerName(e.targetUserId))}${(e.changedFields || []).length ? ` · ${escapeHtml(e.changedFields.join(', '))}` : ''} · made by ${escapeHtml(DB_CHANGE_HOW[e.how] || e.how)}`;
        case 'pii_reveal':
            return `${escapeHtml((e.fieldsRevealed || []).join(', ') || 'nothing')} of ${e.eventId ? 'an event' : escapeHtml(playerName(e.playerId))}<div class="reason">${escapeHtml(e.reason || '')}</div>`;
        case 'passkey_added':
        case 'passkey_removed':
            return escapeHtml(e.label || '');
        case 'step_up':
        case 'step_up_failed':
            return `${escapeHtml(STEP_UP_PURPOSES[e.purpose] || e.purpose || '')}${e.targetUserId ? `: ${escapeHtml(playerName(e.targetUserId))}` : ''}`;
        case 'player_review':
        case 'player_suspended':
        case 'player_unsuspended':
        case 'account_verified':
        case 'account_unverified':
        case 'admin_refused':
            return `${escapeHtml(e.targetName || playerName(e.targetUserId))}<div class="reason">${escapeHtml(e.reason || '')}</div>`;
        case 'alert_update':
            return `${escapeHtml(e.alertType || '')} → ${escapeHtml(e.status || '')}${e.note ? `<div class="reason">${escapeHtml(e.note)}</div>` : ''}`;
        case 'team_admin_dissolve':
            return `${escapeHtml(e.teamName || '')}<div class="reason">${escapeHtml(e.reason || '')}</div>`;
        case 'nickname_refused':
            return escapeHtml(e.attempted || '');
        case 'appeal_submitted':
            return `appeal ${e.appealNumber || 1}<div class="reason">${escapeHtml((e.appealText || '').slice(0, 300))}</div>`;
        case 'appeal_rejected':
            return `${escapeHtml(playerName(e.targetUserId))}<div class="reason">${escapeHtml(e.response || '')}</div>`;
        case 'recording_trace':
            return `${escapeHtml(e.outcome || '')} · ${(e.lines || []).length} steps · ${escapeHtml(e.recorder || '')}`;
        case 'app_log':
            return `${e.lines || 0} lines · ${escapeHtml(e.recorder || '')}${e.note ? `<div class="reason">${escapeHtml(e.note)}</div>` : (e.piiFields || []).includes('playerNote') ? '<div class="reason">Note sealed</div>' : ''}`;
        case 'app_logs_unlocked':
            return `<div class="reason">${escapeHtml(e.reason || '')}</div>`;
        case 'strava_import':
            return `${escapeHtml(e.sportType || '')} · ${e.points || 0} points`;
        case 'gpx_check': {
            const issues = [...(e.rulesIssues || []), ...(e.blockers || [])];
            const facts = `${escapeHtml(e.gpxName || e.fileName || '')}${e.distanceKm != null ? ` · ${e.distanceKm.toFixed(2)} km` : ''}`;
            return issues.length ? `${facts}<div class="reason">${issues.map(escapeHtml).join('<br>')}</div>` : facts;
        }
        default:
            return '';
    }
}

function renderSummary() {
    const byUser = {};
    for (const e of events) {
        const row = byUser[e.userId] || (byUser[e.userId] = { events: 0, finished: 0, claimed: 0, failed: 0, last: 0 });
        row.events++;
        if (e.type === 'activity_finish') row.finished++;
        if (e.result === 'claimed') row.claimed++;
        if (isFailure(e)) row.failed++;
        row.last = Math.max(row.last, e.timestamp);
    }
    const selectedUser = $('filterUser').value;
    $('userSummary').querySelector('tbody').innerHTML = Object.entries(byUser)
        .sort((a, b) => b[1].last - a[1].last)
        .map(([id, row]) => `
            <tr data-user="${escapeHtml(id)}" class="${id === selectedUser ? 'selected' : ''}">
                <td>${escapeHtml(playerName(id))}</td>
                <td>${row.events}</td>
                <td>${row.finished}</td>
                <td>${row.claimed}</td>
                <td class="${row.failed ? 'fail-count' : ''}">${row.failed}</td>
                <td>${escapeHtml(formatTime(row.last))}</td>
            </tr>`).join('') || '<tr><td colspan="6" class="empty">No events yet</td></tr>';
}

// Click a player to filter to them (click again to clear)
$('userSummary').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-user]');
    if (!row) return;
    $('filterUser').value = $('filterUser').value === row.dataset.user ? '' : row.dataset.user;
    render();
});

$('eventTable').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-id]');
    if (!row) return;
    selectedId = row.dataset.id;
    render();
    renderDetail(events.find(ev => ev.id === selectedId));
});

// --- Event detail ---

function field(label, value) {
    return value == null || value === '' ? '' : `<dt>${label}</dt><dd>${value}</dd>`;
}

function renderDetail(e) {
    if (!e) return;
    const outcome = OUTCOMES[e.result];
    const hint = e.errorCode && ERROR_HINTS[e.errorCode];
    const taken = (e.takenFrom || []).map(t =>
        `${escapeHtml(playerName(t.userId))}: ${t.areaLost.toFixed(2)} km² (${t.action === 'delete' ? 'territory removed' : 'clipped'})`
    ).join('<br>');
    const shown = revealed[e.id] || null;
    const account = revealed[`player:${e.userId}`] || null;
    const route = shown && shown.route;

    if (e.detailsRemovedAt) {
        $('detail').innerHTML = `
            <h3>Former player · ${escapeHtml(e.summary || e.type)}</h3>
            <dl class="detail-fields">
                ${field('When', escapeHtml(formatTime(e.timestamp)))}
                ${field('Player ID', `<code>${escapeHtml(e.userId)}</code>`)}
            </dl>
            <div class="quest-meta">The player deleted their account. The rest of this record is locked with their key: open it under Former player's records, with the key file they sent.</div>`;
        return;
    }

    $('detail').innerHTML = `
        <h3>${escapeHtml(EVENT_LABELS[e.type] || e.type)} ${outcomeBadge(e)}</h3>
        ${isFailure(e) ? `<div class="detail-reason">${escapeHtml(e.reason || 'No reason recorded')}</div>` : ''}
        ${hint ? `<div class="detail-hint">${escapeHtml(hint)}</div>` : ''}
        <dl class="detail-fields">
            ${field('When', escapeHtml(formatTime(e.timestamp)))}
            ${field('Player', `${escapeHtml(playerName(e.userId))} <code>${escapeHtml(e.userId)}</code>`)}
            ${field('Done by', escapeHtml(actorText(e)))}
            ${field('Reported by', e.source === 'client' ? 'the player\'s device (stamped by the server)' : 'the server')}
            ${field('Team at the time', escapeHtml(teamName(e.teamId)))}
            ${field('Mode', e.mode ? (MODE_LABELS[e.mode] || e.mode) : null)}
            ${field('GPX file', e.fileName ? `${escapeHtml(e.gpxName || '')} <code>${escapeHtml(e.fileName)}</code>` : null)}
            ${field('Recorded at', e.recordedAt ? escapeHtml(formatTime(e.recordedAt)) : null)}
            ${field('Would fail because', e.rulesIssues && e.rulesIssues.length ? e.rulesIssues.map(escapeHtml).join('<br>') : null)}
            ${field('Couldn\'t claim because', e.blockers && e.blockers.length ? e.blockers.map(escapeHtml).join('<br>') : null)}
            ${field('Outcome', outcome ? outcome.label : null)}
            ${field('Error code', e.errorCode ? `<code>${escapeHtml(e.errorCode)}</code>` : null)}
            ${field('Distance', e.distanceKm != null ? `${e.distanceKm.toFixed(2)} km` : null)}
            ${field('Duration', e.durationS != null ? formatDuration(e.durationS) : null)}
            ${field('GPS points', e.points)}
            ${field('Top speed', e.maxSpeedMph != null ? `${e.maxSpeedMph.toFixed(1)} mph` : null)}
            ${field('Loops found', e.loops)}
            ${field('Qualifying distance', e.loopPerimeterKm != null ? `${e.loopPerimeterKm.toFixed(2)} km ${e.kind === 'expansion' ? 'walked' : 'around the loops'}` : null)}
            ${field('Minimum at the time', e.minPerimeterKm != null ? `${e.minPerimeterKm} km around` : null)}
            ${field('Largest gap', e.largestGapS != null ? `${e.largestGapS}s${e.gapsOver60s ? ` (${e.gapsOver60s} gap${e.gapsOver60s === 1 ? '' : 's'} over 1 min)` : ''}` : null)}
            ${field('End to start', e.endToStartM != null ? `${e.endToStartM} m` : null)}
            ${field('GPS readings', e.gpsFixes != null ? `${e.gpsFixes} received, ${e.gpsDiscardedInaccurate} too inaccurate, ${e.gpsDiscardedStill} standing still (worst accuracy ${e.gpsWorstAccuracyM} m)` : null)}
            ${field('GPS errors', e.gpsErrors ? `${e.gpsErrors} (last: ${escapeHtml(e.gpsLastError)})` : null)}
            ${field('In background', e.backgroundCount != null ? `${e.backgroundCount} time${e.backgroundCount === 1 ? '' : 's'}, ${formatDuration(e.backgroundS)} in total` : null)}
            ${field('Screen kept awake', e.wakeLock || null)}
            ${field('GPS restarts', e.gpsWatchRestarts || null)}
            ${field('Rough readings used', e.gpsLowAccuracyUsed ? `${e.gpsLowAccuracyUsed} (accuracy 50-100 m, to avoid gaps)` : null)}
            ${field('Recorded by', e.recorder ? (e.recorder === 'native' ? 'the app (native recorder)' : 'the browser') : null)}
            ${field('Phone readings', e.nativeFixes != null && e.recorder === 'native' ? `${e.nativeFixes} recorded by the app, ${e.nativeBackgroundFixes || 0} while in the background; app in the background ${e.appBackgrounds || 0} time${e.appBackgrounds === 1 ? '' : 's'}` : null)}
            ${field('Catching up', e.maxBacklog ? `largest batch ${e.maxBacklog} readings, slowest ${e.slowestBatchMs} ms` : null)}
            ${field('Uploads', e.chunksUploaded != null ? `${e.chunksUploaded} route uploads` : null)}
            ${field('App reopened', e.appRestarts ? 'yes: resumed after the app was closed or reloaded' : null)}
            ${field('Memory warnings', e.memoryWarnings || null)}
            ${field('Steps', e.type === 'recording_trace' && e.lines ? `<pre class="trace">${escapeHtml(e.lines.join('\n'))}</pre>` : null)}
            ${field('Player\'s note', e.type === 'app_log' && e.note ? escapeHtml(e.note)
                : (e.piiFields || []).includes('playerNote') ? 'Sealed with their personal data (reveal to read it)' : null)}
            ${field('Claim', e.result === 'claimed' ? `${escapeHtml(e.kind)} · ${escapeHtml(e.claimType)} · ${e.claimArea.toFixed(2)} km² (territory now ${e.territoryArea.toFixed(2)} km²)` : null)}
            ${field('Credited to', e.ownerId && e.ownerId !== e.userId ? escapeHtml(playerName(e.ownerId)) : null)}
            ${field('Won for team', e.result === 'claimed' ? escapeHtml(teamName(e.creditTeamId)) : null)}
            ${field('Claimed land from', taken || null)}
            ${field('Merged', e.mergedIds && e.mergedIds.length ? `${e.mergedIds.length} of their territories` : null)}
            ${field('Flags captured', e.flagsCaptured || null)}
            ${field('Territory', e.territoryId ? `<code>${escapeHtml(e.territoryId)}</code>` : null)}
            ${field('Message shown', e.result === 'claimed' ? escapeHtml(e.reason) : null)}
            ${field('Audit chain', e.sealed ? `#${e.seq} · <code>${escapeHtml(e.hash.slice(0, 16))}…</code>` : 'waiting to be sealed')}
        </dl>
        ${e.type === 'app_log' ? appLogPanel(e) : ''}
        ${privacyPanel(e, shown, account)}
        <div id="detailMap" class="detail-map" ${route ? '' : 'hidden'}></div>
        ${route ? '<div class="quest-meta">Route as recorded (simplified). Blue dashes: the territory as it is now, if it still exists.</div>' : ''}
        <details>
            <summary>Raw event (personal data stays encrypted)</summary>
            <pre>${escapeHtml(JSON.stringify(e, null, 2))}</pre>
        </details>`;

    if (route) drawRoute(e, JSON.parse(route));
    if (e.type === 'app_log' && !appLogs[e.id] && appLogsUnlocked) openAppLog(e);
}

// --- Phone logs (app_log): sealed on the phone; unlocked once per organiser session ---

function appLogPanel(e) {
    const opened = appLogs[e.id];
    if (opened) {
        const line = ([time, kind, sessionId, text]) => `${time} ${kind === 'trace' ? `▶ activity ${String(sessionId).slice(0, 6)}` : kind} ${text}`;
        return `
            <div class="privacy-panel">
                <h4>📱 Phone logs</h4>
                ${opened.map((s, i) => `
                    <div class="quest-meta">Part ${i + 1}${s.error ? `: ${escapeHtml(s.error)}` : ` · ${s.entries.length} lines`}</div>
                    ${s.entries.length ? `<pre class="trace">${escapeHtml(s.entries.map(line).join('\n'))}</pre>` : ''}`).join('')}
            </div>`;
    }
    return `
        <div class="privacy-panel">
            <h4>🔒 Phone logs</h4>
            <div class="quest-meta">Sealed on the player's phone: ${e.lines || 0} lines in ${e.segments || 0} parts.</div>
            ${appLogsUnlocked ? '<div class="quest-meta">Opening…</div>' : `
                <label class="field">Why do you need to see phone logs? (recorded in the audit log)
                    <input type="text" id="appLogReason" maxlength="200" placeholder="e.g. Troubleshooting slow loading on this player's phone" />
                </label>
                <button class="small finish" id="appLogUnlock">Unlock phone logs</button>
                <div class="quest-meta">Needs your passkey once: phone logs then stay unlocked until your organiser session ends. Each one you open is logged.</div>`}
            <div id="appLogMessage" class="message"></div>
        </div>`;
}

function setMessage(el, text, type) {
    el.className = `message ${type}`;
    el.textContent = text;
}

const needsUnlock = error => ['unlock-required', 'step-up-required'].includes(error.details && error.details.reason);

// Opens without asking while this organiser session's unlock lasts
async function openAppLog(e) {
    try {
        appLogs[e.id] = (await services.audit.openAppLog({ eventId: e.id })).segments;
    } catch (error) {
        if (!needsUnlock(error)) {
            const message = $('appLogMessage');
            if (message) setMessage(message, error.message, 'error');
            return;
        }
        appLogsUnlocked = false;
    }
    if (selectedId === e.id) renderDetail(e);
}

$('detail').addEventListener('click', async (ev) => {
    const button = ev.target.closest('#appLogUnlock');
    if (!button) return;
    const e = events.find(x => x.id === selectedId);
    const reason = $('appLogReason').value.trim();
    const message = $('appLogMessage');
    if (reason.length < 8) {
        setMessage(message, 'Say why you need to see phone logs (at least a few words).', 'error');
        return;
    }
    button.disabled = true;
    try {
        let result;
        try {
            result = await services.audit.openAppLog({ eventId: e.id, grantId: await stepUpGrant(), reason });
        } catch (error) {
            if (!(error.details && error.details.reason === 'step-up-required')) throw error;
            grant = null;
            result = await services.audit.openAppLog({ eventId: e.id, grantId: await stepUpGrant(), reason });
        }
        appLogs[e.id] = result.segments;
        appLogsUnlocked = true;
        renderDetail(e);
    } catch (error) {
        setMessage(message, error.name === 'NotAllowedError' ? 'The passkey check was cancelled.' : error.message, 'error');
        button.disabled = false;
    }
});

function actorText(e) {
    const a = e.actor || {};
    if (a.uid) return `${playerName(a.uid)}${a.provider ? ` (${a.provider})` : ''}`;
    if (a.provider === 'server') return 'the server';
    if ((e.piiFields || []).includes('email') && !a.uid) return 'someone in the Firebase console or a Google Cloud tool (their email is sealed)';
    return a.provider ? `${a.provider}${a.authId ? ` ${a.authId}` : ''}` : 'unknown';
}

// Personal data: hidden until an organiser gives a reason and confirms with their passkey
function privacyPanel(e, shown, account) {
    const sealedFields = e.piiFields || [];
    const hasAccount = Boolean(e.userId);
    if (!sealedFields.length && !hasAccount) return '';
    const fieldNames = { email: 'email', realName: 'real name', ip: 'IP address', userAgent: 'device', device: 'device', route: 'GPS route', gpxName: 'GPX name', fileName: 'file name' };
    const list = names => names.map(n => fieldNames[n] || n).join(', ');
    const values = (data) => Object.entries(data).filter(([k]) => k !== 'route').map(([k, v]) =>
        `<dt>${escapeHtml(fieldNames[k] || k)}</dt><dd>${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`).join('');
    return `
        <div class="privacy-panel">
            <h4>🔒 Personal data</h4>
            ${sealedFields.length ? `<div class="quest-meta">Encrypted in this event: ${escapeHtml(list(sealedFields))}</div>` : ''}
            ${shown ? `<dl class="detail-fields">${values(shown)}</dl>` : ''}
            ${account ? `<div class="quest-meta">Account</div><dl class="detail-fields">${values(account)}</dl>` : ''}
            ${(sealedFields.length && !shown) || (hasAccount && !account) ? `
                <label class="field">Why do you need it? (recorded in the audit log)
                    <input type="text" id="revealReason" maxlength="200" placeholder="e.g. Investigating a reported GPS cheat" />
                </label>
                <div class="inline-row">
                    ${sealedFields.length && !shown ? '<button class="small finish" data-reveal="event">Reveal this event\'s data</button>' : ''}
                    ${hasAccount && !account ? '<button class="small secondary" data-reveal="player">Reveal the player\'s email and real name</button>' : ''}
                </div>
                <div class="quest-meta">Needs your passkey. Every reveal is logged with your reason.</div>
                <div id="revealMessage" class="message"></div>` : ''}
        </div>`;
}

async function stepUpGrant() {
    if (grant && grant.expiresAt - Date.now() > 15000) return grant.grantId;
    const grantId = await services.identity.stepUp('pii');
    grant = { grantId, expiresAt: Date.now() + 5 * 60 * 1000 };
    return grantId;
}

// A former player's records, unlocked with the key file they sent (passkey and a reason, logged)
$('formerOpenBtn').addEventListener('click', async () => {
    const message = $('formerMessage');
    const file = $('formerKeyFile').files[0];
    const reason = $('formerReason').value.trim();
    message.className = 'message error';
    if (!file) { message.textContent = 'Choose the key file (or the whole data download) the player sent.'; return; }
    if (reason.length < 8) { message.textContent = 'Say why you need to open these records (at least a few words).'; return; }
    try {
        const parsed = JSON.parse(await file.text());
        const keyFile = parsed.keyFile || parsed;
        let result;
        try {
            result = await services.audit.openFormerPlayer({ keyFile, grantId: await stepUpGrant(), reason });
        } catch (error) {
            if (!(error.details && error.details.reason === 'step-up-required')) throw error;
            grant = null;
            result = await services.audit.openFormerPlayer({ keyFile, grantId: await stepUpGrant(), reason });
        }
        message.className = 'message success';
        message.textContent = `${result.entries.length} records unlocked for player ${result.userId}.`;
        $('formerEntries').innerHTML = result.entries.map(x => `
            <details>
                <summary>${escapeHtml(formatTime(x.recordedAt))} · ${escapeHtml(x.summary || x.type)} ${x.matchesChain ? '<span class="badge-outcome ok">Matches the chain</span>' : '<span class="badge-outcome fail">Doesn\'t match the chain</span>'}</summary>
                <pre>${escapeHtml(JSON.stringify({ ...x.detail, ...x.fields }, null, 2))}</pre>
            </details>`).join('');
    } catch (error) {
        message.textContent = error instanceof SyntaxError ? 'That file isn\'t a key file.' : error.message;
    }
});

$('detail').addEventListener('click', async (ev) => {
    const button = ev.target.closest('[data-reveal]');
    if (!button) return;
    const e = events.find(x => x.id === selectedId);
    const reason = ($('revealReason') || {}).value || '';
    const message = $('revealMessage');
    if (reason.trim().length < 8) {
        message.className = 'message error';
        message.textContent = 'Say why you need to see it (at least a few words).';
        return;
    }
    button.disabled = true;
    try {
        let grantId = await stepUpGrant();
        const request = button.dataset.reveal === 'event' ? { eventId: e.id } : { playerId: e.userId };
        let result;
        try {
            result = await services.audit.reveal({ grantId, reason, ...request });
        } catch (error) {
            if (!(error.details && error.details.reason === 'step-up-required')) throw error;
            grant = null;
            grantId = await stepUpGrant();
            result = await services.audit.reveal({ grantId, reason, ...request });
        }
        revealed[button.dataset.reveal === 'event' ? e.id : `player:${e.userId}`] = result.fields;
        renderDetail(e);
    } catch (error) {
        message.className = 'message error';
        message.textContent = error.name === 'NotAllowedError' ? 'The passkey check was cancelled.' : error.message;
        button.disabled = false;
    }
});

async function drawRoute(e, coords) {
    // The detail panel is rebuilt for each event, so the map is too
    if (detailMap) detailMap.remove();
    detailMap = L.map('detailMap');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(detailMap);
    detailLayer = L.layerGroup().addTo(detailMap);

    const latlngs = coords.map(([lng, lat]) => [lat, lng]);
    const line = L.polyline(latlngs, { color: isFailure(e) ? '#ef4444' : '#16a34a', weight: 4 }).addTo(detailLayer);
    L.circleMarker(latlngs[0], { radius: 6, color: '#16a34a', fillOpacity: 1 }).bindTooltip('Start').addTo(detailLayer);
    L.circleMarker(latlngs[latlngs.length - 1], { radius: 6, color: '#111827', fillOpacity: 1 }).bindTooltip('Finish').addTo(detailLayer);
    detailMap.fitBounds(line.getBounds(), { padding: [20, 20] });

    if (e.territoryId) {
        try {
            const data = await services.territory.getTerritory(e.territoryId);
            const feature = data ? TerritoryLib.deserializeTerritory(data) : null;
            if (feature && selectedId === e.id) {
                L.geoJSON(feature, { style: { color: '#3b82f6', dashArray: '6 4', weight: 2, fillOpacity: 0.15 } }).addTo(detailLayer);
            }
        } catch (error) {
            console.warn('Could not load territory', e.territoryId, error);
        }
    }
}

// For the Players tab: an event's label and its one-line summary (HTML, already escaped)
function describeEvent(e) {
    return { label: EVENT_LABELS[e.type] || e.type, summary: summaryText(e) };
}

export { startAudit, describeEvent };
