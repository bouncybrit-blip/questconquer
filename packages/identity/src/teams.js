/**
 * Team rules shared by the identity client and server.
 */

import { checkNameContent, NOT_ALLOWED } from './names.js';

// Whoever created a team is its captain until they hand over; older teams only have a founder
function captainOf(team) {
  return team ? (team.captainId || team.founder || null) : null;
}

/**
 * Check a team name before creating a team
 * @returns {Object} { valid: boolean, error?: string }
 */
function validateTeamName(name) {
  if (!name || name.trim().length === 0) {
    return { valid: false, error: 'Team name cannot be empty' };
  }
  if (name.length > 50) {
    return { valid: false, error: 'Team name too long (max 50 characters)' };
  }
  if (!/^[a-zA-Z0-9\s\-_]+$/.test(name)) {
    return { valid: false, error: 'Team name contains invalid characters' };
  }
  if (!checkNameContent(name).ok) return { valid: false, error: NOT_ALLOWED };
  return { valid: true };
}

// A player's display name; players who haven't set one get a short tag, so two can be told apart
function displayName(player, id) {
  return (player && player.name) || `Player ${String(id || '').slice(0, 4)}`;
}

export { captainOf, validateTeamName, displayName };
