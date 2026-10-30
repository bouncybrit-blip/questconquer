/**
 * The game's own patches (the patch store is the quest engine's, patches.js): firsts, loops at race
 * distances, the biggest loop, and team land milestones. Awarded by the territory service after each
 * claim; the rules are here so the app can explain them.
 */

// Loops at typical race distances, measured around the loop (as for the minimum loop)
const LOOP_DISTANCES = [
  { id: 'loop-3k', km: 3, text: '3K', label: '3K loop' },
  { id: 'loop-5k', km: 5, text: '5K', label: '5K loop' },
  { id: 'loop-10k', km: 10, text: '10K', label: '10K loop' },
  { id: 'loop-15k', km: 15, text: '15K', label: '15K loop' },
  { id: 'loop-10mi', km: 16.0934, text: '10mi', label: '10 mile loop' },
  { id: 'loop-half', km: 21.0975, text: 'HALF', label: 'Half marathon loop' },
  { id: 'loop-25k', km: 25, text: '25K', label: '25K loop' },
  { id: 'loop-30k', km: 30, text: '30K', label: '30K loop' },
  { id: 'loop-marathon', km: 42.195, text: '42K', label: 'Marathon loop' },
  { id: 'loop-50k', km: 50, text: '50K', label: '50K loop' },
  { id: 'loop-50mi', km: 80.4672, text: '50mi', label: '50 mile loop' },
  { id: 'loop-100k', km: 100, text: '100K', label: '100K loop' }
];
// Longer loops only count when the phone that recorded them signed the route (device-key.js)
const VERIFIED_OVER_KM = 20;
const TEAM_LAND_KM2 = [1, 5, 10, 25, 50, 100];

const loopColour = km => (km >= 42 ? '#b91c1c' : km >= 20 ? '#dc2626' : km >= 10 ? '#ea580c' : '#f97316');

const FIRSTS = {
  'first-loop': { label: 'First loop', icon: '🔁', colour: '#2563eb', detail: 'Claimed land with a loop for the first time' },
  'first-expansion': { label: 'First expansion', icon: '🧭', colour: '#2563eb', detail: 'Grew land from its edge for the first time' },
  'first-team': { label: 'First team', icon: '🤝', colour: '#2563eb', detail: 'Joined a team' },
  'first-quest': { label: 'First quest', icon: '🏁', colour: '#2563eb', detail: 'Took part in a quest' }
};
const first = id => ({ id, ...FIRSTS[id], level: 1 });

/**
 * A player's patches from one finished activity
 * @param {Object} outcome - the claim engine's outcome (result, kind, loopPerimeterKm)
 * @param {string} signature - the route's signature status ('verified' for a signed route from the player's device)
 * @returns {Array} patches
 */
function claimPatches(outcome, signature) {
  const done = outcome && ['claimed', 'runoff'].includes(outcome.result);
  if (!done) return [];
  const out = [];
  if (outcome.kind === 'expansion') out.push(first('first-expansion'));
  if (outcome.kind !== 'loop') return out;
  out.push(first('first-loop'));
  const verified = signature === 'verified';
  const km = outcome.loopPerimeterKm || 0;
  for (const d of LOOP_DISTANCES) {
    if (km < d.km || (d.km > VERIFIED_OVER_KM && !verified)) continue;
    out.push({ id: d.id, label: d.label, text: d.text, colour: loopColour(d.km), level: 1,
      detail: `A loop of ${d.label.replace(' loop', '')} or more around${d.km > VERIFIED_OVER_KM ? ', verified by the phone that recorded it' : ''}` });
  }
  // Personal best (a loop over the verified distance only counts when verified)
  const best = km > VERIFIED_OVER_KM && !verified ? VERIFIED_OVER_KM : km;
  if (best > 0) {
    out.push({ id: 'biggest-loop', label: 'Biggest loop', icon: '🏆', text: null, colour: '#ca8a04', value: Math.round(best * 100) / 100,
      detail: `Biggest loop so far: ${best.toFixed(2)} km around` });
  }
  return out;
}

/**
 * The most patches one activity can earn (settings/game.maxPatchesPerActivity); null for no limit
 */
function maxPatchesPerActivity(settings) {
  const n = Number(settings && settings.maxPatchesPerActivity);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}

/**
 * Rarest first, for the cap: the longest race distance first, then quests, firsts, and the biggest
 * loop (a personal best update) last
 */
function rarestFirst(list) {
  const km = id => (LOOP_DISTANCES.find(d => d.id === id) || {}).km || 0;
  const group = p => (km(p.id) ? 0 : p.id.startsWith('quest-') ? 1 : p.id.startsWith('first-') ? 2 : 3);
  return [...list].sort((a, b) => group(a) - group(b) || km(b.id) - km(a.id));
}

/**
 * A team's patches: its first land, and land milestones (its score, km²)
 */
function teamPatches({ claimed, score }) {
  const out = [];
  if (claimed) out.push({ id: 'team-first-land', label: 'First land', icon: '🚩', colour: '#059669', level: 1, detail: 'The team\'s first land' });
  for (const km2 of TEAM_LAND_KM2) {
    if (score >= km2) out.push({ id: `team-land-${km2}`, label: `${km2} km² of land`, text: `${km2}km²`, colour: '#047857', level: 1, detail: `The team has won ${km2} km² of land` });
  }
  return out;
}

export { LOOP_DISTANCES, VERIFIED_OVER_KM, TEAM_LAND_KM2, FIRSTS, first as firstPatch, claimPatches, teamPatches, maxPatchesPerActivity, rarestFirst };
