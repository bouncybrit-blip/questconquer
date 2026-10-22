/**
 * Territory Conquest claim engine: turns a finished activity into its outcome and
 * every database write it causes. Pure (no database access), so the server
 * (functions/index.js) applies the writes in one transaction, and tests.html can
 * test it directly.
 *
 * Quests are optional: questHooks (see quest-plugin.js) turn a claim and an activity into quest
 * events (flag captures, GPS markers reached). Without hooks the game runs without quests.
 */

import { RULES, TerritoryLib } from './territory-lib.js';
import { ConflictResolver } from './conflict-resolver.js';

// No quests: claims and activities produce no quest events
const NO_QUEST_HOOKS = {
  claimEvents: () => [],
  activityEvents: () => []
};

const MIN_LEFTOVER_KM2 = 0.001;   // A claim with less than this left after cutting out teammates' land is rejected
// GPS diagnostics a device may send with an activity (app.js gpsDiagnostics), and their types
const DIAGNOSTIC_FIELDS = {
  gpsFixes: 'number', gpsDiscardedInaccurate: 'number', gpsDiscardedStill: 'number', gpsWorstAccuracyM: 'number',
  gpsErrors: 'number', gpsLastError: 'text', backgroundCount: 'number', backgroundS: 'number',
  gpsLowAccuracyUsed: 'number', gpsWatchRestarts: 'number', wakeLock: 'text',
  // The app's native recorder (apps/web/src/native.js) and how its batches went
  recorder: 'text', nativeFixes: 'number', nativeBackgroundFixes: 'number', appBackgrounds: 'number',
  memoryWarnings: 'number', maxBacklog: 'number', slowestBatchMs: 'number', chunksUploaded: 'number', appRestarts: 'number'
};

class ClaimEngine {
  /**
   * @param {Object} input
   *   activity: { userId, userName, mode: 'gps'|'click'|'gpx', startedAt, finishedAt, points: [[lat, lng]],
   *               times: [ms], gpx: { name, fileName, trackId } | null, diagnostics, autoFinished, sessionId }
   *   territories: [{ id, userId, userName, teamId, feature }]
   *   players: { [userId]: { name, teamId } }
   *   quests: [quest]
   *   questHooks: { claimEvents(quests, feature, ownerId, teamId, now), activityEvents(quests, activity, points, times) }
   *   duplicateGpx: true if this GPX track was already uploaded by the player
   *   newTerritoryId: ID to use for the new territory document
   *   now: ms
   * @returns {Object} { outcome, writes } where writes = {
   *   territory: { id, data } | null, deleteTerritoryIds, updateTerritories: [{ id, geometry, area }],
   *   conflict, ledger: [entry], teamScores: [{ teamId, delta }], questEvents, activity, event }
   */
  static evaluate({ activity, territories, players, quests = [], questHooks = NO_QUEST_HOOKS, duplicateGpx = false, newTerritoryId, now = Date.now() }) {
    const { points, mode } = activity;
    const timed = mode !== 'click';
    const times = timed ? activity.times : null;
    const playerId = activity.userId;
    const teamOf = id => (players[id] && players[id].teamId) || null;
    const teammatesOf = (id) => {
      const team = teamOf(id);
      return team ? Object.keys(players).filter(other => other !== id && players[other].teamId === team) : [];
    };

    const writes = {
      territory: null, deleteTerritoryIds: [], updateTerritories: [], conflict: null,
      ledger: [], teamScores: [], questEvents: [], activity: null, event: null
    };

    // --- Rules that void the activity before any claim ---
    let outcome = null;
    const durationMs = activity.finishedAt - activity.startedAt;
    if (points.length < 2) {
      outcome = { result: 'rejected', reason: 'No route was recorded' };
    } else if (timed && durationMs > RULES.TIME_LIMIT_HOURS * 3600e3) {
      outcome = { result: 'expired', reason: `Time limit exceeded - activity must complete within ${RULES.TIME_LIMIT_HOURS} hours` };
    } else if (mode === 'gpx' && duplicateGpx) {
      outcome = { result: 'rejected', reason: 'This GPX activity has already been uploaded' };
    } else if (mode === 'gpx' && now - activity.finishedAt > RULES.GPX_MAX_AGE_HOURS * 3600e3) {
      outcome = { result: 'rejected', reason: `GPX activity finished more than ${RULES.GPX_MAX_AGE_HOURS} hours ago` };
    }

    // --- The claim ---
    if (!outcome) {
      outcome = this.claim({ activity, times, territories, players, quests, questHooks, teamOf, teammatesOf, newTerritoryId, now, writes });
    }

    // --- Activity record (distance for quests) and audit event ---
    const speed = timed && points.length >= 2 ? TerritoryLib.checkSpeed(points, times) : null;
    const stats = TerritoryLib.routeStats(points, times);
    const counted = outcome.result !== 'expired' && outcome.result !== 'too_fast';

    if (points.length >= 2) {
      writes.activity = {
        userId: playerId,
        userName: activity.userName,
        teamId: teamOf(playerId),
        mode,
        distanceKm: stats.distanceKm,
        maxSpeedMph: speed ? speed.maxSpeedMph : null,
        durationS: Math.round(durationMs / 1000),
        startTime: activity.startedAt,
        timestamp: activity.finishedAt,
        outcome: outcome.result,
        territoryId: outcome.territoryId || null,
        gpxTrackId: activity.gpx ? activity.gpx.trackId : null,
        sessionId: activity.sessionId || null,
        deviceId: activity.deviceId || null,
        signature: activity.signature || 'unsigned',
        counted
      };
    }

    // Quest events from the activity itself (e.g. GPS markers reached), if it counts
    if (writes.activity && counted) {
      const markerTimes = times || points.map(() => activity.finishedAt);
      for (const event of questHooks.activityEvents(quests, writes.activity, points, markerTimes)) {
        writes.questEvents.push({ ...event, sessionId: activity.sessionId || null, deviceId: activity.deviceId || null });
      }
    }
    outcome.markersReached = writes.questEvents.filter(e => e.kind === 'marker').length;

    writes.event = {
      // The device's GPS diagnostics first, so nothing the server sets below can be overwritten
      ...this.cleanDiagnostics(activity.diagnostics),
      type: 'activity_finish',
      userId: playerId,
      userName: activity.userName,
      teamId: teamOf(playerId),
      timestamp: now,
      sessionId: activity.sessionId || null,
      deviceId: activity.deviceId || null,
      signature: activity.signature || 'unsigned',
      autoFinished: Boolean(activity.autoFinished),
      mode,
      minPerimeterKm: RULES.MIN_PERIMETER_KM,
      ...outcome,
      points: points.length,
      distanceKm: stats.distanceKm,
      durationS: Math.round(durationMs / 1000),
      maxSpeedMph: speed ? speed.maxSpeedMph : null,
      largestGapS: stats.largestGapS,
      gapsOver60s: stats.gapsOver60s,
      endToStartM: stats.endToStartM,
      gpxName: activity.gpx ? activity.gpx.name : null,
      fileName: activity.gpx ? activity.gpx.fileName : null,
      device: activity.device || null,
      route: points.length >= 2 ? this.routeForLog(points) : null
    };

    return { outcome, writes };
  }

  static claim({ activity, times, territories, players, quests, questHooks, teamOf, teammatesOf, newTerritoryId, now, writes }) {
    const playerId = activity.userId;
    const plan = ConflictResolver.planClaim(activity.points, territories, playerId, teammatesOf(playerId), times);
    if (!plan.valid) {
      return { result: plan.tooFast ? 'too_fast' : 'rejected', reason: plan.errors.join(' | ') };
    }

    const ownerId = plan.ownerId;
    const ownerName = ownerId === playerId
      ? activity.userName
      : ((players[ownerId] && players[ownerId].name) || plan.ownerName);
    const ownerTeam = teamOf(ownerId);
    const result = ConflictResolver.resolveClaim(plan.feature, territories, ownerId, teammatesOf(ownerId), ownerTeam);
    if (result.claimArea < MIN_LEFTOVER_KM2) {
      return { result: 'rejected', reason: 'Nothing left to claim after excluding teammates\' land' };
    }

    const entries = ConflictResolver.ledgerEntries(result, ownerId, territories, ownerTeam);
    const captures = questHooks.claimEvents(quests, result.feature, ownerId, ownerTeam, now);

    writes.territory = {
      id: newTerritoryId,
      data: {
        userId: ownerId,
        userName: ownerName,
        claimedBy: playerId,
        teamId: ownerTeam,
        geometry: TerritoryLib.serializeGeometry(result.feature),
        area: result.area,
        claimedArea: plan.area,
        kind: plan.kind,
        type: result.type,
        selfIntersecting: plan.selfIntersecting,
        mode: activity.mode,
        startTime: activity.startedAt,
        sessionId: activity.sessionId || null,
        // The device that recorded the claim, and whether its signature checked out (for disputes)
        deviceId: activity.deviceId || null,
        signature: activity.signature || 'unsigned',
        timestamp: now,
        createdAt: new Date(now).toISOString()
      }
    };
    writes.deleteTerritoryIds.push(...result.mergedIds);
    for (const change of result.changes) {
      if (change.action === 'delete') {
        writes.deleteTerritoryIds.push(change.id);
      } else {
        writes.updateTerritories.push({ id: change.id, geometry: TerritoryLib.serializeGeometry(change.feature), area: change.area });
      }
    }

    if (result.changes.length > 0 || result.mergedIds.length > 0) {
      writes.conflict = {
        territoryId: newTerritoryId,
        userId: ownerId,
        claimedBy: playerId,
        type: result.type,
        timestamp: now,
        mergedIds: result.mergedIds,
        actions: result.changes.map(c => ({ action: c.action, territoryId: c.id, from: c.userId, areaLost: c.areaLost }))
      };
    }

    // Ledger: every gain and loss per player and the team the land counts for; team score is its running total
    for (const entry of entries) {
      writes.ledger.push({ ...entry, territoryId: entry.territoryId || newTerritoryId, claimedBy: playerId, timestamp: now });
      if (entry.teamId) writes.teamScores.push({ teamId: entry.teamId, delta: entry.delta });
    }
    for (const capture of captures) {
      writes.questEvents.push({ ...capture, territoryId: newTerritoryId, claimedBy: playerId, deviceId: activity.deviceId || null });
    }

    const typeLabel = result.type.charAt(0).toUpperCase() + result.type.slice(1);
    let message = ownerId === playerId
      ? `[${typeLabel}] Claimed ${result.claimArea.toFixed(2)} km²`
      : `[${typeLabel}] Added ${result.claimArea.toFixed(2)} km² to ${ownerName}'s territory`;
    if (result.claimArea < plan.area - 0.005) message += ` (teammates' land excluded)`;
    const taken = result.changes.reduce((sum, c) => sum + c.areaLost, 0);
    if (taken > 0) message += `, taking ${taken.toFixed(2)} km² from other teams' land`;
    if (result.mergedIds.length > 0) message += ` - territory now ${result.area.toFixed(2)} km²`;
    if (plan.selfIntersecting) message += ' (crossovers: every enclosed pocket counted)';
    if (captures.length > 0) message += ` 🚩 Holding ${captures.length} flag${captures.length > 1 ? 's' : ''}!`;

    return {
      result: 'claimed',
      reason: message,
      territoryId: newTerritoryId,
      kind: plan.kind,
      claimType: result.type,
      loopPerimeterKm: plan.perimeterKm,
      ownerId,
      ownerName,
      creditTeamId: ownerTeam,
      claimArea: result.claimArea,
      territoryArea: result.area,
      mergedIds: result.mergedIds,
      takenFrom: result.changes.map(c => ({ userId: c.userId, territoryId: c.id, action: c.action, areaLost: c.areaLost })),
      flagsCaptured: captures.length
    };
  }

  /**
   * The GPS diagnostics a device sends with a finished activity (shown on the audit page). They
   * come from the player's device, so only these keys are kept, as numbers, true/false or short text.
   */
  static cleanDiagnostics(diagnostics) {
    const out = {};
    if (!diagnostics || typeof diagnostics !== 'object') return out;
    for (const [key, type] of Object.entries(DIAGNOSTIC_FIELDS)) {
      const value = diagnostics[key];
      if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) out[key] = value;
      else if (type === 'boolean' && typeof value === 'boolean') out[key] = value;
      else if (type === 'text' && typeof value === 'string') out[key] = value.slice(0, 200);
    }
    return out;
  }

  // Simplified route for the audit map: [lng, lat] at ~10cm precision
  static routeForLog(points) {
    return JSON.stringify(TerritoryLib.simplifyRoute(points).map(([lat, lng]) => [+lng.toFixed(6), +lat.toFixed(6)]));
  }
}

export { ClaimEngine, MIN_LEFTOVER_KM2, NO_QUEST_HOOKS };
