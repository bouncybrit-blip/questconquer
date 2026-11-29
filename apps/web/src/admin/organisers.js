/**
 * The admin page's Organisers tab (super admins): who the organisers are, what levels they hold
 * (and, for quest admins, any areas they're limited to),
 * adding and removing them, and opening passkey enrolment. Every change needs your passkey and a
 * reason, and is in the audit log.
 */

import { ORGANISER_ROLES } from '@questconquer/identity';
import { services, state, $, escapeHtml, playerLabel, showFormMessage } from './context.js';
import { onAreas } from './areas.js';

let organisers = [];

function roleBoxes(chosen, name) {
    return Object.entries(ORGANISER_ROLES).map(([id, role]) => `
        <label class="role-box" title="${escapeHtml(role.does)}">
            <input type="checkbox" data-role="${id}" name="${escapeHtml(name)}" ${chosen.includes(id) ? 'checked' : ''} /> ${escapeHtml(role.label)}
        </label>`).join('');
}

const chosenRoles = form => [...form.querySelectorAll('[data-role]:checked')].map(box => box.dataset.role);

// Areas limit where a quest admin can set up quests (none ticked: anywhere). Made on the Settings tab
function areaBoxes(chosen) {
    if (!state.areas.length && !chosen.length) return '<p class="quest-meta">Quest admins can set up quests anywhere. To limit one to some zip codes, make an area on the Settings tab first.</p>';
    return `<p class="quest-meta">Quest admin only in these areas (none ticked: anywhere):</p>
        <div class="role-boxes">${state.areas.map(area => `
            <label class="role-box"><input type="checkbox" data-area="${escapeHtml(area.id)}" ${chosen.includes(area.id) ? 'checked' : ''} /> ${escapeHtml(area.name)}</label>`).join('')}</div>`;
}

const chosenAreas = form => [...form.querySelectorAll('[data-area]:checked')].map(box => box.dataset.area);
const areaNames = ids => ids.map(id => (state.areas.find(a => a.id === id) || { name: 'a deleted area' }).name).join(', ');

function passkeyText(o) {
    if (o.hasPasskey) return 'Passkey added';
    return o.enrolUntil > Date.now() ? `Can add a passkey until ${new Date(o.enrolUntil).toLocaleTimeString()}` : 'No passkey: open enrolment for them';
}

function render() {
    const me = state.adminUser && state.adminUser.uid;
    $('organiserList').innerHTML = organisers.length ? organisers.map(o => `
        <form class="admin-card organiser-card" data-organiser="${escapeHtml(o.uid)}">
            <h3>${escapeHtml(o.name || playerLabel(o.uid))}${o.uid === me ? ' (you)' : ''}</h3>
            <p class="quest-meta">${escapeHtml(passkeyText(o))}${o.emailVerified ? '' : ' · ⚠ Email not verified: no organiser powers until it is'}</p>
            ${o.uid === me ? `<p class="quest-meta">${escapeHtml(o.roles.map(r => ORGANISER_ROLES[r].label).join(', '))}. Another super admin has to change your own levels.</p>` : `
                <div class="role-boxes">${roleBoxes(o.roles, o.uid)}</div>
                <div data-area-boxes>${areaBoxes(o.areaIds || [])}</div>
                ${(o.areaIds || []).length ? `<p class="quest-meta">Sets up quests only in ${escapeHtml(areaNames(o.areaIds))}.</p>` : ''}
                <label class="field">Reason <input type="text" data-reason maxlength="300" placeholder="e.g. Running the spring quests" /></label>
                <button type="submit" class="small finish" data-do="save">Save levels (passkey)</button>
                ${o.hasPasskey ? '' : '<button type="submit" class="small secondary" data-do="enrol">Open passkey enrolment (passkey)</button>'}
                <button type="submit" class="small cancel" data-do="remove">Remove organiser (passkey)</button>`}
            <div class="message" data-message></div>
        </form>`).join('') : '<div class="empty">No organisers</div>';
}

async function load() {
    try {
        organisers = await services.identity.organiser.list();
        render();
    } catch (error) {
        $('organiserList').innerHTML = `<div class="message error">${escapeHtml(error.message)}</div>`;
    }
}

const errorText = error => (error.name === 'NotAllowedError' ? 'The passkey check was cancelled.' : error.message);

export function startOrganisers() {
    $('organiserAddRoles').innerHTML = roleBoxes([], 'add');
    load();
    // The area choices follow the areas as they change (without losing what's ticked in the add form)
    onAreas(() => {
        const ticked = chosenAreas($('organiserAddForm'));
        $('organiserAddAreas').innerHTML = areaBoxes(ticked);
        if (organisers.length && !$('organiserList').contains(document.activeElement)) render();
    });

    $('organiserAddForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const message = $('organiserAddMessage');
        const text = $('organiserAddPlayer').value.trim().toLowerCase();
        const found = Object.keys(state.players).filter(uid => uid.toLowerCase() === text || playerLabel(uid).toLowerCase() === text);
        if (found.length !== 1) return showFormMessage(message, found.length ? 'More than one player has that name: use their player ID.' : 'No player with that nickname or ID.', 'error');
        const roles = chosenRoles(e.target);
        if (!roles.length) return showFormMessage(message, 'Choose at least one level.', 'error');
        showFormMessage(message, 'Confirm with your passkey…', '');
        try {
            await services.identity.organiser.set(found[0], roles, $('organiserAddReason').value.trim(), chosenAreas(e.target));
            showFormMessage(message, `Added. ${playerLabel(found[0])} has 30 minutes to sign out and in again, open the admin page and add a passkey.`, 'success');
            e.target.reset();
            await load();
        } catch (error) {
            showFormMessage(message, errorText(error), 'error');
        }
    });

    $('organiserList').addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.target;
        const uid = form.dataset.organiser;
        const action = e.submitter && e.submitter.dataset.do;
        const message = form.querySelector('[data-message]');
        const why = form.querySelector('[data-reason]').value.trim();
        if (action === 'remove' && !confirm(`Remove ${playerLabel(uid)} as an organiser? Their passkeys are removed too.`)) return;
        showFormMessage(message, 'Confirm with your passkey…', '');
        try {
            if (action === 'remove') await services.identity.organiser.remove(uid, why);
            else if (action === 'enrol') await services.identity.organiser.openEnrolment(uid, why);
            else await services.identity.organiser.set(uid, chosenRoles(form), why, chosenAreas(form));
            await load();
        } catch (error) {
            showFormMessage(message, errorText(error), 'error');
        }
    });
}
