/**
 * Patch Quest claim engine: turns a finished activity into its outcome and
 * every database write it causes. Pure (no database access), so the server
 * (functions/index.js) applies the writes in one transaction, and tests.html can
 * test it directly.
 *
 * Quests are optional: questHooks (see quest-plugin.js) turn a claim and an activity into quest
 * events (flag captures, GPS markers reached). Without hooks the game runs without quests.
 */

import * as turf from '@turf/turf';
import { RULES, TerritoryLib } from './territory-lib.js';
import { ConflictResolver } from './conflict-resolver.js';
import { DEFAULT_CATEGORIES, categoryOf, minLoopKmOf } from './activity-categories.js';

// No quests: claims and activities produce no quest events
const NO_QUEST_HOOKS = {
  claimEvents: () => [],
  activityEvents: () => [],
  activityReports: () => []
};

const MIN_LEFTOVER_KM2 = 0.001;
// A change to a player's private land total, added to any other in the same claim
const addPrivateTotal = (writes, userId, km2) => {
  const row = writes.playerTotals[userId] || (writes.playerTotals[userId] = {});
  row.privateLandKm2 = (row.privateLandKm2 || 0) + km2;
};   // A claim with less than this left after cutting out teammates' land is rejected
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
   *   activity: { userId, userName, mode: 'gps'|'click'|'gpx', category, startedAt, finishedAt, points: [[lat, lng]],
   *               times: [ms], gpx: { name, fileName, trackId } | null, diagnostics, autoFinished, sessionId }
   *   territories: [{ id, userId, userName, teamId, area, credit, feature }]   (credit: { userId: km² } shared with teammates)
   *   players: { [userId]: { name, teamId } }
   *   quests: [quest]
   *   questHooks: { claimEvents(quests, feature, ownerId, teamId, at, activity), activityEvents(quests, activity, points, times),
   *                 activityReports(quests, activity, questEvents, ledger, points, times) }
   *   duplicateGpx: true if this GPX track was already uploaded by the player
   *   categories: the activity categories in use (activity-categories.js); the activity's category sets
   *               its speed limit
   *   privateZones: the player's privacy zones [{ lat, lng, radiusM, edge }]: land claimed inside them
   *                 counts for the player and their team but isn't shown to anyone else. edge is the
   *                 zone's hidden edge (JSON ring, identity privacy.js), which the land is cut along
   *   privateLand: the player's private land so far [feature] (so it isn't counted twice)
   *   othersPrivateLand: other players' private land [{ id, userId, teamId, feature, area }]: a claim
   *     takes rivals' private land like land on the map
   *   rivalClaims: claims by players from other teams at the same time [{ userId, feature }]: the
   *                ground they share is left for a runoff (writes.contested)
   *   newTerritoryId: ID to use for the new territory document
   *   now: ms
   * @returns {Object} { outcome, writes } where writes = {
   *   territory: { id, data } | null, privateLand: { data } | null,
   *   privateLandChanges: [{ id, action: 'clip'|'delete', geometry, area }], playerTotals, claimRecord, deleteTerritoryIds, updateTerritories: [{ id, geometry, area }],
   *   conflict, ledger: [entry], teamScores: [{ teamId, delta }], questEvents, activity, event }
   *
   * What every player can read (territory, activity, ledger, quest events) holds only IDs and what the
   * game shows or scores: no start times, durations, devices or sessions. Those go in the claim record
   * (server only: disputes and the organisers' player review); nicknames come from the player record.
   */
  static evaluate({ activity, territories, players, quests = [], questHooks = NO_QUEST_HOOKS, duplicateGpx = false, duplicateRoute = false,
    categories = DEFAULT_CATEGORIES, privateZones = [], privateLand = [], othersPrivateLand = [], rivalClaims = [], newTerritoryId,
    now = Date.now() }) {
    const category = categoryOf(activity.category, categories);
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
      territory: null, privateLand: null, privateLandChanges: [], playerTotals: {}, claimRecord: null, contested: null, deleteTerritoryIds: [], updateTerritories: [], conflict: null,
      ledger: [], teamScores: [], questEvents: [], questReports: [], activity: null, event: null
    };

    // --- Rules that void the activity before any claim ---
    let outcome = null;
    let voided = false;   // a replay or a bad clock: it doesn't count for quests either
    const durationMs = activity.finishedAt - activity.startedAt;
    if (points.length < 2) {
      outcome = { result: 'rejected', reason: 'No route was recorded' };
    } else if (timed && durationMs > RULES.TIME_LIMIT_HOURS * 3600e3) {
      outcome = { result: 'expired', reason: `Time limit exceeded - activity must complete within ${RULES.TIME_LIMIT_HOURS} hours` };
    } else if (mode === 'gpx' && duplicateGpx) {
      outcome = { result: 'rejected', reason: 'This GPX activity has already been uploaded' };
      voided = true;
    } else if (timed && duplicateRoute) {
      outcome = { result: 'rejected', reason: 'This exact route has already been claimed' };
      voided = true;
    } else if (timed && now - activity.finishedAt > RULES.GPX_MAX_AGE_HOURS * 3600e3) {
      outcome = { result: 'rejected', reason: `The activity finished more than ${RULES.GPX_MAX_AGE_HOURS} hours ago` };
      voided = true;
    } else if (timed && activity.finishedAt - now > RULES.MAX_CLOCK_AHEAD_MS) {
      outcome = { result: 'rejected', reason: 'The activity\'s times are in the future: check the device\'s clock' };
      voided = true;
    }

    // --- The claim ---
    if (!outcome) {
      outcome = this.claim({ activity, times, territories, players, quests, questHooks, teamOf, teammatesOf, category, privateZones, privateLand, othersPrivateLand, rivalClaims, newTerritoryId, now, writes });
    }

    // --- Activity record (distance for quests) and audit event ---
    const speed = timed && points.length >= 2 ? TerritoryLib.checkSpeed(points, times, category.maxSpeedMph) : null;
    const stats = TerritoryLib.routeStats(points, times);
    const counted = !voided && outcome.result !== 'expired' && outcome.result !== 'too_fast';

    if (points.length >= 2) {
      // Finish time and speed stay: quests count activities in their time window and can set a top speed
      writes.activity = {
        userId: playerId,
        teamId: teamOf(playerId),
        mode,
        category: category.id,
        distanceKm: stats.distanceKm,
        maxSpeedMph: speed ? speed.maxSpeedMph : null,
        timestamp: activity.finishedAt,
        outcome: outcome.result,
        territoryId: outcome.territoryId || null,
        gpxTrackId: activity.gpx ? activity.gpx.trackId : null,
        counted
      };
    }

    // Quest events from the activity itself (e.g. GPS markers reached), if it counts
    const markerTimes = times || points.map(() => activity.finishedAt);
    if (writes.activity && counted) {
      for (const event of questHooks.activityEvents(quests, writes.activity, points, markerTimes)) {
        writes.questEvents.push(event);
      }
    }
    // What it did for each quest running, for the audit log
    if (writes.activity) {
      writes.questReports = questHooks.activityReports(quests, writes.activity, writes.questEvents, writes.ledger, points, markerTimes);
    }
    // Markers reached (each counted once, however many times it was passed)
    outcome.markersReached = new Set(writes.questEvents.filter(e => e.kind === 'marker').map(e => `${e.questId}:${e.markerIndex}`)).size;
    outcome.loopsCompleted = writes.questEvents.filter(e => e.kind === 'loop').length;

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
      category: category.id,
      maxSpeedLimitMph: category.maxSpeedMph,
      minPerimeterKm: minLoopKmOf(category),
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

  static claim({ activity, times, territories, players, quests, questHooks, teamOf, teammatesOf, category, privateZones, privateLand,
    othersPrivateLand = [], rivalClaims, newTerritoryId, now, writes }) {
    const playerId = activity.userId;
    const plan = ConflictResolver.planClaim(activity.points, territories, playerId, teammatesOf(playerId), times,
      { maxSpeedMph: category.maxSpeedMph, category: category.label.toLowerCase(), minLoopKm: minLoopKmOf(category) });
    if (!plan.valid) {
      return { result: plan.tooFast ? 'too_fast' : 'rejected', reason: plan.errors.join(' | ') };
    }

    // Runoffs: ground a player from another team claimed at the same time is left as it was until a
    // runoff decides it (runoffs.js)
    const { rest, contested, rivals } = this.splitContested(plan.feature, rivalClaims);
    const contestedArea = contested ? TerritoryLib.areaKm2(contested) : 0;
    if (contested) writes.contested = { feature: contested, area: contestedArea, rivals };
    const runoffNote = `${contestedArea.toFixed(2)} km² was claimed at the same time by a player from another team: a runoff decides who gets it`;

    // Privacy zones: what falls inside the player's zones becomes their private land (counted, never
    // shown, but rivals can take it like any land); only the rest goes on the map. Inside the zone the
    // claim takes rival land like anywhere else (decided 24 Nov): the irregular hidden edge, and
    // never claiming the way to the first loop and back from the last, keep start and finish hidden
    const { shown, hidden } = rest ? this.splitPrivate(rest, privateZones, privateLand) : { shown: null, hidden: null };
    const privateArea = hidden ? TerritoryLib.areaKm2(hidden) : 0;
    const privateTeam = teamOf(playerId);
    const claimRecord = {
      claimedBy: playerId,
      kind: plan.kind,
      claimedArea: plan.area,
      privateArea,
      contestedArea,
      selfIntersecting: plan.selfIntersecting,
      mode: activity.mode,
      category: category.id,
      startedAt: activity.startedAt,
      finishedAt: activity.finishedAt,
      sessionId: activity.sessionId || null,
      // The device that recorded the claim, and whether its signature checked out
      deviceId: activity.deviceId || null,
      signature: activity.signature || 'unsigned',
      timestamp: now
    };
    const privateNote = `${privateArea.toFixed(2)} km² in your privacy zone (it counts for you${privateTeam ? ' and your team' : ''}, but isn't shown on the map)`;
    const keepPrivate = () => {
      if (privateArea < MIN_LEFTOVER_KM2) return;
      writes.privateLand = { data: { userId: playerId, teamId: privateTeam, geometry: TerritoryLib.serializeGeometry(hidden), area: privateArea, timestamp: now } };
      addPrivateTotal(writes, playerId, privateArea);
      writes.ledger.push({ teamId: privateTeam, userId: playerId, delta: privateArea, reason: 'private_gain', territoryId: null, claimedBy: playerId,
        timestamp: now, at: activity.finishedAt });
      if (privateTeam) writes.teamScores.push({ teamId: privateTeam, delta: privateArea });
    };

    const ownerId = plan.ownerId;
    const ownerName = ownerId === playerId
      ? activity.userName
      : ((players[ownerId] && players[ownerId].name) || plan.ownerName);
    const ownerTeam = teamOf(ownerId);
    const result = shown
      ? ConflictResolver.resolveClaim(shown, territories, ownerId, teammatesOf(ownerId), ownerTeam)
      : { claimArea: 0 };
    const nothingShown = { territoryId: null, kind: plan.kind, loopPerimeterKm: plan.perimeterKm, ownerId: playerId, ownerName: activity.userName,
      creditTeamId: privateTeam, claimArea: 0, privateArea, contestedArea, territoryArea: 0, mergedIds: [], takenFrom: [], flagsCaptured: 0 };
    if (result.claimArea < MIN_LEFTOVER_KM2) {
      if (privateArea < MIN_LEFTOVER_KM2) {
        if (contested) {
          writes.claimRecord = { ...claimRecord, territoryId: null, userId: playerId, teamId: privateTeam, type: 'runoff' };
          return { ...nothingShown, result: 'runoff', reason: `[Runoff] ${runoffNote}`, claimType: 'runoff' };
        }
        return { result: 'rejected', reason: hidden || !shown ? 'Nothing new to claim: this ground is already your private land' : 'Nothing left to claim after excluding teammates\' land' };
      }
      // All of it inside the player's privacy zones
      keepPrivate();
      const takenInside = this.takeInsideZone({ hidden, result, territories, othersPrivateLand,
        guard: [playerId, ...teammatesOf(playerId)], playerId, now, at: activity.finishedAt, writes });
      const takenNote = takenInside > 0 ? `, claiming ${takenInside.toFixed(2)} km² from rival teams` : '';
      writes.claimRecord = { ...claimRecord, territoryId: null, userId: playerId, teamId: privateTeam, type: 'private' };
      return { ...nothingShown, result: 'claimed', reason: `[Private] Claimed ${privateNote}${takenNote}${contested ? `; ${runoffNote}` : ''}`, claimType: 'private' };
    }
    keepPrivate();

    // Rivals' private land under the claim is taken too, and counted with the rest of what's taken
    const privateTaken = ConflictResolver.takePrivate(result.claim, othersPrivateLand, [ownerId, ...teammatesOf(ownerId)]);
    if (privateTaken.length && (result.type === 'isolated' || result.type === 'expansion')) result.type = 'breakthrough';
    this.writePrivateTakes(privateTaken, playerId, now, activity.finishedAt, writes);

    const sharedWith = plan.sharedWith && plan.sharedWith !== ownerId ? plan.sharedWith : null;
    const { captures, sharedGain } = this.writeClaim({ result, ownerId, claimantId: playerId, ownerTeam, kind: plan.kind, sharedWith,
      territories, quests, questHooks, newTerritoryId, now, at: activity.finishedAt, activity: { mode: activity.mode, category: category.id }, writes });
    writes.claimRecord = { ...claimRecord, territoryId: newTerritoryId, userId: ownerId, teamId: ownerTeam, type: result.type };

    const typeLabel = result.type.charAt(0).toUpperCase() + result.type.slice(1);
    let message = ownerId === playerId
      ? `[${typeLabel}] Claimed ${result.claimArea.toFixed(2)} km²`
      : `[${typeLabel}] Added ${result.claimArea.toFixed(2)} km² to ${ownerName}'s territory${sharedWith ? ` (you share the credit: ${sharedGain.toFixed(2)} km² counts for you)` : ''}`;
    if (result.claimArea < TerritoryLib.areaKm2(shown) - 0.005) message += ` (teammates' land excluded)`;
    // Inside the player's zones: rival land there is taken too (after the part on the map, as that changed it)
    const takenInside = this.takeInsideZone({ hidden, result, territories, othersPrivateLand: othersPrivateLand
      .map(p => privateTaken.find(c => c.id === p.id) ? { ...p, feature: privateTaken.find(c => c.id === p.id).feature } : p),
    guard: [playerId, ...teammatesOf(playerId)], playerId, now, at: activity.finishedAt, writes });
    const taken = [...result.changes, ...privateTaken].reduce((sum, c) => sum + c.areaLost, 0) + takenInside;
    if (taken > 0) message += `, claiming ${taken.toFixed(2)} km² from rival teams`;
    if (result.mergedIds.length > 0) message += ` - territory now ${result.area.toFixed(2)} km²`;
    if (plan.selfIntersecting) message += ' (crossovers: every enclosed pocket counted)';
    if (privateArea >= MIN_LEFTOVER_KM2) message += `, plus ${privateNote}`;
    if (contested) message += `. ${runoffNote}`;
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
      sharedArea: sharedGain,
      privateArea,
      contestedArea,
      territoryArea: result.area,
      mergedIds: result.mergedIds,
      takenFrom: result.changes.map(c => ({ userId: c.userId, territoryId: c.id, action: c.action, areaLost: c.areaLost })),
      flagsCaptured: captures.length
    };
  }

  /**
   * Rivals' private land taken by a claim: the holder's land, totals, ledger and team score
   */
  static writePrivateTakes(changes, claimantId, now, at, writes) {
    for (const change of changes) {
      const done = writes.privateLandChanges.findIndex(c => c.id === change.id);
      if (done >= 0) writes.privateLandChanges.splice(done, 1);   // taken again: this change follows the first
      writes.privateLandChanges.push({ id: change.id, action: change.action,
        geometry: change.feature ? TerritoryLib.serializeGeometry(change.feature) : null, area: change.area });
      addPrivateTotal(writes, change.userId, -change.areaLost);
      writes.ledger.push({ teamId: change.teamId, userId: change.userId, delta: -change.areaLost, reason: 'private_loss', territoryId: null,
        claimedBy: claimantId, timestamp: now, at });
      if (change.teamId) writes.teamScores.push({ teamId: change.teamId, delta: -change.areaLost });
    }
  }

  /**
   * The part of a claim inside the player's privacy zones takes rival land there, on the map and
   * private, like the rest of the claim. Runs after the part on the map, on the land as that left it.
   * @param {Object} hidden - The new private land (or null)
   * @param {Object} result - The resolved part on the map (resolveClaim), or { claimArea: 0 }
   * @param {Array} guard - The player and their teammates, whose land is never taken
   * @returns {number} km² taken
   */
  static takeInsideZone({ hidden, result, territories, othersPrivateLand, guard, playerId, now, at, writes }) {
    if (!hidden || TerritoryLib.areaKm2(hidden) < MIN_LEFTOVER_KM2) return 0;
    // The map after the part of the claim that's shown
    const shownChanges = new Map((result.changes || []).map(c => [c.id, c]));
    const merged = new Set(result.mergedIds || []);
    const current = territories
      .filter(t => t.feature && !merged.has(t.id) && !(shownChanges.has(t.id) && shownChanges.get(t.id).action === 'delete'))
      .map(t => (shownChanges.has(t.id) ? { ...t, feature: shownChanges.get(t.id).feature } : t));
    const mapTaken = ConflictResolver.takePrivate(hidden, current, guard);
    for (const change of mapTaken) {
      const original = territories.find(t => t.id === change.id);
      const originalArea = (original && original.area) || TerritoryLib.areaKm2(original.feature);
      const before = change.area + change.areaLost;
      const scaled = ratio => (original && original.credit
        ? Object.fromEntries(Object.entries(original.credit).map(([id, km2]) => [id, km2 * ratio])) : null);
      // One write per territory: replace what the shown part wrote for it
      const updated = writes.updateTerritories.findIndex(u => u.id === change.id);
      if (updated >= 0) writes.updateTerritories.splice(updated, 1);
      if (change.action === 'delete') {
        writes.deleteTerritoryIds.push(change.id);
      } else {
        const credit = scaled(originalArea > 0 ? change.area / originalArea : 1);
        writes.updateTerritories.push({ id: change.id, geometry: TerritoryLib.serializeGeometry(change.feature), area: change.area, ...(credit ? { credit } : {}) });
      }
      // The holder (and those sharing its credit) lose it, for the team it was won for
      const split = ConflictResolver.creditSplit({ userId: change.userId, area: before, credit: scaled(originalArea > 0 ? before / originalArea : 1) });
      for (const { userId, area } of split) {
        const delta = -change.areaLost * (before > 0 ? area / before : 1);
        if (!delta) continue;
        writes.ledger.push({ teamId: change.teamId, userId, delta, reason: 'loss', territoryId: change.id, claimedBy: playerId, timestamp: now, at });
        if (change.teamId) writes.teamScores.push({ teamId: change.teamId, delta });
      }
    }
    const privateTaken = ConflictResolver.takePrivate(hidden, othersPrivateLand, guard);
    this.writePrivateTakes(privateTaken, playerId, now, at, writes);
    return [...mapTaken, ...privateTaken].reduce((sum, c) => sum + c.areaLost, 0);
  }

  /**
   * The writes for a resolved claim: the new territory (with any shared credit), merged and
   * clipped territories, the conflict, ledger, team scores and flag captures. `at` is when the land
   * was won (the activity's finish), which quests count by; `now` is when the server processed it
   * @returns {Object} { captures, sharedGain }
   */
  static writeClaim({ result, ownerId, claimantId, ownerTeam, kind, sharedWith = null, territories, quests, questHooks, newTerritoryId, now,
    at = now, activity = null, writes }) {
    const entries = ConflictResolver.ledgerEntries(result, ownerId, territories, ownerTeam, sharedWith);
    // Flags count only for quests whose rules count the activity that won the land (its mode and category)
    const captures = questHooks.claimEvents(quests, result.feature, ownerId, ownerTeam, at, activity);

    // Shared credit: what merged territories carried, plus the claimant's share of this expansion
    const credit = {};
    for (const t of territories.filter(x => result.mergedIds.includes(x.id))) {
      for (const [id, km2] of Object.entries(t.credit || {})) credit[id] = (credit[id] || 0) + km2;
    }
    const sharedGain = entries.filter(e => e.shared).reduce((sum, e) => sum + e.delta, 0);
    if (sharedWith && sharedGain > 0) credit[sharedWith] = (credit[sharedWith] || 0) + sharedGain;

    writes.territory = {
      id: newTerritoryId,
      data: {
        userId: ownerId,
        claimedBy: claimantId,
        teamId: ownerTeam,
        geometry: TerritoryLib.serializeGeometry(result.feature),
        area: result.area,
        kind,
        type: result.type,
        timestamp: now,
        ...(Object.keys(credit).length ? { credit, creditIds: Object.keys(credit) } : {})
      }
    };
    writes.deleteTerritoryIds.push(...result.mergedIds);
    for (const change of result.changes) {
      if (change.action === 'delete') {
        writes.deleteTerritoryIds.push(change.id);
      } else {
        // Shared credit shrinks with the land
        const before = territories.find(t => t.id === change.id);
        const scale = change.area / (change.area + change.areaLost);
        const shrunk = before && before.credit ? Object.fromEntries(Object.entries(before.credit).map(([id, km2]) => [id, km2 * scale])) : null;
        writes.updateTerritories.push({ id: change.id, geometry: TerritoryLib.serializeGeometry(change.feature), area: change.area, ...(shrunk ? { credit: shrunk } : {}) });
      }
    }

    if (result.changes.length > 0 || result.mergedIds.length > 0) {
      writes.conflict = {
        territoryId: newTerritoryId,
        userId: ownerId,
        claimedBy: claimantId,
        type: result.type,
        timestamp: now,
        mergedIds: result.mergedIds,
        actions: result.changes.map(c => ({ action: c.action, territoryId: c.id, from: c.userId, areaLost: c.areaLost }))
      };
    }

    // Ledger: every gain and loss per player and the team the land counts for; team score is its running total
    for (const entry of entries) {
      writes.ledger.push({ ...entry, territoryId: entry.territoryId || newTerritoryId, claimedBy: claimantId, timestamp: now, at });
      if (entry.teamId) writes.teamScores.push({ teamId: entry.teamId, delta: entry.delta });
    }
    for (const capture of captures) {
      writes.questEvents.push({ ...capture, territoryId: newTerritoryId, claimedBy: claimantId, processedAt: now });
    }
    return { captures, sharedGain };
  }

  /**
   * A runoff's winner gets the contested ground: claimed like any other land (taking it from
   * whoever holds it now, except teammates), for the team they're on
   * @returns {Object} { outcome: { result: 'claimed' | 'rejected', territoryId, claimArea }, writes }
   */
  static award({ feature, winnerId, territories, players, quests = [], questHooks = NO_QUEST_HOOKS, newTerritoryId, now = Date.now() }) {
    const writes = {
      territory: null, privateLand: null, playerTotals: {}, claimRecord: null, deleteTerritoryIds: [], updateTerritories: [], conflict: null,
      ledger: [], teamScores: [], questEvents: [], activity: null, event: null
    };
    const team = (players[winnerId] && players[winnerId].teamId) || null;
    const teammates = team ? Object.keys(players).filter(id => id !== winnerId && players[id].teamId === team) : [];
    const result = ConflictResolver.resolveClaim(feature, territories, winnerId, teammates, team);
    if (result.claimArea < MIN_LEFTOVER_KM2) return { outcome: { result: 'rejected', territoryId: null, claimArea: 0 }, writes };
    this.writeClaim({ result, ownerId: winnerId, claimantId: winnerId, ownerTeam: team, kind: 'runoff', territories, quests, questHooks, newTerritoryId, now, writes });
    return { outcome: { result: 'claimed', territoryId: newTerritoryId, claimArea: result.claimArea, teamId: team }, writes };
  }

  /**
   * Take out of a claim the ground rival players (other teams) claimed at the same time
   * @param {Array} rivalClaims - [{ userId, sessionId, feature }]
   * @returns {Object} { rest: the claim without it (or null), contested: the shared ground (or null),
   *   rivals: [{ userId, sessionId }] whose claims overlap it }
   */
  static splitContested(feature, rivalClaims = []) {
    const overlaps = rivalClaims.map(r => ({ rival: r, shared: r.feature && TerritoryLib.intersect(feature, r.feature) }))
      .filter(o => o.shared && TerritoryLib.areaKm2(o.shared) >= MIN_LEFTOVER_KM2);
    if (!overlaps.length) return { rest: feature, contested: null, rivals: [] };
    const contested = TerritoryLib.unionAll(overlaps.map(o => o.shared));
    const rest = TerritoryLib.difference(feature, contested);
    return {
      rest: rest && TerritoryLib.areaKm2(rest) >= MIN_LEFTOVER_KM2 ? rest : null,
      contested,
      rivals: overlaps.map(o => ({ userId: o.rival.userId, sessionId: o.rival.sessionId || null }))
    };
  }

  /**
   * The ground a privacy zone hides: up to its hidden edge, or its circle for a zone without one
   */
  static zoneArea(zone) {
    if (zone.edge) return turf.polygon([typeof zone.edge === 'string' ? JSON.parse(zone.edge) : zone.edge]);
    return turf.circle([zone.lng, zone.lat], zone.radiusM, { units: 'meters', steps: 64 });
  }

  /**
   * Split a claim by the player's privacy zones (each up to its hidden edge)
   * @returns {Object} { shown: the part outside every zone (or null), hidden: the new private land
   *   inside them, less what's already the player's private land (or null) }
   */
  static splitPrivate(feature, zones = [], privateLand = []) {
    if (!zones.length) return { shown: feature, hidden: null };
    const area = TerritoryLib.unionAll(zones.map(z => this.zoneArea(z)));
    if (!TerritoryLib.intersect(feature, area)) return { shown: feature, hidden: null };
    let hidden = TerritoryLib.intersect(feature, area);
    if (hidden && privateLand.length) hidden = TerritoryLib.difference(hidden, TerritoryLib.unionAll(privateLand));
    return { shown: TerritoryLib.difference(feature, area), hidden };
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
