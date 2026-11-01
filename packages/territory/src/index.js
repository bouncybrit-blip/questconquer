export { RULES, TerritoryLib } from './territory-lib.js';
export { ConflictResolver } from './conflict-resolver.js';
export { ClaimEngine, MIN_LEFTOVER_KM2, NO_QUEST_HOOKS } from './claim-engine.js';
export { GPX } from './gpx.js';
export { LOOP_DISTANCES, VERIFIED_OVER_KM, TEAM_LAND_KM2, FIRSTS, firstPatch, claimPatches, teamPatches, maxPatchesPerActivity, rarestFirst } from './patches.js';
export { RUNOFF_WINDOW_MS, RUNOFF_KINDS, DEFAULT_RUNOFF_EVENTS, runoffEvents, fastestSplit, runoffResult, runoffWinner } from './runoffs.js';
export { DEFAULT_CATEGORIES, DEFAULT_CATEGORY, activityCategories, categoryOf, minLoopKmOf, categoryFromStrava, categoryFromGpxType } from './activity-categories.js';
export { landLeaderboard } from './leaderboard.js';
export {
  installTerritoryQuests, territoryQuestHooks, flagHolder, flagCaptures, flagEvents, holderKey,
  TERRITORY_QUEST_METRICS, TERRITORY_LEGACY_TYPES
} from './quest-plugin.js';
export { routeText, SIGNATURE_STATUS, ROUTE_SIGNATURE_VERSION } from './route-signature.js';
