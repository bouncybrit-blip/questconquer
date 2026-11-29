/**
 * Shared by the admin page's parts (admin.js, quest-builder.js, audit.js): the engine clients,
 * the data they keep up to date, and small page helpers.
 */

import '../styles.css';
import 'leaflet/dist/leaflet.css';
import { createServices } from '../services.js';

export const services = createServices();

// Kept up to date by admin.js once an organiser has signed in
export const state = {
    adminUser: null,
    roles: [],         // this organiser's levels (organiser-roles.js)
    quests: [],
    territories: [],   // [{ id, userId, teamId, feature, ... }]
    players: {},       // userId -> { name, teamId }
    teams: {},         // teamId -> { name, ... }
    entries: [],       // quest entries [{ questId, userId, teamId, enteredAt, status }]
    invites: [],       // team invitations
    settings: {},      // settings/game
    areas: [],         // areas: [{ id, name, zips }] (who can sign up; where organisers set up quests)
    myAreas: null,     // this organiser's areas ({ areaIds, names }), or null: they work anywhere
    presence: {},      // userId -> { activeSince, lastActiveAt } for players out now who chose to be shown
    patches: []        // every player's and team's patches (public)
};

import { PRESENCE_TIMEOUT_MS } from '@questconquer/identity';

// A player's nickname, or a short tag for players who haven't chosen one
export function playerLabel(id) {
    const player = state.players[id];
    return (player && player.name) || `Player ${String(id || '').slice(0, 4)}`;
}

export function teamLabel(id) {
    return (state.teams[id] && state.teams[id].name) || 'Unknown team';
}

// Out now: only players who chose to be shown (to their team or everyone) have a presence record
export function isQuestingNow(userId, now = Date.now()) {
    const p = state.presence[userId];
    return Boolean(p && p.activeSince) && now - (p.lastActiveAt || 0) < PRESENCE_TIMEOUT_MS;
}

export const $ = id => document.getElementById(id);

// Open a player in the Players tab (from a team, an alert, …); players.js and admin.js listen
export function openPlayer(userId) {
    document.dispatchEvent(new CustomEvent('admin:open-player', { detail: userId }));
}

export function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
}

// Colour by team (or player), as in the game
export function colourFor(id) {
    const colors = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16'];
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = id.charCodeAt(i) + ((hash << 5) - hash);
    return colors[Math.abs(hash) % colors.length];
}

export function showFormMessage(el, text, type) {
    el.textContent = text;
    el.className = `message ${type}`;
}
