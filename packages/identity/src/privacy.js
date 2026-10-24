/**
 * A player's location privacy choices (shared by the server and the app).
 *
 * Privacy zones: up to MAX_ZONES circles (e.g. around home or work). Land a player claims inside
 * their own zones counts for them and their team but is never shown to anyone else, and the
 * zones themselves are only readable by the player and the server.
 *
 * "Questing now": whether other players see that you're out right now. Off by default: others
 * only see how many players are out.
 */

const MAX_ZONES = 3;
const ZONE_RADII_M = [100, 200, 300, 500];
const QUESTING_VISIBILITY = ['nobody', 'team', 'everyone'];
const PRESENCE_TIMEOUT_MS = 3 * 60000;   // No refresh for this long = no longer out (app closed, phone asleep)

/**
 * Check zones sent by a player
 * @param {Array} zones - [{ lat, lng, radiusM, label }]
 * @returns {Object} { ok, zones (cleaned) } or { ok: false, error }
 */
function validateZones(zones) {
  if (!Array.isArray(zones)) return { ok: false, error: 'Zones must be a list' };
  if (zones.length > MAX_ZONES) return { ok: false, error: `Up to ${MAX_ZONES} privacy zones` };
  const out = [];
  for (const zone of zones) {
    const lat = Number(zone && zone.lat);
    const lng = Number(zone && zone.lng);
    const radiusM = Number(zone && zone.radiusM);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return { ok: false, error: 'A privacy zone needs a valid place' };
    }
    if (!ZONE_RADII_M.includes(radiusM)) return { ok: false, error: `A privacy zone's size must be one of ${ZONE_RADII_M.join(', ')} m` };
    out.push({ lat, lng, radiusM, label: String(zone.label == null ? '' : zone.label).trim().slice(0, 40) || null });
  }
  return { ok: true, zones: out };
}

const questingVisibility = value => (QUESTING_VISIBILITY.includes(value) ? value : 'nobody');

export { MAX_ZONES, ZONE_RADII_M, QUESTING_VISIBILITY, PRESENCE_TIMEOUT_MS, validateZones, questingVisibility };
