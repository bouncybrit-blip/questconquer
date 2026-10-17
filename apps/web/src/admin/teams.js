/**
 * The admin page's Teams tab: every team with its captain, members, scores, pending invitations
 * and the quests its members have entered, plus the players who aren't in a team.
 * Read-only: membership changes go through the captains (identity API).
 */

import { captainOf, checkNameContent } from '@questconquer/identity';
import { QuestRules } from '@questconquer/quest-engine';
import { state, $, escapeHtml, playerLabel, isQuestingNow } from './context.js';

const openTeams = new Set();   // expanded team cards, kept across live updates
let expandedOnce = false;

const date = ms => (ms ? new Date(ms).toLocaleDateString() : '-');
const record = r => `${r.questsWon || 0} / ${r.questsCompleted || 0} / ${r.questsFailed || 0}`;

function landHeld(userId) {
    return state.territories.filter(t => t.userId === userId).reduce((sum, t) => sum + (t.area || 0), 0);
}

// Names from before the name rules, or slipped past them, are flagged for organisers
const flag = name => (name && !checkNameContent(name).ok ? ' <span class="chip-rule warn" title="This name breaks the name rules">⚠ name</span>' : '');

function membersOf(teamId) {
    return Object.entries(state.players).filter(([, p]) => p.teamId === teamId);
}

export function renderTeams() {
    if (!$('adminTeamList')) return;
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
                <td>${isQuestingNow(p, now) ? '<span class="live-dot" title="Questing now"></span>' : ''}<span title="${escapeHtml(uid)}">${escapeHtml(playerLabel(uid))}</span>${flag(p.name)}</td>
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
                    <span class="chip-rule">${team.dissolved ? 'Dissolved' : team.joinPolicy === 'invite' ? 'Invite only' : 'Open'}</span>
                    <span class="quest-meta">${members.length} member${members.length === 1 ? '' : 's'} · captain ${escapeHtml(captain ? playerLabel(captain) : '-')}</span>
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
            </details>`;
    }).join('');

    const teamless = Object.entries(state.players).filter(([, p]) => !p.teamId)
        .sort((a, b) => playerLabel(a[0]).localeCompare(playerLabel(b[0])))
        .filter(([uid]) => !search || playerLabel(uid).toLowerCase().includes(search));
    $('teamlessCount').textContent = `(${teamless.length})`;
    $('teamlessPlayers').innerHTML = teamless.length
        ? teamless.map(([uid, p]) => `<span class="teamless" title="${escapeHtml(uid)}">${isQuestingNow(p, now) ? '<span class="live-dot"></span>' : ''}${escapeHtml(playerLabel(uid))}${flag(p.name)}${p.questPoints ? ` <small>${Math.round(p.questPoints)} pts</small>` : ''}</span>`).join('')
        : '<div class="empty">Everyone is in a team</div>';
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
