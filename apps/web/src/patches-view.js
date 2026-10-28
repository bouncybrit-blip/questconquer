/**
 * Drawing patches (the game page, the player card, the team page and the admin page): a stitched
 * badge in the patch's colour with its icon or short text, its name, and the month it was earned.
 */

import { patchMonth } from '@questconquer/quest-engine';

const escapeHtml = (text) => {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
};

// Firsts, then loop distances (shortest first), personal bests, quests and organisers' awards
const ORDER = ['first-', 'loop-', 'biggest-', 'team-', 'quest-', 'award-'];
const rank = p => {
    const i = ORDER.findIndex(prefix => p.patchId.startsWith(prefix));
    return i < 0 ? ORDER.length : i;
};

function sortPatches(list) {
    return [...list].sort((a, b) => rank(a) - rank(b) || (a.earnedMonth || '').localeCompare(b.earnedMonth || ''));
}

function patchHtml(p) {
    const colour = /^#[0-9a-f]{6}$/i.test(p.colour || '') ? p.colour : '#7c3aed';
    const face = p.text ? `<span class="patch-text">${escapeHtml(p.text)}</span>` : `<span class="patch-icon">${escapeHtml(p.icon || '⭐')}</span>`;
    const value = p.patchId === 'biggest-loop' && p.value != null ? `${p.value.toFixed(1)} km` : '';
    return `<div class="patch" title="${escapeHtml(p.detail || p.label)}">
        <div class="patch-badge" style="--patch:${colour}">${face}</div>
        <div class="patch-label">${escapeHtml(p.label)}${value ? `<br><b>${escapeHtml(value)}</b>` : ''}</div>
        <div class="patch-month">${escapeHtml(patchMonth(p.earnedMonth))}</div>
    </div>`;
}

function patchGrid(list, empty = 'No patches yet.') {
    return list.length ? `<div class="patch-grid">${sortPatches(list).map(patchHtml).join('')}</div>` : `<div class="quest-meta">${escapeHtml(empty)}</div>`;
}

export { patchHtml, patchGrid, sortPatches };
