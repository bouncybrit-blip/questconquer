/**
 * Drawing tapestries (the Tapestries tab, the player card, "since your last visit" and the admin page): each
 * patch is a square of fabric sewn edge to edge with the others. Its fabric (a pattern and colours)
 * is different from every other patch in the same tapestry; on it sits a stitched badge in the patch's
 * colour with its icon or short text, its name, and the month it was earned.
 *
 * Players and teams each have their own tapestry. A patch keeps its fabric as the tapestry grows: fabrics
 * are given out in the order the patches were earned, so a new patch takes one nobody has yet.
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

// Fabric colours: [ground, print], light enough for the badge and name to read on
const CLOTHS = [
    ['#fde68a', '#f59e0b'], ['#bfdbfe', '#3b82f6'], ['#bbf7d0', '#22c55e'], ['#fecaca', '#ef4444'],
    ['#e9d5ff', '#a855f7'], ['#fbcfe8', '#ec4899'], ['#a5f3fc', '#06b6d4'], ['#fed7aa', '#f97316'],
    ['#d9f99d', '#65a30d'], ['#c7d2fe', '#6366f1'], ['#e7e5e4', '#78716c'], ['#99f6e4', '#0d9488']
];

// Fabric prints, drawn with the ground (--a) and print (--b) colours
const half = 'color-mix(in srgb, var(--b) 45%, transparent)';
const PRINTS = [
    'radial-gradient(var(--b) 2px, transparent 2.5px) 0 0/10px 10px, var(--a)',                                   // calico
    'repeating-linear-gradient(45deg, var(--a) 0 6px, var(--b) 6px 12px)',                                          // diagonal stripes
    `linear-gradient(90deg, ${half} 50%, transparent 0) 0 0/14px 14px, linear-gradient(${half} 50%, transparent 0) 0 0/14px 14px, var(--a)`,   // gingham
    'conic-gradient(var(--b) 25%, var(--a) 0 50%, var(--b) 0 75%, var(--a) 0) 0 0/18px 18px',                       // checks
    'repeating-linear-gradient(90deg, var(--a) 0 6px, var(--b) 6px 9px)',                                           // ticking
    `repeating-linear-gradient(0deg, transparent 0 11px, ${half} 11px 15px), repeating-linear-gradient(90deg, transparent 0 11px, ${half} 11px 15px), var(--a)`,   // plaid
    'radial-gradient(var(--b) 4px, transparent 4.5px) 0 0/18px 18px, radial-gradient(var(--b) 4px, transparent 4.5px) 9px 9px/18px 18px, var(--a)',   // polka dots
    'conic-gradient(from 45deg, var(--b) 25%, var(--a) 0 50%, var(--b) 0 75%, var(--a) 0) 0 0/20px 20px',           // diamonds
    'linear-gradient(135deg, var(--b) 25%, transparent 25%) -8px 0/16px 16px, linear-gradient(225deg, var(--b) 25%, transparent 25%) -8px 0/16px 16px, linear-gradient(315deg, var(--b) 25%, transparent 25%) 0 0/16px 16px, linear-gradient(45deg, var(--b) 25%, var(--a) 25%) 0 0/16px 16px',   // zigzag
    'repeating-linear-gradient(0deg, var(--a) 0 7px, var(--b) 7px 9px)'                                            // pinstripe
];
const FABRICS = PRINTS.length * CLOTHS.length;

// A patch's own first-choice fabric, the same wherever it is drawn
function hash(text) {
    let h = 2166136261;
    for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619);
    return h >>> 0;
}

const ownerKey = p => `${p.ownerType}_${p.ownerId}`;

/**
 * Give every patch in each owner's tapestry a fabric no other patch in that tapestry has
 * @returns {Map} `${ownerType}_${ownerId}_${patchId}` → fabric number
 */
function assignFabrics(patches) {
    const byOwner = new Map();
    for (const p of patches) {
        if (!byOwner.has(ownerKey(p))) byOwner.set(ownerKey(p), []);
        byOwner.get(ownerKey(p)).push(p);
    }
    const fabrics = new Map();
    for (const [owner, list] of byOwner) {
        const used = new Set();
        const earliest = [...list].sort((a, b) => (a.earnedMonth || '').localeCompare(b.earnedMonth || '') || a.patchId.localeCompare(b.patchId));
        for (const p of earliest) {
            let n = hash(p.patchId) % FABRICS;
            // Every fabric taken (a very full tapestry): repeats are allowed
            for (let tries = 0; used.has(n) && tries < FABRICS; tries++) n = (n + 1) % FABRICS;
            used.add(n);
            fabrics.set(`${owner}_${p.patchId}`, n);
        }
    }
    return fabrics;
}

function fabricStyle(n) {
    // Each number is its own pair of print and colours
    const [a, b] = CLOTHS[Math.floor(n / PRINTS.length) % CLOTHS.length];
    return `--a:${a};--b:${b};background:${PRINTS[n % PRINTS.length]}`;
}

function patchHtml(p, fabric = hash(p.patchId) % FABRICS) {
    const colour = /^#[0-9a-f]{6}$/i.test(p.colour || '') ? p.colour : '#7c3aed';
    const face = p.text ? `<span class="patch-text">${escapeHtml(p.text)}</span>` : `<span class="patch-icon">${escapeHtml(p.icon || '⭐')}</span>`;
    const value = p.patchId === 'biggest-loop' && p.value != null ? ` ${p.value.toFixed(1)} km` : '';
    return `<div class="patch" style="${fabricStyle(fabric)}" title="${escapeHtml(p.detail || p.label)}">
        <div class="patch-badge" style="--patch:${colour}">${face}</div>
        <div class="patch-label">${escapeHtml(p.label)}${value ? `<b>${escapeHtml(value)}</b>` : ''}
            <span class="patch-month">${escapeHtml(patchMonth(p.earnedMonth))}</span></div>
    </div>`;
}

/**
 * A tapestry of patches
 * @param {Array} list - the patches to show
 * @param {string} empty - what to say when there are none
 * @param {Array} all - every patch of the same owners, so a patch shows its fabric from the whole tapestry
 *                      (e.g. new patches since your last visit)
 */
function tapestryHtml(list, empty = 'No patches yet.', all = list) {
    if (!list.length) return `<div class="quest-meta">${escapeHtml(empty)}</div>`;
    const fabrics = assignFabrics([...all, ...list.filter(p => !all.includes(p))]);
    return `<div class="tapestry">${sortPatches(list).map(p => patchHtml(p, fabrics.get(`${ownerKey(p)}_${p.patchId}`))).join('')}</div>`;
}

export { patchHtml, tapestryHtml, sortPatches, assignFabrics };
