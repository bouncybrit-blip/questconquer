/**
 * Team rules shared by the identity client and server.
 */

import { checkNameContent, NOT_ALLOWED } from './names.js';

// Teams are capped (organisers change it on the admin page: settings/game.maxTeamSize)
const DEFAULT_MAX_TEAM_SIZE = 10;
const MIN_TEAM_SIZE_LIMIT = 2;
const MAX_TEAM_SIZE_LIMIT = 100;

function maxTeamSize(settings) {
  const n = Number(settings && settings.maxTeamSize);
  return Number.isInteger(n) && n >= MIN_TEAM_SIZE_LIMIT && n <= MAX_TEAM_SIZE_LIMIT ? n : DEFAULT_MAX_TEAM_SIZE;
}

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

export { captainOf, validateTeamName, displayName, maxTeamSize, DEFAULT_MAX_TEAM_SIZE, MIN_TEAM_SIZE_LIMIT, MAX_TEAM_SIZE_LIMIT };
