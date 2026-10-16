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
 *
 * Quests: enterQuest / withdrawQuest record entries (server time, so they can't be
 * backdated). evaluateQuests runs every 5 minutes: it saves live standings on each quest,
 * records points and outcomes (won / completed / failed) exactly once, keeps running
 * totals on players and teams, and freezes final results after a quest ends.
 *
 * Teams: teamAction handles every membership change (create, join, leave, invite,
 * respond to an invite, remove a member, hand over captaincy, join policy, dissolve), so
 * membership can't be changed from the browser. Whoever creates a team is its captain.
 */

const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

// The shared rules expect turf and each other as globals, as in the browser
global.turf = require('@turf/turf');
Object.assign(global, require('./shared/territory-lib'));
Object.assign(global, require('./shared/conflict-resolver'));
Object.assign(global, require('./shared/quests'));
Object.assign(global, require('./shared/quest-engine'));
const { TeamManager } = require('./shared/team-manager');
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

// --- Quests: entering ---

async function gameSettings() {
  const doc = await db.collection('settings').doc('game').get();
  return doc.exists ? doc.data() : {};
}

function requireMember(request) {
  if (!request.auth || request.auth.token.firebase.sign_in_provider === 'anonymous') {
    throw new HttpsError('unauthenticated', 'Sign in to enter quests');
  }
  return request.auth.uid;
}

async function loadQuest(questId) {
  if (typeof questId !== 'string' || !questId) throw new HttpsError('invalid-argument', 'Which quest?');
  const doc = await db.collection('quests').doc(questId).get();
  if (!doc.exists) throw new HttpsError('not-found', 'That quest no longer exists');
  return QuestRules.normalize({ id: doc.id, ...doc.data() });
}

exports.enterQuest = onCall(async (request) => {
  const userId = requireMember(request);
  const quest = await loadQuest(request.data && request.data.questId);
  if (QuestRules.status(quest) === 'ended') throw new HttpsError('failed-precondition', 'This quest has ended');
  if (!quest.entry.required) throw new HttpsError('failed-precondition', 'This quest is open to everyone, so there is nothing to enter');
  const settings = await gameSettings();
  if (QuestRules.paymentRequired(quest, { paymentsEnabled: Boolean(settings.paymentsEnabled) })) {
    // Paid entry is designed in but not built yet; payments stay off during testing
    throw new HttpsError('failed-precondition', 'Paid entry is not available yet');
  }

  const player = (await db.collection('players').doc(userId).get()).data() || {};
  if (quest.participants === 'teams' && !player.teamId) {
    // The app sends the player to the Team page, then enters them once they've joined
    throw new HttpsError('failed-precondition', 'This is a team quest: join or create a team to enter it', { reason: 'needs-team' });
  }
  const ref = db.collection('entries').doc(`${quest.id}_${userId}`);
  const existing = await ref.get();
  if (existing.exists && existing.data().status === 'active') return { entered: true, enteredAt: existing.data().enteredAt };

  const enteredAt = Date.now();
  await ref.set({
    questId: quest.id, userId, userName: player.name || null, teamId: player.teamId || null,
    enteredAt, status: 'active', payment: { status: 'not_required' }
  });
  await db.collection('events').add({
    type: 'quest_enter', source: 'server', userId, userName: player.name || null, teamId: player.teamId || null,
    questId: quest.id, title: quest.title || null, timestamp: enteredAt
  });
  return { entered: true, enteredAt };
});

exports.withdrawQuest = onCall(async (request) => {
  const userId = requireMember(request);
  const quest = await loadQuest(request.data && request.data.questId);
  if (QuestRules.status(quest) === 'ended') throw new HttpsError('failed-precondition', 'This quest has ended');
  const ref = db.collection('entries').doc(`${quest.id}_${userId}`);
  const existing = await ref.get();
  if (!existing.exists || existing.data().status !== 'active') return { entered: false };
  await ref.update({ status: 'withdrawn', withdrawnAt: Date.now() });
  await db.collection('events').add({
    type: 'quest_withdraw', source: 'server', userId, teamId: existing.data().teamId || null,
    questId: quest.id, title: quest.title || null, timestamp: Date.now()
  });
  return { entered: false };
});

// --- Quests: standings, points and outcomes ---

exports.evaluateQuests = onSchedule('every 5 minutes', async () => {
  const now = Date.now();
  const settings = await gameSettings();
  const quests = (await db.collection('quests').get()).docs
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(q => !q.finalized && q.startsAt <= now);
  for (const quest of quests) {
    try {
      await evaluateQuest(quest, now, { paymentsEnabled: Boolean(settings.paymentsEnabled) });
    } catch (error) {
      logger.error('Failed to evaluate quest', { questId: quest.id, error: error.message, stack: error.stack });
    }
  }
});

async function questRecords(quest) {
  const [activities, ledger, questEvents, entries, territories] = await Promise.all([
    db.collection('activities').where('timestamp', '>=', quest.startsAt).get(),
    db.collection('ledger').where('timestamp', '>=', quest.startsAt).get(),
    db.collection('questEvents').where('questId', '==', quest.id).get(),
    db.collection('entries').where('questId', '==', quest.id).get(),
    db.collection('territories').get()
  ]);
  const data = snap => snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return {
    activities: data(activities),
    ledger: data(ledger),
    questEvents: data(questEvents),
    entries: data(entries),
    territories: territories.docs.map((doc) => {
      const t = doc.data();
      let feature = null;
      try {
        feature = TerritoryLib.deserializeTerritory(t);
      } catch (error) {
        // skip unreadable territories
      }
      return { id: doc.id, userId: t.userId, teamId: t.teamId || null, area: t.area, feature };
    }).filter(t => t.feature)
  };
}

async function evaluateQuest(rawQuest, now, options) {
  const records = await questRecords(QuestRules.normalize(rawQuest));
  const { quest, standings, awards, outcomes, finalize } = QuestRules.settle(rawQuest, records, now, options);
  const questRef = db.collection('quests').doc(quest.id);
  const trimmed = standings.slice(0, 50).map(r => ({
    key: r.key, value: r.value, progress: r.progress, completed: r.completed,
    completedAt: r.completedAt, timeMs: r.timeMs, rank: r.rank
  }));

  await db.runTransaction(async (tx) => {
    // Write each point award and outcome once, ever (their IDs are stable)
    const [pointSnap, outcomeSnap] = await Promise.all([
      tx.get(db.collection('points').where('questId', '==', quest.id)),
      tx.get(db.collection('questOutcomes').where('questId', '==', quest.id))
    ]);
    const havePoints = new Set(pointSnap.docs.map(d => d.id));
    const haveOutcomes = new Set(outcomeSnap.docs.map(d => d.id));

    const playerTotals = {};
    const teamTotals = {};
    const add = (table, id, field, amount) => {
      if (!id) return;
      const row = table[id] || (table[id] = {});
      row[field] = (row[field] || 0) + amount;
    };

    for (const award of awards) {
      if (havePoints.has(award.id)) continue;
      tx.set(db.collection('points').doc(award.id), clean({
        questId: quest.id, key: award.key, playerId: award.playerId, teamId: award.teamId,
        points: award.points, reason: award.reason, timestamp: now
      }));
      add(playerTotals, award.playerId, 'questPoints', award.points);
      add(teamTotals, award.teamId, 'questPoints', award.points);
    }

    const fields = { won: 'questsWon', completed: 'questsCompleted', failed: 'questsFailed' };
    for (const outcome of outcomes) {
      if (haveOutcomes.has(outcome.id)) continue;
      tx.set(db.collection('questOutcomes').doc(outcome.id), clean({
        questId: quest.id, key: outcome.key, outcome: outcome.outcome,
        players: Object.keys(outcome.contributors || {}), timestamp: now
      }));
      const totals = QuestRules.outcomeTotals([[outcome]]);
      for (const [id, row] of Object.entries(totals.players)) {
        for (const [result, n] of Object.entries(row)) if (n) add(playerTotals, id, fields[result], n);
      }
      for (const [id, row] of Object.entries(totals.teams)) {
        for (const [result, n] of Object.entries(row)) if (n) add(teamTotals, id, fields[result], n);
      }
    }

    const increments = row => Object.fromEntries(Object.entries(row).map(([field, n]) => [field, FieldValue.increment(n)]));
    for (const [id, row] of Object.entries(playerTotals)) tx.set(db.collection('players').doc(id), increments(row), { merge: true });
    for (const [id, row] of Object.entries(teamTotals)) tx.set(db.collection('teams').doc(id), increments(row), { merge: true });

    const update = { live: clean({ updatedAt: now, standings: trimmed }) };
    if (finalize) {
      update.finalized = true;
      update.final = clean({ finalizedAt: now, standings: trimmed });
    }
    tx.set(questRef, update, { merge: true });
  });

  logger.info('Evaluated quest', { questId: quest.id, participants: standings.length, awards: awards.length, outcomes: outcomes.length, finalize });
}

// --- Teams ---

const captainOf = team => team.captainId || team.founder || null;   // older teams: the founder is captain

async function logTeamEvent(type, userId, details) {
  const player = (await db.collection('players').doc(userId).get()).data() || {};
  await db.collection('events').add(clean({
    type, source: 'server', userId, userName: player.name || null, teamId: player.teamId || null,
    timestamp: Date.now(), ...details
  }));
}

async function loadTeam(teamId) {
  if (typeof teamId !== 'string' || !teamId) throw new HttpsError('invalid-argument', 'Which team?');
  const doc = await db.collection('teams').doc(teamId).get();
  if (!doc.exists || doc.data().dissolved) throw new HttpsError('not-found', 'That team no longer exists');
  return { id: doc.id, ...doc.data() };
}

async function membersOf(teamId) {
  const snap = await db.collection('players').where('teamId', '==', teamId).get();
  return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

// Leave the current team first (captains of a team with other members must hand over first)
async function leaveCurrentTeam(userId, player) {
  if (!player.teamId) return;
  const current = await db.collection('teams').doc(player.teamId).get();
  if (current.exists && !current.data().dissolved && captainOf(current.data()) === userId) {
    const others = (await membersOf(player.teamId)).filter(m => m.id !== userId);
    if (others.length) {
      throw new HttpsError('failed-precondition', `You're captain of ${current.data().name}: make another member captain (or dissolve the team) first`);
    }
    await dissolve(player.teamId, userId, 'captain left');
    return;
  }
  await db.collection('players').doc(userId).set({ teamId: null, teamJoinedAt: null }, { merge: true });
}

async function joinTeam(userId, team) {
  await db.collection('players').doc(userId).set({ teamId: team.id, teamJoinedAt: Date.now() }, { merge: true });
  // Any other pending invitations to this team are no longer needed
  const invites = await db.collection('invites').where('toUserId', '==', userId).where('status', '==', 'pending').get();
  for (const doc of invites.docs) {
    if (doc.data().teamId === team.id) await doc.ref.update({ status: 'accepted', respondedAt: Date.now() });
  }
}

async function dissolve(teamId, userId, reason) {
  const members = await membersOf(teamId);
  const batch = db.batch();
  for (const m of members) batch.set(db.collection('players').doc(m.id), { teamId: null, teamJoinedAt: null }, { merge: true });
  batch.set(db.collection('teams').doc(teamId), { dissolved: true, dissolvedAt: Date.now(), dissolvedBy: userId }, { merge: true });
  const invites = await db.collection('invites').where('teamId', '==', teamId).where('status', '==', 'pending').get();
  for (const doc of invites.docs) batch.update(doc.ref, { status: 'cancelled', respondedAt: Date.now() });
  await batch.commit();
  await logTeamEvent('team_dissolve', userId, { dissolvedTeamId: teamId, members: members.length, reason });
}

function requireCaptain(team, userId) {
  if (captainOf(team) !== userId) throw new HttpsError('permission-denied', 'Only the team captain can do that');
}

exports.teamAction = onCall(async (request) => {
  const userId = requireMember(request);
  const data = request.data || {};
  const player = (await db.collection('players').doc(userId).get()).data() || {};

  switch (data.action) {
    case 'create': {
      const name = String(data.name || '').trim();
      const check = TeamManager.validateTeamName(name);
      if (!check.valid) throw new HttpsError('invalid-argument', check.error);
      const taken = (await db.collection('teams').get()).docs
        .some(doc => !doc.data().dissolved && String(doc.data().name || '').toLowerCase() === name.toLowerCase());
      if (taken) throw new HttpsError('already-exists', 'A team with that name already exists');
      await leaveCurrentTeam(userId, player);
      const ref = await db.collection('teams').add({
        name, captainId: userId, founder: userId, joinPolicy: data.joinPolicy === 'invite' ? 'invite' : 'open',
        createdAt: new Date().toISOString()
      });
      await joinTeam(userId, { id: ref.id });
      await logTeamEvent('team_create', userId, { newTeamId: ref.id, teamName: name });
      return { teamId: ref.id };
    }

    case 'join': {
      const team = await loadTeam(data.teamId);
      if (player.teamId === team.id) return { teamId: team.id };
      if (team.joinPolicy === 'invite') {
        const invited = await db.collection('invites').where('toUserId', '==', userId).where('status', '==', 'pending').get();
        if (!invited.docs.some(doc => doc.data().teamId === team.id)) {
          throw new HttpsError('permission-denied', `${team.name} is invite only: ask the captain to invite you`);
        }
      }
      const fromTeamId = player.teamId || null;
      await leaveCurrentTeam(userId, player);
      await joinTeam(userId, team);
      await logTeamEvent('team_change', userId, { fromTeamId, toTeamId: team.id, toTeamName: team.name });
      return { teamId: team.id };
    }

    case 'leave': {
      if (!player.teamId) return { teamId: null };
      const fromTeamId = player.teamId;
      await leaveCurrentTeam(userId, player);
      await logTeamEvent('team_change', userId, { fromTeamId, toTeamId: null });
      return { teamId: null };
    }

    case 'invite': {
      const team = await loadTeam(player.teamId);
      requireCaptain(team, userId);
      const target = await db.collection('players').doc(String(data.toUserId || '')).get();
      if (!target.exists) throw new HttpsError('not-found', 'That player no longer exists');
      if (target.data().teamId === team.id) throw new HttpsError('already-exists', `${target.data().name || 'They'} is already in your team`);
      const pending = await db.collection('invites').where('toUserId', '==', target.id).where('status', '==', 'pending').get();
      if (pending.docs.some(doc => doc.data().teamId === team.id)) return { invited: true };
      await db.collection('invites').add({
        teamId: team.id, teamName: team.name, fromUserId: userId, fromName: player.name || null,
        toUserId: target.id, toName: target.data().name || null, status: 'pending', createdAt: Date.now()
      });
      await logTeamEvent('team_invite', userId, { invitedUserId: target.id, invitedName: target.data().name || null });
      return { invited: true };
    }

    case 'cancelInvite': {
      const ref = db.collection('invites').doc(String(data.inviteId || ''));
      const invite = await ref.get();
      if (!invite.exists || invite.data().status !== 'pending') return { cancelled: true };
      const team = await loadTeam(invite.data().teamId);
      if (captainOf(team) !== userId && invite.data().fromUserId !== userId) {
        throw new HttpsError('permission-denied', 'Only the team captain can cancel invitations');
      }
      await ref.update({ status: 'cancelled', respondedAt: Date.now() });
      return { cancelled: true };
    }

    case 'respond': {
      const ref = db.collection('invites').doc(String(data.inviteId || ''));
      const invite = await ref.get();
      if (!invite.exists || invite.data().toUserId !== userId) throw new HttpsError('not-found', 'That invitation no longer exists');
      if (invite.data().status !== 'pending') throw new HttpsError('failed-precondition', 'That invitation has already been answered or cancelled');
      if (!data.accept) {
        await ref.update({ status: 'declined', respondedAt: Date.now() });
        return { teamId: player.teamId || null };
      }
      const team = await loadTeam(invite.data().teamId);
      const fromTeamId = player.teamId || null;
      await leaveCurrentTeam(userId, player);
      await joinTeam(userId, team);
      await ref.update({ status: 'accepted', respondedAt: Date.now() });
      await logTeamEvent('team_change', userId, { fromTeamId, toTeamId: team.id, toTeamName: team.name, viaInvite: true });
      return { teamId: team.id };
    }

    case 'remove': {
      const team = await loadTeam(player.teamId);
      requireCaptain(team, userId);
      if (data.userId === userId) throw new HttpsError('invalid-argument', 'Captains leave with "Leave team" (after handing over), not by removing themselves');
      const member = await db.collection('players').doc(String(data.userId || '')).get();
      if (!member.exists || member.data().teamId !== team.id) throw new HttpsError('not-found', 'That player is not in your team');
      await member.ref.set({ teamId: null, teamJoinedAt: null }, { merge: true });
      await logTeamEvent('team_remove_member', userId, { removedUserId: member.id, removedName: member.data().name || null });
      return { removed: true };
    }

    case 'makeCaptain': {
      const team = await loadTeam(player.teamId);
      requireCaptain(team, userId);
      const member = await db.collection('players').doc(String(data.userId || '')).get();
      if (!member.exists || member.data().teamId !== team.id) throw new HttpsError('not-found', 'That player is not in your team');
      await db.collection('teams').doc(team.id).update({ captainId: member.id });
      await logTeamEvent('team_captain', userId, { newCaptainId: member.id, newCaptainName: member.data().name || null });
      return { captainId: member.id };
    }

    case 'setPolicy': {
      const team = await loadTeam(player.teamId);
      requireCaptain(team, userId);
      const joinPolicy = data.joinPolicy === 'invite' ? 'invite' : 'open';
      await db.collection('teams').doc(team.id).update({ joinPolicy });
      await logTeamEvent('team_policy', userId, { joinPolicy });
      return { joinPolicy };
    }

    case 'dissolve': {
      const team = await loadTeam(player.teamId);
      requireCaptain(team, userId);
      await dissolve(team.id, userId, 'dissolved by captain');
      return { dissolved: true };
    }

    default:
      throw new HttpsError('invalid-argument', 'Unknown team action');
  }
});

