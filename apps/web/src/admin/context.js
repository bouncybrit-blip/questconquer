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
    quests: [],
    territories: [],   // [{ id, userId, teamId, feature, ... }]
    players: {},       // userId -> { name, teamId }
    teams: {}          // teamId -> { name, ... }
};

export const $ = id => document.getElementById(id);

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

// Organiser actions go in the audit log too
export function logAdminEvent(type, details) {
    const user = state.adminUser;
    services.audit.log({
        type,
        userId: user.uid,
        userName: user.displayName || user.email || null,
        teamId: null,
        timestamp: Date.now(),
        device: navigator.userAgent.slice(0, 200),
        ...details
    });
}
