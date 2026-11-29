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
 * The audit log from an app. The device reports what only it can see (sign-in method, a GPX
 * check, starting or cancelling an activity); the server stamps each report with the account,
 * time, IP address and device, seals the personal data and adds it to the hash-chained log.
 * Reports wait in local storage until the server confirms them, so ones made offline or just
 * before the app closes are sent on the next visit (each has its own ID, so resends don't duplicate).
 *
 * Organisers read the log a page at a time (every read is itself logged), and reveal sealed
 * personal data with a passkey step-up grant and a reason.
 *
 * @param {Object} options
 *   api: (op, payload) => Promise for audit v1
 *   piiApi: (op, payload) => Promise for pii v1 (organiser pages only)
 *   storage: localStorage-like, or null
 * @returns {Object} { log(event), send(event), logKey(), flush(userId), page({ before, limit }),
 *   reveal({ grantId, reason, eventId | playerId }), openAppLog({ eventId, grantId?, reason? }),
 *   downloadMyData(), openFormerPlayer({ keyFile, grantId, reason }) }
 */
function createAuditClient({ api, piiApi = null, storage }) {
  const KEY = 'tc.pendingReports';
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
  const newId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
  const send = (id, report) => api('client.report', { id, type: report.type, details: report.details }).then(() => forget(id));

  return {
    // event: { type, userId, …details }; the server decides who and when, the rest is the device's report
    log(event) {
      const { type, userId, ...details } = JSON.parse(JSON.stringify(event));
      const id = newId();
      const pending = read();
      pending[id] = { type, userId, details };
      write(pending);
      send(id, pending[id]).catch(error => console.error(`Failed to report ${type} (will retry next visit):`, error));
    },
    // A report sent now or not at all (nothing kept on the device to retry): e.g. the sealed app logs
    send(event) {
      const { type, userId, ...details } = JSON.parse(JSON.stringify(event));
      return api('client.report', { id: newId(), type, details });
    },
    // The vault's public key ({ pem, kid }), for sealing the app's logs on the device (sealed-log.js)
    logKey: () => api('client.key'),
    flush(userId) {
      for (const [id, report] of Object.entries(read())) {
        if (report.userId !== userId) continue;
        send(id, report).catch(error => console.error('Failed to resend report:', error));
      }
    },
    page: ({ before = null, limit = 500 } = {}) => api('log.page', { before, limit }),
    reveal(request) {
      if (!piiApi) throw new Error('This page cannot reveal personal data');
      return piiApi('reveal', request);
    },
    // The player's own copy of their data, with their key file (needs a sign-in in the last 10 minutes)
    downloadMyData() {
      if (!piiApi) throw new Error('This page cannot download data');
      return piiApi('myData.download', {});
    },
    // Organisers: a former player's records, unlocked with the key file they sent ({ keyFile, grantId, reason })
    openFormerPlayer(request) {
      if (!piiApi) throw new Error('This page cannot open records');
      return piiApi('formerPlayer.open', request);
    },
    // A phone's sealed logs: { eventId, grantId?, reason? } → { segments: [{ id, entries }], unlockedUntil }.
    // The first in an organiser session needs a passkey grant and a reason; the rest of the session doesn't
    openAppLog(request) {
      if (!piiApi) throw new Error('This page cannot open phone logs');
      return piiApi('appLog.open', request);
    }
  };
}

/**
 * Alerts for organisers: things to look at, raised by the server (questionable names, security events…).
 * @param {Object} options - { db (Firestore compat), api: (op, payload) => Promise for alerts v1 }
 * @returns {Object} { subscribe(cb) → unsubscribe, update(id, status, note) }
 */
function createAlertsClient({ db, api }) {
  return {
    subscribe(cb) {
      return db.collection('alerts').onSnapshot((snapshot) => {
        const alerts = [];
        snapshot.forEach(doc => alerts.push({ id: doc.id, ...doc.data() }));
        cb(alerts.sort((a, b) => b.lastSeenAt - a.lastSeenAt));
      }, error => console.error('Failed to load alerts:', error));
    },
    update: (id, status, note = null) => api('alert.update', { id, status, note })
  };
}

export { createApiClient, firebaseCallable, createAuditClient, createAlertsClient };
export { startSegment, segmentAad } from './sealed-log.js';
