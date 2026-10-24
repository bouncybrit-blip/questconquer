/**
 * Runoffs: when players from different teams claim the same ground at the same time (their
 * activities overlap in time and finish within RUNOFF_WINDOW_MS of each other), neither gets that
 * ground straight away. A runoff event, picked at random from the organisers' list
 * (settings/game.runoffEvents), decides it: e.g. fastest 100 m in the next 48 hours. Until then
 * the ground stays as it was (unclaimed, or with whoever held it). A tie, or nobody completing the
 * event, gives it to the player whose claim the server processed first. Teammates never have a
 * runoff: their team gets the ground straight away.
 */

import { TerritoryLib } from './territory-lib.js';

const RUNOFF_WINDOW_MS = 60 * 1000;

// What a runoff event can measure. better: which result wins
const RUNOFF_KINDS = {
  fastest100m: {
    label: 'Fastest 100 m', better: 'lower',
    describe: hours => `the fastest 100 m in any activity in the next ${hours} hours`,
    format: s => `${s.toFixed(1)} s`
  },
  largestSoloClaim: {
    label: 'Largest territory claimed solo', better: 'higher',
    describe: hours => `the largest territory claimed on your own (one activity) in the next ${hours} hours`,
    format: km2 => `${km2.toFixed(2)} km²`
  },
  largestPerimeter: {
    label: 'Largest loop perimeter claimed', better: 'higher',
    describe: hours => `the longest loop (distance around) claimed in one activity in the next ${hours} hours`,
    format: km => `${km.toFixed(2)} km`
  }
};

const DEFAULT_RUNOFF_EVENTS = [
  { id: 'fastest-100m', kind: 'fastest100m', hours: 48 },
  { id: 'largest-solo-claim', kind: 'largestSoloClaim', hours: 48 },
  { id: 'largest-perimeter', kind: 'largestPerimeter', hours: 48 }
];

/**
 * The runoff events in use: the organisers' list if it's valid, otherwise the defaults
 * @returns {Array} [{ id, kind, label, hours }]
 */
function runoffEvents(settings) {
  const list = settings && Array.isArray(settings.runoffEvents) ? settings.runoffEvents : [];
  const valid = list.filter(e => e && RUNOFF_KINDS[e.kind] && e.hours > 0 && e.enabled !== false);
  return (valid.length ? valid : DEFAULT_RUNOFF_EVENTS).map((e, i) => ({
    id: e.id || `event-${i}`, kind: e.kind, hours: Number(e.hours), label: e.label || RUNOFF_KINDS[e.kind].label
  }));
}

/**
 * Fastest time over `meters` anywhere in a route
 * @returns {number|null} seconds
 */
function fastestSplit(points, times, meters = 100) {
  if (!times || points.length < 2) return null;
  const along = [0];
  for (let i = 1; i < points.length; i++) along.push(along[i - 1] + TerritoryLib.distanceMeters(points[i - 1], points[i]));
  let best = null;
  let j = 0;
  for (let i = 0; i < points.length; i++) {
    while (j < points.length && along[j] - along[i] < meters) j++;
    if (j >= points.length) break;
    // Time at exactly `meters` along, between points j-1 and j
    const over = along[j] - along[j - 1];
    const part = over > 0 ? (along[i] + meters - along[j - 1]) / over : 1;
    const seconds = (times[j - 1] + (times[j] - times[j - 1]) * part - times[i]) / 1000;
    if (seconds > 0 && (best === null || seconds < best)) best = seconds;
  }
  return best;
}

/**
 * A player's result for a runoff event from one finished activity (only valid activities count)
 * @param {string} kind
 * @param {Object} activity - { points, times, counted, outcome: { result, ownerId, claimArea, loopPerimeterKm } }
 * @returns {number|null}
 */
function runoffResult(kind, { userId, points, times, counted, outcome }) {
  if (!counted) return null;
  const claimed = outcome && outcome.result === 'claimed';
  if (kind === 'fastest100m') return fastestSplit(points, times);
  if (kind === 'largestSoloClaim') return claimed && outcome.ownerId === userId && outcome.claimArea > 0 ? outcome.claimArea : null;
  if (kind === 'largestPerimeter') return claimed && outcome.loopPerimeterKm > 0 ? outcome.loopPerimeterKm : null;
  return null;
}

const isBetter = (kind, value, than) => than == null || (RUNOFF_KINDS[kind].better === 'lower' ? value < than : value > than);

/**
 * Who wins a runoff: the best result; a tie or no results go to the first claim
 * @param {Object} runoff - { kind, results: { userId: value }, firstClaimant }
 * @returns {Object} { winnerId, decidedBy: 'result' | 'tie' | 'no-result' }
 */
function runoffWinner(runoff) {
  const entries = Object.entries(runoff.results || {}).filter(([, v]) => typeof v === 'number');
  if (!entries.length) return { winnerId: runoff.firstClaimant, decidedBy: 'no-result' };
  let best = entries[0];
  for (const entry of entries.slice(1)) if (isBetter(runoff.kind, entry[1], best[1])) best = entry;
  const tied = entries.filter(([, v]) => v === best[1]);
  return tied.length > 1 ? { winnerId: runoff.firstClaimant, decidedBy: 'tie' } : { winnerId: best[0], decidedBy: 'result' };
}

export { RUNOFF_WINDOW_MS, RUNOFF_KINDS, DEFAULT_RUNOFF_EVENTS, runoffEvents, fastestSplit, runoffResult, runoffWinner, isBetter };
