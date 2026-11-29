/**
 * Territory service (server): turns finished activities into territory claims.
 *
 * Players' devices only record GPS and upload it: each activity is a document in `sessions`,
 * with the route uploaded in batches to `sessions/{id}/chunks`. When the player finishes
 * (status → 'finished'), processSession loads the whole route, applies the game rules
 * (ClaimEngine, the same code the app uses) and writes the claim and everything it affects in
 * one transaction. finishStaleSessions finishes activities whose device stopped sending data,
 * and retries finished activities the server hasn't processed.
 *
 * Uses the identity service for players and teams (and the team land score), and, optionally,
 * the quest service: quest events from claims and activities, and the records quests read
 * (questRecordSources: activities, ledger, territories).
 *
 * Storage: territories, ledger, activities, conflicts, sessions (+ chunks), settings/game; server only:
 * claimRecords (how each piece of land was won: activity times, device, signature) and privateLand
 * (land won inside a player's privacy zones: counted, never shown to other players).
 *
 * Runoffs (runoffs.js): players from different teams who claim the same ground at the same time
 * (activities overlapping in time, finishing within RUNOFF_WINDOW_MS) don't get that ground: each
 * claim leaves it out, and runoffs/{id} (readable by its players) holds it until a runoff event,
 * picked at random, decides who gets it (resolveRunoffs). A finished activity is processed only once
 * the window has passed, so players finishing together see each other.
 *
 * Privacy: what every player can read holds only IDs (player, team, territory) and what the game shows
 * or scores. Nicknames come from the player record; times, devices and sessions stay in claimRecords.
 */

import { clean } from '@questconquer/platform';
import { RULES, TerritoryLib } from './territory-lib.js';
import crypto from 'node:crypto';
import { ClaimEngine, NO_QUEST_HOOKS } from './claim-engine.js';
import { territoryQuestHooks } from './quest-plugin.js';
import { routeText } from './route-signature.js';
import { activityCategories, categoryOf, minLoopKmOf } from './activity-categories.js';
import { claimPatches, teamPatches, maxPatchesPerActivity, rarestFirst } from './patches.js';
import { ConflictResolver } from './conflict-resolver.js';
import { RUNOFF_WINDOW_MS, runoffEvents, runoffResult, runoffWinner, isBetter } from './runoffs.js';

const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;
const STALE_SESSION_MS = 60 * 60 * 1000;    // No data from the device for an hour: finish the activity with what was received…
// …except the iPhone app's: it records natively while the phone is locked, and may upload nothing until it's
// unlocked, so it's only given up on once the activity's time limit (8 hours) has passed, plus an hour
const NATIVE_GRACE_MS = (RULES.TIME_LIMIT_HOURS + 1) * 60 * 60 * 1000;
const UNPROCESSED_MS = 5 * 60 * 1000;       // Finished but not picked up after 5 minutes: process it now
const UPLOAD_GRACE_MS = 15 * 1000;          // After the runoff window, a little longer for the last uploads
const STUCK_PROCESSING_MS = 15 * 60 * 1000; // Processing for 15 minutes means the run died: retry it
const ACTIVITY_LIMIT = { max: 30, windowMs: 60 * 60 * 1000 };   // Activities one player can have processed in an hour

// What a route is, whenever it says it happened: the same points again are a replay, since two real
// recordings never match exactly (a hash, so the record says nothing about where it went)
function routeKeyOf(points) {
  const rounded = points.map(([lat, lng]) => `${lat.toFixed(6)},${lng.toFixed(6)}`).join(';');
  return crypto.createHash('sha256').update(rounded).digest('hex');
}

/**
 * @param {Object} deps
 *   db: Firestore (admin), FieldValue
 *   identity: { getPlayer(userId), getPlayers(), addTotals(tx, totals), isSuspended(userId), privacyZones(userId) }
 *   quests: { allQuests(), questsForClaims(), recordEvents(tx, events) } or null to run without quests
 *   audit: { log(event) }
 *   patches: the patch service (quest engine), for loop and team land patches, or null
 *   rateLimits: { allow(key, { max, windowMs }) } or null
 *   logger: { info, warn, error } (optional)
 *   sleep(ms), random(): replaceable in tests (waiting for simultaneous finishes; picking runoff events)
 */
function createTerritoryService({ db, FieldValue, identity, quests = null, audit, patches = null, rateLimits = null, logger = console,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), random = Math.random }) {
  const questHooks = quests ? territoryQuestHooks : NO_QUEST_HOOKS;

  // Game settings (organisers change them on the admin page)
  async function gameSettings() {
    const doc = await db.collection('settings').doc('game').get();
    return doc.exists ? doc.data() : {};
  }

  // Organiser settings (e.g. minimum loop perimeter) apply to every claim
  async function applySettings() {
    const km = Number((await gameSettings()).minPerimeterKm);
    RULES.MIN_PERIMETER_KM = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
  }

  function readTerritory(doc) {
    const data = doc.data();
    let feature = null;
    try {
      feature = TerritoryLib.deserializeTerritory(data);
    } catch (error) {
      logger.warn('Skipping territory with invalid geometry', { id: doc.id });
    }
    return feature ? { id: doc.id, userId: data.userId, teamId: data.teamId || null, area: data.area, credit: data.credit || null, feature } : null;
  }

  // --- Finished sessions → claims ---

  // For the Firestore trigger on sessions/{id}
  async function onSessionWritten(sessionId, before, after) {
    if (!after || after.status !== 'finished' || (before && before.status === 'finished')) return;
    await processSession(sessionId);
  }

  async function processSession(sessionId) {
    const sessionRef = db.collection('sessions').doc(sessionId);

    // Take the job: only one run per session, even if the trigger fires twice
    const session = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists || snap.data().status !== 'finished') return null;
      tx.update(sessionRef, { status: 'processing', processingAt: Date.now() });
      return snap.data();
    });
    if (!session) return;

    // A suspended player's activities don't claim land
    if (identity.isSuspended && await identity.isSuspended(session.userId)) {
      const result = { result: 'rejected', reason: 'This account is suspended' };
      await sessionRef.update({ status: 'done', result, processedAt: Date.now() });
      await audit.log({ type: 'activity_finish', sessionId, userId: session.userId, mode: session.mode, ...result });
      return;
    }

    try {
      // Nothing an unverified account does affects anyone: it can record, but nothing claims or counts
      if (identity.isVerified && !(await identity.isVerified(session.userId))) {
        const result = { result: 'rejected', reason: 'Verify your email to claim land and count for quests', needsVerification: true };
        await sessionRef.update({ status: 'done', result, processedAt: Date.now() });
        await audit.log({ type: 'activity_finish', sessionId, userId: session.userId, mode: session.mode, ...result });
        return;
      }
      // Each activity reads the whole map, so one player can't send them without limit (organisers' test drawings aside)
      if (rateLimits && session.mode !== 'click' && !(await rateLimits.allow(`activity:${session.userId}`, ACTIVITY_LIMIT))) {
        const result = { result: 'rejected', reason: `No more than ${ACTIVITY_LIMIT.max} activities an hour` };
        await sessionRef.update({ status: 'done', result, processedAt: Date.now() });
        await audit.log({ type: 'activity_finish', sessionId, userId: session.userId, mode: session.mode, ...result });
        return;
      }

      // Wait until anyone finishing at the same time has had a chance to upload, so a runoff is spotted
      // (test-mode drawings don't wait). The device sets finishedAt, so the wait is never longer than this
      const finishedAt = session.finishedAt || session.lastActivityAt || 0;
      const wait = Math.min(finishedAt + RUNOFF_WINDOW_MS + UPLOAD_GRACE_MS - Date.now(), RUNOFF_WINDOW_MS + UPLOAD_GRACE_MS);
      if (wait > 0 && session.mode !== 'click' && !session.autoFinished) await sleep(wait);

      const { points, times } = await loadRoute(sessionRef);
      const timed = session.mode !== 'click';
      const badRoute = points.length > RULES.MAX_ROUTE_POINTS ? 'This route has too many points'
        : timed && times.some(t => !Number.isFinite(t)) ? 'This route has readings without a time' : null;
      if (badRoute) {
        const result = { result: 'rejected', reason: badRoute };
        await sessionRef.update({ status: 'done', result, processedAt: Date.now() });
        await audit.log({ type: 'activity_finish', sessionId, userId: session.userId, mode: session.mode, ...result });
        return;
      }
      await applySettings();
      // Which device recorded it, and does its signature match the route as stored?
      const signature = session.importSource === 'strava' ? 'strava'
        : identity.verifyActivitySignature
          ? await identity.verifyActivitySignature({
            deviceId: session.deviceId, userId: session.userId, signature: session.signature,
            text: routeText({ sessionId, userId: session.userId, mode: session.mode, startedAt: session.startedAt, finishedAt: session.finishedAt, points, times })
          })
          : 'unsigned';
      const [players, questList, privateZones, settings] = await Promise.all([
        identity.getPlayers(), quests ? (quests.questsForClaims || quests.allQuests)() : [],
        identity.privacyZones ? identity.privacyZones(session.userId) : [],
        gameSettings()
      ]);

      let duplicateGpx = false;
      if (session.mode === 'gpx' && session.gpx && session.gpx.trackId) {
        const dupes = await db.collection('activities')
          .where('userId', '==', session.userId)
          .where('gpxTrackId', '==', session.gpx.trackId)
          .limit(1).get();
        duplicateGpx = !dupes.empty;
      }

      const activity = {
        sessionId,
        userId: session.userId,
        // The nickname the server holds (checked against the name rules), not what the device sent
        userName: (players[session.userId] && players[session.userId].name) || null,
        mode: session.mode,
        category: session.category || null,
        // A timed activity's start and finish come from its route, not from what the device says about them
        startedAt: timed && times.length ? times.reduce((a, b) => Math.min(a, b)) : session.startedAt,
        finishedAt: timed && times.length ? times.reduce((a, b) => Math.max(a, b)) : session.finishedAt || session.lastActivityAt || Date.now(),
        points,
        times,
        gpx: session.gpx || null,
        diagnostics: session.diagnostics || null,
        autoFinished: Boolean(session.autoFinished),
        device: session.device || null,
        deviceId: session.deviceId || null,
        signature
      };
      const categories = activityCategories(settings);
      const rivalClaims = await findRivalClaims(sessionId, { ...session, startedAt: activity.startedAt, finishedAt: activity.finishedAt }, players, categories);
      const routeRef = timed && points.length >= 2 ? db.collection('routeKeys').doc(routeKeyOf(points)) : null;

      const outcome = await db.runTransaction(async (tx) => {
        // Read every territory inside the transaction, so a claim always works from the latest map
        const territorySnap = await tx.get(db.collection('territories'));
        const territories = territorySnap.docs.map(readTerritory).filter(Boolean)
          .map(t => ({ ...t, userName: (players[t.userId] && players[t.userId].name) || null }));
        // Private land: the player's own (so it isn't counted twice) and everyone else's (a claim
        // takes rivals' private land like land on the map)
        const allPrivate = (await tx.get(db.collection('privateLand'))).docs.map(doc => {
          const data = doc.data();
          const parsed = TerritoryLib.deserializeTerritory(data);
          return parsed && { id: doc.id, userId: data.userId, teamId: data.teamId || null, feature: parsed, area: data.area || 0 };
        }).filter(Boolean);
        const privateLand = allPrivate.filter(p => p.userId === session.userId).map(p => p.feature);
        const othersPrivateLand = allPrivate.filter(p => p.userId !== session.userId);

        // A runoff one of the rivals already started, to join (read before any write)
        const runoffRefs = rivalClaims.length
          ? [...rivalClaims.map(r => r.sessionId), sessionId].map(id => db.collection('runoffs').doc(`runoff-${id}`)) : [];
        const runoffSnaps = await Promise.all(runoffRefs.map(ref => tx.get(ref)));

        const duplicateRoute = routeRef ? (await tx.get(routeRef)).exists : false;

        const newTerritoryRef = db.collection('territories').doc();
        const now = Date.now();
        const { outcome, writes } = ClaimEngine.evaluate({
          activity, territories, players, quests: questList, questHooks, duplicateGpx, duplicateRoute, privateZones, privateLand,
          othersPrivateLand, categories, rivalClaims, newTerritoryId: newTerritoryRef.id, now
        });
        applyWrites(tx, writes, newTerritoryRef, sessionId);
        if (routeRef && writes.activity && writes.activity.counted) tx.set(routeRef, { at: now });
        if (writes.contested) {
          outcome.runoff = startRunoff(tx, { sessionId, userId: session.userId, players, settings, contested: writes.contested, runoffSnaps, now });
        }
        tx.update(sessionRef, { status: 'done', result: clean(outcome), signatureStatus: signature, processedAt: Date.now() });
        return { outcome, event: writes.event, questReports: writes.questReports };
      }).then(async ({ outcome, event, questReports }) => {
        // The audit event (with the route and device sealed as personal data) after the claim commits
        if (event) await audit.log(event);
        if (outcome.runoff) {
          await audit.log({ type: 'runoff_started', userId: session.userId, sessionId, runoffId: outcome.runoff.id,
            rivalIds: outcome.runoff.rivalIds, kind: outcome.runoff.kind, area: outcome.contestedArea });
        }
        // The claim has committed: a problem logging these mustn't mark the activity as failed
        await auditQuestReports(questReports, session.userId, sessionId, activity.finishedAt)
          .catch(error => logger.error('Failed to audit quest results', { sessionId, error: error.message }));
        return outcome;
      });

      await awardPatches(session.userId, outcome, signature);

      // This activity may count towards runoffs the player is in
      const counted = !['expired', 'too_fast'].includes(outcome.result);
      await recordRunoffResults(session.userId, { points, times: session.mode === 'click' ? null : times, counted, outcome,
        startedAt: activity.startedAt, finishedAt: activity.finishedAt });

      logger.info('Processed session', { sessionId, result: outcome.result, reason: outcome.reason, markersReached: outcome.markersReached, loopsCompleted: outcome.loopsCompleted });
    } catch (error) {
      logger.error('Failed to process session', { sessionId, error: error.message, stack: error.stack });
      const result = { result: 'error', reason: `Server error: ${error.message}`, errorCode: error.code || null };
      await sessionRef.update({ status: 'error', result, processedAt: Date.now() });
      // The name and team the server holds, not what the device wrote on the session
      const player = await identity.getPlayer(session.userId).catch(() => ({}));
      await audit.log({
        type: 'activity_finish', sessionId, userId: session.userId, userName: player.name || null,
        teamId: player.teamId || null, mode: session.mode, ...result
      });
    }
  }

  // One audit event per quest an activity touched. Entry quests only count what entrants did after entering.
  async function auditQuestReports(reports, userId, sessionId, finishedAt) {
    for (const report of reports) {
      const { entryRequired, ...fields } = report;
      if (entryRequired && fields.questResult === 'counted') {
        const entries = await db.collection('entries').where('questId', '==', fields.questId).where('userId', '==', userId).get();
        const entered = entries.docs.some(doc => doc.data().status !== 'withdrawn' && doc.data().enteredAt <= finishedAt);
        if (!entered) Object.assign(fields, { questResult: 'not_entered', reason: 'The player hadn\'t joined this quest', value: 0, valueText: null });
      }
      await audit.log({ type: 'quest_activity', userId, sessionId, ...fields });
    }
  }

  // --- Patches (patches.js): firsts, loop distances, biggest loop; the team's first land and milestones.
  // Organisers can cap how many one activity earns for the player (settings/game.maxPatchesPerActivity) ---

  async function awardPatches(userId, outcome, signature) {
    if (!patches) return;
    try {
      // Up to the organisers' cap of new (or upgraded) patches, rarest first; the rest wait for a later activity
      const cap = maxPatchesPerActivity(await gameSettings());
      let earned = 0;
      for (const patch of rarestFirst(claimPatches(outcome, signature))) {
        if (cap && earned >= cap) break;
        if (await patches.award('player', userId, patch)) earned++;
      }
      const teamId = outcome.result === 'claimed' ? outcome.creditTeamId : null;
      if (teamId) {
        const team = await db.collection('teams').doc(teamId).get();
        for (const patch of teamPatches({ claimed: true, score: (team.exists && team.data().score) || 0 })) await patches.award('team', teamId, patch);
      }
    } catch (error) {
      logger.error('Failed to award patches', { userId, error: error.message });
    }
  }

  // --- Runoffs ---

  /**
   * Claims by players from other teams at the same time as this activity: their activities overlap
   * it in time and finished within RUNOFF_WINDOW_MS of it. Each rival's claim is worked out from
   * their route as it would be claimed now (teammates never have a runoff)
   * @returns {Array} [{ userId, sessionId, feature }]
   */
  async function findRivalClaims(sessionId, session, players, categories) {
    const finishedAt = session.finishedAt;
    if (!finishedAt || !session.startedAt) return [];
    const near = await db.collection('sessions')
      .where('finishedAt', '>=', finishedAt - RUNOFF_WINDOW_MS)
      .where('finishedAt', '<=', finishedAt + RUNOFF_WINDOW_MS).get();
    const teamOf = id => (players[id] && players[id].teamId) || null;
    const myTeam = teamOf(session.userId);
    const others = near.docs.filter((doc) => {
      const s = doc.data();
      return doc.id !== sessionId && s.userId !== session.userId
        && ['finished', 'processing', 'done'].includes(s.status)
        && s.startedAt < finishedAt && session.startedAt < s.finishedAt
        && !(myTeam && teamOf(s.userId) === myTeam);
    });
    if (!others.length) return [];

    const territories = (await db.collection('territories').get()).docs.map(readTerritory).filter(Boolean);
    const rivals = [];
    for (const doc of others) {
      const s = doc.data();
      const { points, times } = await loadRoute(doc.ref);
      const team = teamOf(s.userId);
      const teammates = team ? Object.keys(players).filter(id => id !== s.userId && teamOf(id) === team) : [];
      const plan = ConflictResolver.planClaim(points, territories, s.userId, teammates, s.mode === 'click' ? null : times,
        { maxSpeedMph: categoryOf(s.category, categories).maxSpeedMph, minLoopKm: minLoopKmOf(categoryOf(s.category, categories)) });
      if (plan.valid) rivals.push({ userId: s.userId, sessionId: doc.id, feature: plan.feature });
    }
    return rivals;
  }

  /**
   * Start a runoff for contested ground, or join the one a rival's claim already started
   * @returns {Object} { id, kind, label, endsAt, rivalIds }
   */
  function startRunoff(tx, { sessionId, userId, players, settings, contested, runoffSnaps, now }) {
    const rivalIds = contested.rivals.map(r => r.userId);
    const playerIds = [userId, ...rivalIds];
    const teams = Object.fromEntries(playerIds.map(id => [id, (players[id] && players[id].teamId) || null]));
    const open = runoffSnaps.find(snap => snap.exists && snap.data().status === 'open');
    if (open) {
      const r = open.data();
      const ground = TerritoryLib.union(TerritoryLib.deserializeTerritory(r), contested.feature);
      const ids = [...new Set([...r.playerIds, ...playerIds])];
      tx.update(open.ref, {
        playerIds: ids,
        sessionIds: [...new Set([...r.sessionIds, sessionId, ...contested.rivals.map(x => x.sessionId)])],
        teams: { ...teams, ...r.teams },
        geometry: TerritoryLib.serializeGeometry(ground),
        area: TerritoryLib.areaKm2(ground)
      });
      return { id: open.id, kind: r.kind, label: r.label, endsAt: r.endsAt, rivalIds: ids.filter(id => id !== userId) };
    }
    const events = runoffEvents(settings);
    const event = events[Math.floor(random() * events.length) % events.length];
    const ref = db.collection('runoffs').doc(`runoff-${sessionId}`);
    const runoff = {
      status: 'open',
      eventId: event.id,
      kind: event.kind,
      label: event.label,
      hours: event.hours,
      playerIds,
      sessionIds: [sessionId, ...contested.rivals.map(x => x.sessionId)],
      teams,
      geometry: TerritoryLib.serializeGeometry(contested.feature),
      area: contested.area,
      // A tie, or nobody completing the event: the ground goes to the claim processed first
      firstClaimant: userId,
      results: {},
      startsAt: now,
      endsAt: now + event.hours * 3600e3,
      createdAt: now
    };
    tx.set(ref, runoff);
    return { id: ref.id, kind: runoff.kind, label: runoff.label, endsAt: runoff.endsAt, rivalIds };
  }

  // A finished activity's result for each open runoff its player is in (if it's within the runoff's time)
  async function recordRunoffResults(userId, activity) {
    const open = await db.collection('runoffs').where('playerIds', 'array-contains', userId).get();
    for (const doc of open.docs) {
      const r = doc.data();
      if (r.status !== 'open' || activity.startedAt < r.startsAt || activity.finishedAt > r.endsAt) continue;
      const value = runoffResult(r.kind, { userId, ...activity });
      if (value == null || !isBetter(r.kind, value, (r.results || {})[userId])) continue;
      await doc.ref.update({ results: { ...(r.results || {}), [userId]: value } });
    }
  }

  /**
   * Decide runoffs whose time is up: the winner gets the contested ground, claimed for their team
   * like any other land (finishStaleSessions runs this)
   */
  async function resolveRunoffs(now = Date.now()) {
    const due = await db.collection('runoffs').where('status', '==', 'open').where('endsAt', '<=', now).get();
    for (const doc of due.docs) {
      const r = doc.data();
      const { winnerId, decidedBy } = runoffWinner(r);
      const players = await identity.getPlayers();
      const questList = quests ? await (quests.questsForClaims || quests.allQuests)() : [];
      const awarded = await db.runTransaction(async (tx) => {
        const current = await tx.get(doc.ref);
        if (!current.exists || current.data().status !== 'open') return null;
        const territories = (await tx.get(db.collection('territories'))).docs.map(readTerritory).filter(Boolean);
        const newTerritoryRef = db.collection('territories').doc();
        const feature = TerritoryLib.deserializeTerritory(r);
        const { outcome, writes } = winnerId && players[winnerId] && feature
          ? ClaimEngine.award({ feature, winnerId, territories, players, quests: questList, questHooks, newTerritoryId: newTerritoryRef.id, now })
          : { outcome: { result: 'rejected', territoryId: null, claimArea: 0 }, writes: null };
        if (writes) applyWrites(tx, writes, newTerritoryRef, null);
        tx.update(doc.ref, { status: 'decided', winnerId: winnerId || null, decidedBy, decidedAt: now,
          territoryId: outcome.territoryId, awardedArea: outcome.claimArea || 0 });
        return outcome;
      });
      if (awarded) {
        await audit.log({ type: 'runoff_decided', userId: winnerId || null, runoffId: doc.id, kind: r.kind, decidedBy,
          playerIds: r.playerIds, results: r.results || {}, awardedArea: awarded.claimArea || 0 });
      }
    }
  }

  // Route from the uploaded chunks, in order
  async function loadRoute(sessionRef) {
    const chunks = await sessionRef.collection('chunks').orderBy('seq').get();
    const points = [];
    const times = [];
    chunks.forEach((doc) => {
      const { lat, lng, t } = doc.data();
      for (let i = 0; i < lat.length; i++) {
        points.push([lat[i], lng[i]]);
        times.push(t[i]);
      }
    });
    return { points, times };
  }

  function applyWrites(tx, writes, newTerritoryRef, sessionId) {
    if (writes.territory) tx.set(newTerritoryRef, clean(writes.territory.data));
    if (writes.claimRecord && sessionId) tx.set(db.collection('claimRecords').doc(sessionId), clean(writes.claimRecord));
    if (writes.privateLand) tx.set(db.collection('privateLand').doc(), clean(writes.privateLand.data));
    for (const change of writes.privateLandChanges || []) {
      if (change.action === 'delete') tx.delete(db.collection('privateLand').doc(change.id));
      else tx.update(db.collection('privateLand').doc(change.id), { geometry: change.geometry, area: change.area });
    }
    for (const id of writes.deleteTerritoryIds) tx.delete(db.collection('territories').doc(id));
    for (const update of writes.updateTerritories) {
      tx.update(db.collection('territories').doc(update.id), {
        geometry: update.geometry,
        area: update.area,
        ...(update.credit ? { credit: update.credit } : {}),
        polygon: FieldValue.delete()   // legacy format, replaced by geometry
      });
    }
    if (writes.conflict) tx.set(db.collection('conflicts').doc(), clean(writes.conflict));
    for (const entry of writes.ledger) tx.set(db.collection('ledger').doc(), clean(entry));
    // The team's land score is a running total kept by the identity service
    const teamScores = {};
    for (const { teamId, delta } of writes.teamScores) teamScores[teamId] = { score: ((teamScores[teamId] || {}).score || 0) + delta };
    identity.addTotals(tx, { players: writes.playerTotals, teams: teamScores });
    if (quests && writes.questEvents.length) quests.recordEvents(tx, writes.questEvents);
    if (writes.activity) tx.set(db.collection('activities').doc(), clean(writes.activity));
  }

  // --- Abandoned activities, and finished ones that were never processed ---

  async function finishStaleSessions() {
    await retryUnprocessedSessions();
    // A problem deciding runoffs mustn't stop abandoned activities being finished
    await resolveRunoffs().catch(error => logger.error('Failed to decide runoffs', { error: error.message }));

    const cutoff = Date.now() - STALE_SESSION_MS;
    const stale = await db.collection('sessions')
      .where('status', '==', 'recording')
      .where('lastActivityAt', '<', cutoff)
      .get();

    for (const doc of stale.docs) {
      const data = doc.data();
      if (data.recorder === 'native' && Date.now() - (data.startedAt || 0) < NATIVE_GRACE_MS) continue;
      if ((data.pointCount || 0) < 2) {
        await doc.ref.update({ status: 'cancelled', cancelledReason: 'No route received', processedAt: Date.now() });
        continue;
      }
      // Finishing triggers processSession, which claims whatever route reached the server
      await doc.ref.update({ status: 'finished', finishedAt: data.lastActivityAt, autoFinished: true });
      logger.info('Auto-finished stale session', { sessionId: doc.id, userId: data.userId });
    }
  }

  async function retryUnprocessedSessions() {
    const now = Date.now();
    // Interrupted runs go back to 'finished' so processSession will take them again
    const stuck = await db.collection('sessions').where('status', '==', 'processing').get();
    for (const doc of stuck.docs) {
      if (now - (doc.data().processingAt || 0) > STUCK_PROCESSING_MS) {
        await doc.ref.update({ status: 'finished', retriedAt: now });
        logger.warn('Retrying session stuck in processing', { sessionId: doc.id });
      }
    }
    const waiting = await db.collection('sessions').where('status', '==', 'finished').get();
    for (const doc of waiting.docs) {
      const data = doc.data();
      if (now - (data.retriedAt || data.finishedAt || data.lastActivityAt || 0) > UNPROCESSED_MS || data.retriedAt) {
        logger.info('Processing session the trigger missed', { sessionId: doc.id });
        await processSession(doc.id);
      }
    }
  }

  // --- A player's record, for the organisers' review (routes stay out: they're in the audit log, encrypted) ---

  async function playerFile(userId) {
    const [territorySnap, sessionSnap, activitySnap, recordSnap, privateSnap] = await Promise.all([
      db.collection('territories').where('userId', '==', userId).get(),
      db.collection('sessions').where('userId', '==', userId).get(),
      db.collection('activities').where('userId', '==', userId).get(),
      db.collection('claimRecords').where('userId', '==', userId).get(),
      db.collection('privateLand').where('userId', '==', userId).get()
    ]);
    // How each piece of land was won (land merged into a later claim keeps that claim's record)
    const records = {};
    recordSnap.docs.forEach((doc) => { const r = doc.data(); if (r.territoryId) records[r.territoryId] = r; });
    const territories = territorySnap.docs.map((doc) => {
      const t = { ...doc.data(), ...(records[doc.id] || {}) };
      return { id: doc.id, area: doc.data().area || 0, teamId: t.teamId || null, mode: t.mode || null, claimedAt: t.startedAt || t.startTime || null,
        sessionId: t.sessionId || null, deviceId: t.deviceId || null, signature: t.signature || null };
    });
    const privateArea = privateSnap.docs.reduce((sum, doc) => sum + (doc.data().area || 0), 0);
    const sessions = sessionSnap.docs.map((doc) => {
      const s = doc.data();
      return {
        id: doc.id, mode: s.mode || null, status: s.status, startedAt: s.startedAt || null, finishedAt: s.finishedAt || null,
        points: s.pointCount || 0, source: s.importSource || (s.mode === 'gpx' ? 'gpx' : s.mode) || null,
        result: s.result ? s.result.result || null : null, reason: s.result ? s.result.reason || null : null,
        autoFinished: Boolean(s.autoFinished),
        // Which device recorded it (claimed by the device; proven once the server checks the signature)
        deviceId: s.deviceId || null, signature: s.signatureStatus || (s.signature ? 'signed, not checked yet' : 'unsigned')
      };
    }).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const activities = activitySnap.docs.map(doc => doc.data());
    return {
      land: { territories: territories.length, areaKm2: territories.reduce((sum, t) => sum + t.area, 0), list: territories,
        privateAreaKm2: privateArea },
      activities: {
        count: activities.length,
        counted: activities.filter(a => a.counted).length,
        distanceKm: activities.filter(a => a.counted).reduce((sum, a) => sum + (a.distanceKm || 0), 0)
      },
      sessions: sessions.slice(0, 50),
      sessionCount: sessions.length
    };
  }

  // --- A deleted account ---

  /**
   * Remove everything of a player's when they delete their account: routes, activities, ledger
   * history, land, private land, claim records and their part in runoffs and conflicts. Their land
   * goes back on the map (their team's land score drops by it, with an anonymous ledger entry);
   * other players' records keep what happened to them, without the deleted player's ID.
   */
  async function forgetPlayer(userId) {
    const sessions = await db.collection('sessions').where('userId', '==', userId).get();
    for (const doc of sessions.docs) {
      const chunks = await doc.ref.collection('chunks').get();
      for (const chunk of chunks.docs) await chunk.ref.delete();
      await doc.ref.delete();
    }

    const territories = await db.collection('territories').where('userId', '==', userId).get();
    const now = Date.now();
    for (const doc of territories.docs) {
      const { teamId = null, area = 0 } = doc.data();
      await db.runTransaction(async (tx) => {
        tx.delete(doc.ref);
        if (teamId && area) {
          tx.set(db.collection('ledger').doc(), { teamId, userId: null, delta: -area, reason: 'account_deleted', territoryId: doc.id, timestamp: now });
          identity.addTotals(tx, { teams: { [teamId]: { score: -area } } });
        }
      });
    }

    // Their share of teammates' land goes to the teammate (the land stays, so the team score doesn't change)
    for (const doc of (await db.collection('territories').where('creditIds', 'array-contains', userId).get()).docs) {
      const { credit = {}, creditIds = [] } = doc.data();
      const rest = { ...credit };
      delete rest[userId];
      const ids = creditIds.filter(id => id !== userId);
      await doc.ref.update(ids.length ? { credit: rest, creditIds: ids } : { credit: FieldValue.delete(), creditIds: FieldValue.delete() });
    }

    // Private land: gone with the player, and off their team's score
    const privateLand = await db.collection('privateLand').where('userId', '==', userId).get();
    for (const doc of privateLand.docs) {
      const { teamId = null, area = 0 } = doc.data();
      await db.runTransaction(async (tx) => {
        tx.delete(doc.ref);
        if (teamId && area) {
          tx.set(db.collection('ledger').doc(), { teamId, userId: null, delta: -area, reason: 'account_deleted', territoryId: null, timestamp: now });
          identity.addTotals(tx, { teams: { [teamId]: { score: -area } } });
        }
      });
    }
    // How their land was won (times, devices): personal, and no longer needed for disputes
    for (const field of ['userId', 'claimedBy']) {
      const snap = await db.collection('claimRecords').where(field, '==', userId).get();
      for (const doc of snap.docs) await doc.ref.delete();
    }

    // Their activities and ledger history (live quests drop what they did; finished quests keep their results)
    const activities = await db.collection('activities').where('userId', '==', userId).get();
    for (const doc of activities.docs) await doc.ref.delete();
    for (const doc of (await db.collection('ledger').where('userId', '==', userId).get()).docs) await doc.ref.delete();
    // Other players' losses to them stay, without who took the land
    for (const doc of (await db.collection('ledger').where('claimedBy', '==', userId).get()).docs) await doc.ref.update({ claimedBy: null });

    // Conflicts: theirs go; in others', what they lost stays without their ID
    for (const field of ['userId', 'claimedBy']) {
      for (const doc of (await db.collection('conflicts').where(field, '==', userId).get()).docs) await doc.ref.delete();
    }
    for (const doc of (await db.collection('conflicts').get()).docs) {
      const { actions = [] } = doc.data();
      if (actions.some(a => a.from === userId)) await doc.ref.update({ actions: actions.map(a => (a.from === userId ? { ...a, from: null } : a)) });
    }

    // Runoffs: they drop out (one nobody else is left in goes)
    const runoffs = await db.collection('runoffs').where('playerIds', 'array-contains', userId).get();
    for (const doc of runoffs.docs) {
      const r = doc.data();
      const playerIds = (r.playerIds || []).filter(id => id !== userId);
      if (!playerIds.length) { await doc.ref.delete(); continue; }
      const without = (map = {}) => Object.fromEntries(Object.entries(map).filter(([id]) => id !== userId));
      const update = { playerIds, results: without(r.results), teams: without(r.teams) };
      if (r.firstClaimant === userId) update.firstClaimant = playerIds[0];
      if (r.winnerId === userId) update.winnerId = null;
      await doc.ref.update(update);
    }
    return { sessions: sessions.size, territories: territories.size, privateLand: privateLand.size, activities: activities.size };
  }

  // --- What quests read from this game ---

  const questRecordSources = {
    activities: async quest => (await db.collection('activities').where('timestamp', '>=', quest.startsAt).get())
      .docs.map(doc => ({ id: doc.id, ...doc.data() })),
    ledger: async quest => (await db.collection('ledger').where('timestamp', '>=', quest.startsAt).get())
      .docs.map(doc => ({ id: doc.id, ...doc.data() })),
    territories: async () => (await db.collection('territories').get()).docs.map(readTerritory).filter(Boolean)
  };

  return { onSessionWritten, processSession, finishStaleSessions, resolveRunoffs, gameSettings, questRecordSources, forgetPlayer, playerFile };
}

export { createTerritoryService };
export { createStravaService } from './strava-server.js';
