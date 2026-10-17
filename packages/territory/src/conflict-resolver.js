/**
 * Territory Conquest Conflict Resolution
 * A new claim is always the latest timestamp, so it wins the ground it covers:
 * - Opponents lose the overlap (edge breakthrough, or an enclave if fully inside)
 * - The claimant's territories it touches merge with it into one territory
 * - Overlaps no deeper than GPS drift stay with the existing holder
 * - Teammates' land is protected; a player must leave the team to attack it
 * - Land belongs to the team it was won for (territory.teamId) first and the
 *   player second: only land credited to the same team merges, and a loss is
 *   debited from that team even if the holder has since changed teams
 */

import * as turf from '@turf/turf';
import { RULES, TerritoryLib } from './territory-lib.js';

class ConflictResolver {
  /**
   * Turn a finished route into a claim, applying the creation rules:
   * - Sustained speed over the limit voids the route (when timestamps are given)
   * - A route finishing within 10m of its start is a loop claim, credited to the player
   * - Otherwise, if the player already owns land and the route starts and ends on
   *   their or a teammate's boundary, it is an expansion. Credit goes to the player
   *   if the new area touches their territory, otherwise to the teammate whose
   *   boundary it started on
   * - Otherwise every loop made during the session counts (crossing itself or
   *   passing within 10m of where it has been), wherever the session finishes.
   *   A player's first territory must include a loop
   * @param {Array<Array>} points - [lat, lng] route points
   * @param {Array} territories - [{ id, userId, userName, feature }]
   * @param {string} playerId - Player who did the route
   * @param {Array<string>} teammateIds - Player's current teammates
   * @param {Array<number>|null} times - Timestamp (ms) of each point; when given, routes
   *   with sustained speed over RULES.MAX_SPEED_MPH are rejected (no motorised assistance)
   * @returns {Object} { valid, errors } plus, when valid,
   *   { kind: 'loop'|'expansion', ownerId, ownerName, feature, area, perimeterKm, selfIntersecting }
   *   perimeterKm is the qualifying distance: around the loops, or walked for an expansion
   */
  static planClaim(points, territories, playerId, teammateIds = [], times = null) {
    const fail = (error) => ({ valid: false, errors: [error] });
    if (points.length < 3) return fail('Need at least 3 points');

    if (times) {
      const speed = TerritoryLib.checkSpeed(points, times);
      if (!speed.ok) {
        return {
          ...fail(`Too fast: ${speed.violation.speedMph.toFixed(1)} mph sustained (limit ${RULES.MAX_SPEED_MPH} mph, no motorised transport)`),
          tooFast: true,
          maxSpeedMph: speed.maxSpeedMph
        };
      }
    }

    const loopClaim = (validation) => ({
      valid: true, errors: [], kind: 'loop', ownerId: playerId, ownerName: null,
      feature: validation.territory.feature, area: validation.territory.area,
      perimeterKm: validation.territory.loopPerimeterKm,
      selfIntersecting: validation.territory.selfIntersecting
    });

    // Finished back at the start: a loop claim, as it always was
    const closure = TerritoryLib.checkClosure(points[0], points[points.length - 1]);
    const loops = TerritoryLib.validateRoute(points);
    if (closure.closed) {
      return loops.valid ? loopClaim(loops) : { valid: false, errors: loops.errors };
    }

    // Expansion off your own or a teammate's boundary (only once you own land)
    const own = territories.filter(t => t.feature && t.userId === playerId);
    const anchors = territories.filter(t => t.feature && (t.userId === playerId || teammateIds.includes(t.userId)));
    const expansion = own.length > 0
      ? TerritoryLib.buildExpansion(points, anchors.map(t => t.feature))
      : { error: null };

    // Not an expansion: count the loops made anywhere in the session
    if (own.length === 0 || expansion.error) {
      if (loops.valid) return loopClaim(loops);
      const hasLoop = loops.territory && loops.territory.loops > 0;
      if (hasLoop || own.length === 0) {
        return { valid: false, errors: loops.errors.map(e => hasLoop ? e : `${e}. Your first territory must include a loop`) };
      }
      return fail(`${loops.errors[0]}, and as an expansion ${expansion.error}`);
    }
    // An expansion is judged on the distance actually walked, not the outline of the new area
    if (expansion.walkedKm < RULES.MIN_PERIMETER_KM) {
      return fail(`Expansion walk too short: ${expansion.walkedKm.toFixed(2)} km walked (minimum ${RULES.MIN_PERIMETER_KM} km)`);
    }

    const reach = turf.buffer(expansion.feature, RULES.DRIFT_TOLERANCE_M, { units: 'meters' });
    const touchesOwn = own.some(t => TerritoryLib.intersect(reach, t.feature));
    const owner = touchesOwn ? null : anchors[expansion.startIndex];

    return {
      valid: true, errors: [], kind: 'expansion',
      ownerId: owner ? owner.userId : playerId,
      ownerName: owner ? owner.userName : null,
      feature: expansion.feature, area: expansion.area, perimeterKm: expansion.walkedKm, selfIntersecting: false
    };
  }

  /**
   * Work out the effect of a new claim on existing territories
   * @param {Object} requested - Polygon/MultiPolygon feature of the new territory
   * @param {Array} territories - [{ id, userId, userName, feature }]
   * @param {string} playerId - Player making the claim
   * @param {Array<string>} protectedIds - Players whose land the claim can't take (the claimant's teammates)
   * @param {string|null} creditTeam - Team the claim is won for (the owner's current team)
   * @returns {Object} {
   *   type: 'isolated'|'expansion'|'breakthrough'|'resistance',
   *   feature, area,           // Final territory for the claimant (after merging)
   *   claimArea,               // Area of the claim itself after protected land is cut out
   *   mergedIds,               // Claimant's territories absorbed into the new one
   *   changes                  // [{ id, userId, userName, action: 'clip'|'delete', feature, area, areaLost }]
   * }
   */
  static resolveClaim(requested, territories, playerId, protectedIds = [], creditTeam = null) {
    // Teammates' land is protected: cut it out of the claim
    let claim = requested;
    for (const t of territories) {
      if (claim && t.feature && protectedIds.includes(t.userId) && TerritoryLib.intersect(claim, t.feature)) {
        claim = TerritoryLib.difference(claim, t.feature);
      }
    }
    if (!claim) {
      return { type: 'isolated', feature: null, area: 0, claimArea: 0, mergedIds: [], changes: [] };
    }

    const drift = RULES.DRIFT_TOLERANCE_M;
    const reach = turf.buffer(claim, drift, { units: 'meters' });
    const core = turf.buffer(claim, -drift, { units: 'meters' });

    let feature = claim;
    const mergedIds = [];
    const changes = [];
    let enclave = false;

    for (const t of territories) {
      if (!t.feature || protectedIds.includes(t.userId)) continue;

      // Own territory won for the same team and touching the claim (within drift) merges into it.
      // Own land won for a different team is treated like anyone else's.
      if (t.userId === playerId && (t.teamId || null) === (creditTeam || null)) {
        if (TerritoryLib.intersect(reach, t.feature)) {
          feature = TerritoryLib.union(feature, t.feature);
          mergedIds.push(t.id);
        }
        continue;
      }

      if (!TerritoryLib.intersect(claim, t.feature)) continue;

      // Overlap only within drift of the border: the existing holder keeps it
      if (!core || !TerritoryLib.intersect(core, t.feature)) {
        feature = TerritoryLib.difference(feature, t.feature) || feature;
        continue;
      }

      const outside = TerritoryLib.difference(claim, t.feature);
      if (!outside || turf.area(outside) < 1) enclave = true;

      const before = TerritoryLib.areaKm2(t.feature);
      const remaining = TerritoryLib.difference(t.feature, claim);
      const remainingArea = TerritoryLib.areaKm2(remaining);
      const keep = remainingArea > 0 && remainingArea >= RULES.MIN_REMNANT_KM2;

      changes.push({
        id: t.id,
        userId: t.userId,
        userName: t.userName,
        action: keep ? 'clip' : 'delete',
        feature: keep ? remaining : null,
        area: keep ? remainingArea : 0,
        areaLost: before - (keep ? remainingArea : 0)
      });
    }

    let type = 'isolated';
    if (enclave) type = 'resistance';
    else if (changes.length > 0) type = 'breakthrough';
    else if (mergedIds.length > 0) type = 'expansion';

    return {
      type, feature, area: TerritoryLib.areaKm2(feature),
      claimArea: TerritoryLib.areaKm2(claim), mergedIds, changes
    };
  }

  /**
   * Ledger entries for a resolved claim: the owner gains the new area for the
   * credit team, and each territory that lost ground debits its holder and the
   * team it was won for (not the holder's current team). teamId is null for
   * land with no team; those entries still count for the player.
   * @param {Object} result - From resolveClaim
   * @param {string} ownerId - Owner of the claim
   * @param {Array} territories - Same list passed to resolveClaim (with teamId)
   * @param {string|null} creditTeam - Team the claim is won for
   * @returns {Array} [{ teamId, userId, delta (km²), reason: 'gain'|'loss', territoryId }]
   */
  static ledgerEntries(result, ownerId, territories, creditTeam) {
    const entries = [];
    const mergedArea = territories
      .filter(t => result.mergedIds.includes(t.id))
      .reduce((sum, t) => sum + TerritoryLib.areaKm2(t.feature), 0);
    const gain = result.area - mergedArea;
    if (gain > 0) {
      entries.push({ teamId: creditTeam || null, userId: ownerId, delta: gain, reason: 'gain', territoryId: null });
    }

    for (const change of result.changes) {
      const lost = territories.find(t => t.id === change.id);
      if (change.areaLost > 0) {
        entries.push({ teamId: (lost && lost.teamId) || null, userId: change.userId, delta: -change.areaLost, reason: 'loss', territoryId: change.id });
      }
    }
    return entries;
  }
}

// Shared with the server (functions/), which loads these files as Node modules
export { ConflictResolver };
