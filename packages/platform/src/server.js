/**
 * Server adapters: expose an API (api.js) as a Cloud Function.
 * Firebase is passed in, so engines and their tests never load it.
 */

import { ApiError } from './api.js';

/**
 * A callable function serving every operation of an API: the client sends { op, payload }.
 * The operation's context carries who is calling and from where (for the audit log).
 * @param {Object} api - from defineApi
 * @param {Object} firebase - { onCall, HttpsError, logger } from firebase-functions/v2
 * @param {Object} options - onCall options, e.g. { serviceAccount: 'pii-reveal@' }
 */
function toCallable(api, { onCall, HttpsError, logger }, options = {}) {
  return onCall(options, async (request) => {
    const { op, payload } = request.data || {};
    const raw = request.rawRequest || { headers: {} };
    const forwarded = String((raw.headers && raw.headers['x-forwarded-for']) || '').split(',')[0].trim();
    const token = request.auth ? request.auth.token : {};
    const context = {
      uid: request.auth ? request.auth.uid : null,
      signInProvider: request.auth ? token.firebase.sign_in_provider : null,
      token: request.auth ? {
        email: token.email || null,
        emailVerified: Boolean(token.email_verified),
        name: token.name || null,
        authTime: token.auth_time ? token.auth_time * 1000 : null
      } : null,
      ip: forwarded || raw.ip || null,
      userAgent: (raw.headers && raw.headers['user-agent']) || null,
      origin: (raw.headers && raw.headers.origin) || null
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

export { toCallable };
export { createAuditService, PII_FIELDS } from './audit-server.js';
export { createAlertService } from './alerts-server.js';
export { createFeedbackService, FEEDBACK_PLATFORMS } from './feedback-server.js';
export { createChangeIntents, INTENT_TTL_MS } from './change-intents.js';
export { createRateLimiter } from './rate-limit.js';
export { createVault, createKmsVault, createLocalVault } from './vault.js';
