/**
 * Territory Conquest audit log: the Audit log tab of admin.html.
 * Shows the events log by player: who did what, and why an activity failed to
 * save a territory. Uses db, $ and escapeHtml from admin.js, which checks the
 * player is an organiser before calling startAudit(). Firestore rules only let
 * admins read events.
 */

const PAGE_SIZE = 500;

let events = [];          // newest first
let players = {};         // userId -> { name, teamId }
let teams = {};           // teamId -> { name }
let lastDoc = null;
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
    settings_change: 'Changed settings'
};

const MODE_LABELS = { gps: 'GPS', click: 'Click (test)', gpx: 'GPX upload' };

const GPX_VERDICTS = {
    ok: { label: 'Claimable', css: 'ok' },
    fails_rules: { label: 'Fails rules', css: 'fail' },
    cannot_claim: { label: 'Can\'t claim', css: 'fail' },
    unreadable: { label: 'Unreadable', css: 'fail' }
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

function playerName(id) {
    return (players[id] && players[id].name) || id;
}

function teamName(id) {
    return id ? ((teams[id] && teams[id].name) || id) : 'no team';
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
    const [playerSnap, teamSnap] = await Promise.all([db.collection('players').get(), db.collection('teams').get()]);
    playerSnap.forEach(doc => players[doc.id] = doc.data());
    teamSnap.forEach(doc => teams[doc.id] = doc.data());
    await reload();
}

async function reload() {
    events = [];
    lastDoc = null;
    await loadMore();
}

async function loadMore() {
    try {
        let query = db.collection('events').orderBy('timestamp', 'desc').limit(PAGE_SIZE);
        if (lastDoc) query = query.startAfter(lastDoc);
        const snapshot = await query.get();
        snapshot.forEach(doc => events.push({ id: doc.id, ...doc.data() }));
        if (snapshot.docs.length) lastDoc = snapshot.docs[snapshot.docs.length - 1];
        $('loadMore').hidden = snapshot.size < PAGE_SIZE;
        $('loadedInfo').textContent = `${events.length} events loaded, newest first`;
    } catch (error) {
        $('loadedInfo').textContent = 'Failed to load events: ' + error.message;
    }
    renderFilters();
    render();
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
            <tr data-id="${e.id}" class="${e.id === selectedId ? 'selected' : ''} ${isFailure(e) ? 'failure' : ''}">
                <td>${escapeHtml(formatTime(e.timestamp))}</td>
                <td>${escapeHtml(playerName(e.userId))}</td>
                <td>${escapeHtml(EVENT_LABELS[e.type] || e.type)}</td>
                <td>${outcomeBadge(e)}</td>
                <td>${summaryText(e)}</td>
            </tr>`).join('');
}

function outcomeBadge(e) {
    if (e.type === 'team_change_failed') return '<span class="badge-outcome fail">Failed</span>';
    if (e.type === 'gpx_check') {
        const verdict = GPX_VERDICTS[e.verdict];
        return verdict ? `<span class="badge-outcome ${verdict.css}">${verdict.label}</span>` : '';
    }
    const outcome = OUTCOMES[e.result];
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
            return `Minimum loop perimeter: ${escapeHtml(e.from)} → ${escapeHtml(e.to)} km`;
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
    const { route, ...raw } = e;

    $('detail').innerHTML = `
        <h3>${escapeHtml(EVENT_LABELS[e.type] || e.type)} ${outcomeBadge(e)}</h3>
        ${isFailure(e) ? `<div class="detail-reason">${escapeHtml(e.reason || 'No reason recorded')}</div>` : ''}
        ${hint ? `<div class="detail-hint">${escapeHtml(hint)}</div>` : ''}
        <dl class="detail-fields">
            ${field('When', escapeHtml(formatTime(e.timestamp)))}
            ${field('Player', `${escapeHtml(playerName(e.userId))} <code>${escapeHtml(e.userId)}</code>`)}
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
            ${field('Claim', e.result === 'claimed' ? `${escapeHtml(e.kind)} · ${escapeHtml(e.claimType)} · ${e.claimArea.toFixed(2)} km² (territory now ${e.territoryArea.toFixed(2)} km²)` : null)}
            ${field('Credited to', e.ownerId && e.ownerId !== e.userId ? escapeHtml(playerName(e.ownerId)) : null)}
            ${field('Won for team', e.result === 'claimed' ? escapeHtml(teamName(e.creditTeamId)) : null)}
            ${field('Took land from', taken || null)}
            ${field('Merged', e.mergedIds && e.mergedIds.length ? `${e.mergedIds.length} of their territories` : null)}
            ${field('Flags captured', e.flagsCaptured || null)}
            ${field('Territory', e.territoryId ? `<code>${escapeHtml(e.territoryId)}</code>` : null)}
            ${field('Message shown', e.result === 'claimed' ? escapeHtml(e.reason) : null)}
            ${field('Device', escapeHtml(e.device))}
        </dl>
        <div id="detailMap" class="detail-map" ${route ? '' : 'hidden'}></div>
        ${route ? '<div class="quest-meta">Route as recorded (simplified). Blue dashes: the territory as it is now, if it still exists.</div>' : ''}
        <details>
            <summary>Raw event</summary>
            <pre>${escapeHtml(JSON.stringify({ id: e.id, ...raw }, null, 2))}</pre>
        </details>`;

    if (route) drawRoute(e, JSON.parse(route));
}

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
            const doc = await db.collection('territories').doc(e.territoryId).get();
            const feature = doc.exists ? TerritoryLib.deserializeTerritory(doc.data()) : null;
            if (feature && selectedId === e.id) {
                L.geoJSON(feature, { style: { color: '#3b82f6', dashArray: '6 4', weight: 2, fillOpacity: 0.15 } }).addTo(detailLayer);
            }
        } catch (error) {
            console.warn('Could not load territory', e.territoryId, error);
        }
    }
}
