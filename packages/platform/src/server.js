/**
 * Server adapters: expose an API (api.js) as a Cloud Function.
 * Firebase is passed in, so engines and their tests never load it.
 */

import { ApiError } from './api.js';

/**
 * A callable function serving every operation of an API: the client sends { op, payload }.
 * @param {Object} api - from defineApi
 * @param {Object} firebase - { onCall, HttpsError, logger } from firebase-functions/v2
 */
function toCallable(api, { onCall, HttpsError, logger }) {
  return onCall(async (request) => {
    const { op, payload } = request.data || {};
    const context = {
      uid: request.auth ? request.auth.uid : null,
      signInProvider: request.auth ? request.auth.token.firebase.sign_in_provider : null
    };
    try {
      return await api.handle(op, payload, context);
    } catch (error) {
      if (error instanceof ApiError) throw new HttpsError(error.code, error.message, error.details);
      if (logger) logger.error(`${api.name} ${op} failed`, { error: error.message, stack: error.stack });
      throw new HttpsError('internal', 'Something went wrong on the server');
    }
  });
}

// REST (later): toHttp(api, { onRequest, verifyIdToken }) would serve POST /<name>/v<version>/<op>
// with the same handlers, mapping ApiError codes to API_ERROR_CODES statuses.

/**
 * The audit log (admin page → Audit log): one document per event in `events`.
 * @returns {Object} { log(event) }
 */
function createAuditLog({ db }) {
  return {
    log(event) {
      return db.collection('events').add(JSON.parse(JSON.stringify({ source: 'server', timestamp: Date.now(), ...event })));
    }
  };
}

export { toCallable, createAuditLog };
