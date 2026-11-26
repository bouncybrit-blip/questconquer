/**
 * Territory Conquest quest engine.
 *
 * A quest is data, built from a vocabulary the engine defines:
 *   metric        what is measured        (distance, activities, markers, courseLoops, plus metrics a game registers)
 *   participants  who competes            ('players' | 'teams')
 *   goal          what winning means      ({ kind: 'leaderboard' | 'target' | 'race', target, clock })
 *   rules         what counts for it      ({ modes, categories, maxSpeedMph, minActivityKm, markerOrder, ... })
 *                 categories: activity categories that count (e.g. ['run', 'walk']); empty = all
 *   map           things on the map       ({ flags, markers, area })
 *   rewards       points awarded          ({ places: [100, 60, 30], completion: 25, split })
 *   entry         who takes part          ({ required, fee: { amount, currency } })
 *   units         how it's shown          ('km' | 'mi'; values are always stored in km, km² and mph)
 *
 * Entry: a quest can require players to enter it; then only entrants count, from when they
 * entered. A quest can carry an entry fee, but fees only apply when payments are switched on
 * (options.paymentsEnabled); during testing every entry is free. When a quest ends, everyone who
 * took part gets an outcome (won / completed / failed) for the scoreboard.
 *
 * Standings are computed from append-only records (activities, ledger, questEvents) plus the
 * current territories, so the browser and the server always agree. Points follow the game's
 * rule that land belongs to the team first: a player's points also count for the team they
 * were on when they earned them, and team quests share the team's points among the members
 * who contributed.
 *
 * The engine is generic: it knows activities (distance, count), GPS markers, points, entries and
 * outcomes. A game adds its own metrics with registerMetrics() (Territory Conquest's land and
 * flag metrics live in @questconquer/territory's quest plugin).
 */

import * as turf from '@turf/turf';
import { checkContent } from '@questconquer/platform';

// --- Vocabulary: metrics (quest attributes) ---------------------------------------------
// Each metric turns records into contributions: { playerId, teamId, value, at } (+ start for
// time spans). Adding a new attribute means adding an entry here.
//   integer      values are whole numbers (counts)
//   uses         what it reads: 'activities' (so activity rules apply), 'flags' or 'territories'
//   mapElements  what the quest builder must let organisers place: 'flags', 'markers', 'area'
//   duration     values are minutes, shown as a duration ("1h 5m")
//   dimension    'distance' or 'area' when the value is shown in the quest's units (stored in km / km²)

// The metric registry. Core metrics are below; games add theirs with registerMetrics().
const QUEST_METRICS = {
  distance: {
    label: 'Distance',
    integer: false, uses: 'activities', mapElements: [],
    unit: 'km', dimension: 'distance',
    description: 'Distance of valid activities during the quest',
    contributions: (quest, records) => QuestRules.eligibleActivities(quest, records)
      .map(a => ({ playerId: a.userId, teamId: a.teamId || null, value: a.distanceKm || 0, at: a.timestamp }))
  },

  activities: {
    label: 'Activities',
    integer: true, uses: 'activities', mapElements: [],
    unit: 'activities',
    description: 'Number of valid activities during the quest',
    contributions: (quest, records) => QuestRules.eligibleActivities(quest, records)
      .map(a => ({ playerId: a.userId, teamId: a.teamId || null, value: 1, at: a.timestamp }))
  },

  markers: {
    label: 'Markers reached',
    integer: true, uses: 'activities', mapElements: ['markers'],
    unit: 'markers',
    description: 'GPS markers reached (by passing within their radius); optionally in order',
    contributions: (quest, records) => {
      const hits = (records.questEvents || [])
        .filter(e => e.questId === quest.id && e.kind === 'marker' && QuestRules.inWindow(quest, e.timestamp))
        .sort((a, b) => a.timestamp - b.timestamp);
      // Count each marker once per participant; in order if the quest says so
      const reached = new Map();   // participant key -> Set of marker indexes
      const out = [];
      for (const e of hits) {
        const key = QuestRules.participantKey(quest, e.userId, e.teamId);
        if (!key) continue;
        const done = reached.get(key) || new Set();
        const next = done.size;
        if (done.has(e.markerIndex)) continue;
        if (quest.rules.markerOrder === 'sequential' && e.markerIndex !== next) continue;
        done.add(e.markerIndex);
        reached.set(key, done);
        out.push({ playerId: e.userId, teamId: e.teamId || null, value: 1, at: e.timestamp, markerIndex: e.markerIndex });
      }
      return out;
    }
  },

  courseLoops: {
    label: 'Loops completed',
    integer: true, uses: 'activities', mapElements: ['markers'],
    unit: 'loops', unitOne: 'loop',
    description: 'Times round a course of GPS markers: every marker in order and back to the first. Several loops in one activity all count, and loops from different activities add up',
    contributions: (quest, records) => (records.questEvents || [])
      .filter(e => e.questId === quest.id && e.kind === 'loop' && QuestRules.inWindow(quest, e.timestamp))
      .map(e => ({ playerId: e.userId, teamId: e.teamId || null, value: 1, at: e.timestamp }))
  }
};

// Passing a marker again only counts after going this far from it (times its radius), so GPS drift at
// the edge of the circle isn't a second pass
const MARKER_LEAVE_FACTOR = 1.5;
const METRES_PER_DEGREE = 111195;
// A loop goes out and comes back: fewer markers than this wouldn't make one
const MIN_LOOP_MARKERS = 3;

// After a quest ends, wait this long for late uploads (e.g. phones syncing) before final results
const QUEST_SETTLE_GRACE_MS = 15 * 60 * 1000;

// Units a quest is shown in. Stored values never change: distances in km, areas in km², speeds in mph.
const KM_PER_MILE = 1.609344;
const QUEST_UNITS = {
  km: { label: 'Kilometres', distance: 'km', area: 'km²', speed: 'km/h', perKm: 1, perKm2: 1, perMph: KM_PER_MILE },
  mi: { label: 'Miles', distance: 'mi', area: 'mi²', speed: 'mph', perKm: 1 / KM_PER_MILE, perKm2: 1 / (KM_PER_MILE * KM_PER_MILE), perMph: 1 }
};

const QUEST_GOALS = {
  leaderboard: { label: 'Leaderboard', description: 'Highest total when the quest ends wins' },
  target: { label: 'Target', description: 'Everyone who reaches the target completes the quest' },
  race: { label: 'Race', description: 'First to reach the target wins; ranked by time to complete' }
};

const QUEST_DEFAULTS = {
  participants: 'players',
  goal: { kind: 'leaderboard', target: null, clock: 'quest' },
  rules: { modes: ['gps', 'gpx'], categories: [], maxSpeedMph: null, minActivityKm: null, markerOrder: 'any', allowReverse: false },
  map: { flags: [], markers: [], area: null },
  rewards: { places: [100, 60, 30], completion: 0, split: 'contribution' },
  entry: { required: false, fee: null },  // fee: { amount, currency }; ignored while payments are off
  units: 'km'
};

// Old fixed-type quests expressed in the quest vocabulary (games register their own with registerMetrics)
const LEGACY_QUEST_TYPES = {
  player_distance: { metric: 'distance', participants: 'players' },
  team_distance: { metric: 'distance', participants: 'teams' }
};

/**
 * Add a game's metrics (and the legacy quest types that map onto them) to the engine.
 * @param {Object} metrics - { key: { label, unit, dimension, integer, uses, mapElements, description, snapshot, contributions } }
 * @param {Object} legacyTypes - { oldType: { metric, participants } }
 */
function registerMetrics(metrics, legacyTypes = {}) {
  Object.assign(QUEST_METRICS, metrics);
  Object.assign(LEGACY_QUEST_TYPES, legacyTypes);
}

/**
 * Every separate pass of a marker along a route, each at its closest point. The lines between the
 * route's points count, so readings far apart (or a route clicked on the map) can't step over a marker.
 * @returns {Array} [{ d: metres from the marker, along: position on the route, timestamp }]
 */
function markerPasses(marker, points, times) {
  const radius = marker.radiusM || 30;
  const cos = Math.cos(marker.lat * Math.PI / 180);
  const xy = ([lat, lng]) => [(lng - marker.lng) * cos * METRES_PER_DEGREE, (lat - marker.lat) * METRES_PER_DEGREE];
  const passes = [];
  let best = null;
  for (let i = 0; i < points.length; i++) {
    const [ax, ay] = xy(points[i]);
    if (best && Math.hypot(ax, ay) > radius * MARKER_LEAVE_FACTOR) {
      passes.push(best);
      best = null;
    }
    const next = Math.min(i + 1, points.length - 1);
    const [bx, by] = xy(points[next]);
    const [dx, dy] = [bx - ax, by - ay];
    const length2 = dx * dx + dy * dy;
    const t = length2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d <= radius && (!best || d < best.d)) {
      best = { d, along: i + t, timestamp: Math.round(times[i] + t * (times[next] - times[i])) };
    }
  }
  if (best) passes.push(best);
  return passes;
}

class QuestRules {
  /**
   * Fill in defaults, and translate old fixed-type quests into the quest vocabulary
   * @returns {Object} a complete quest definition
   */
  static normalize(quest) {
    const legacy = !quest.metric && LEGACY_QUEST_TYPES[quest.type];
    const base = legacy ? {
      ...quest,
      ...legacy,
      rules: { modes: quest.includeTestMode ? ['gps', 'gpx', 'click'] : ['gps', 'gpx'] },
      map: { flags: quest.flags || [] }
    } : quest;
    // Quest areas are stored as GeoJSON text (Firestore can't hold nested arrays)
    const map = { ...QUEST_DEFAULTS.map, ...(base.map || {}) };
    if (typeof map.area === 'string') map.area = JSON.parse(map.area);
    if (map.area && map.area.type !== 'Feature') map.area = turf.feature(map.area);
    return {
      ...base,
      participants: base.participants || QUEST_DEFAULTS.participants,
      goal: { ...QUEST_DEFAULTS.goal, ...(base.goal || {}) },
      rules: { ...QUEST_DEFAULTS.rules, ...(base.rules || {}) },
      map,
      rewards: { ...QUEST_DEFAULTS.rewards, ...(base.rewards || {}) },
      entry: { ...QUEST_DEFAULTS.entry, ...(base.entry || {}) },
      units: QUEST_UNITS[base.units] ? base.units : QUEST_DEFAULTS.units
    };
  }

  // --- Entry ---

  // A fee only has to be paid when payments are switched on
  static paymentRequired(quest, options = {}) {
    const fee = this.normalize(quest).entry.fee;
    return Boolean(options.paymentsEnabled && fee && fee.amount > 0);
  }

  /**
   * Valid entries for a quest: not withdrawn, and paid if payment is required
   * @param {Array} records.entries - [{ questId, userId, teamId, enteredAt, status, payment: { status } }]
   * @param {boolean} options.withWithdrawn - also those who withdrew (what they did while entered still counts)
   * @returns {Map} userId -> entry
   */
  static entrants(rawQuest, records, options = {}) {
    const quest = this.normalize(rawQuest);
    const mustPay = this.paymentRequired(quest, options);
    const valid = new Map();
    for (const e of records.entries || []) {
      if (e.questId !== quest.id || (e.status === 'withdrawn' && !options.withWithdrawn)) continue;
      if (mustPay && !(e.payment && e.payment.status === 'paid')) continue;
      valid.set(e.userId, e);
    }
    return valid;
  }

  /**
   * The spells of an entry: the team the player entered with and from when (until they withdrew,
   * if they did), and, for players who changed team or withdrew and entered again, the earlier
   * ones (entry.earlier: [{ teamId, from, to }])
   * @returns {Array} [{ teamId, from, to }] oldest first
   */
  static entrySpells(entry) {
    const to = entry.status === 'withdrawn' ? entry.withdrawnAt ?? entry.enteredAt : Infinity;
    return [...(entry.earlier || []), { teamId: entry.teamId || null, from: entry.enteredAt, to }];
  }

  /**
   * Whether what a player did at `at`, counted for `teamId`, is inside their entry: it counts for
   * the team they entered with, while they were entered with it. After changing team, nothing
   * counts again until they enter again (with the new team). Without `at`, any spell will do (for
   * what they hold now, such as land won for a team they entered with).
   */
  static inEntry(entry, at, teamId) {
    return this.entrySpells(entry).some(s => (s.teamId || null) === (teamId || null) && (at == null || (at >= s.from && at < s.to)));
  }

  static status(quest, now = Date.now()) {
    if (now < quest.startsAt) return 'upcoming';
    if (now <= quest.endsAt) return 'active';
    return 'ended';
  }

  static inWindow(quest, timestamp) {
    return timestamp >= quest.startsAt && timestamp <= quest.endsAt;
  }

  // Activities that count for this quest under its rules
  static eligibleActivities(quest, records) {
    return (records.activities || []).filter(a => !this.whyNotEligible(quest, a));
  }

  // Why this quest's rules leave an activity out, or null if it counts (anyTime: leaving out the
  // quest's dates, for what's checked against them point by point, such as markers passed)
  static whyNotEligible(quest, a, { anyTime = false } = {}) {
    const r = quest.rules;
    if (!a.counted) return 'The activity itself didn\'t count';
    if (!anyTime && !this.inWindow(quest, a.timestamp)) return 'Finished outside the quest\'s dates';
    if (!r.modes.includes(a.mode)) return `The quest doesn't count ${a.mode} activities`;
    // Activities from before categories count for any category
    if ((r.categories || []).length && a.category && !r.categories.includes(a.category)) return `The quest doesn't count the ${a.category} category`;
    if (r.maxSpeedMph != null && a.maxSpeedMph != null && a.maxSpeedMph > r.maxSpeedMph) return `Faster than the quest's ${r.maxSpeedMph} mph limit`;
    if (r.minActivityKm != null && (a.distanceKm || 0) < r.minActivityKm) return `Shorter than the quest's ${r.minActivityKm} km minimum`;
    return null;
  }

  // 'team:<id>' or 'player:<id>'; team quests skip players without a team
  static participantKey(quest, playerId, teamId) {
    // A captain's quest for their own team (team-quests.js): only what members did for that team counts
    if (quest.teamId && teamId !== quest.teamId) return null;
    if (quest.participants === 'teams') return teamId ? `team:${teamId}` : null;
    return playerId ? `player:${playerId}` : null;
  }

  static teamFromKey(key) {
    return key && key.startsWith('team:') ? key.slice(5) : null;
  }

  static playerFromKey(key) {
    return key && key.startsWith('player:') ? key.slice(7) : null;
  }

  static target(quest) {
    if (quest.goal.target === 'all' && quest.metric === 'steps') return (quest.steps || []).length;
    if (quest.goal.target === 'all') return (quest.map.markers || []).length;
    return quest.goal.target;
  }

  /**
   * Standings for a quest, best first
   * @param {Object} quest - quest definition (old fixed-type quests are translated)
   * @param {Object} records - { activities, ledger, questEvents, territories }
   * @returns {Array} [{ key, value, progress, completed, completedAt, timeMs, rank, contributors }]
   *   contributors: { playerId: { value, teamId } } (who earned it, and their team at the time)
   */
  static standings(rawQuest, records, now = Date.now(), options = {}) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    if (!metric) return [];
    const target = this.target(quest);
    const upTo = Math.min(quest.endsAt, now);

    // Entry quests: only entrants count, from the moment they entered and for the team they entered
    // with. A quest's markers and flags
    // are only there for its entrants: what anyone else did, or an entrant did before entering,
    // doesn't take a marker's place in the order or a flag from its holder
    // Withdrawing doesn't undo anything: what a player did while entered still counts
    const entrants = quest.entry.required ? this.entrants(quest, records, options) : null;
    const everEntered = quest.entry.required ? this.entrants(quest, records, { ...options, withWithdrawn: true }) : null;
    if (entrants) {
      const inQuest = e => e.questId !== quest.id || (everEntered.has(e.userId) && this.inEntry(everEntered.get(e.userId), e.timestamp, e.teamId));
      records = { ...records, questEvents: (records.questEvents || []).filter(inQuest) };
    }
    const enteredTeams = new Set(entrants ? [...entrants.values()].map(e => e.teamId).filter(Boolean) : []);
    const counts = (c) => {
      if (!entrants) return true;
      if (!c.playerId) return quest.participants === 'teams' && enteredTeams.has(c.teamId);   // e.g. a team's starting flag hold
      // What's held now counts only for those still entered
      const entry = (metric.snapshot ? entrants : everEntered).get(c.playerId);
      return Boolean(entry) && this.inEntry(entry, metric.snapshot ? null : c.at, c.teamId);
    };

    const byKey = new Map();
    for (const c of metric.contributions(quest, records, now)) {
      if (!metric.snapshot && c.at > upTo) continue;
      if (!counts(c)) continue;
      const key = this.participantKey(quest, c.playerId, c.teamId);
      if (!key) continue;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(c);
    }
    // Entrants who haven't contributed yet still appear (and can fail)
    for (const e of entrants ? entrants.values() : []) {
      const key = this.participantKey(quest, e.userId, e.teamId);
      if (key && !byKey.has(key)) byKey.set(key, []);
    }
    // Completed stays completed: the server saves each completion when it first sees it
    // (quest.completions: { key: completedAt }), so nothing later (losing land, a withdrawal) undoes it
    const saved = quest.completions || {};
    for (const key of Object.keys(saved)) if (!byKey.has(key)) byKey.set(key, []);

    const rows = [];
    for (const [key, list] of byKey) {
      list.sort((a, b) => a.at - b.at);
      let total = 0;
      let completedAt = null;
      const contributors = {};
      for (const c of list) {
        const before = total;
        total += c.value;
        if (c.playerId) {
          const entry = contributors[c.playerId] || (contributors[c.playerId] = { value: 0, teamId: c.teamId });
          entry.value += c.value;
          entry.teamId = c.teamId;   // the team they were on when they last contributed
        }
        if (target != null && completedAt === null && total >= target) {
          // Time spans (flag holds) cross the target part-way through
          completedAt = c.start != null && c.value > 0
            ? c.start + (c.at - c.start) * ((target - before) / c.value)
            : c.at;
        }
      }
      // Entrants take part even with nothing contributed yet
      for (const e of entrants ? entrants.values() : []) {
        if (this.participantKey(quest, e.userId, e.teamId) === key && !contributors[e.userId]) {
          contributors[e.userId] = { value: 0, teamId: e.teamId || null };
        }
      }
      if (saved[key] != null && (completedAt === null || saved[key] < completedAt)) completedAt = saved[key];
      const firstAt = list.length ? (list[0].start != null ? list[0].start : list[0].at) : null;
      const clockStart = quest.goal.clock === 'personal' ? (firstAt ?? quest.startsAt) : quest.startsAt;
      rows.push({
        key,
        value: total,
        progress: target ? Math.min(1, total / target) : null,
        completed: completedAt !== null,
        completedAt,
        timeMs: completedAt !== null ? completedAt - clockStart : null,
        contributors
      });
    }

    const kind = quest.goal.kind;
    rows.sort((a, b) => {
      if (kind !== 'leaderboard' && a.completed !== b.completed) return a.completed ? -1 : 1;
      if (kind === 'race' && a.completed && b.completed) return a.timeMs - b.timeMs;
      if (kind === 'target' && a.completed && b.completed) return a.completedAt - b.completedAt;
      return b.value - a.value;
    });
    rows.forEach((row, i) => { row.rank = i + 1; });
    return rows;
  }

  /**
   * Points earned so far. Place points: at the end for leaderboards; on completion for races
   * (a finishing order can't change). Completion points: when a participant reaches the target.
   * @returns {Array} [{ playerId, teamId, points, reason, key }] - player totals sum by playerId,
   *   team totals by teamId (a player's points count for the team they were on when earned)
   */
  static awards(rawQuest, standings, now = Date.now()) {
    const quest = this.normalize(rawQuest);
    const { places, completion, split } = quest.rewards;
    const ended = this.status(quest, now) === 'ended';
    const awards = [];
    let raceFinishers = 0;

    for (const row of standings) {
      let points = 0;
      const reasons = [];
      if (quest.goal.kind === 'leaderboard' && ended && row.value > 0 && places[row.rank - 1]) {
        points += places[row.rank - 1];
        reasons.push(`place ${row.rank}`);
      }
      if (quest.goal.kind === 'race' && row.completed && places[raceFinishers]) {
        points += places[raceFinishers];
        reasons.push(`finished ${raceFinishers + 1}${['st', 'nd', 'rd'][raceFinishers] || 'th'}`);
      }
      if (row.completed) raceFinishers++;
      if (quest.goal.kind !== 'leaderboard' && row.completed && completion) {
        points += completion;
        reasons.push('completed');
      }
      if (points > 0) awards.push(...this.share(quest, row, points, reasons.join(' + '), split));
    }
    return awards;
  }

  /**
   * Quest outcomes for the scoreboard. Wins and completions count as soon as they happen
   * (a finished race place or a reached target can't be undone); failures once the quest ends.
   *   target:      reached the target -> won; otherwise failed
   *   race:        finished 1st -> won; finished -> completed; didn't finish -> failed
   *   leaderboard: 1st -> won; earned place points -> completed; otherwise failed
   * @returns {Array} [{ key, outcome: 'won'|'completed'|'failed', contributors }]
   */
  static outcomes(rawQuest, standings, now = Date.now()) {
    const quest = this.normalize(rawQuest);
    const ended = this.status(quest, now) === 'ended';
    const placed = quest.rewards.places.length;
    const out = [];
    let finishers = 0;
    for (const row of standings) {
      let outcome = null;
      if (quest.goal.kind === 'target') {
        outcome = row.completed ? 'won' : ended ? 'failed' : null;
      } else if (quest.goal.kind === 'race') {
        if (row.completed) outcome = finishers++ === 0 ? 'won' : 'completed';
        else if (ended) outcome = 'failed';
      } else if (ended) {
        outcome = row.rank === 1 && row.value > 0 ? 'won' : row.rank <= placed && row.value > 0 ? 'completed' : 'failed';
      }
      if (outcome) out.push({ key: row.key, outcome, contributors: row.contributors });
    }
    return out;
  }

  /**
   * Won / completed / failed totals across quests, for players and teams.
   * A team quest's outcome counts for the team and for each member who took part.
   * @param {Array} outcomeLists - one outcomes() result per quest
   */
  static outcomeTotals(outcomeLists) {
    const players = {};
    const teams = {};
    const bump = (table, id, outcome) => {
      const row = table[id] || (table[id] = { won: 0, completed: 0, failed: 0 });
      row[outcome]++;
    };
    for (const list of outcomeLists) {
      for (const o of list) {
        const teamId = this.teamFromKey(o.key);
        if (teamId) bump(teams, teamId, o.outcome);
        for (const [playerId, info] of Object.entries(o.contributors || {})) {
          bump(players, playerId, o.outcome);
          if (!teamId && info.teamId) bump(teams, info.teamId, o.outcome);   // a player's result counts for their team too
        }
        if (!teamId && Object.keys(o.contributors || {}).length === 0) bump(players, this.playerFromKey(o.key), o.outcome);
      }
    }
    return { players, teams };
  }

  // Turn a participant's points into per-player entries (each counting for their team)
  static share(quest, row, points, reason, split) {
    const people = Object.entries(row.contributors);
    if (quest.participants === 'players' || people.length === 0) {
      const [playerId, info] = people[0] || [null, { teamId: this.teamFromKey(row.key) }];
      return [{ key: row.key, playerId: playerId || row.key.replace(/^player:/, ''), teamId: info.teamId || null, points, reason }];
    }
    // Team quest: the team gets all the points; members share them by contribution (or equally)
    const teamId = this.teamFromKey(row.key);
    const positive = people.filter(([, info]) => info.value > 0);
    const sharers = positive.length ? positive : people;
    const total = sharers.reduce((sum, [, info]) => sum + info.value, 0);
    return sharers.map(([playerId, info]) => ({
      key: row.key,
      playerId,
      teamId,
      points: split === 'equal' || total <= 0 ? points / sharers.length : points * info.value / total,
      reason
    }));
  }

  /**
   * GPS markers a route reached: passing within a marker's radius (default 30 m), one hit for each
   * separate pass (going 1.5 radii away and back is another pass), in the order they were made.
   * Every pass is kept so markers in order can use whichever passes make the order (a route
   * passing 3, then 1, 2, 3 counts). The server runs this on every valid activity and stores the
   * hits inside the quest's dates as questEvents.
   * @returns {Array} [{ questId, kind: 'marker', markerIndex, userId, teamId, timestamp }]
   */
  static markerHits(rawQuest, points, times, userId, teamId) {
    const quest = this.normalize(rawQuest);
    return (quest.map.markers || [])
      .flatMap((marker, markerIndex) => markerPasses(marker, points, times).map(pass => ({ ...pass, markerIndex })))
      .sort((a, b) => a.along - b.along)
      .map(pass => ({ questId: quest.id, kind: 'marker', markerIndex: pass.markerIndex, userId, teamId: teamId || null, timestamp: pass.timestamp }));
  }

  /**
   * The quest's markers a route passed, in the order it passed them, numbered as on the map (from 1)
   */
  static markersPassed(rawQuest, points, times) {
    const quest = this.normalize(rawQuest);
    return (quest.map.markers || [])
      .flatMap((marker, index) => markerPasses(marker, points, times).map(pass => ({ ...pass, number: index + 1 })))
      .sort((a, b) => a.along - b.along)
      .map(pass => pass.number);
  }

  /**
   * Loops of a course a route completed: every marker in order and back to the first (either way
   * round, if the quest allows it), then round again. A loop has to be finished within the one activity (what's left over doesn't carry to the
   * next), and the server stores one event per loop, so loops from different activities add up.
   * @returns {Array} [{ questId, kind: 'loop', loop, userId, teamId, timestamp }]
   */
  static courseLoops(rawQuest, points, times, userId, teamId) {
    const quest = this.normalize(rawQuest);
    const markers = quest.map.markers || [];
    if (markers.length < MIN_LOOP_MARKERS) return [];
    // Every separate pass of every marker, in the order the route made them
    const passes = markers.flatMap((marker, markerIndex) => markerPasses(marker, points, times).map(pass => ({ ...pass, markerIndex })));
    passes.sort((a, b) => a.along - b.along);
    // Each loop starts at the first marker. The next marker passed sets the way round (with
    // rules.allowReverse, the last marker means going backwards). Back at the first with all the others
    // passed: that's a loop, and the same pass starts the next. Back there sooner: start again.
    const forward = markers.map((m, i) => i).slice(1);
    const backward = [...forward].reverse();
    const loops = [];
    let started = false;
    let route = null;
    let step = 0;
    for (const pass of passes) {
      if (pass.markerIndex === 0) {
        if (route && step === route.length) {
          loops.push({ questId: quest.id, kind: 'loop', loop: loops.length + 1, userId, teamId: teamId || null, timestamp: pass.timestamp });
        }
        started = true;
        route = null;
        step = 0;
      } else if (started && !route) {
        route = pass.markerIndex === forward[0] ? forward
          : quest.rules.allowReverse && pass.markerIndex === backward[0] ? backward : null;
        step = route ? 1 : 0;
      } else if (route && pass.markerIndex === route[step]) {
        step++;
      }
    }
    return loops;
  }

  /**
   * What the server should record for a quest right now: standings, points and outcomes, each
   * with a stable ID so they're written once. Results that late uploads could still change
   * (leaderboard places, failures) wait until QUEST_SETTLE_GRACE_MS after the end.
   * @returns {Object} { quest, standings, awards: [{ id, ... }], outcomes: [{ id, ... }], finalize }
   */
  static settle(rawQuest, records, now = Date.now(), options = {}) {
    const quest = this.normalize(rawQuest);
    const finalize = now > quest.endsAt + QUEST_SETTLE_GRACE_MS;
    const decideAt = finalize ? now : Math.min(now, quest.endsAt);   // "ended" only once final
    const standings = this.standings(quest, records, now, options);
    const slug = text => String(text).replace(/[^a-zA-Z0-9]+/g, '-');
    const awards = this.awards(quest, standings, decideAt).map(a => ({
      ...a, questId: quest.id, id: [quest.id, a.key, a.playerId, slug(a.reason)].map(slug).join('__')
    }));
    const outcomes = this.outcomes(quest, standings, decideAt).map(o => ({
      ...o, questId: quest.id, id: [quest.id, o.key].map(slug).join('__')
    }));
    return { quest, standings, awards, outcomes, finalize };
  }

  // --- Wording, shared by the app's quest cards and the admin quest builder ---

  // Short duration, e.g. "2d 4h", "3h 12m", "12m"
  static formatDuration(ms) {
    const minutes = Math.max(0, Math.floor(ms / 60000));
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    const m = minutes % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  // --- Units: stored values (km, km², mph) <-> the quest's units ---

  // kind: 'distance' (km), 'area' (km²) or 'speed' (mph)
  static toUnits(units, kind, value) {
    if (value == null) return value;
    const u = QUEST_UNITS[units] || QUEST_UNITS.km;
    return value * { distance: u.perKm, area: u.perKm2, speed: u.perMph }[kind];
  }

  static fromUnits(units, kind, value) {
    if (value == null) return value;
    const u = QUEST_UNITS[units] || QUEST_UNITS.km;
    return value / { distance: u.perKm, area: u.perKm2, speed: u.perMph }[kind];
  }

  // The unit label for a quest's metric, e.g. "mi", "km²", "captures"
  static unitLabel(rawQuest) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    return metric.dimension ? QUEST_UNITS[quest.units][metric.dimension] : metric.unit;
  }

  // A metric value (as stored) in the quest's units
  static displayValue(quest, value) {
    const metric = QUEST_METRICS[quest.metric];
    return metric.dimension ? this.toUnits(quest.units, metric.dimension, value) : value;
  }

  // A value in the quest's unit: "4.20 km", "2.61 mi", "3 captures", "1h 5m"
  static formatValue(rawQuest, value) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    if (metric.duration) return this.formatDuration(value * 60000);
    if (metric.integer) return `${Math.round(value)} ${Math.round(value) === 1 && metric.unitOne ? metric.unitOne : metric.unit}`;
    return `${this.displayValue(quest, value).toFixed(2)} ${this.unitLabel(quest)}`;
  }

  // "2 of 4 markers", "13.40 of 20.00 km"
  static progressText(rawQuest, value, target) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    if (metric.duration) return `${this.formatValue(quest, value)} of ${this.formatValue(quest, target)}`;
    return metric.integer
      ? `${Math.round(value)} of ${Math.round(target)} ${metric.unit}`
      : `${this.displayValue(quest, value).toFixed(2)} of ${this.displayValue(quest, target).toFixed(2)} ${this.unitLabel(quest)}`;
  }

  // The goal in plain words: "Teams: reach 15.00 km", "Players: most distance wins"
  static describeGoal(rawQuest) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    const target = this.target(quest);
    const targetText = quest.metric === 'markers' && quest.goal.target === 'all'
      ? `all ${target} markers` : this.formatValue(quest, target || 0);
    const who = quest.participants === 'teams' ? 'Teams' : 'Players';
    const clock = quest.goal.clock === 'personal' ? ', timed from your first activity' : '';
    if (quest.goal.kind === 'target') return `${who}: reach ${targetText}${clock}`;
    if (quest.goal.kind === 'race') return `${who}: race to ${targetText}${clock}`;
    return `${who}: most ${metric.label.toLowerCase()} wins`;
  }

  /**
   * The quest's rules in plain words, for the quest card before joining: what's measured, how
   * to win, what counts, entry and rewards
   * @param {Object} options - { paymentsEnabled, categoryLabels: { id: label } }
   * @returns {Array<string>}
   */
  static ruleText(rawQuest, options = {}) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    if (!metric) return [];
    const r = quest.rules;
    const u = QUEST_UNITS[quest.units];
    const round = value => +value.toFixed(1);
    const list = items => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0] || '');
    const lines = [];
    const when = d => new Date(d).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    lines.push(`Runs from ${when(quest.startsAt)} to ${when(quest.endsAt)}.`);
    lines.push(`${quest.participants === 'teams' ? 'Teams compete: everything members do counts for their team' : 'Players compete on their own'}. It measures ${metric.description.charAt(0).toLowerCase()}${metric.description.slice(1)}.`);
    const target = this.target(quest);
    if (quest.goal.kind === 'leaderboard') lines.push('Highest total when the quest ends wins.');
    if (quest.goal.kind === 'target') lines.push(`Everyone who reaches ${this.formatValue(quest, target || 0)} completes it.`);
    if (quest.goal.kind === 'race') lines.push(`First to reach ${this.formatValue(quest, target || 0)} wins${quest.goal.clock === 'personal' ? ', timed from your first activity for it' : ''}.`);
    if (metric.uses === 'activities') {
      const modeNames = { gps: 'live GPS recordings', gpx: 'uploaded activities (GPX, Strava)', click: 'test-mode drawings' };
      lines.push(`Counts ${list(r.modes.map(m => modeNames[m] || m))}${(r.categories || []).length
        ? `, and only these kinds of activity: ${list(r.categories.map(c => ((options.categoryLabels || {})[c] || c).toLowerCase()))}` : ' of any kind'}.`);
      if (r.maxSpeedMph != null) lines.push(`Activities faster than ${round(this.toUnits(quest.units, 'speed', r.maxSpeedMph))} ${u.speed} at any point don't count.`);
      if (r.minActivityKm != null) lines.push(`Only activities of at least ${round(this.toUnits(quest.units, 'distance', r.minActivityKm))} ${u.distance} count.`);
    }
    if (quest.metric === 'markers') lines.push(r.markerOrder === 'sequential' ? 'Reach the markers in order: a marker only counts once you\'ve reached the one before it.' : 'Reach the markers in any order.');
    if (quest.metric === 'courseLoops') lines.push(`Pass every marker in order and come back to the first to complete a loop${r.allowReverse ? ' (you can go either way round, and change direction between loops)' : ''}, then go round again. Every complete loop counts, in one activity or several, but a loop has to be finished in the activity it started in.`);
    if (metric.uses === 'flags') lines.push('You hold a flag while it\'s inside your (or your team\'s) land; enclose it in a claim to hold it.');
    if (quest.map.area) lines.push('Only land inside the quest area (outlined on the map) counts.');
    if (quest.entry.required) {
      const fee = quest.entry.fee && quest.entry.fee.amount > 0 ? quest.entry.fee : null;
      lines.push(`You need to join it: only what you do after joining counts${fee ? `. Entry costs ${fee.amount} ${fee.currency}${options.paymentsEnabled ? '' : ' (free while testing)'}` : ''}.`);
    } else {
      lines.push('No need to join: everyone\'s activities count.');
    }
    const places = quest.rewards.places.filter(Boolean);
    if (places.length && quest.goal.kind !== 'target') lines.push(`Points: ${places.map((p, i) => `${p} for ${i + 1}${['st', 'nd', 'rd'][i] || 'th'}`).join(', ')}.`);
    if (quest.rewards.completion) lines.push(`Completing it earns ${quest.rewards.completion} points.`);
    return lines;
  }

  // Short labels for the quest's rules, entry and rewards
  static ruleChips(rawQuest, options = {}) {
    const quest = this.normalize(rawQuest);
    const chips = [];
    const r = quest.rules;
    if (QUEST_METRICS[quest.metric].uses === 'activities') {
      // Only mention which activities count when it differs from the usual (live GPS and GPX uploads)
      const modeNames = { gps: 'live GPS', gpx: 'GPX uploads', click: 'test mode' };
      const usual = r.modes.length === 2 && r.modes.includes('gps') && r.modes.includes('gpx');
      if (!usual) chips.push(`Counts: ${r.modes.map(m => modeNames[m] || m).join(', ')}`);
      if ((r.categories || []).length) chips.push(r.categories.map(c => (options.categoryLabels || {})[c] || c).join(' / '));
      const u = QUEST_UNITS[quest.units];
      const round = value => +value.toFixed(1);
      if (r.maxSpeedMph != null) chips.push(`Max ${round(this.toUnits(quest.units, 'speed', r.maxSpeedMph))} ${u.speed}`);
      if (r.minActivityKm != null) chips.push(`Activities of ${round(this.toUnits(quest.units, 'distance', r.minActivityKm))} ${u.distance}+`);
    }
    if (quest.metric === 'markers') chips.push(r.markerOrder === 'sequential' ? 'Markers in order' : 'Markers in any order');
    if (quest.metric === 'courseLoops') chips.push(r.allowReverse ? 'Markers in order, either way round' : 'Markers in order');
    if (quest.map.area) chips.push('Inside the quest area');
    if (quest.entry.required) {
      const fee = quest.entry.fee && quest.entry.fee.amount > 0 ? quest.entry.fee : null;
      chips.push(fee
        ? `Entry ${fee.amount} ${fee.currency}${options.paymentsEnabled ? '' : ' (free while testing)'}`
        : 'Entry required');
    }
    const places = quest.rewards.places.filter(Boolean);
    if (places.length && quest.goal.kind !== 'target') chips.push(`🏅 ${places.join(' / ')} pts`);
    if (quest.rewards.completion) chips.push(`+${quest.rewards.completion} pts for completing`);
    return chips;
  }

  /**
   * Problems that stop a quest definition being published (for the quest builder)
   * @returns {Array<string>} empty if the quest is valid
   */
  static validate(rawQuest) {
    const quest = this.normalize(rawQuest);
    const metric = QUEST_METRICS[quest.metric];
    const problems = [];
    if (!quest.title || !String(quest.title).trim()) problems.push('Give the quest a title');
    // Players see the title and description: the same wording rules as nicknames and team names
    if (quest.title && !checkContent(quest.title).ok) problems.push('The title isn\'t allowed: no swearing, slurs or sexual wording');
    if (quest.description && !checkContent(quest.description).ok) problems.push('The description isn\'t allowed: no swearing, slurs or sexual wording');
    if (quest.patch && quest.patch.label && !checkContent(quest.patch.label).ok) problems.push('The patch name isn\'t allowed: no swearing, slurs or sexual wording');
    if (!metric) problems.push('Choose what the quest measures');
    if (!QUEST_GOALS[quest.goal.kind]) problems.push('Choose a goal');
    if (!(quest.endsAt > quest.startsAt)) problems.push('The end must be after the start');
    if (!metric) return problems;
    // ("all markers" with no markers yet is covered by the markers check below)
    if (quest.goal.kind !== 'leaderboard' && quest.goal.target !== 'all') {
      const target = this.target(quest);
      if (!(target > 0)) problems.push('Set a target greater than zero');
    }
    if (metric.mapElements.includes('flags') && !(quest.map.flags || []).length) problems.push('Place at least one flag on the map');
    if (metric.mapElements.includes('markers') && !(quest.map.markers || []).length) problems.push('Place at least one marker on the map');
    if (quest.metric === 'courseLoops' && (quest.map.markers || []).length) {
      const markers = quest.map.markers;
      if (markers.length < MIN_LOOP_MARKERS) problems.push(`A loop needs at least ${MIN_LOOP_MARKERS} markers`);
      const overlap = markers.some((a, i) => markers.slice(i + 1).some(b =>
        turf.distance([a.lng, a.lat], [b.lng, b.lat], { units: 'kilometers' }) * 1000 < (a.radiusM || 30) + (b.radiusM || 30)));
      if (overlap) problems.push('A loop\'s markers can\'t overlap: the course comes back to the first one by itself');
    }
    if (metric.uses === 'activities' && !quest.rules.modes.length) problems.push('Choose at least one kind of activity that counts');
    if (quest.rewards.places.some(p => !(p >= 0))) problems.push('Place points must be numbers');
    if (quest.entry.fee && !(quest.entry.fee.amount >= 0)) problems.push('The entry fee must be a number');
    return problems;
  }

  /**
   * Total quest points per player and per team from awards (or stored point records)
   */
  static pointTotals(awards) {
    const players = {};
    const teams = {};
    for (const a of awards) {
      if (a.playerId) players[a.playerId] = (players[a.playerId] || 0) + a.points;
      if (a.teamId) teams[a.teamId] = (teams[a.teamId] || 0) + a.points;
    }
    return { players, teams };
  }
}

export { QUEST_METRICS, QUEST_GOALS, QUEST_UNITS, QUEST_DEFAULTS, LEGACY_QUEST_TYPES, QUEST_SETTLE_GRACE_MS, QuestRules, registerMetrics };
