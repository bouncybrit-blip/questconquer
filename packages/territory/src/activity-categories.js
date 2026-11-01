/**
 * Activity categories: the player picks one at Start (walk or hike, run, cycle…), and each has its
 * own top speed, so a road cyclist isn't voided at 15 mph and a "walk" can't be done on a bike.
 * Organisers change the list and the limits on the admin page (settings/game.categories); without
 * that, DEFAULT_CATEGORIES apply. Imports use the category the other app recorded.
 *
 * A category can also have its own minimum loop (minLoopKm), so a dog walk can claim land without
 * covering 3 km; without one, the game's minimum loop applies. It also sets the expansion minimum.
 */

import { RULES } from './territory-lib.js';

const DEFAULT_CATEGORIES = [
  { id: 'walk', label: 'Walk or hike', maxSpeedMph: 8 },
  { id: 'run', label: 'Run', maxSpeedMph: 15 },
  { id: 'cycle', label: 'Cycle', maxSpeedMph: 30 },
  { id: 'wheelchair', label: 'Wheelchair or handcycle', maxSpeedMph: 20 },
  { id: 'skate', label: 'Skate, ski or board', maxSpeedMph: 40 },
  { id: 'paddle', label: 'Paddle or row', maxSpeedMph: 10 },
  { id: 'swim', label: 'Swim', maxSpeedMph: 5 }
];

// Activities from before categories, and anything not recognised, are judged as a run (the old 15 mph limit)
const DEFAULT_CATEGORY = 'run';

// Strava sport types (and older activity types) by category
const STRAVA_SPORTS = {
  walk: ['Walk', 'Hike'],
  run: ['Run', 'TrailRun', 'VirtualRun'],
  cycle: ['Ride', 'MountainBikeRide', 'GravelRide', 'VirtualRide', 'Velomobile'],
  wheelchair: ['Wheelchair', 'Handcycle'],
  skate: ['AlpineSki', 'BackcountrySki', 'NordicSki', 'RollerSki', 'Snowboard', 'Snowshoe', 'IceSkate', 'InlineSkate', 'Skateboard'],
  paddle: ['Canoeing', 'Kayaking', 'Rowing', 'VirtualRow', 'StandUpPaddling', 'Surfing', 'Kitesurf', 'Windsurf'],
  swim: ['Swim']
};

// Words in a GPX file's <type> (Strava, Garmin and others write e.g. "running", "cycling", "hiking")
const GPX_WORDS = [
  ['walk', /walk|hik/],
  ['run', /run|jog/],
  ['cycle', /cycl|bik|ride|biking/],
  ['wheelchair', /wheelchair|handcycl/],
  ['skate', /ski|skat|snowboard/],
  ['paddle', /kayak|canoe|row|paddl|sup\b/],
  ['swim', /swim/]
];

/**
 * The categories in use: the organisers' list if it's valid, otherwise the defaults
 * @param {Object|null} settings - settings/game
 * @returns {Array} [{ id, label, maxSpeedMph, minLoopKm? }]
 */
function activityCategories(settings) {
  const list = settings && Array.isArray(settings.categories) ? settings.categories : null;
  const valid = (list || []).filter(c => c && /^[a-z0-9-]{1,30}$/.test(c.id) && c.label && c.maxSpeedMph > 0 && c.enabled !== false);
  return valid.length ? valid.map(c => ({ id: c.id, label: String(c.label), maxSpeedMph: Number(c.maxSpeedMph), ...(Number(c.minLoopKm) > 0 ? { minLoopKm: Number(c.minLoopKm) } : {}) })) : DEFAULT_CATEGORIES;
}

/**
 * A category by ID (unknown or missing: the default, so old activities keep the old limit)
 * @returns {Object} { id, label, maxSpeedMph }
 */
function categoryOf(id, categories = DEFAULT_CATEGORIES) {
  return categories.find(c => c.id === id)
    || categories.find(c => c.id === DEFAULT_CATEGORY)
    || DEFAULT_CATEGORIES.find(c => c.id === DEFAULT_CATEGORY);
}

// The minimum loop for a category: its own, or the game's
function minLoopKmOf(category) {
  return category && Number(category.minLoopKm) > 0 ? Number(category.minLoopKm) : RULES.MIN_PERIMETER_KM;
}

function categoryFromStrava(sportType) {
  const found = Object.entries(STRAVA_SPORTS).find(([, sports]) => sports.includes(sportType));
  return found ? found[0] : null;
}

function categoryFromGpxType(type) {
  const text = String(type || '').toLowerCase();
  const found = text && GPX_WORDS.find(([, pattern]) => pattern.test(text));
  return found ? found[0] : null;
}

export { DEFAULT_CATEGORIES, DEFAULT_CATEGORY, activityCategories, categoryOf, minLoopKmOf, categoryFromStrava, categoryFromGpxType };
