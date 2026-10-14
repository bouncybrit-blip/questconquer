/**
 * Territory Conquest server (Cloud Functions).
 *
 * Players' devices only record GPS and upload it: each activity is a document in
 * `sessions`, with the route uploaded in batches to `sessions/{id}/chunks`. When the
 * player finishes (status -> 'finished'), processSession loads the whole route,
 * applies the game rules (the same files the browser uses, copied into ./shared
 * at deploy time) and writes the claim and everything it affects in one transaction.
 * finishStaleSessions finishes activities whose device stopped sending data, and
 * retries any finished activity the server hasn't processed (e.g. finished before the
 * functions were deployed, or interrupted mid-processing).
 */

const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

// The shared rules expect turf and each other as globals, as in the browser
global.turf = require('@turf/turf');
Object.assign(global, require('./shared/territory-lib'));
Object.assign(global, require('./shared/conflict-resolver'));
Object.assign(global, require('./shared/quests'));
const { ClaimEngine } = require('./shared/claim-engine');

initializeApp();
const db = getFirestore();

const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;
const STALE_SESSION_MS = 60 * 60 * 1000;   // No data from the device for an hour: finish the activity with what was received
const UNPROCESSED_MS = 5 * 60 * 1000;      // Finished but not picked up after 5 minutes: process it now
const STUCK_PROCESSING_MS = 15 * 60 * 1000; // Processing for 15 minutes means the run died: retry it

// --- Finished sessions -> claims ---

exports.processSession = onDocumentWritten({ document: 'sessions/{sessionId}', retry: false }, async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  if (!after || after.status !== 'finished' || (before && before.status === 'finished')) return;
  await processSession(event.params.sessionId);
});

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

  try {
    const { points, times } = await loadRoute(sessionRef);
    await applySettings();

    const [playersSnap, questsSnap] = await Promise.all([db.collection('players').get(), db.collection('quests').get()]);
    const players = {};
    playersSnap.forEach(doc => { players[doc.id] = doc.data(); });
    const quests = questsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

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
      userName: session.userName || (players[session.userId] && players[session.userId].name) || null,
      mode: session.mode,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt || session.lastActivityAt || Date.now(),
      points,
      times,
      gpx: session.gpx || null,
      diagnostics: session.diagnostics || null,
      autoFinished: Boolean(session.autoFinished),
      device: session.device || null
    };

    const outcome = await db.runTransaction(async (tx) => {
      // Read every territory inside the transaction, so a claim always works from the latest map
      const territorySnap = await tx.get(db.collection('territories'));
      const territories = [];
      territorySnap.forEach((doc) => {
        const data = doc.data();
        let feature = null;
        try {
          feature = TerritoryLib.deserializeTerritory(data);
        } catch (error) {
          logger.warn('Skipping territory with invalid geometry', { id: doc.id });
        }
        if (feature) territories.push({ id: doc.id, userId: data.userId, userName: data.userName, teamId: data.teamId || null, feature });
      });

      const newTerritoryRef = db.collection('territories').doc();
      const { outcome, writes } = ClaimEngine.evaluate({
        activity, territories, players, quests, duplicateGpx, newTerritoryId: newTerritoryRef.id, now: Date.now()
      });
      applyWrites(tx, writes, newTerritoryRef);
      tx.update(sessionRef, { status: 'done', result: clean(outcome), processedAt: Date.now() });
      return outcome;
    });

    logger.info('Processed session', { sessionId, result: outcome.result, reason: outcome.reason });
  } catch (error) {
    logger.error('Failed to process session', { sessionId, error: error.message, stack: error.stack });
    const result = { result: 'error', reason: `Server error: ${error.message}`, errorCode: error.code || null };
    await sessionRef.update({ status: 'error', result, processedAt: Date.now() });
    await db.collection('events').add(clean({
      type: 'activity_finish', source: 'server', sessionId, userId: session.userId, userName: session.userName || null,
      teamId: session.teamId || null, mode: session.mode, timestamp: Date.now(), ...result
    }));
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

// Organiser settings (e.g. minimum loop perimeter) apply to every claim
async function applySettings() {
  const doc = await db.collection('settings').doc('game').get();
  const km = Number(doc.exists && doc.data().minPerimeterKm);
  RULES.MIN_PERIMETER_KM = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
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
  for (const { teamId, delta } of writes.teamScores) {
    tx.set(db.collection('teams').doc(teamId), { score: FieldValue.increment(delta) }, { merge: true });
  }
  for (const capture of writes.questEvents) tx.set(db.collection('questEvents').doc(), clean(capture));
  if (writes.activity) tx.set(db.collection('activities').doc(), clean(writes.activity));
  if (writes.event) tx.set(db.collection('events').doc(), clean(writes.event));
}

// Firestore rejects undefined values
function clean(value) {
  return JSON.parse(JSON.stringify(value));
}

// --- Abandoned activities, and finished ones that were never processed ---

exports.finishStaleSessions = onSchedule('every 15 minutes', async () => {
  await retryUnprocessedSessions();

  const cutoff = Date.now() - STALE_SESSION_MS;
  const stale = await db.collection('sessions')
    .where('status', '==', 'recording')
    .where('lastActivityAt', '<', cutoff)
    .get();

  for (const doc of stale.docs) {
    const data = doc.data();
    if ((data.pointCount || 0) < 2) {
      await doc.ref.update({ status: 'cancelled', cancelledReason: 'No route received', processedAt: Date.now() });
      continue;
    }
    // Finishing triggers processSession, which claims whatever route reached the server
    await doc.ref.update({ status: 'finished', finishedAt: data.lastActivityAt, autoFinished: true });
    logger.info('Auto-finished stale session', { sessionId: doc.id, userId: data.userId });
  }
});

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
