/**
 * Land held per player, best first
 * @param {Array} territories - [{ id, userId, userName, area }]
 * @param {number} limit - number of players to return
 * @returns {Array} [{ playerId, userName, total, count, territories, rank }]
 */
function landLeaderboard(territories, limit = 10) {
  const scores = {};
  for (const territory of territories) {
    const entry = scores[territory.userId] || (scores[territory.userId] = {
      playerId: territory.userId, userName: territory.userName, total: 0, count: 0, territories: []
    });
    entry.total += territory.area || 0;
    entry.count += 1;
    entry.territories.push(territory.id);
  }
  return Object.values(scores)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

export { landLeaderboard };
