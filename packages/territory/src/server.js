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
 * Storage: territories, ledger, activities, conflicts, sessions (+ chunks), settings/game.
 */

import { clean } from '@questconquer/platform';
import { RULES, TerritoryLib } from './territory-lib.js';
import { ClaimEngine, NO_QUEST_HOOKS } from './claim-engine.js';
import { territoryQuestHooks } from './quest-plugin.js';
import { routeText } from './route-signature.js';

const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;
const STALE_SESSION_MS = 60 * 60 * 1000;    // No data from the device for an hour: finish the activity with what was received…
// …except the iPhone app's: it records natively while the phone is locked, and may upload nothing until it's
// unlocked, so it's only given up on once the activity's time limit (8 hours) has passed, plus an hour
const NATIVE_GRACE_MS = (RULES.TIME_LIMIT_HOURS + 1) * 60 * 60 * 1000;
const UNPROCESSED_MS = 5 * 60 * 1000;       // Finished but not picked up after 5 minutes: process it now
const STUCK_PROCESSING_MS = 15 * 60 * 1000; // Processing for 15 minutes means the run died: retry it

/**
 * @param {Object} deps
 *   db: Firestore (admin), FieldValue
 *   identity: { getPlayer(userId), getPlayers(), addTotals(tx, totals), isSuspended(userId) }
 *   quests: { allQuests(), recordEvents(tx, events) } or null to run without quests
 *   audit: { log(event) }
 *   logger: { info, warn, error } (optional)
 */
function createTerritoryService({ db, FieldValue, identity, quests = null, audit, logger = console }) {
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
    return feature ? { id: doc.id, userId: data.userId, userName: data.userName, teamId: data.teamId || null, area: data.area, feature } : null;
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
      const { points, times } = await loadRoute(sessionRef);
      await applySettings();
      // Which device recorded it, and does its signature match the route as stored?
      const signature = session.importSource === 'strava' ? 'strava'
        : identity.verifyActivitySignature
          ? await identity.verifyActivitySignature({
            deviceId: session.deviceId, userId: session.userId, signature: session.signature,
            text: routeText({ sessionId, userId: session.userId, mode: session.mode, startedAt: session.startedAt, finishedAt: session.finishedAt, points, times })
          })
          : 'unsigned';
      const [players, questList] = await Promise.all([identity.getPlayers(), quests ? quests.allQuests() : []]);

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
        startedAt: session.startedAt,
        finishedAt: session.finishedAt || session.lastActivityAt || Date.now(),
        points,
        times,
        gpx: session.gpx || null,
        diagnostics: session.diagnostics || null,
        autoFinished: Boolean(session.autoFinished),
        device: session.device || null,
        deviceId: session.deviceId || null,
        signature
      };

      const outcome = await db.runTransaction(async (tx) => {
        // Read every territory inside the transaction, so a claim always works from the latest map
        const territorySnap = await tx.get(db.collection('territories'));
        const territories = territorySnap.docs.map(readTerritory).filter(Boolean);

        const newTerritoryRef = db.collection('territories').doc();
        const { outcome, writes } = ClaimEngine.evaluate({
          activity, territories, players, quests: questList, questHooks, duplicateGpx, newTerritoryId: newTerritoryRef.id, now: Date.now()
        });
        applyWrites(tx, writes, newTerritoryRef);
        tx.update(sessionRef, { status: 'done', result: clean(outcome), signatureStatus: signature, processedAt: Date.now() });
        return { outcome, event: writes.event };
      }).then(async ({ outcome, event }) => {
        // The audit event (with the route and device sealed as personal data) after the claim commits
        if (event) await audit.log(event);
        return outcome;
      });

      logger.info('Processed session', { sessionId, result: outcome.result, reason: outcome.reason });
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

  function applyWrites(tx, writes, newTerritoryRef) {
    if (writes.territory) tx.set(newTerritoryRef, clean(writes.territory.data));
    for (const id of writes.deleteTerritoryIds) tx.delete(db.collection('territories').doc(id));
    for (const update of writes.updateTerritories) {
      tx.update(db.collection('territories').doc(update.id), {
        geometry: update.geometry,
        area: update.area,
        polygon: FieldValue.delete()   // legacy format, replaced by geometry
      });
    }
    if (writes.conflict) tx.set(db.collection('conflicts').doc(), clean(writes.conflict));
    for (const entry of writes.ledger) tx.set(db.collection('ledger').doc(), clean(entry));
    // The team's land score is a running total kept by the identity service
    const teamScores = {};
    for (const { teamId, delta } of writes.teamScores) teamScores[teamId] = { score: ((teamScores[teamId] || {}).score || 0) + delta };
    identity.addTotals(tx, { teams: teamScores });
    if (quests && writes.questEvents.length) quests.recordEvents(tx, writes.questEvents);
    if (writes.activity) tx.set(db.collection('activities').doc(), clean(writes.activity));
  }

  // --- Abandoned activities, and finished ones that were never processed ---

  async function finishStaleSessions() {
    await retryUnprocessedSessions();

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
    const [territorySnap, sessionSnap, activitySnap] = await Promise.all([
      db.collection('territories').where('userId', '==', userId).get(),
      db.collection('sessions').where('userId', '==', userId).get(),
      db.collection('activities').where('userId', '==', userId).get()
    ]);
    const territories = territorySnap.docs.map((doc) => {
      const t = doc.data();
      return { id: doc.id, area: t.area || 0, teamId: t.teamId || null, mode: t.mode || null, claimedAt: t.startTime || null,
        sessionId: t.sessionId || null, deviceId: t.deviceId || null, signature: t.signature || null };
    });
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
      land: { territories: territories.length, areaKm2: territories.reduce((sum, t) => sum + t.area, 0), list: territories },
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
   * Remove a player's routes and land when they delete their account. Their land goes back on the
   * map (their team's land score drops by it, with a ledger entry); activity and ledger history
   * stay, without their nickname, because other players' results depend on it.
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

    for (const name of ['activities', 'ledger']) {
      const snap = await db.collection(name).where('userId', '==', userId).get();
      for (const doc of snap.docs) await doc.ref.update({ userName: null });
    }
    return { sessions: sessions.size, territories: territories.size };
  }

  // --- What quests read from this game ---

  const questRecordSources = {
    activities: async quest => (await db.collection('activities').where('timestamp', '>=', quest.startsAt).get())
      .docs.map(doc => ({ id: doc.id, ...doc.data() })),
    ledger: async quest => (await db.collection('ledger').where('timestamp', '>=', quest.startsAt).get())
      .docs.map(doc => ({ id: doc.id, ...doc.data() })),
    territories: async () => (await db.collection('territories').get()).docs.map(readTerritory).filter(Boolean)
  };

  return { onSessionWritten, processSession, finishStaleSessions, gameSettings, questRecordSources, forgetPlayer, playerFile };
}

export { createTerritoryService };
export { createStravaService } from './strava-server.js';
