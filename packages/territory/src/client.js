/**
 * Territory client: what an app uses to show the map and record activities.
 *
 *   const territory = createTerritoryClient({ db });
 *
 *   Live data
 *     subscribeTerritories(cb)   cb([{ id, userId, teamId, type, timestamp, area, credit, feature }], { fromCache })   (nicknames: the player records)
 *                                fromCache: the device's stored copy, before the server's answer
 *     subscribePrivateLand(userId, cb)   cb([{ id, area, feature }])  the player's own land in their privacy zones
 *     subscribeLedger(cb), subscribeActivities(cb)
 *     subscribeRunoffs(userId, cb)   cb([runoff]) the runoffs the player is in (runoffs.js)
 *     subscribeSettings(cb)      cb(settings | null); settings/game (e.g. minPerimeterKm)
 *     saveSettings(fields)       organisers only (database rules check)
 *     loadActivityRecords(since) { activities, ledger } from a time on (e.g. a quest dry run)
 *     getTerritory(id)
 *
 *   Recording (the server makes every claim; the device only uploads the route)
 *     startSession(fields)       → recorder: { id, pointCount, add(point, time), flushIfDue(), finish(fields), cancel() }
 *     resumeSession(id)          → { data, points, times, recorder }   carry on after a reload
 *     findUnfinished(userId)     → [{ id, data }] still recording, finished or processing
 *     myClaimRoutes(userId, { limit })   → [{ id, finishedAt, territoryId, points }] the player's own
 *                                routes that claimed land, newest first (only they can read them)
 *     finishSession(id, fields), cancelSession(id)
 *     watchSession(id, cb)       cb({ state: 'saved-offline' | 'submitted' | 'done', result }) → unsubscribe
 *     submitRoute(fields, points, times)   a whole route at once (GPX upload) → session id
 *
 * Route points are [lat, lng]; times are ms timestamps.
 */

import { TerritoryLib } from './territory-lib.js';

const CHUNK_MAX_POINTS = 50;   // Upload a batch of route points at least this often…
const CHUNK_MAX_MS = 60000;    // …or this often, whichever comes first
const GPX_CHUNK_POINTS = 500;

/**
 * @param {Object} deps - { db: Firestore (compat; offline persistence recommended) }
 */
function createTerritoryClient({ db }) {
  const sessions = () => db.collection('sessions');
  const live = (query, cb, label) => query.onSnapshot((snapshot) => {
    const docs = [];
    snapshot.forEach(doc => docs.push({ id: doc.id, ...doc.data() }));
    cb(docs, { fromCache: snapshot.metadata.fromCache });
  }, error => console.error(`Failed to load ${label}:`, error));
  const docs = snap => snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

  function readTerritory(data) {
    let feature = null;
    try {
      feature = TerritoryLib.deserializeTerritory(data);
    } catch (error) {
      console.warn('Skipping territory with invalid geometry:', data.id, error);
    }
    if (!feature) return null;
    return {
      id: data.id,
      userId: data.userId,
      teamId: data.teamId || null,
      type: data.type || 'isolated',
      timestamp: data.timestamp || null,
      credit: data.credit || null,
      area: TerritoryLib.areaKm2(feature),
      feature
    };
  }

  // A recorder uploads route points in chunks; writes go to the device's offline store first,
  // so they survive a reload and are sent, in order, when there's a connection
  function recorder(ref, { seq = 0, pointCount = 0 } = {}) {
    let buffer = { lat: [], lng: [], t: [] };
    let lastFlush = Date.now();
    const rec = {
      id: ref.id,
      pointCount,
      chunksSent: seq,
      diagnostics: null,   // the app's latest GPS diagnostics, sent with each upload
      add(point, time) {
        buffer.lat.push(point[0]);
        buffer.lng.push(point[1]);
        buffer.t.push(time);
        rec.pointCount++;
        if (buffer.lat.length >= CHUNK_MAX_POINTS || Date.now() - lastFlush >= CHUNK_MAX_MS) rec.flush();
      },
      // Upload on a timer too, so a slow or stationary activity still reaches the server
      flushIfDue() {
        if (Date.now() - lastFlush >= CHUNK_MAX_MS) rec.flush();
      },
      flush() {
        const now = Date.now();
        lastFlush = now;
        const extra = rec.diagnostics ? { diagnostics: rec.diagnostics } : {};
        if (buffer.lat.length === 0) {
          // Nothing new (e.g. standing still): just show the server the app is still recording
          ref.update({ lastActivityAt: now, ...extra }).catch(error => console.error('Failed to update session:', error));
          return;
        }
        ref.collection('chunks').doc(String(seq).padStart(6, '0')).set({ seq, ...buffer })
          .catch(error => console.error('Failed to upload route chunk:', error));
        ref.update({ lastActivityAt: now, pointCount: rec.pointCount, ...extra })
          .catch(error => console.error('Failed to update session:', error));
        seq++;
        rec.chunksSent = seq;
        buffer = { lat: [], lng: [], t: [] };
      },
      finish(fields = {}) {
        rec.flush();
        const finishedAt = Date.now();
        return ref.update({ status: 'finished', finishedAt, lastActivityAt: finishedAt, pointCount: rec.pointCount, ...fields })
          .catch(error => console.error('Failed to finish session:', error));
      },
      cancel() {
        return ref.update({ status: 'cancelled' }).catch(error => console.error('Failed to cancel session:', error));
      }
    };
    return rec;
  }

  async function loadRoute(ref) {
    const chunks = await ref.collection('chunks').orderBy('seq').get();
    const points = [];
    const times = [];
    chunks.forEach((chunk) => {
      const { lat, lng, t } = chunk.data();
      lat.forEach((value, i) => {
        points.push([value, lng[i]]);
        times.push(t[i]);
      });
    });
    return { points, times, chunks: chunks.size };
  }

  return {
    subscribeTerritories: cb => live(db.collection('territories'), (list, meta) => cb(list.map(readTerritory).filter(Boolean), meta), 'territories'),
    subscribePrivateLand: (userId, cb) => live(db.collection('privateLand').where('userId', '==', userId),
      list => cb(list.map(readTerritory).filter(Boolean)), 'private land'),
    subscribeLedger: cb => live(db.collection('ledger'), cb, 'ledger'),
    subscribeRunoffs: (userId, cb) => live(db.collection('runoffs').where('playerIds', 'array-contains', userId), cb, 'runoffs'),
    subscribeActivities: cb => live(db.collection('activities'), cb, 'activities'),
    subscribeSettings: cb => db.collection('settings').doc('game').onSnapshot(
      doc => cb(doc.exists ? doc.data() : null),
      error => console.error('Failed to load settings:', error)
    ),
    saveSettings: fields => db.collection('settings').doc('game').set(fields, { merge: true }),
    async loadSettings() {
      const doc = await db.collection('settings').doc('game').get();
      return doc.exists ? doc.data() : null;
    },
    async loadActivityRecords(since) {
      const [activities, ledger] = await Promise.all([
        db.collection('activities').where('timestamp', '>=', since).get(),
        db.collection('ledger').where('timestamp', '>=', since).get()
      ]);
      return { activities: docs(activities), ledger: docs(ledger) };
    },
    async getTerritory(id) {
      const doc = await db.collection('territories').doc(id).get();
      return doc.exists ? { id: doc.id, ...doc.data() } : null;
    },

    // fields: { userId, userName, teamId, mode, startedAt, device }
    startSession(fields) {
      const ref = sessions().doc();
      ref.set({ status: 'recording', lastActivityAt: Date.now(), pointCount: 0, ...fields })
        .catch(error => console.error('Failed to start session:', error));
      return recorder(ref);
    },

    async resumeSession(id) {
      const ref = sessions().doc(id);
      const data = (await ref.get()).data();
      const { points, times, chunks } = await loadRoute(ref);
      return { data, points, times, recorder: recorder(ref, { seq: chunks, pointCount: points.length }) };
    },

    async loadSession(id) {
      return (await sessions().doc(id).get()).data() || null;
    },

    async findUnfinished(userId) {
      const snapshot = await sessions()
        .where('userId', '==', userId)
        .where('status', 'in', ['recording', 'finished', 'processing'])
        .get();
      return snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() }));
    },

    async myClaimRoutes(userId, { limit = 30 } = {}) {
      const snapshot = await sessions().where('userId', '==', userId).where('status', '==', 'done').get();
      const claims = snapshot.docs
        .map(doc => ({ ref: doc.ref, id: doc.id, data: doc.data() }))
        .filter(s => s.data.result && ['claimed', 'runoff'].includes(s.data.result.result))
        .sort((a, b) => (b.data.finishedAt || 0) - (a.data.finishedAt || 0))
        .slice(0, limit);
      return Promise.all(claims.map(async (s) => {
        const { points } = await loadRoute(s.ref);
        return { id: s.id, finishedAt: s.data.finishedAt || null, territoryId: s.data.result.territoryId || null, points };
      }));
    },

    finishSession: (id, fields = {}) => sessions().doc(id).update({ status: 'finished', ...fields }),
    cancelSession: id => sessions().doc(id).update({ status: 'cancelled' }),

    // The server's verdict when it arrives (also after a reload, for activities still being processed)
    watchSession(id, cb) {
      const unsubscribe = sessions().doc(id).onSnapshot({ includeMetadataChanges: true }, (doc) => {
        const data = doc.data();
        if (!data) return;
        if (data.status === 'done' || data.status === 'error') {
          unsubscribe();
          cb({ state: 'done', result: data.result || {} });
        } else {
          cb({ state: doc.metadata.hasPendingWrites ? 'saved-offline' : 'submitted' });
        }
      }, error => console.error('Failed to watch session:', error));
      return unsubscribe;
    },

    // Session and route chunks in one batch, then mark it finished: the server makes the claim
    // sign: async (sessionId, finishedAt) => the device's signature of the route, or null
    submitRoute(fields, points, times, { sign = null } = {}) {
      const ref = sessions().doc();
      const batch = db.batch();
      batch.set(ref, { status: 'recording', lastActivityAt: Date.now(), pointCount: points.length, ...fields });
      for (let start = 0, seq = 0; start < points.length; start += GPX_CHUNK_POINTS, seq++) {
        const slice = points.slice(start, start + GPX_CHUNK_POINTS);
        batch.set(ref.collection('chunks').doc(String(seq).padStart(6, '0')), {
          seq,
          lat: slice.map(p => p[0]),
          lng: slice.map(p => p[1]),
          t: times.slice(start, start + GPX_CHUNK_POINTS)
        });
      }
      const committed = batch.commit();
      const finishedAt = times[times.length - 1];
      Promise.resolve(sign ? sign(ref.id, finishedAt).catch(() => null) : null)
        .then(signature => ref.update({ status: 'finished', finishedAt, ...(signature ? { signature } : {}) }))
        .catch(error => console.error('Failed to finish GPX session:', error));
      return { id: ref.id, committed };
    }
  };
}

/**
 * Strava import: connect the player's Strava account, list recent activities, preview one's route
 * and claim it (the server fetches the route from Strava itself).
 *   strava.status() / .connect() (sends the browser to Strava) / .finish({ code, state, scope }) / .disconnect()
 *   strava.list() → activities; strava.route(id) → { name, points, times }; strava.claim(id) → { sessionId }
 * @param {Object} deps - { api: (op, payload) => Promise for strava v1 }
 */
function createStravaClient({ api }) {
  return {
    status: () => api('status'),
    async connect() {
      const { url } = await api('connect.start');
      window.location.assign(url);
    },
    finish: params => api('connect.finish', params),
    disconnect: () => api('disconnect'),
    list: async () => (await api('activities.list')).activities,
    route: id => api('activities.route', { id }),
    claim: id => api('activities.import', { id })
  };
}

export { createTerritoryClient, createStravaClient };
