/**
 * Territory Conquest's quest plugin: the quest metrics that only make sense in this game (land
 * gained and held, capture the flag), and the flag helpers the claim process and the map use.
 * Install it once, before quests are evaluated or shown: installTerritoryQuests().
 */

import * as turf from '@turf/turf';
import { QUEST_METRICS, QuestRules, registerMetrics } from '@questconquer/quest-engine';
import { TerritoryLib } from './territory-lib.js';
import { ConflictResolver } from './conflict-resolver.js';

// Flag capture events for one flag of a quest, in the order the map changed (the order the server
// processed them). Each also says when it happened: `timestamp` is the activity's finish, so a run
// uploaded late still counts at the time it was done. `time` keeps the order's times from going
// backwards (a late upload of an earlier run took the flag when it was processed, not before).
function flagEvents(quest, records, flagIndex) {
  const events = (records.questEvents || [])
    .filter(e => e.questId === quest.id && e.kind !== 'marker' && e.flagIndex === flagIndex)
    .sort((a, b) => (a.processedAt ?? a.timestamp) - (b.processedAt ?? b.timestamp) || a.timestamp - b.timestamp);
  let last = -Infinity;
  return events.map((e) => {
    last = Math.max(last, e.timestamp);
    return { ...e, time: last };
  });
}

const TERRITORY_QUEST_METRICS = {
  areaGained: {
    label: 'Territory gained',
    integer: false, uses: 'activities', mapElements: [],
    unit: 'km²', dimension: 'area',
    description: 'Land won minus land lost during the quest (land counts for the team it was won for)',
    contributions: (quest, records) => {
      // Gains come from an activity; check the quest's rules against it. Losses always count.
      const activityByTerritory = new Map((records.activities || []).filter(a => a.territoryId).map(a => [a.territoryId, a]));
      const eligible = new Set(QuestRules.eligibleActivities(quest, records));
      // When the land changed hands: the activity's finish (`at`), not when it was uploaded
      return (records.ledger || [])
        .filter(e => QuestRules.inWindow(quest, e.at ?? e.timestamp))
        .filter((e) => {
          if (e.reason !== 'gain') return true;
          const activity = activityByTerritory.get(e.territoryId);
          return !activity || eligible.has(activity);
        })
        .map(e => ({ playerId: e.userId, teamId: e.teamId || null, value: e.delta, at: e.at ?? e.timestamp }));
    }
  },

  areaHeld: {
    label: 'Territory held',
    integer: false, uses: 'territories', mapElements: ['area'],
    unit: 'km²', dimension: 'area',
    description: 'Land held right now, optionally only the part inside the quest area',
    snapshot: true,   // a current value, not a running total; the server freezes it when the quest ends
    contributions: (quest, records, now) => (records.territories || []).flatMap((t) => {
      const whole = t.feature ? TerritoryLib.areaKm2(t.feature) : (t.area || 0);
      let area = whole;
      if (quest.map.area && t.feature) {
        const inside = TerritoryLib.intersect(t.feature, quest.map.area);
        area = inside ? TerritoryLib.areaKm2(inside) : 0;
      }
      // Shared land counts for its owner and the teammates sharing the credit, in proportion
      return ConflictResolver.creditSplit({ ...t, area: whole })
        .map(share => ({ playerId: share.userId, teamId: t.teamId || null, value: whole > 0 ? area * share.area / whole : 0, at: now }));
    }).filter(c => c.value > 0)
  },

  flagCaptures: {
    label: 'Flag captures',
    integer: true, uses: 'flags', mapElements: ['flags'],
    unit: 'captures',
    description: 'Times a flag was captured from a rival (re-enclosing your own flag does not count)',
    contributions: (quest, records) => {
      const out = [];
      (quest.map.flags || []).forEach((flag, flagIndex) => {
        let holder = flag.initialHolder || null;
        for (const e of flagEvents(quest, records, flagIndex)) {
          if (e.holderKey !== holder && QuestRules.inWindow(quest, e.timestamp)) {
            out.push({ playerId: e.userId, teamId: e.teamId || null, value: 1, at: e.timestamp });
          }
          holder = e.holderKey;
        }
      });
      return out;
    }
  },

  // Capture the flag, holds last: whoever holds each flag when the quest ends wins it
  flagHeldAtEnd: {
    label: 'Flags held at the end',
    integer: true, uses: 'flags', mapElements: ['flags'],
    unit: 'flags',
    description: 'Flags held when the quest ends (capture the flag: whoever holds it last wins)',
    snapshot: true,   // who holds each flag now; the server freezes it when the quest ends
    contributions: (quest, records, now) => {
      const to = Math.min(quest.endsAt, now);
      const out = [];
      (quest.map.flags || []).forEach((flag, flagIndex) => {
        const initial = flag.initialHolder || null;
        let holder = { key: initial, playerId: QuestRules.playerFromKey(initial), teamId: QuestRules.teamFromKey(initial) };
        for (const e of flagEvents(quest, records, flagIndex)) {
          if (e.time > to) break;
          holder = { key: e.holderKey, playerId: e.userId || null, teamId: e.teamId || null };
        }
        if (holder.key) out.push({ playerId: holder.playerId, teamId: holder.teamId, value: 1, at: to });
      });
      return out;
    }
  },

  // Capture the flag, holds longest
  flagHold: {
    label: 'Flag hold time',
    integer: false, uses: 'flags', mapElements: ['flags'], duration: true,
    unit: 'min',
    description: 'Total minutes the flags were held during the quest (capture the flag: whoever holds it longest wins)',
    contributions: (quest, records, now) => {
      const out = [];
      const to = Math.min(quest.endsAt, now);
      (quest.map.flags || []).forEach((flag, flagIndex) => {
        const initial = flag.initialHolder || null;
        let holder = { key: initial, playerId: QuestRules.playerFromKey(initial), teamId: QuestRules.teamFromKey(initial) };
        let since = quest.startsAt;
        const close = (until) => {
          if (holder.key && until > since) {
            out.push({ playerId: holder.playerId, teamId: holder.teamId, value: (until - since) / 60000, start: since, at: until });
          }
        };
        for (const e of flagEvents(quest, records, flagIndex)) {
          if (e.time > to) break;
          const next = { key: e.holderKey, playerId: e.userId || null, teamId: e.teamId || null };
          if (e.time <= quest.startsAt) {
            holder = next;
            continue;
          }
          close(e.time);
          holder = next;
          since = e.time;
        }
        close(to);
      });
      return out;
    }
  }
};

// The original fixed quest types that used these metrics
const TERRITORY_LEGACY_TYPES = {
  team_territory: { metric: 'areaGained', participants: 'teams' },
  player_territory: { metric: 'areaGained', participants: 'players' },
  capture_flag: { metric: 'flagHold', participants: 'teams' }
};

let installed = false;

function installTerritoryQuests() {
  if (installed) return;
  installed = true;
  registerMetrics(TERRITORY_QUEST_METRICS, TERRITORY_LEGACY_TYPES);
}

// Competitor key for flag holders: teams compete as teams, teamless players as themselves
function holderKey(teamId, userId) {
  return teamId ? `team:${teamId}` : `player:${userId}`;
}

/**
 * Who holds a flag right now: the territory containing it (land counts for the team it was won for)
 * @param {Object} flag - { lat, lng }
 * @param {Array} territories - [{ userId, teamId, feature }]
 * @returns {Object|null} { key, territory }
 */
function flagHolder(flag, territories) {
  const point = turf.point([flag.lng, flag.lat]);
  const territory = territories.find(t => t.feature && turf.booleanPointInPolygon(point, t.feature));
  return territory ? { key: holderKey(territory.teamId, territory.userId), territory } : null;
}

// Whether a quest's rules count this kind of activity (activities from before categories count for any)
function countsKind(quest, { mode, category }) {
  const r = quest.rules;
  if (!r.modes.includes(mode)) return false;
  return !(r.categories || []).length || !category || r.categories.includes(category);
}

/**
 * Flag captures caused by a claim (run on the server): flags of upcoming or live flag quests
 * inside the claimant's resulting territory. Works for new and original quest types.
 * @param {number} at - When the land was won (the activity's finish), which the quest counts by
 * @param {Object|null} activity - { mode, category } of the activity that won it: a quest that doesn't
 *   count that kind of activity (say, live GPS only) ignores the capture. null for a runoff's award.
 * @returns {Array} [{ questId, flagIndex, holderKey, teamId, userId, timestamp }]
 */
function flagCaptures(quests, feature, ownerId, teamId, at = Date.now(), activity = null) {
  const events = [];
  for (const raw of quests) {
    const quest = QuestRules.normalize(raw);
    if (!['flagCaptures', 'flagHold', 'flagHeldAtEnd'].includes(quest.metric) || QuestRules.status(quest, at) === 'ended') continue;
    if (activity && !countsKind(quest, activity)) continue;
    (quest.map.flags || []).forEach((flag, flagIndex) => {
      if (turf.booleanPointInPolygon(turf.point([flag.lng, flag.lat]), feature)) {
        events.push({
          questId: quest.id, flagIndex, holderKey: holderKey(teamId, ownerId),
          teamId: teamId || null, userId: ownerId, timestamp: at
        });
      }
    });
  }
  return events;
}

/**
 * Quest hooks for the claim engine: flag captures when a claim encloses a flag, and GPS markers
 * reached and course loops completed by an activity (for every live quest whose rules it meets).
 */
const territoryQuestHooks = {
  claimEvents: flagCaptures,
  activityEvents(quests, activity, points, times) {
    const events = [];
    for (const raw of quests) {
      const quest = QuestRules.normalize(raw);
      // The quest's rules, except its dates: each marker counts by when it was passed
      if (!['markers', 'courseLoops'].includes(quest.metric) || QuestRules.whyNotEligible(quest, activity, { anyTime: true })) continue;
      const found = quest.metric === 'markers' ? QuestRules.markerHits : QuestRules.courseLoops;
      // Only what happened inside the quest's dates is kept (marker passes are public, like any quest event)
      events.push(...found.call(QuestRules, quest, points, times, activity.userId, activity.teamId)
        .filter(e => QuestRules.inWindow(quest, e.timestamp)));
    }
    return events;
  },
  /**
   * What an activity did for each quest running when it finished, for the audit log. Quests just for
   * another team aren't mentioned. questResult: 'counted', 'no_progress' or 'not_eligible'.
   */
  activityReports(quests, activity, questEvents, ledger, points, times) {
    const reports = [];
    for (const raw of quests) {
      const quest = QuestRules.normalize(raw);
      if (!QuestRules.inWindow(quest, activity.timestamp)) continue;
      if (quest.teamId && activity.teamId !== quest.teamId) continue;
      const mine = questEvents.filter(e => e.questId === quest.id);
      const uses = QUEST_METRICS[quest.metric] && QUEST_METRICS[quest.metric].uses;
      const why = uses === 'activities' ? QuestRules.whyNotEligible(quest, activity) : null;
      const usesMarkers = ['markers', 'courseLoops'].includes(quest.metric);
      const value = why ? 0
        : quest.metric === 'distance' ? activity.distanceKm || 0
        : quest.metric === 'activities' ? 1
        : quest.metric === 'markers' ? new Set(mine.map(e => e.markerIndex)).size
        : usesMarkers || uses === 'flags' ? mine.length
        : ledger.filter(e => e.reason === 'gain' && e.userId === activity.userId).reduce((sum, e) => sum + e.delta, 0);
      reports.push({
        questId: quest.id,
        title: quest.title || null,
        metric: quest.metric,
        questResult: why ? 'not_eligible' : value > 0 ? 'counted' : 'no_progress',
        reason: why,
        value,
        valueText: QuestRules.formatValue(quest, value),
        markersPassed: usesMarkers && !why ? QuestRules.markersPassed(quest, points, times).slice(0, 200) : null,
        entryRequired: quest.entry.required
      });
    }
    return reports;
  }
};

export { territoryQuestHooks, TERRITORY_QUEST_METRICS, TERRITORY_LEGACY_TYPES, installTerritoryQuests, flagEvents, flagHolder, flagCaptures, holderKey };
