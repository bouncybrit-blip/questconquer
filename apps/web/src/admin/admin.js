/**
 * Territory Conquest admin page (organisers only): quests, game settings and
 * the audit log (audit.js). Nothing is shown unless the signed-in player is in
 * the admins collection, and Firestore rules only let admins publish quests,
 * change settings or read the audit log, whoever loads this page.
 */

import { QUEST_METRICS, QuestRules } from '@questconquer/quest-engine';
import { RULES } from '@questconquer/territory';
import { services, state, $, escapeHtml, showFormMessage } from './context.js';
import { builderDataChanged, builderShown, builderNew, builderLoad } from './quest-builder.js';
import { startAudit } from './audit.js';

const { identity, quests: questClient, territory: territoryClient } = services;
const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;
let auditStarted = false;

// --- Access ---

function gate(message) {
    $('gate').hidden = false;
    $('gateMessage').textContent = message;
    $('admin').hidden = true;
}

identity.onSignIn(async (user) => {
    if (!(await identity.isAdmin(user.uid))) {
        gate('This page is for organisers only.');
        return;
    }
    state.adminUser = user;
    $('gate').hidden = true;
    $('admin').hidden = false;
    startAdmin();
}, () => gate('Sign in to the game first, then open this page again.'));

function startAdmin() {
    questClient.subscribeQuests((list) => {
        state.quests = list;
        renderQuestList();
        builderDataChanged();
    });
    identity.subscribePlayers((all) => { state.players = all; });
    identity.subscribeTeams((list) => { state.teams = Object.fromEntries(list.map(({ id, ...team }) => [id, team])); });
    territoryClient.subscribeTerritories((list) => {
        state.territories = list;
        builderDataChanged();
    });
    territoryClient.subscribeSettings((settings) => {
        const km = Number(settings && settings.minPerimeterKm);
        if (document.activeElement !== $('minPerimeterInput')) {
            $('minPerimeterInput').value = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
        }
    });

    renderPasskeys();
    showSection(location.hash.slice(1) || 'quests');
}

// --- Tabs ---

document.querySelectorAll('.admin-tabs button').forEach(button => {
    button.addEventListener('click', () => showSection(button.dataset.section));
});

function showSection(name) {
    if (!$(`section-${name}`)) name = 'quests';
    document.querySelectorAll('.admin-tabs button').forEach(b => b.classList.toggle('active', b.dataset.section === name));
    document.querySelectorAll('.admin-section').forEach(s => s.classList.toggle('active', s.id === `section-${name}`));
    history.replaceState(null, '', `#${name}`);
    if (name === 'builder') builderShown();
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
                <div class="quest-goal">${escapeHtml(metric ? QuestRules.describeGoal(quest) : '')}</div>
                <div class="quest-chips">${metric ? QuestRules.ruleChips(quest).map(c => `<span class="chip-rule">${escapeHtml(c)}</span>`).join('') : ''}</div>
                <div class="quest-meta">
                    ${escapeHtml(new Date(quest.startsAt).toLocaleString())} → ${escapeHtml(new Date(quest.endsAt).toLocaleString())}
                    · ${leader.length} taking part
                </div>
                ${!raw.finalized ? `<button class="small finish" data-edit="${raw.id}">Edit</button>` : ''}
                <button class="small secondary" data-duplicate="${raw.id}">Duplicate</button>
                ${status !== 'ended' ? `<button class="small secondary" data-end="${raw.id}">End now</button>` : ''}
                <button class="small cancel" data-delete="${raw.id}">Delete</button>
            </div>`;
    }).join('');
}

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
    if (error.details && error.details.reason === 'recent-sign-in-required') return 'For your first passkey, sign out and back in, then add it within 10 minutes.';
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
