/**
 * Team land on the map: in the team's colour, with each member's land in a hatching of its own, so
 * you can see who claimed which part (tap the land for their name). Everyone sees the same hatching.
 *
 * Patterns are SVG <pattern>s in a hidden <svg> of their own; map shapes use them as their fill
 * (fillColor: 'url(#…)'). A member keeps their hatching: hatchings are given out in the order members
 * first claimed land for the team, and a new member takes one nobody in the team has yet.
 */

const SVG = 'http://www.w3.org/2000/svg';

// Lines at an angle, crossed lines, or dots; gap in pixels
const HATCHES = [
    { angle: 45, gap: 8 },
    { angle: -45, gap: 8 },
    { angle: 0, gap: 7 },
    { angle: 90, gap: 7 },
    { angle: 45, cross: true, gap: 10 },
    { angle: 0, cross: true, gap: 10 },
    { dots: true, gap: 8 },
    { angle: 45, gap: 4 },
    { angle: -45, gap: 4 },
    { dots: true, angle: 45, gap: 5 },
    { angle: 22, gap: 9 },
    { angle: -68, gap: 9 }
];

let defs = null;
const made = new Set();

function defsElement() {
    if (defs) return defs;
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    defs = document.createElementNS(SVG, 'defs');
    svg.appendChild(defs);
    document.body.appendChild(svg);
    return defs;
}

const hash = (text) => {
    let h = 2166136261;
    for (const c of String(text)) h = Math.imul(h ^ c.codePointAt(0), 16777619);
    return h >>> 0;
};

/**
 * The id of the pattern for one colour and hatching (made the first time it's needed)
 */
function hatchPattern(colour, n) {
    const id = `hatch-${colour.replace('#', '')}-${n}`;
    if (made.has(id)) return id;
    made.add(id);
    const { angle = 0, cross, dots, gap } = HATCHES[n % HATCHES.length];
    const el = (name, attrs) => {
        const node = document.createElementNS(SVG, name);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        return node;
    };
    // The whole pattern is turned, so lines run on unbroken from tile to tile
    const pattern = el('pattern', { id, width: gap, height: gap, patternUnits: 'userSpaceOnUse', patternTransform: `rotate(${angle})` });
    // The team colour, lightly, under the hatching
    pattern.appendChild(el('rect', { width: gap, height: gap, fill: colour, 'fill-opacity': 0.22 }));
    const ink = { stroke: colour, 'stroke-width': 1.6, 'stroke-opacity': 0.85 };
    if (dots) {
        pattern.appendChild(el('circle', { cx: gap / 2, cy: gap / 2, r: Math.max(1.2, gap / 5), fill: colour, 'fill-opacity': 0.85 }));
    } else {
        pattern.appendChild(el('line', { x1: 0, y1: gap / 2, x2: gap, y2: gap / 2, ...ink }));
        if (cross) pattern.appendChild(el('line', { x1: gap / 2, y1: 0, x2: gap / 2, y2: gap, ...ink }));
    }
    defsElement().appendChild(pattern);
    return id;
}

/**
 * Which hatching each member of each team has, from the land on the map
 * @param {Array} territories - [{ teamId, userId, timestamp }]
 * @returns {Function} (teamId, userId) → hatching number
 */
function assignHatches(territories) {
    const firstLand = new Map();   // teamId → Map(userId → earliest claim)
    for (const t of territories) {
        if (!t.teamId || !t.userId) continue;
        if (!firstLand.has(t.teamId)) firstLand.set(t.teamId, new Map());
        const team = firstLand.get(t.teamId);
        const at = t.timestamp || 0;
        if (!team.has(t.userId) || at < team.get(t.userId)) team.set(t.userId, at);
    }
    const chosen = new Map();
    for (const [teamId, members] of firstLand) {
        const used = new Set();
        const order = [...members].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
        for (const [userId] of order) {
            let n = hash(userId) % HATCHES.length;
            for (let tries = 0; used.has(n) && tries < HATCHES.length; tries++) n = (n + 1) % HATCHES.length;
            used.add(n);
            chosen.set(`${teamId}:${userId}`, n);
        }
    }
    return (teamId, userId) => chosen.get(`${teamId}:${userId}`) ?? hash(userId) % HATCHES.length;
}

/** A small square of a member's hatching, for lists */
function hatchSwatch(colour, n) {
    return `<svg class="hatch-swatch" width="16" height="16" aria-hidden="true"><rect width="16" height="16" rx="3" fill="url(#${hatchPattern(colour, n)})" stroke="${colour}" stroke-width="1.5"/></svg>`;
}

export { hatchPattern, assignHatches, hatchSwatch, HATCHES };
