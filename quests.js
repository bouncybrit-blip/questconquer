/**
 * Territory Conquest Quests
 * Time-limited events published by organisers. Standings are computed from
 * append-only records, so any client can recompute them at any time:
 * - ledger:      territory gained/lost (km²) per player and the team it counts for
 * - activities:  finished activities with distance and the player's team at the time
 * - questEvents: flag captures
 * Requires turf.
 */

const QUEST_TYPES = {
  team_territory:   { metric: 'territory', scope: 'team',   label: 'Most territory gained by a team',     unit: 'km²' },
  player_territory: { metric: 'territory', scope: 'player', label: 'Most territory gained by a player',   unit: 'km²' },
  player_distance:  { metric: 'distance',  scope: 'player', label: 'Most distance by a single player',    unit: 'km' },
  team_distance:    { metric: 'distance',  scope: 'team',   label: 'Most distance by a team',             unit: 'km' },
  capture_flag:     { metric: 'flag',      scope: 'team',   label: 'Capture the flag (longest total hold)', unit: 'min' }
};

class QuestEngine {
  /**
   * @param {Object} quest - { startsAt, endsAt } in ms
   * @returns {string} 'upcoming' | 'active' | 'ended'
   */
  static status(quest, now = Date.now()) {
    if (now < quest.startsAt) return 'upcoming';
    if (now <= quest.endsAt) return 'active';
    return 'ended';
  }

  /**
   * Competitor key for flag holders: teams compete as teams, teamless players as themselves
   */
  static holderKey(teamId, userId) {
    return teamId ? `team:${teamId}` : `player:${userId}`;
  }

  /**
   * Standings for a quest, best first
   * @param {Object} quest - { id, type, startsAt, endsAt, includeTestMode, flags }
   * @param {Object} data - { ledger, activities, questEvents } (each entry has a ms timestamp)
   * @returns {Array} [{ key: 'team:<id>'|'player:<id>', value }]
   */
  static standings(quest, data, now = Date.now()) {
    const type = QUEST_TYPES[quest.type];
    if (!type) return [];
    const from = quest.startsAt;
    const to = Math.min(quest.endsAt, now);
    const inWindow = t => t >= from && t <= to;
    const keyOf = (teamId, userId) =>
      type.scope === 'team' ? (teamId ? `team:${teamId}` : null) : `player:${userId}`;

    const totals = new Map();
    const add = (key, value) => {
      if (key) totals.set(key, (totals.get(key) || 0) + value);
    };

    if (type.metric === 'territory') {
      for (const entry of data.ledger || []) {
        if (inWindow(entry.timestamp)) add(keyOf(entry.teamId, entry.userId), entry.delta);
      }
    } else if (type.metric === 'distance') {
      for (const activity of data.activities || []) {
        if (!inWindow(activity.timestamp) || !activity.counted) continue;
        if (activity.mode === 'click' && !quest.includeTestMode) continue;
        add(keyOf(activity.teamId, activity.userId), activity.distanceKm);
      }
    } else if (type.metric === 'flag') {
      (quest.flags || []).forEach((_, index) => {
        for (const [key, minutes] of this.flagHoldMinutes(quest, index, data.questEvents || [], now)) {
          add(key, minutes);
        }
      });
    }

    return [...totals.entries()]
      .map(([key, value]) => ({ key, value }))
      .sort((a, b) => b.value - a.value);
  }

  /**
   * Minutes each competitor held one flag during the quest window
   * The holder at the start is the last capture before the quest began,
   * otherwise whoever held it when the quest was published.
   * @returns {Map} key -> minutes
   */
  static flagHoldMinutes(quest, flagIndex, questEvents, now = Date.now()) {
    const from = quest.startsAt;
    const to = Math.min(quest.endsAt, now);
    const held = new Map();
    if (to <= from) return held;

    const captures = questEvents
      .filter(e => e.questId === quest.id && e.flagIndex === flagIndex)
      .sort((a, b) => a.timestamp - b.timestamp);

    let holder = quest.flags[flagIndex].initialHolder || null;
    let since = from;
    for (const capture of captures) {
      if (capture.timestamp <= from) {
        holder = capture.holderKey;
        continue;
      }
      if (capture.timestamp > to) break;
      if (holder) held.set(holder, (held.get(holder) || 0) + (capture.timestamp - since) / 60000);
      holder = capture.holderKey;
      since = capture.timestamp;
    }
    if (holder) held.set(holder, (held.get(holder) || 0) + (to - since) / 60000);
    return held;
  }

  /**
   * Who holds a flag right now: the territory containing it (land counts for the team it was won for)
   * @param {Object} flag - { lat, lng }
   * @param {Array} territories - [{ userId, teamId, feature }]
   * @returns {Object|null} { key, territory }
   */
  static flagHolder(flag, territories) {
    const point = turf.point([flag.lng, flag.lat]);
    const territory = territories.find(t => t.feature && turf.booleanPointInPolygon(point, t.feature));
    return territory ? { key: this.holderKey(territory.teamId, territory.userId), territory } : null;
  }

  /**
   * Flag captures caused by a new claim: flags of upcoming or active quests
   * that lie inside the claimant's resulting territory
   * @returns {Array} [{ questId, flagIndex, holderKey, teamId, userId, timestamp }]
   */
  static flagCaptures(quests, feature, ownerId, teamId, now = Date.now()) {
    const events = [];
    for (const quest of quests) {
      const type = QUEST_TYPES[quest.type];
      if (!type || type.metric !== 'flag' || this.status(quest, now) === 'ended') continue;
      (quest.flags || []).forEach((flag, flagIndex) => {
        if (turf.booleanPointInPolygon(turf.point([flag.lng, flag.lat]), feature)) {
          events.push({
            questId: quest.id,
            flagIndex,
            holderKey: this.holderKey(teamId, ownerId),
            teamId: teamId || null,
            userId: ownerId,
            timestamp: now
          });
        }
      });
    }
    return events;
  }

  /**
   * Format a standings value with its unit
   */
  static formatValue(quest, value) {
    const type = QUEST_TYPES[quest.type];
    if (type.metric === 'flag') return this.formatDuration(value * 60000);
    return `${value.toFixed(2)} ${type.unit}`;
  }

  /**
   * Short human duration, e.g. "2d 4h", "3h 12m", "12m"
   */
  static formatDuration(ms) {
    const minutes = Math.max(0, Math.floor(ms / 60000));
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    const m = minutes % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }
}

// Shared with the server (functions/), which loads these files as Node modules
if (typeof module !== 'undefined') module.exports = { QUEST_TYPES, QuestEngine };
