/**
 * A player's location privacy choices (shared by the server and the app).
 *
 * Privacy zones: up to MAX_ZONES circles (e.g. around home or work), 100 to 500 m across from the
 * middle (whole metres; the app rounds to 10 m). Land a player claims inside
 * their own zones counts for them and their team but is never shown to anyone else, and the
 * zones themselves are only readable by the player and the server.
 *
 * Each zone also has a hidden edge (zoneEdge): an irregular outline 50 to 150 m outside its circle,
 * drawn once by the server when the zone is saved and kept with it, never sent to the app. Land is
 * hidden up to that edge, so the map shows neither the circle nor where a route went in and out.
 * It is fixed per zone: a new random edge for every claim could be averaged out to find the circle.
 *
 * "Questing now": whether other players see that you're out right now. Off by default: others
 * only see how many players are out.
 */

const MAX_ZONES = 3;
const ZONE_RADIUS_M = { min: 100, max: 500 };
const QUESTING_VISIBILITY = ['nobody', 'team', 'everyone'];
const PRESENCE_TIMEOUT_MS = 3 * 60000;   // No refresh for this long = no longer out (app closed, phone asleep)
const ZONE_MARGIN_M = { min: 50, max: 150 };   // How far a zone's hidden edge reaches beyond its circle
const EDGE_POINTS = 72;
const METRES_PER_DEGREE = 111195;

/**
 * A zone's hidden edge: its circle pushed out by a margin that wanders between ZONE_MARGIN_M.min and
 * .max around it. The margin is a sum of a few waves; the first, once round, shifts the outline's
 * middle away from the zone's (a zone added "where I am now" is centred on the player).
 * @param {Object} zone - { lat, lng, radiusM }
 * @param {Function} random - () => a number in [0, 1): the server passes a secure one
 * @returns {Array} closed ring of [lng, lat]
 */
function zoneEdge(zone, random = Math.random) {
  const half = (ZONE_MARGIN_M.max - ZONE_MARGIN_M.min) / 2;
  const middle = ZONE_MARGIN_M.min + half;
  // Wave sizes add up to at most `half`, so the margin stays in range; the first is the largest
  const first = half * (0.35 + 0.2 * random());
  const rest = [2, 3, 5].map(() => random());
  const scale = (half - first) / rest.reduce((a, b) => a + b, 0);
  const waves = [[1, first], ...[2, 3, 5].map((k, i) => [k, rest[i] * scale])]
    .map(([k, size]) => ({ k, size, phase: random() * 2 * Math.PI }));
  const cos = Math.cos(zone.lat * Math.PI / 180);
  const ring = [];
  for (let i = 0; i < EDGE_POINTS; i++) {
    const angle = 2 * Math.PI * i / EDGE_POINTS;
    const margin = middle + waves.reduce((sum, w) => sum + w.size * Math.sin(w.k * angle + w.phase), 0);
    const reach = zone.radiusM + margin;
    ring.push([zone.lng + reach * Math.sin(angle) / (METRES_PER_DEGREE * cos), zone.lat + reach * Math.cos(angle) / METRES_PER_DEGREE]);
  }
  ring.push([...ring[0]]);
  return ring;
}

// The same place and size (a zone the player kept when saving others keeps its hidden edge)
const sameZone = (a, b) => a.lat === b.lat && a.lng === b.lng && a.radiusM === b.radiusM;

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
    if (!Number.isInteger(radiusM) || radiusM < ZONE_RADIUS_M.min || radiusM > ZONE_RADIUS_M.max) {
      return { ok: false, error: `A privacy zone reaches ${ZONE_RADIUS_M.min} to ${ZONE_RADIUS_M.max} m from its middle` };
    }
    out.push({ lat, lng, radiusM, label: String(zone.label == null ? '' : zone.label).trim().slice(0, 40) || null });
  }
  return { ok: true, zones: out };
}

const questingVisibility = value => (QUESTING_VISIBILITY.includes(value) ? value : 'nobody');

export { MAX_ZONES, ZONE_RADIUS_M, ZONE_MARGIN_M, QUESTING_VISIBILITY, PRESENCE_TIMEOUT_MS, validateZones, questingVisibility, zoneEdge, sameZone };
