/**
 * Team quests built by a team's captain, for their own team: only the team's members count, ranked
 * against each other. Each player who takes part earns their own quest patch (upgraded for completing
 * or winning), but there are no quest points, no team patch and no wins or losses on the scoreboard,
 * so a captain can't farm them for the team.
 *
 * A paid feature (switched on the admin page, settings/game.captainQuests):
 *   'off'   nobody can build them
 *   'free'  every team's captain can (while testing)
 *   'paid'  only teams an organiser has marked as paid (teams/{id}.paid)
 * Its price is set on the admin page too (settings/game.captainQuestPrice: { amount, currency, per }).
 * It's what captains are told; nothing is charged yet.
 *
 * Shared by the server (checks) and the app (the captain's form).
 */

import { QuestRules } from './quest-rules.js';

const CAPTAIN_QUEST_MODES = ['off', 'free', 'paid'];
// What a captain's quest can measure: nothing that needs flags, markers or an area on the map
const CAPTAIN_QUEST_METRICS = ['distance', 'activities', 'areaGained'];
const MAX_TEAM_QUESTS = 5;          // not yet ended, per team
const MAX_TEAM_QUEST_DAYS = 31;
const DAY = 24 * 3600 * 1000;

const captainQuestsMode = settings => (CAPTAIN_QUEST_MODES.includes(settings && settings.captainQuests) ? settings.captainQuests : 'off');

const PRICE_PERIODS = { month: 'per month', year: 'per year', once: 'one payment' };

// The price organisers set, or null if they haven't (or it isn't a usable one)
function captainQuestPrice(settings) {
  const price = settings && settings.captainQuestPrice;
  const amount = Number(price && price.amount);
  if (!price || price.amount == null || !Number.isFinite(amount) || amount < 0 || !/^[A-Z]{3}$/.test(price.currency || '')) return null;
  return { amount, currency: price.currency, per: PRICE_PERIODS[price.per] ? price.per : 'month' };
}

/** "5 USD per month" */
function priceText(price) {
  return price ? `${price.amount} ${price.currency} ${PRICE_PERIODS[price.per]}` : '';
}

/**
 * Can this team's captain build team quests?
 * @returns {Object} { ok } or { ok: false, why }
 */
function captainQuestsAllowed(team, settings) {
  const mode = captainQuestsMode(settings);
  if (mode === 'off') return { ok: false, why: 'Team quests by captains aren\'t switched on' };
  if (mode === 'paid' && !(team && team.paid)) {
    const price = priceText(captainQuestPrice(settings));
    return { ok: false, why: `Team quests by captains are for paid teams${price ? ` (${price})` : ''}: ask an organiser` };
  }
  return { ok: true };
}

/**
 * A captain's quest from their form
 * @param {Object} input - { title, description, metric, goal: { kind: 'leaderboard' | 'target', target }, startsAt, endsAt, units }
 * @param {Object} team - { id, name }
 * @returns {Object} { quest } or { problems: [text] }
 */
function buildTeamQuest(input, team, captainId, now = Date.now()) {
  const problems = [];
  const metric = CAPTAIN_QUEST_METRICS.includes(input.metric) ? input.metric : null;
  if (!metric) problems.push('Choose what the quest measures');
  const kind = input.goal && input.goal.kind === 'target' ? 'target' : 'leaderboard';
  const startsAt = Math.max(Number(input.startsAt) || now, now - 60000);
  const endsAt = Number(input.endsAt);
  if (!(endsAt > startsAt)) problems.push('The end must be after the start');
  if (endsAt - startsAt > MAX_TEAM_QUEST_DAYS * DAY) problems.push(`A team quest lasts up to ${MAX_TEAM_QUEST_DAYS} days`);
  if (startsAt > now + MAX_TEAM_QUEST_DAYS * DAY) problems.push(`Start it within ${MAX_TEAM_QUEST_DAYS} days`);
  const quest = {
    title: String(input.title || '').trim().slice(0, 60),
    description: String(input.description || '').trim().slice(0, 300) || null,
    metric,
    participants: 'players',
    teamId: team.id,
    teamName: team.name || null,
    createdBy: captainId,
    goal: { kind, target: kind === 'target' ? Number(input.goal.target) : null, clock: 'quest' },
    rules: { modes: ['gps', 'gpx'] },
    rewards: { places: [], completion: 0, split: 'contribution' },
    entry: { required: false, fee: null },
    units: input.units === 'mi' ? 'mi' : 'km',
    startsAt,
    endsAt,
    createdAt: now
  };
  if (!problems.length) problems.push(...QuestRules.validate(quest));
  return problems.length ? { problems } : { quest };
}

export { CAPTAIN_QUEST_MODES, CAPTAIN_QUEST_METRICS, MAX_TEAM_QUESTS, MAX_TEAM_QUEST_DAYS, captainQuestsMode, captainQuestsAllowed, buildTeamQuest, captainQuestPrice, priceText, PRICE_PERIODS };
