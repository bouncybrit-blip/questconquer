/**
 * The API kit every engine uses, so they all look the same from outside:
 *
 *   defineApi({ name: 'identity', version: 1, operations: { 'team.create': async (payload, context) => … } })
 *
 * An API is a named, versioned set of operations. Each operation takes a JSON payload and the
 * caller's context ({ uid, signInProvider }) and returns a JSON result, or throws an ApiError.
 * Nothing here depends on Firebase: server.js turns an API into a Cloud Function (a callable
 * function today; an HTTP/REST endpoint later), and client.js calls it from an app.
 */

// Error codes follow Firebase / gRPC conventions, which map directly onto HTTP statuses for REST
const API_ERROR_CODES = {
  'invalid-argument': 400,
  'unauthenticated': 401,
  'permission-denied': 403,
  'not-found': 404,
  'already-exists': 409,
  'failed-precondition': 412,
  'resource-exhausted': 429,
  'internal': 500
};

class ApiError extends Error {
  /**
   * @param {string} code - one of API_ERROR_CODES
   * @param {string} message - shown to the player
   * @param {Object} details - machine-readable extras (e.g. { reason: 'needs-team' })
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.code = API_ERROR_CODES[code] ? code : 'internal';
    this.details = details;
  }
}

/**
 * @param {Object} spec
 *   name: short engine name ('identity', 'quests')
 *   version: integer, bumped on breaking changes (old versions can be served side by side)
 *   operations: { 'noun.verb': async (payload, context) => result }
 *   public: operation names callable without a signed-in (non-anonymous) account
 * @returns {Object} { name, version, operations, handle(op, payload, context) }
 */
function defineApi({ name, version, operations, public: publicOps = [] }) {
  return {
    name,
    version,
    operations,
    async handle(op, payload, context = {}) {
      const operation = Object.prototype.hasOwnProperty.call(operations, op) ? operations[op] : null;
      if (!operation) throw new ApiError('invalid-argument', `Unknown ${name} operation: ${op}`);
      if (!publicOps.includes(op) && (!context.uid || context.signInProvider === 'anonymous')) {
        throw new ApiError('unauthenticated', 'Sign in first');
      }
      return operation(payload || {}, context);
    }
  };
}

/**
 * The same API with a check before every operation, e.g. that the caller's account isn't suspended.
 * The check gets the operation's context and name, and throws an ApiError to refuse.
 * @param {Object} api - from defineApi
 * @param {Function} guard - async (context, op) => void
 */
function guardApi(api, guard) {
  return {
    ...api,
    async handle(op, payload, context = {}) {
      await guard(context, op);
      return api.handle(op, payload, context);
    }
  };
}

// The deployed function name for an API version, e.g. identity_v1
function functionName(api) {
  return `${api.name}_v${api.version}`;
}

// Firestore rejects undefined values; a JSON round trip drops them
function clean(value) {
  return JSON.parse(JSON.stringify(value));
}

export { ApiError, API_ERROR_CODES, defineApi, guardApi, functionName, clean };
