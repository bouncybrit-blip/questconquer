/**
 * One-off changes to stored data, run by the server (finishStaleSessions, every 15 minutes) until each
 * is done: migrations/{name} records when it finished, so each runs once per project.
 *
 * privacy-1: what every player can read holds only IDs and what the game shows or scores.
 *   territories   nickname, times, device, session and signature move to claimRecords/{id} (server only)
 *   activities    nickname, start time, duration, device, session and signature removed
 *   questEvents   device and session removed
 *   players       "questing now" moves to presence/{uid} (shown only as each player chooses)
 */

const MIGRATIONS = {
  'privacy-1': async ({ db, FieldValue }) => {
    const del = FieldValue.delete();
    const strip = (data, fields) => Object.fromEntries(fields.filter(f => f in data).map(f => [f, del]));
    let changed = 0;

    for (const doc of (await db.collection('territories').get()).docs) {
      const t = doc.data();
      const moved = ['userName', 'claimedArea', 'selfIntersecting', 'mode', 'startTime', 'sessionId', 'deviceId', 'signature', 'createdAt'];
      const update = strip(t, moved);
      if (!Object.keys(update).length) continue;
      await db.collection('claimRecords').doc(`legacy-${doc.id}`).set({
        territoryId: doc.id, userId: t.userId || null, claimedBy: t.claimedBy || t.userId || null, teamId: t.teamId || null,
        kind: t.kind || null, type: t.type || null, claimedArea: t.claimedArea || null, selfIntersecting: Boolean(t.selfIntersecting),
        mode: t.mode || null, startedAt: t.startTime || null, finishedAt: null, sessionId: t.sessionId || null,
        deviceId: t.deviceId || null, signature: t.signature || 'unsigned',
        timestamp: t.timestamp || (t.createdAt ? Date.parse(t.createdAt) : null)
      });
      if (!t.timestamp && t.createdAt) update.timestamp = Date.parse(t.createdAt);
      await doc.ref.update(update);
      changed++;
    }

    const cleanAll = async (name, fields) => {
      for (const doc of (await db.collection(name).get()).docs) {
        const update = strip(doc.data(), fields);
        if (Object.keys(update).length) {
          await doc.ref.update(update);
          changed++;
        }
      }
    };
    await cleanAll('activities', ['userName', 'startTime', 'durationS', 'sessionId', 'deviceId', 'signature']);
    await cleanAll('ledger', ['userName']);
    await cleanAll('questEvents', ['sessionId', 'deviceId']);
    await cleanAll('players', ['activeSince', 'activeMode', 'lastActiveAt']);
    return { changed };
  }
};

/**
 * @param {Object} deps - { db, FieldValue, logger }
 * @returns {Object} { run() → { [name]: result } for the migrations run this time }
 */
function createMigrations({ db, FieldValue, logger = console }) {
  return {
    async run() {
      const results = {};
      for (const [name, migrate] of Object.entries(MIGRATIONS)) {
        const ref = db.collection('migrations').doc(name);
        if ((await ref.get()).exists) continue;
        results[name] = await migrate({ db, FieldValue });
        await ref.set({ doneAt: Date.now(), ...results[name] });
        logger.info('Migration done', { name, ...results[name] });
      }
      return results;
    }
  };
}

export { createMigrations };
