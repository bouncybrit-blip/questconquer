/**
 * Client side of the API kit: call an engine's API from an app, and the device's audit log.
 */

import { ApiError } from './api.js';

/**
 * @param {Function} callFunction - (functionName, data) => Promise<result>; e.g. a Firebase httpsCallable wrapper
 * @returns {Function} (api, version) => (op, payload) => Promise<result>, throwing ApiError
 */
function createApiClient(callFunction) {
  return (name, version) => async (op, payload = {}) => {
    try {
      return await callFunction(`${name}_v${version}`, { op, payload });
    } catch (error) {
      // Firebase reports codes as 'functions/<code>'
      const code = String(error.code || 'internal').replace(/^functions\//, '');
      throw new ApiError(code, error.message, error.details);
    }
  };
}

// The usual transport: Firebase callable functions (compat SDK)
function firebaseCallable(firebaseApp, region = 'us-central1') {
  return async (name, data) => (await firebaseApp.functions(region).httpsCallable(name)(data)).data;
}

/**
 * Audit events recorded on the device (sign-in, activity start, GPX checks…). Each event is kept
 * in local storage until the server confirms it, so events recorded offline or just before the
 * app closes are sent on the next visit. IDs are chosen up front, so a resend never duplicates.
 * @param {Object} options - { db (Firestore compat), storage (localStorage-like or null) }
 * Organisers read it back a page at a time (database rules: admins only).
 * @returns {Object} { log(event), flush(userId), page({ limit, after }) → { events, cursor, more } }
 */
function createAuditClient({ db, storage }) {
  const KEY = 'tc.pendingEvents';
  const read = () => {
    try { return JSON.parse((storage && storage.getItem(KEY)) || '{}'); } catch (error) { return {}; }
  };
  const write = (pending) => {
    try { if (storage) storage.setItem(KEY, JSON.stringify(pending)); } catch (error) { /* per-device convenience only */ }
  };
  const forget = (id) => {
    const pending = read();
    delete pending[id];
    write(pending);
  };
  const send = (id, event) => db.collection('events').doc(id).set(event).then(() => forget(id));

  return {
    log(event) {
      const id = db.collection('events').doc().id;
      const clean = JSON.parse(JSON.stringify(event));
      const pending = read();
      pending[id] = clean;
      write(pending);
      send(id, clean).catch(error => console.error(`Failed to log ${event.type} (will retry next visit):`, error));
    },
    // Newest first; pass the returned cursor as `after` for the next page
    async page({ limit = 500, after = null } = {}) {
      let query = db.collection('events').orderBy('timestamp', 'desc').limit(limit);
      if (after) query = query.startAfter(after);
      const snapshot = await query.get();
      return {
        events: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })),
        cursor: snapshot.docs.length ? snapshot.docs[snapshot.docs.length - 1] : after,
        more: snapshot.size >= limit
      };
    },
    flush(userId) {
      for (const [id, event] of Object.entries(read())) {
        if (event.userId !== userId) continue;
        send(id, event).catch((error) => {
          // Events can only be created, so a refused resend means it already reached the server
          if (error.code === 'permission-denied') forget(id);
          else console.error('Failed to resend event:', error);
        });
      }
    }
  };
}

export { createApiClient, firebaseCallable, createAuditClient };
