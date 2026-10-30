/**
 * The admin page's Teams tab: every team with its captain, members, scores, pending invitations
 * and the quests its members have entered, plus the players who aren't in a team. Organisers can
 * create a team (with or without a captain) and dissolve one; other membership changes go
 * through the captains. Names that break the rules are flagged red, cheeky ones amber.
 */

import { captainOf, checkNameContent, validateTeamName } from '@questconquer/identity';
import { QuestRules } from '@questconquer/quest-engine';
import { services, state, $, escapeHtml, playerLabel, isQuestingNow, showFormMessage, openPlayer } from './context.js';

const openTeams = new Set();   // expanded team cards, kept across live updates
let expandedOnce = false;

const date = ms => (ms ? new Date(ms).toLocaleDateString() : '-');
const record = r => `${r.questsWon || 0} / ${r.questsCompleted || 0} / ${r.questsFailed || 0}`;

function landHeld(userId) {
    return state.territories.filter(t => t.userId === userId).reduce((sum, t) => sum + (t.area || 0), 0);
}

// Names that break the rules (from before them, or slipped past) in red; cheeky but allowed ones in amber
function flag(name) {
    if (!name) return '';
    const check = checkNameContent(name);
    if (!check.ok) return ' <span class="chip-rule warn" title="This name breaks the name rules">⚠ name</span>';
    if (check.questionable) return ' <span class="chip-rule caution" title="Allowed, but cheeky: worth a look">? cheeky name</span>';
    return '';
}

function membersOf(teamId) {
    return Object.entries(state.players).filter(([, p]) => p.teamId === teamId);
}

export function renderTeams() {
    if (!$('adminTeamList')) return;
    renderCaptainChoices();
    const now = Date.now();
    const search = $('teamSearch').value.trim().toLowerCase();
    const showDissolved = $('showDissolved').checked;

    const teams = Object.entries(state.teams)
        .filter(([, t]) => t.name)
        .map(([id, t]) => ({ id, ...t, members: membersOf(id) }))
        .filter(t => showDissolved || !t.dissolved)
        .filter(t => !search || t.name.toLowerCase().includes(search) || t.members.some(([uid]) => playerLabel(uid).toLowerCase().includes(search)))
        .sort((a, b) => Boolean(a.dissolved) - Boolean(b.dissolved) || b.members.length - a.members.length || a.name.localeCompare(b.name));

    const active = Object.values(state.teams).filter(t => t.name && !t.dissolved).length;
    const inTeams = Object.values(state.players).filter(p => p.teamId).length;
    $('teamsSummary').textContent = `${active} active team${active === 1 ? '' : 's'} · ${inTeams} of ${Object.keys(state.players).length} players in a team`;

    // Small lists start expanded the first time
    if (!expandedOnce && teams.length) {
        expandedOnce = true;
        if (teams.length <= 4) teams.forEach(t => openTeams.add(t.id));
    }

    $('adminTeamList').innerHTML = teams.length === 0 ? '<div class="empty">No teams match</div>' : teams.map((team) => {
        const captain = captainOf(team);
        const members = team.members.sort((a, b) => (b[0] === captain) - (a[0] === captain) || playerLabel(a[0]).localeCompare(playerLabel(b[0])));
        const heldNow = members.reduce((sum, [uid]) => sum + landHeld(uid), 0);
        const pending = state.invites.filter(i => i.teamId === team.id && i.status === 'pending');
        const questIds = [...new Set(state.entries.filter(e => e.teamId === team.id && e.status === 'active').map(e => e.questId))];
        const quests = questIds.map(id => state.quests.find(q => q.id === id)).filter(Boolean)
            .map(q => ({ q, status: QuestRules.status(q, now), count: state.entries.filter(e => e.questId === q.id && e.teamId === team.id && e.status === 'active').length }));

        const memberRows = members.map(([uid, p]) => `
            <tr>
                <td>${isQuestingNow(uid, now) ? '<span class="live-dot" title="Questing now"></span>' : ''}<a href="#" data-open-player="${escapeHtml(uid)}" title="Open in Players">${escapeHtml(playerLabel(uid))}</a>${flag(p.name)}</td>
                <td>${uid === captain ? '👑 Captain' : 'Member'}</td>
                <td>${escapeHtml(date(p.teamJoinedAt))}</td>
                <td>${landHeld(uid).toFixed(2)}</td>
                <td>${Math.round(p.questPoints || 0)}</td>
                <td>${record(p)}</td>
            </tr>`).join('');

        return `
            <details class="admin-team ${team.dissolved ? 'dissolved' : ''}" data-team="${team.id}" ${openTeams.has(team.id) ? 'open' : ''}>
                <summary>
                    <span class="admin-team-name">${escapeHtml(team.name)}</span>${flag(team.name)}
                    <span class="chip-rule">${team.dissolved ? 'Dissolved' : team.joinPolicy === 'invite' ? 'Invite only' : 'Open'}</span>${team.paid ? '<span class="chip-rule">Paid</span>' : ''}
                    <span class="quest-meta">${members.length} member${members.length === 1 ? '' : 's'} · captain ${escapeHtml(captain ? playerLabel(captain) : 'none yet: the first to join leads')}</span>
                </summary>
                <div class="admin-team-stats">
                    <span><b>${(team.score || 0).toFixed(2)}</b> km² won</span>
                    <span><b>${heldNow.toFixed(2)}</b> km² held now</span>
                    <span><b>${Math.round(team.questPoints || 0)}</b> quest pts</span>
                    <span><b>${record(team)}</b> won / completed / failed</span>
                    <span>Created ${escapeHtml(team.createdAt ? new Date(team.createdAt).toLocaleDateString() : '-')}${team.dissolved ? ` · dissolved ${escapeHtml(date(team.dissolvedAt))}` : ''}</span>
                </div>
                ${members.length ? `
                    <div class="audit-scroll">
                        <table class="audit-table">
                            <thead><tr><th>Player</th><th>Role</th><th>Joined</th><th>Land now (km²)</th><th>Quest pts</th><th>W / C / F</th></tr></thead>
                            <tbody>${memberRows}</tbody>
                        </table>
                    </div>` : '<div class="quest-meta">No members</div>'}
                ${pending.length ? `<div class="team-note">Invited, waiting for an answer: ${pending.map(i => `${escapeHtml(playerLabel(i.toUserId))} <small>(${escapeHtml(date(i.createdAt))})</small>`).join(', ')}</div>` : ''}
                ${quests.length ? `<div class="team-note">Quests entered: ${quests.map(({ q, status, count }) => `${escapeHtml(q.title)} <small>(${count} entered · ${status})</small>`).join(', ')}</div>` : ''}
                ${!team.dissolved ? `<div class="admin-team-actions">
                    <button class="small secondary" data-paid="${team.id}">${team.paid ? 'Remove paid features' : 'Give paid features'}</button>
                    <button class="small cancel" data-dissolve="${team.id}">Dissolve team</button></div>` : ''}
            </details>`;
    }).join('');

    const teamless = Object.entries(state.players).filter(([, p]) => !p.teamId)
        .sort((a, b) => playerLabel(a[0]).localeCompare(playerLabel(b[0])))
        .filter(([uid]) => !search || playerLabel(uid).toLowerCase().includes(search));
    $('teamlessCount').textContent = `(${teamless.length})`;
    $('teamlessPlayers').innerHTML = teamless.length
        ? teamless.map(([uid, p]) => `<span class="teamless" data-open-player="${escapeHtml(uid)}" title="Open in Players">${isQuestingNow(uid, now) ? '<span class="live-dot"></span>' : ''}${escapeHtml(playerLabel(uid))}${flag(p.name)}${p.questPoints ? ` <small>${Math.round(p.questPoints)} pts</small>` : ''}</span>`).join('')
        : '<div class="empty">Everyone is in a team</div>';
}

// The captain list for creating a team: every player, by nickname
function renderCaptainChoices() {
    const select = $('adminTeamCaptain');
    const current = select.value;
    select.innerHTML = '<option value="">No captain yet (first to join leads)</option>' + Object.entries(state.players)
        .sort((a, b) => playerLabel(a[0]).localeCompare(playerLabel(b[0])))
        .map(([uid, p]) => `<option value="${escapeHtml(uid)}">${escapeHtml(playerLabel(uid))}${p.teamId ? ` (in ${escapeHtml((state.teams[p.teamId] || {}).name || 'a team')})` : ''}</option>`).join('');
    if ([...select.options].some(o => o.value === current)) select.value = current;
}

$('adminTeamForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('adminTeamMessage');
    const name = $('adminTeamName').value.trim();
    const check = validateTeamName(name);
    if (!check.valid) return showFormMessage(message, check.error, 'error');
    const button = e.target.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
        await services.identity.teams.adminCreate(name, $('adminTeamPolicy').value, $('adminTeamCaptain').value);
        $('adminTeamName').value = '';
        showFormMessage(message, `Created ${name}.${checkNameContent(name).questionable ? ' Its name is cheeky, so it\'s flagged.' : ''}`, 'success');
    } catch (error) {
        showFormMessage(message, error.message, 'error');
    } finally {
        button.disabled = false;
    }
});

// Player names open the player in the Players tab
for (const id of ['adminTeamList', 'teamlessPlayers']) {
    $(id).addEventListener('click', (e) => {
        const link = e.target.closest('[data-open-player]');
        if (!link) return;
        e.preventDefault();
        openPlayer(link.dataset.openPlayer);
    });
}

// Paid features (Settings → Paid features) for one team; nothing is charged yet
$('adminTeamList').addEventListener('click', async (e) => {
    const button = e.target.closest('[data-paid]');
    if (!button) return;
    e.preventDefault();
    const team = state.teams[button.dataset.paid];
    if (!team) return;
    const reason = prompt(`${team.paid ? 'Remove paid features from' : 'Give paid features to'} ${team.name}?\n\nReason (recorded in the audit log):`);
    if (reason === null) return;
    button.disabled = true;
    try {
        await services.identity.teams.adminSetPaid(button.dataset.paid, !team.paid, reason);
    } catch (error) {
        alert('Could not change it: ' + error.message);
        button.disabled = false;
    }
});

$('adminTeamList').addEventListener('click', async (e) => {
    const button = e.target.closest('[data-dissolve]');
    if (!button) return;
    e.preventDefault();
    const team = state.teams[button.dataset.dissolve];
    const reason = prompt(`Dissolve ${team ? team.name : 'this team'}? Every member is removed; its history (land won, points) is kept.\n\nReason (recorded in the audit log):`);
    if (reason === null) return;
    button.disabled = true;
    try {
        await services.identity.teams.adminDissolve(button.dataset.dissolve, reason);
    } catch (error) {
        alert('Could not dissolve the team: ' + error.message);
        button.disabled = false;
    }
});

// Show one team (e.g. from an alert)
export function showTeam(teamId) {
    const team = state.teams[teamId];
    if (!team) return;
    $('teamSearch').value = team.name;
    $('showDissolved').checked = Boolean(team.dissolved);
    openTeams.add(teamId);
    renderTeams();
}

$('teamSearch').addEventListener('input', renderTeams);
$('showDissolved').addEventListener('change', renderTeams);
$('adminTeamList').addEventListener('toggle', (e) => {
    const card = e.target.closest && e.target.closest('details.admin-team');
    if (!card) return;
    if (card.open) openTeams.add(card.dataset.team);
    else openTeams.delete(card.dataset.team);
}, true);

// "Questing now" dots go stale without data changes
setInterval(renderTeams, 60000);
