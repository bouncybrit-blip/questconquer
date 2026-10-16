/**
 * Territory Conquest Team Management
 * Handles team creation, player management, and team scoring
 */

class TeamManager {
  /**
   * Create a new team
   * @param {string} teamName - Team name
   * @param {string} founderId - Player ID of founder
   * @returns {Object} Team object
   */
  static createTeam(teamName, founderId) {
    return {
      id: this.generateTeamId(),
      name: teamName,
      founder: founderId,
      members: [founderId],
      createdAt: new Date().toISOString(),
      stats: {
        totalArea: 0,
        memberCount: 1,
        territories: 0
      }
    };
  }

  /**
   * Add player to team
   * @param {Object} team - Team object
   * @param {string} playerId - Player ID to add
   * @returns {Object} Updated team
   */
  static addMember(team, playerId) {
    if (team.members.includes(playerId)) {
      return { success: false, error: 'Player already in team' };
    }

    if (team.members.length >= 50) {
      return { success: false, error: 'Team is full' };
    }

    team.members.push(playerId);
    team.stats.memberCount = team.members.length;

    return { success: true, team };
  }

  /**
   * Remove player from team
   * @param {Object} team - Team object
   * @param {string} playerId - Player ID to remove
   * @returns {Object} Updated team or error
   */
  static removeMember(team, playerId) {
    if (playerId === team.founder) {
      return { success: false, error: 'Founder cannot leave team' };
    }

    const index = team.members.indexOf(playerId);
    if (index === -1) {
      return { success: false, error: 'Player not in team' };
    }

    team.members.splice(index, 1);
    team.stats.memberCount = team.members.length;

    return { success: true, team };
  }

  /**
   * Transfer team leadership
   * @param {Object} team - Team object
   * @param {string} currentFounderId - Current founder
   * @param {string} newFounderId - New founder
   * @returns {Object} Updated team or error
   */
  static transferLeadership(team, currentFounderId, newFounderId) {
    if (currentFounderId !== team.founder) {
      return { success: false, error: 'Only founder can transfer leadership' };
    }

    if (!team.members.includes(newFounderId)) {
      return { success: false, error: 'New founder must be team member' };
    }

    team.founder = newFounderId;
    return { success: true, team };
  }

  /**
   * Betray team - a player can defect and attack teammates
   * Territory remains with individual
   * @param {string} playerId - Player ID defecting
   * @param {Object} team - Team object
   * @returns {Object} Result of defection
   */
  static betrayTeam(playerId, team) {
    if (!team.members.includes(playerId)) {
      return { success: false, error: 'Player not in team' };
    }

    // Remove from team
    const index = team.members.indexOf(playerId);
    team.members.splice(index, 1);
    team.stats.memberCount = team.members.length;

    return {
      success: true,
      message: 'You have defected from the team',
      team,
      betrayal: {
        player: playerId,
        timestamp: Date.now(),
        action: 'defection'
      }
    };
  }

  /**
   * Calculate team score (sum of all members' territories)
   * @param {Array} playerIds - Array of team member IDs
   * @param {Array} allTerritories - All territories in database
   * @param {boolean} includeEnclaves - Include resistance movement enclaves
   * @returns {Object} Score breakdown
   */
  static calculateTeamScore(playerIds, allTerritories, includeEnclaves = true) {
    let totalArea = 0;
    let territoryCount = 0;
    const memberScores = {};

    // Initialize member scores
    for (const playerId of playerIds) {
      memberScores[playerId] = {
        area: 0,
        count: 0,
        territories: []
      };
    }

    // Sum territories by member
    for (const territory of allTerritories) {
      if (!playerIds.includes(territory.userId)) continue;
      if (!includeEnclaves && territory.type === 'resistance') continue;

      const area = territory.area || 0;
      totalArea += area;
      territoryCount += 1;

      memberScores[territory.userId].area += area;
      memberScores[territory.userId].count += 1;
      memberScores[territory.userId].territories.push(territory.id);
    }

    // Sort members by score
    const sorted = Object.entries(memberScores)
      .sort((a, b) => b[1].area - a[1].area);

    return {
      total: totalArea,
      count: territoryCount,
      memberCount: playerIds.length,
      members: Object.fromEntries(sorted),
      average: totalArea / Math.max(1, playerIds.length),
      sorted: sorted.map(([playerId, score]) => ({
        playerId,
        ...score
      }))
    };
  }

  /**
   * Get player's individual score (excludes team)
   * @param {string} playerId - Player ID
   * @param {Array} allTerritories - All territories
   * @param {boolean} includeEnclaves - Include resistance movements
   * @returns {Object} Score object
   */
  static getIndividualScore(playerId, allTerritories, includeEnclaves = true) {
    let totalArea = 0;
    let count = 0;
    const territories = [];

    for (const territory of allTerritories) {
      if (territory.userId !== playerId) continue;
      if (!includeEnclaves && territory.type === 'resistance') continue;

      totalArea += territory.area || 0;
      count += 1;
      territories.push(territory.id);
    }

    return {
      playerId,
      total: totalArea,
      count,
      territories,
      rank: null // Will be filled by leaderboard
    };
  }

  /**
   * Check if player can close loop on teammate's boundary
   * Rule: Teams can close loops on teammate boundaries
   * @param {string} playerId - Player creating territory
   * @param {string} targetOwnerId - Owner of target boundary
   * @param {Object} playerTeam - Player's team (null if not in team)
   * @param {Object} targetTeam - Target owner's team (null if not in team)
   * @returns {Object} { allowed: boolean, reason: string }
   */
  static canCloseOnBoundary(playerId, targetOwnerId, playerTeam, targetTeam) {
    // Same player
    if (playerId === targetOwnerId) {
      return { allowed: true, reason: 'Your own territory' };
    }

    // Teammates
    if (playerTeam && targetTeam && playerTeam.id === targetTeam.id) {
      return { allowed: true, reason: 'Teammate territory' };
    }

    // Different teams/players
    return { allowed: false, reason: 'Cannot close on opponent boundary' };
  }

  /**
   * Log conflict event for history/audit trail
   * @param {Object} conflictData - Conflict details
   * @returns {Object} Logged conflict
   */
  static logConflict(conflictData) {
    return {
      id: this.generateConflictId(),
      timestamp: Date.now(),
      ...conflictData
    };
  }

  /**
   * Get leaderboard (team scores)
   * @param {Array} teams - All teams
   * @param {Array} allTerritories - All territories
   * @param {number} limit - Number of teams to return
   * @returns {Array} Sorted teams with scores
   */
  static getTeamLeaderboard(teams, allTerritories, limit = 10) {
    const leaderboard = teams.map(team => {
      const score = this.calculateTeamScore(team.members, allTerritories);
      return {
        ...team,
        score: score.total,
        memberCount: team.members.length,
        details: score
      };
    });

    return leaderboard
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Get leaderboard (individual scores)
   * @param {Array} allTerritories - All territories
   * @param {number} limit - Number of players to return
   * @returns {Array} Sorted players with scores
   */
  static getIndividualLeaderboard(allTerritories, limit = 10) {
    const playerScores = {};

    for (const territory of allTerritories) {
      const userId = territory.userId;
      if (!playerScores[userId]) {
        playerScores[userId] = {
          playerId: userId,
          userName: territory.userName,
          total: 0,
          count: 0,
          territories: []
        };
      }

      playerScores[userId].total += territory.area || 0;
      playerScores[userId].count += 1;
      playerScores[userId].territories.push(territory.id);
    }

    return Object.values(playerScores)
      .sort((a, b) => b.total - a.total)
      .slice(0, limit)
      .map((entry, index) => ({
        ...entry,
        rank: index + 1
      }));
  }

  /**
   * Check if team can be disbanded
   * @param {Object} team - Team to disband
   * @param {string} requestingPlayerId - Player requesting disband
   * @returns {Object} { allowed: boolean, reason: string }
   */
  static canDisbandTeam(team, requestingPlayerId) {
    if (team.founder !== requestingPlayerId) {
      return { allowed: false, reason: 'Only founder can disband team' };
    }

    return { allowed: true, reason: 'Team can be disbanded' };
  }

  /**
   * Disband team - territories remain with individual players
   * @param {Object} team - Team to disband
   * @param {string} founderId - Founder ID verifying action
   * @returns {Object} Result
   */
  static disbandTeam(team, founderId) {
    if (team.founder !== founderId) {
      return { success: false, error: 'Only founder can disband team' };
    }

    return {
      success: true,
      message: 'Team disbanded',
      team,
      timestamp: Date.now(),
      memberCount: team.members.length
    };
  }

  /**
   * Generate unique team ID
   * @returns {string}
   */
  static generateTeamId() {
    return `team_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Generate unique conflict ID
   * @returns {string}
   */
  static generateConflictId() {
    return `conflict_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Validate team name
   * @param {string} name - Team name
   * @returns {Object} { valid: boolean, error: string }
   */
  static validateTeamName(name) {
    if (!name || name.trim().length === 0) {
      return { valid: false, error: 'Team name cannot be empty' };
    }

    if (name.length > 50) {
      return { valid: false, error: 'Team name too long (max 50 characters)' };
    }

    if (!/^[a-zA-Z0-9\s\-_]+$/.test(name)) {
      return { valid: false, error: 'Team name contains invalid characters' };
    }

    return { valid: true };
  }
}

// Shared with the server (functions/), which loads these files as Node modules
if (typeof module !== 'undefined') module.exports = { TeamManager };
