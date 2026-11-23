/**
 * Territory Conquest Conflict Resolution
 * A new claim is always the latest timestamp, so it wins the ground it covers:
 * - Rivals lose the overlap (edge breakthrough, or an enclave if fully inside)
 * - The claimant's territories it touches merge with it into one territory
 * - Overlaps no deeper than GPS drift stay with the existing holder
 * - Teammates' land is protected; a player must leave the team to claim it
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
   * - Otherwise, if the route starts and ends on the player's or a teammate's
   *   boundary, it is an expansion (a new player with no land can expand a
   *   teammate's). It is the player's if the new area touches their territory;
   *   otherwise it joins the teammate's territory whose boundary it started on,
   *   and the credit is shared (sharedWith: the player gets SHARED_CREDIT of it)
   * - Otherwise every loop made during the session counts (crossing itself or
   *   passing within 10m of where it has been), wherever the session finishes.
   *   A player's first territory must include a loop, or expand a teammate's
   * @param {Array<Array>} points - [lat, lng] route points
   * @param {Array} territories - [{ id, userId, userName, feature }]
   * @param {string} playerId - Player who did the route
   * @param {Array<string>} teammateIds - Player's current teammates
   * @param {Array<number>|null} times - Timestamp (ms) of each point; when given, routes
   *   with sustained speed over the limit are rejected (no motorised assistance)
   * @param {Object} options - { maxSpeedMph (default RULES.MAX_SPEED_MPH; the activity category's),
   *   category: the category's label for the message }
   * @returns {Object} { valid, errors } plus, when valid,
   *   { kind: 'loop'|'expansion', ownerId, ownerName, sharedWith (the player, when the credit is
   *   shared with a teammate) | null, feature, area, perimeterKm, selfIntersecting }
   *   perimeterKm is the qualifying distance: around the loops, or walked for an expansion
   */
  static planClaim(points, territories, playerId, teammateIds = [], times = null, { maxSpeedMph = RULES.MAX_SPEED_MPH, category = null, minLoopKm = RULES.MIN_PERIMETER_KM } = {}) {
    const fail = (error) => ({ valid: false, errors: [error] });
    if (points.length < 3) return fail('Need at least 3 points');

    if (times) {
      const speed = TerritoryLib.checkSpeed(points, times, maxSpeedMph);
      if (!speed.ok) {
        return {
          ...fail(`Too fast: ${speed.violation.speedMph.toFixed(1)} mph sustained (limit ${maxSpeedMph} mph${category ? ` for ${category}` : ''}, no motorised transport)`),
          tooFast: true,
          maxSpeedMph: speed.maxSpeedMph
        };
      }
    }

    const loopClaim = (validation) => ({
      valid: true, errors: [], kind: 'loop', ownerId: playerId, ownerName: null, sharedWith: null,
      feature: validation.territory.feature, area: validation.territory.area,
      perimeterKm: validation.territory.loopPerimeterKm,
      selfIntersecting: validation.territory.selfIntersecting
    });

    // Finished back at the start: a loop claim, as it always was
    const closure = TerritoryLib.checkClosure(points[0], points[points.length - 1]);
    const loops = TerritoryLib.validateRoute(points, minLoopKm);
    if (closure.closed) {
      return loops.valid ? loopClaim(loops) : { valid: false, errors: loops.errors };
    }

    // Expansion off your own or a teammate's boundary (new players can expand a teammate's)
    const own = territories.filter(t => t.feature && t.userId === playerId);
    const anchors = territories.filter(t => t.feature && (t.userId === playerId || teammateIds.includes(t.userId)));
    const expansion = anchors.length > 0
      ? TerritoryLib.buildExpansion(points, anchors.map(t => t.feature))
      : { error: null };

    // Not an expansion: count the loops made anywhere in the session
    if (anchors.length === 0 || expansion.error) {
      if (loops.valid) return loopClaim(loops);
      const hasLoop = loops.territory && loops.territory.loops > 0;
      if (hasLoop || anchors.length === 0) {
        return { valid: false, errors: loops.errors.map(e => hasLoop ? e : `${e}. Your first territory must include a loop, or expand a teammate's land`) };
      }
      return fail(`${loops.errors[0]}, and as an expansion ${expansion.error}`);
    }
    // An expansion is judged on the distance actually walked, not the outline of the new area
    if (expansion.walkedKm < minLoopKm) {
      return fail(`Expansion walk too short: ${expansion.walkedKm.toFixed(2)} km walked (minimum ${minLoopKm} km)`);
    }

    const reach = turf.buffer(expansion.feature, RULES.DRIFT_TOLERANCE_M, { units: 'meters' });
    const touchesOwn = own.some(t => TerritoryLib.intersect(reach, t.feature));
    const owner = touchesOwn ? null : anchors[expansion.startIndex];

    return {
      valid: true, errors: [], kind: 'expansion',
      ownerId: owner ? owner.userId : playerId,
      ownerName: owner ? owner.userName : null,
      sharedWith: owner ? playerId : null,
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
      claimArea: TerritoryLib.areaKm2(claim), claim, mergedIds, changes
    };
  }

  /**
   * Rivals' private land under a claim is taken like land on the map (decided 22 Nov: land that
   * can't be taken would show where a privacy zone is). Only the claim's area is cut from it, and
   * the private land itself is never shown, so this reveals nothing of the route inside the zone.
   * @param {Object} claim - The claim's own area (resolveClaim's claim)
   * @param {Array} privateLand - [{ id, userId, teamId, feature, area }]
   * @param {Array} protectedIds - The claim's owner and their teammates
   * @returns {Array} [{ id, userId, teamId, action: 'clip'|'delete', feature, area, areaLost }]
   */
  static takePrivate(claim, privateLand = [], protectedIds = []) {
    if (!claim || !privateLand.length) return [];
    const core = turf.buffer(claim, -RULES.DRIFT_TOLERANCE_M, { units: 'meters' });
    const changes = [];
    for (const p of privateLand) {
      if (!p.feature || protectedIds.includes(p.userId)) continue;
      // As on the map: overlap only within drift of the claim's border stays with the holder
      if (!core || !TerritoryLib.intersect(core, p.feature)) continue;
      const before = TerritoryLib.areaKm2(p.feature);
      const remaining = TerritoryLib.difference(p.feature, claim);
      const remainingArea = TerritoryLib.areaKm2(remaining);
      const keep = remainingArea > 0 && remainingArea >= RULES.MIN_REMNANT_KM2;
      const areaLost = before - (keep ? remainingArea : 0);
      if (areaLost <= 0) continue;
      changes.push({ id: p.id, userId: p.userId, teamId: p.teamId || null, action: keep ? 'clip' : 'delete',
        feature: keep ? remaining : null, area: keep ? remainingArea : 0, areaLost });
    }
    return changes;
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
   * @param {string|null} sharedWith - A teammate who shares the credit for the gain (SHARED_CREDIT of it)
   * @returns {Array} [{ teamId, userId, delta (km²), reason: 'gain'|'loss', territoryId }]
   *   Shared land's gains and losses are split between its owner and the players sharing it
   */
  static ledgerEntries(result, ownerId, territories, creditTeam, sharedWith = null) {
    const entries = [];
    const mergedArea = territories
      .filter(t => result.mergedIds.includes(t.id))
      .reduce((sum, t) => sum + TerritoryLib.areaKm2(t.feature), 0);
    const gain = result.area - mergedArea;
    if (gain > 0) {
      const share = sharedWith ? gain * SHARED_CREDIT : 0;
      entries.push({ teamId: creditTeam || null, userId: ownerId, delta: gain - share, reason: 'gain', territoryId: null });
      if (share) entries.push({ teamId: creditTeam || null, userId: sharedWith, delta: share, reason: 'gain', territoryId: null, shared: true });
    }

    for (const change of result.changes) {
      const lost = territories.find(t => t.id === change.id);
      if (change.areaLost > 0) {
        const before = change.area + change.areaLost;
        for (const { userId, area } of this.creditSplit({ userId: change.userId, area: before, credit: lost && lost.credit })) {
          const delta = -change.areaLost * (before > 0 ? area / before : 1);
          if (delta) entries.push({ teamId: (lost && lost.teamId) || null, userId, delta, reason: 'loss', territoryId: change.id });
        }
      }
    }
    return entries;
  }

  /**
   * Who a territory's area counts for: its owner, less what teammates share (credit, km²)
   * @param {Object} territory - { userId, area, credit: { userId: km² } | null }
   * @returns {Array} [{ userId, area }] owner first
   */
  static creditSplit(territory) {
    const area = territory.area || 0;
    const shares = Object.entries(territory.credit || {}).filter(([id, km2]) => id !== territory.userId && km2 > 0);
    const shared = Math.min(area, shares.reduce((sum, [, km2]) => sum + km2, 0));
    const scale = shared > 0 ? Math.min(1, area / shares.reduce((sum, [, km2]) => sum + km2, 0)) : 1;
    return [{ userId: territory.userId, area: area - shared }, ...shares.map(([userId, km2]) => ({ userId, area: km2 * scale }))];
  }
}

// A new player expanding a teammate's land gets this share of the credit; the teammate the rest
const SHARED_CREDIT = 0.5;

// Shared with the server (functions/), which loads these files as Node modules
export { ConflictResolver, SHARED_CREDIT };
