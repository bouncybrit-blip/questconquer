/**
 * Territory Conquest admin page (organisers only): quests, game settings and
 * the audit log (audit.js). Nothing is shown unless the signed-in player is in
 * the admins collection and has confirmed with their passkey in the last 30 minutes
 * (the organiser session). The server and the Firestore rules check the same session,
 * whoever loads this page.
 */

import { QUEST_METRICS, QuestRules, captainQuestsMode, captainQuestPrice } from '@questconquer/quest-engine';
import { maxTeamSize, DEFAULT_MAX_TEAM_SIZE, MIN_TEAM_SIZE_LIMIT, MAX_TEAM_SIZE_LIMIT } from '@questconquer/identity';
import { RULES, DEFAULT_CATEGORIES, activityCategories, RUNOFF_KINDS, runoffEvents, maxPatchesPerActivity } from '@questconquer/territory';
import { services, state, $, escapeHtml, showFormMessage, playerLabel, teamLabel, openPlayer } from './context.js';
import { renderTeams, showTeam } from './teams.js';
import { renderPlayers, patchesChanged } from './players.js';
import { startFeedback, showFeedback } from './feedback.js';
import { startAlerts, alertsPeopleChanged } from './alerts.js';
import { builderDataChanged, builderShown, builderNew, builderLoad } from './quest-builder.js';
import { startAudit } from './audit.js';
import { hasRole, SECTION_ROLES } from '@questconquer/identity';
import { startOrganisers } from './organisers.js';
import { startAreas, areasShown, areasSettingsChanged } from './areas.js';

const { identity, quests: questClient, territory: territoryClient } = services;
const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;
let auditStarted = false;

// --- Back to the game: return to the game window that opened this one, and close this one ---

$('backToGame').addEventListener('click', (e) => {
    let opener = null;
    try {
        opener = window.opener && !window.opener.closed && window.opener.location.origin === location.origin ? window.opener : null;
    } catch (error) {
        opener = null;   // opened from another site: just go to the game here
    }
    if (!opener) return;
    e.preventDefault();
    try { opener.focus(); } catch (error) { /* some browsers don't allow focusing another tab */ }
    window.close();
    // If the browser keeps this window open (e.g. it wasn't opened by the game), go to the game here
    setTimeout(() => { if (!window.closed) location.href = 'index.html'; }, 300);
});

// --- Access: organisers, with a passkey check every 30 minutes (the organiser session) ---

let started = false;
let sessionTimer = null;

// mode: 'confirm' (passkey check), 'enrol' (add the first passkey) or none
function gate(message, mode = null) {
    $('gate').hidden = false;
    $('gateMessage').textContent = message;
    $('gatePasskey').hidden = mode !== 'confirm';
    $('gateEnrol').hidden = mode !== 'enrol';
    $('admin').hidden = true;
}

async function checkAccess() {
    showFormMessage($('gateError'), '', '');
    const status = await identity.organiser.status();
    if (!status.admin) return gate('This page is for organisers only.');
    state.roles = status.roles || [];
    state.myAreas = status.areas || null;
    if (status.session) return openAdmin(status.session.expiresAt);
    if (status.hasPasskey) return gate('Organiser tools need a quick passkey check every 30 minutes.', 'confirm');
    if (status.canEnrol) return gate('Add a passkey to use the organiser tools: your phone or computer\'s fingerprint, face or PIN, or a security key.', 'enrol');
    return gate('Organiser tools need a passkey. Adding your first one has to be opened by a super admin (Organisers tab), or a project owner if there isn\'t one (node scripts/open-passkey-enrolment.mjs <project> <your email>). Then sign out of the game, sign in again, and come back here within 10 minutes.');
}

function openAdmin(expiresAt) {
    // When the session ends, ask for the passkey again
    clearTimeout(sessionTimer);
    sessionTimer = setTimeout(() => gate('Your organiser session has ended. Confirm with your passkey to carry on.', 'confirm'),
        Math.max(0, expiresAt - Date.now()));
    $('gate').hidden = true;
    $('admin').hidden = false;
    if (!started) {
        started = true;
        startAdmin();
    }
}

identity.onSignIn(async (user) => {
    state.adminUser = user;
    try {
        await checkAccess();
    } catch (error) {
        gate(`Could not check your access: ${error.message}`);
    }
}, () => gate('Sign in to the game first, then open this page again.'));

$('gateConfirm').addEventListener('click', async () => {
    const button = $('gateConfirm');
    button.disabled = true;
    showFormMessage($('gateError'), 'Follow your device\'s prompt…', '');
    try {
        await identity.organiser.start();
        // Live data stopped when the last session ended: start the page again under the new one
        if (started) location.reload();
        else await checkAccess();
    } catch (error) {
        showFormMessage($('gateError'), passkeyError(error), 'error');
    } finally {
        button.disabled = false;
    }
});

$('gateEnrolForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button');
    button.disabled = true;
    showFormMessage($('gateError'), 'Follow your device\'s prompt…', '');
    try {
        const added = await identity.passkeys.add($('gateEnrolLabel').value.trim() || 'Passkey');
        // Through Identity Engine, adding it opened the tools too; otherwise confirm with it once more
        if (!(added && added.session)) {
            showFormMessage($('gateError'), 'Passkey added. Now confirm with it once more to open the organiser tools.', 'success');
            await identity.organiser.start();
        }
        await checkAccess();
    } catch (error) {
        showFormMessage($('gateError'), passkeyError(error), 'error');
    } finally {
        button.disabled = false;
    }
});

function startAdmin() {
    // Removed as an organiser, or levels or areas changed, while the page is open: start again under
    // the new rights (the server and database rules already apply them)
    identity.watchOrganiser(state.adminUser.uid, () => location.reload());
    questClient.subscribeQuests((list) => {
        state.quests = list;
        renderQuestList();
        builderDataChanged();
    });
    // Players, teams, invitations and entries feed the Teams tab and who's enrolled in each quest
    const peopleChanged = () => { renderQuestList(); renderTeams(); renderPlayers(); alertsPeopleChanged(); };
    identity.subscribePlayers((all) => { state.players = all; peopleChanged(); });
    identity.subscribeTeams((list) => { state.teams = Object.fromEntries(list.map(({ id, ...team }) => [id, team])); peopleChanged(); });
    identity.subscribeInvites((list) => { state.invites = list; renderTeams(); });
    questClient.subscribeEntries((list) => { state.entries = list; peopleChanged(); });
    territoryClient.subscribeTerritories((list) => {
        state.territories = list;
        builderDataChanged();
        renderTeams();
        renderPlayers();
    });
    territoryClient.subscribeSettings((settings) => {
        state.settings = settings || {};
        const km = Number(settings && settings.minPerimeterKm);
        if (document.activeElement !== $('minPerimeterInput')) {
            $('minPerimeterInput').value = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
        }
        renderLimitSettings();
        renderCategorySettings();
        renderRunoffEventSettings();
        areasSettingsChanged();
        builderDataChanged();
    });
    questClient.subscribePatches((list) => { state.patches = list; patchesChanged(); });
    // Players out now who chose to be shown by name (organisers can read all of those)
    services.db.collection('presence').onSnapshot((snapshot) => {
        const shown = {};
        snapshot.forEach((doc) => { shown[doc.id] = doc.data(); });
        state.presence = shown;
        peopleChanged();
    }, error => console.error('Failed to load who is out:', error));

    renderPasskeys();
    // Only the tabs this organiser's levels open, and only what they're allowed to load
    document.querySelectorAll('.admin-tabs button').forEach((b) => { b.hidden = !canOpen(b.dataset.section); });
    if (can('feedbackadmin')) startFeedback();
    startAreas({ canEdit: can('settingsadmin') });
    // An organiser limited to areas: their quests must be on the map inside them (the server checks)
    if (state.myAreas) {
        $('builderAreasNote').hidden = false;
        $('builderAreasNote').textContent = `You set up quests in ${state.myAreas.names.join(', ')}: put every flag, marker and quest area inside those zip codes. Players can still play from anywhere.`;
    }
    if (can('superadmin')) startOrganisers();
    // Alerts link to the team or player they're about
    if (can('auditadmin')) startAlerts((kind, id) => {
        if (kind === 'quest') {
            const quest = state.quests.find(q => q.id === id);
            if (quest) { builderLoad(quest); showSection('builder'); }
            return;
        }
        if (kind === 'feedback') {
            showFeedback(id);
            showSection('feedback');
        } else if (kind === 'tester') {
            showSection('feedback');
        } else if (kind === 'team') {
            showTeam(id);
            showSection('teams');
        } else {
            openPlayer(id);
        }
    });
    showSection(location.hash.slice(1) || 'quests');
}

// A player opened from another tab (a team member, an alert) shows in the Players tab
document.addEventListener('admin:open-player', () => showSection('players'));

// --- Tabs ---

document.querySelectorAll('.admin-tabs button').forEach(button => {
    button.addEventListener('click', () => showSection(button.dataset.section));
});

const can = role => hasRole(state.roles, role);
const canOpen = section => section === 'passkeys' || can(SECTION_ROLES[section]);

function showSection(name) {
    if (!$(`section-${name}`) || !canOpen(name)) name = Object.keys(SECTION_ROLES).find(canOpen) || 'passkeys';
    document.querySelectorAll('.admin-tabs button').forEach(b => b.classList.toggle('active', b.dataset.section === name));
    document.querySelectorAll('.admin-section').forEach(s => s.classList.toggle('active', s.id === `section-${name}`));
    history.replaceState(null, '', `#${name}`);
    if (name === 'builder') builderShown();
    if (name === 'settings') areasShown();
    if (name === 'audit' && !auditStarted) {
        auditStarted = true;
        startAudit();
    }
}

// --- Quests: list, end, delete ---

function renderQuestList() {
    const now = Date.now();
    const order = { active: 0, upcoming: 1, ended: 2 };
    const rows = state.quests
        .map(quest => ({ quest, status: QuestRules.status(quest, now) }))
        .sort((a, b) => order[a.status] - order[b.status] ||
            (a.status === 'ended' ? b.quest.endsAt - a.quest.endsAt : a.quest.endsAt - b.quest.endsAt));

    $('adminQuestList').innerHTML = rows.length === 0 ? '<div class="empty">No quests yet. Create one with + New quest.</div>' : rows.map(({ quest: raw, status }) => {
        const quest = QuestRules.normalize(raw);
        const metric = QUEST_METRICS[quest.metric];
        const timing = status === 'active' ? `Live · ${QuestRules.formatDuration(quest.endsAt - now)} left`
            : status === 'upcoming' ? `Starts in ${QuestRules.formatDuration(quest.startsAt - now)}`
            : `Ended ${new Date(quest.endsAt).toLocaleString()}${raw.finalized ? ' · final' : ''}`;
        const leader = (raw.final || raw.live || {}).standings || [];
        return `
            <div class="quest-card ${status}">
                <div class="quest-meta">${timing} · ${escapeHtml(metric ? metric.label : quest.metric)}</div>
                <h4>${escapeHtml(quest.title)}</h4>
                ${quest.teamId ? `<div class="quest-meta">👥 Inside ${escapeHtml(teamLabel(quest.teamId))}, set by its captain ${escapeHtml(playerLabel(quest.createdBy))}: player patches only, no points or team patch</div>` : ''}
                <div class="quest-goal">${escapeHtml(metric ? QuestRules.describeGoal(quest) : '')}</div>
                <div class="quest-chips">${metric ? QuestRules.ruleChips(quest).map(c => `<span class="chip-rule">${escapeHtml(c)}</span>`).join('') : ''}</div>
                <div class="quest-meta">
                    ${escapeHtml(new Date(quest.startsAt).toLocaleString())} → ${escapeHtml(new Date(quest.endsAt).toLocaleString())}
                </div>
                ${enrolment(raw, quest, leader)}
                ${!raw.finalized ? `<button class="small finish" data-edit="${raw.id}">Edit</button>` : ''}
                <button class="small secondary" data-duplicate="${raw.id}">Duplicate</button>
                ${status !== 'ended' ? `<button class="small secondary" data-end="${raw.id}">End now</button>` : ''}
                <button class="small cancel" data-delete="${raw.id}">Delete</button>
            </div>`;
    }).join('');
}

// Who's in a quest: entrants for entry quests (by team for team quests), otherwise who has scored
const closedEnrolments = new Set();   // lists the organiser has collapsed (they start open)

function enrolment(raw, quest, standings) {
    const nameList = ids => ids.map(id => `<span title="${escapeHtml(id)}">${escapeHtml(playerLabel(id))}</span>`).join(', ');
    const entries = state.entries.filter(e => e.questId === raw.id);
    const active = entries.filter(e => e.status === 'active').sort((a, b) => a.enteredAt - b.enteredAt);
    const withdrawn = entries.length - active.length;
    let summary;
    let body;
    if (quest.entry.required) {
        if (quest.participants === 'teams') {
            const byTeam = {};
            for (const e of active) (byTeam[e.teamId || ''] = byTeam[e.teamId || ''] || []).push(e.userId);
            const teamIds = Object.keys(byTeam);
            summary = `Enrolled: ${active.length} questor${active.length === 1 ? '' : 's'} in ${teamIds.length} team${teamIds.length === 1 ? '' : 's'}`;
            body = teamIds.map(id => `<div class="enrol-row"><b>${escapeHtml(id ? teamLabel(id) : 'No team')}</b> (${byTeam[id].length}): ${nameList(byTeam[id])}</div>`).join('');
        } else {
            summary = `Enrolled: ${active.length} questor${active.length === 1 ? '' : 's'}`;
            body = active.map(e => `<div class="enrol-row">${escapeHtml(playerLabel(e.userId))}${e.teamId ? ` <small>· ${escapeHtml(teamLabel(e.teamId))}</small>` : ''} <small>· entered ${escapeHtml(new Date(e.enteredAt).toLocaleString())}</small></div>`).join('');
        }
        if (withdrawn) body += `<div class="quest-meta">${withdrawn} withdrew</div>`;
    } else {
        // Open quests have no entry list: everyone whose activities count takes part
        const teams = standings.filter(r => r.key.startsWith('team:')).map(r => r.key.slice(5));
        const players = standings.filter(r => r.key.startsWith('player:')).map(r => r.key.slice(7));
        summary = `Open to everyone · ${standings.length} ${quest.participants === 'teams' ? `team${standings.length === 1 ? '' : 's'}` : `questor${standings.length === 1 ? '' : 's'}`} taking part`;
        body = teams.length ? teams.map(id => `<div class="enrol-row"><b>${escapeHtml(teamLabel(id))}</b></div>`).join('')
            : players.length ? `<div class="enrol-row">${nameList(players)}</div>` : '';
    }
    return `
        <details class="enrolment" data-quest="${raw.id}" ${closedEnrolments.has(raw.id) ? '' : 'open'}>
            <summary>${escapeHtml(summary)}</summary>
            ${body || '<div class="quest-meta">Nobody yet</div>'}
        </details>`;
}

// Keep enrolment lists open across live updates
$('adminQuestList').addEventListener('toggle', (e) => {
    const details = e.target.closest && e.target.closest('details.enrolment');
    if (!details) return;
    if (details.open) closedEnrolments.delete(details.dataset.quest);
    else closedEnrolments.add(details.dataset.quest);
}, true);

$('newQuestBtn').addEventListener('click', () => {
    builderNew();
    showSection('builder');
});

$('adminQuestList').addEventListener('click', async (e) => {
    const target = e.target.closest('[data-edit], [data-duplicate], [data-end], [data-delete]');
    if (!target) return;
    const id = target.dataset.edit || target.dataset.duplicate || target.dataset.end || target.dataset.delete;
    const quest = state.quests.find(q => q.id === id);
    if (target.dataset.edit || target.dataset.duplicate) {
        builderLoad(quest, { asCopy: Boolean(target.dataset.duplicate) });
        showSection('builder');
        return;
    }
    try {
        if (target.dataset.end && confirm(`End "${quest.title}" now? Its standings become final.`)) {
            await questClient.admin.end(quest.id);   // the server's audit records who changed it
        } else if (target.dataset.delete && confirm(`Delete "${quest.title}"? Its standings will disappear.`)) {
            await questClient.admin.remove(quest.id);
        }
    } catch (error) {
        alert('Quest update failed: ' + error.message);
    }
});

// Refresh countdowns
setInterval(() => {
    if (state.adminUser) renderQuestList();
}, 30000);

// --- Settings ---

$('defaultPerimeter').textContent = DEFAULT_MIN_PERIMETER_KM;

$('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('settingsMessage');
    const km = parseFloat($('minPerimeterInput').value);
    if (!(km >= 0.5 && km <= 50)) return showFormMessage(message, 'Enter a distance between 0.5 and 50 km', 'error');

    try {
        // The server's audit records the change, its old and new values, and who made it
        await territoryClient.saveSettings({ minPerimeterKm: km, updatedBy: state.adminUser.uid, updatedAt: Date.now() });
        showFormMessage(message, `Saved: loops must now measure ${km} km around, for every player`, 'success');
    } catch (error) {
        showFormMessage(message, 'Save failed: ' + error.message, 'error');
    }
});

// --- Teams, patches and paid features (settings/game: maxTeamSize, maxPatchesPerActivity, captainQuests, captainQuestPrice, paymentsEnabled) ---

$('defaultTeamSize').textContent = DEFAULT_MAX_TEAM_SIZE;

function renderLimitSettings() {
    if ($('limitsForm').contains(document.activeElement)) return;
    const s = state.settings || {};
    $('maxTeamSizeInput').value = maxTeamSize(s);
    $('maxPatchesInput').value = maxPatchesPerActivity(s) || '';
    $('captainQuestsInput').value = captainQuestsMode(s);
    const price = captainQuestPrice(s);
    $('captainPriceInput').value = price ? price.amount : '';
    $('captainPriceCurrency').value = price ? price.currency : 'USD';
    $('captainPricePer').value = price ? price.per : 'month';
    $('paymentsEnabledInput').checked = Boolean(s.paymentsEnabled);
}

$('limitsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('limitsMessage');
    const teamSize = Number($('maxTeamSizeInput').value);
    if (!Number.isInteger(teamSize) || teamSize < MIN_TEAM_SIZE_LIMIT || teamSize > MAX_TEAM_SIZE_LIMIT) {
        return showFormMessage(message, `A team's size must be a whole number from ${MIN_TEAM_SIZE_LIMIT} to ${MAX_TEAM_SIZE_LIMIT}`, 'error');
    }
    const patches = $('maxPatchesInput').value === '' ? null : Number($('maxPatchesInput').value);
    if (patches !== null && !(Number.isInteger(patches) && patches >= 1 && patches <= 20)) {
        return showFormMessage(message, 'Patches per activity: a whole number from 1 to 20, or empty for no limit', 'error');
    }
    const amount = $('captainPriceInput').value === '' ? null : Number($('captainPriceInput').value);
    if (amount !== null && !(amount >= 0 && amount <= 10000)) return showFormMessage(message, 'The price must be from 0 to 10000, or empty', 'error');
    const currency = $('captainPriceCurrency').value.trim().toUpperCase();
    if (amount !== null && !/^[A-Z]{3}$/.test(currency)) return showFormMessage(message, 'The currency is a three-letter code, e.g. USD', 'error');
    try {
        // The server's audit records each change, its old and new values, and who made it
        await territoryClient.saveSettings({
            maxTeamSize: teamSize, maxPatchesPerActivity: patches, captainQuests: $('captainQuestsInput').value,
            captainQuestPrice: amount === null ? null : { amount, currency, per: $('captainPricePer').value },
            paymentsEnabled: $('paymentsEnabledInput').checked, updatedBy: state.adminUser.uid, updatedAt: Date.now()
        });
        showFormMessage(message, 'Saved: these apply to every player straight away', 'success');
    } catch (error) {
        showFormMessage(message, 'Save failed: ' + error.message, 'error');
    }
});

// --- Activity categories and their speed limits (settings/game.categories) ---

const slug = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

function categoryRow(c) {
    return `<tr data-id="${escapeHtml(c.id)}">
        <td><input type="checkbox" data-field="enabled" ${c.enabled === false ? '' : 'checked'} /></td>
        <td><input type="text" data-field="label" maxlength="40" value="${escapeHtml(c.label)}" /></td>
        <td><input type="number" data-field="maxSpeedMph" min="1" max="80" step="0.5" value="${escapeHtml(c.maxSpeedMph)}" /></td>
        <td><input type="number" data-field="minLoopKm" min="0.1" max="100" step="0.1" value="${escapeHtml(c.minLoopKm ?? '')}" placeholder="${escapeHtml(RULES.MIN_PERIMETER_KM)}" aria-label="Minimum loop in km" /></td>
    </tr>`;
}

function renderCategorySettings() {
    if ($('categoriesForm').contains(document.activeElement)) return;
    const saved = Array.isArray(state.settings.categories) && state.settings.categories.length ? state.settings.categories : DEFAULT_CATEGORIES;
    $('categoryRows').innerHTML = saved.map(categoryRow).join('');
}

$('categoryAdd').addEventListener('click', () => {
    $('categoryRows').insertAdjacentHTML('beforeend', categoryRow({ id: '', label: '', maxSpeedMph: 15 }));
});
$('categoryReset').addEventListener('click', () => {
    $('categoryRows').innerHTML = DEFAULT_CATEGORIES.map(categoryRow).join('');
});

$('categoriesForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('categoriesMessage');
    const rows = [...$('categoryRows').querySelectorAll('tr')].map((tr) => {
        const value = field => tr.querySelector(`[data-field="${field}"]`);
        const label = value('label').value.trim();
        return { id: tr.dataset.id || slug(label), label, maxSpeedMph: Number(value('maxSpeedMph').value), minLoopKm: value('minLoopKm').value === '' ? null : Number(value('minLoopKm').value), enabled: value('enabled').checked };
    }).filter(c => c.label);
    if (rows.some(c => !(c.maxSpeedMph > 0) || !c.id)) return showFormMessage(message, 'Each category needs a name and a top speed', 'error');
    if (rows.some(c => c.minLoopKm !== null && !(c.minLoopKm > 0))) return showFormMessage(message, 'A minimum loop must be more than 0 km, or left empty to use the game\'s minimum', 'error');
    if (new Set(rows.map(c => c.id)).size !== rows.length) return showFormMessage(message, 'Two categories have the same name', 'error');
    if (!rows.some(c => c.enabled)) return showFormMessage(message, 'Keep at least one category on', 'error');
    try {
        await territoryClient.saveSettings({ categories: rows, updatedBy: state.adminUser.uid, updatedAt: Date.now() });
        showFormMessage(message, `Saved: ${activityCategories({ categories: rows }).map(c => `${c.label} ${c.maxSpeedMph} mph${c.minLoopKm ? `, ${c.minLoopKm} km loop` : ''}`).join(', ')}`, 'success');
    } catch (error) {
        showFormMessage(message, 'Save failed: ' + error.message, 'error');
    }
});

// --- Runoff events (settings/game.runoffEvents) ---

function runoffEventRow(e) {
    return `<tr data-id="${escapeHtml(e.id || '')}">
        <td><input type="checkbox" data-field="enabled" ${e.enabled === false ? '' : 'checked'} /></td>
        <td><select data-field="kind">${Object.entries(RUNOFF_KINDS).map(([kind, k]) => `<option value="${kind}" ${kind === e.kind ? 'selected' : ''}>${escapeHtml(k.label)}</option>`).join('')}</select></td>
        <td><input type="text" data-field="label" maxlength="60" value="${escapeHtml(e.label || '')}" placeholder="(the event's name)" /></td>
        <td><input type="number" data-field="hours" min="1" max="336" step="1" value="${escapeHtml(e.hours || 48)}" /></td>
    </tr>`;
}

function renderRunoffEventSettings() {
    if ($('runoffEventsForm').contains(document.activeElement)) return;
    const saved = Array.isArray(state.settings.runoffEvents) && state.settings.runoffEvents.length ? state.settings.runoffEvents : runoffEvents({});
    $('runoffEventRows').innerHTML = saved.map(runoffEventRow).join('');
}

$('runoffEventAdd').addEventListener('click', () => {
    $('runoffEventRows').insertAdjacentHTML('beforeend', runoffEventRow({ kind: 'fastest100m', hours: 48 }));
});

$('runoffEventsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('runoffEventsMessage');
    const rows = [...$('runoffEventRows').querySelectorAll('tr')].map((tr, i) => {
        const value = field => tr.querySelector(`[data-field="${field}"]`);
        const kind = value('kind').value;
        return { id: tr.dataset.id || `${kind}-${Date.now().toString(36)}-${i}`, kind, label: value('label').value.trim() || RUNOFF_KINDS[kind].label,
            hours: Number(value('hours').value), enabled: value('enabled').checked };
    });
    if (rows.some(r => !(r.hours >= 1))) return showFormMessage(message, 'Each event needs a number of hours', 'error');
    if (!rows.some(r => r.enabled)) return showFormMessage(message, 'Keep at least one event on', 'error');
    try {
        await territoryClient.saveSettings({ runoffEvents: rows, updatedBy: state.adminUser.uid, updatedAt: Date.now() });
        showFormMessage(message, `Saved: ${rows.filter(r => r.enabled).length} event${rows.filter(r => r.enabled).length === 1 ? '' : 's'} in the draw`, 'success');
    } catch (error) {
        showFormMessage(message, 'Save failed: ' + error.message, 'error');
    }
});

// --- Your passkeys (needed to see personal data in the audit log) ---

async function renderPasskeys() {
    try {
        const keys = await identity.passkeys.list();
        $('passkeyList').innerHTML = keys.length ? keys.map(k => `
            <div class="team-row">
                <span><b>${escapeHtml(k.label)}</b><br><small>Added ${escapeHtml(new Date(k.createdAt).toLocaleString())}${k.lastUsedAt ? ` · last used ${escapeHtml(new Date(k.lastUsedAt).toLocaleString())}` : ''}</small></span>
                <span><button class="small cancel" data-remove-passkey="${escapeHtml(k.id)}">Remove</button></span>
            </div>`).join('')
            : '<div class="empty">No passkey yet. Add one to be able to see personal data in the audit log.</div>';
    } catch (error) {
        $('passkeyList').innerHTML = `<div class="message error">${escapeHtml(error.message)}</div>`;
    }
}

function passkeyError(error) {
    if (error.name === 'NotAllowedError') return 'The passkey request was cancelled or timed out.';
    const reason = error.details && error.details.reason;
    if (reason === 'recent-sign-in-required') return 'For your first passkey, sign out of the game and back in, then add it within 10 minutes.';
    if (reason === 'enrolment-closed') return 'Passkey enrolment isn\'t open for your account: ask a project owner to open it.';
    return error.message;
}

$('passkeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('passkeyMessage');
    const button = e.target.querySelector('button');
    button.disabled = true;
    showFormMessage(message, 'Follow your device\'s prompt…', '');
    try {
        await identity.passkeys.add($('passkeyLabel').value.trim() || 'Passkey');
        $('passkeyLabel').value = '';
        showFormMessage(message, 'Passkey added.', 'success');
        renderPasskeys();
    } catch (error) {
        showFormMessage(message, passkeyError(error), 'error');
    } finally {
        button.disabled = false;
    }
});

$('passkeyList').addEventListener('click', async (e) => {
    const button = e.target.closest('[data-remove-passkey]');
    if (!button || !confirm('Remove this passkey? You\'ll confirm with a passkey first.')) return;
    try {
        await identity.passkeys.remove(button.dataset.removePasskey);
        showFormMessage($('passkeyMessage'), 'Passkey removed.', 'success');
        renderPasskeys();
    } catch (error) {
        showFormMessage($('passkeyMessage'), passkeyError(error), 'error');
    }
});
