import { ConflictResolver } from './conflict-resolver.js';

/**
 * Land held per player, best first
 * @param {Array} territories - [{ id, userId, area, credit }]
 * @param {number} limit - number of players to return
 * @param {Object} privateLand - { userId: km² } land in players' privacy zones (counted, not on the map)
 * @returns {Array} [{ playerId, total, count, territories, rank }]
 */
function landLeaderboard(territories, limit = 10, privateLand = {}) {
  const scores = {};
  const entryFor = id => scores[id] || (scores[id] = { playerId: id, total: 0, count: 0, territories: [] });
  for (const territory of territories) {
    // Shared land counts for its owner and the teammates who share the credit
    for (const { userId, area } of ConflictResolver.creditSplit(territory)) {
      const entry = entryFor(userId);
      entry.total += area;
      if (userId === territory.userId) {
        entry.count += 1;
        entry.territories.push(territory.id);
      }
    }
  }
  for (const [id, km2] of Object.entries(privateLand)) if (km2 > 0) entryFor(id).total += km2;
  return Object.values(scores)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

export { landLeaderboard };
