/**
 * Rate limits: how many times someone can do something in a fixed window. One small counter per
 * caller, action and window, named by a hash so it doesn't say who it's for; old ones are swept.
 *
 * Counters are added to without a transaction, so a burst of calls doesn't queue up behind them.
 */

import crypto from 'node:crypto';
import { ApiError } from './api.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const API_DEFAULT = { max: 300, windowMs: MINUTE };   // any one caller, every API together
const API_PUBLIC = { max: 60, windowMs: MINUTE };     // callers who aren't signed in, by address
// What creates things for other people to see, or costs the most
const OPERATION_LIMITS = {
  'team.create': { max: 10, windowMs: HOUR },
  'team.join': { max: 30, windowMs: HOUR },
  'team.invite': { max: 60, windowMs: HOUR },
  'entry.enter': { max: 60, windowMs: HOUR },
  'profile.setNickname': { max: 20, windowMs: HOUR },
  'tester.signUp': { max: 10, windowMs: HOUR },
  'response.submit': { max: 30, windowMs: HOUR },
  'client.report': { max: 120, windowMs: HOUR }   // device reports, including sealed app logs (up to 500 kB each)
};

function createRateLimiter({ db, FieldValue, logger = console, now = () => Date.now() }) {
  const counters = () => db.collection('rateLimits');

  /** Count one more; true if it's within the limit */
  async function allow(key, { max, windowMs }) {
    const at = now();
    const window = Math.floor(at / windowMs);
    const id = crypto.createHash('sha256').update(`${key}|${windowMs}|${window}`).digest('hex');
    const ref = counters().doc(id);
    await ref.set({ count: FieldValue.increment(1), expiresAt: (window + 2) * windowMs }, { merge: true });
    return (await ref.get()).data().count <= max;
  }

  // Every API's guard. A problem with the counters doesn't stop the game
  async function assertWithinLimits(context = {}, op = null) {
    const caller = context.uid ? `user:${context.uid}` : context.ip ? `ip:${context.ip}` : null;
    if (!caller) return;
    let ok = true;
    try {
      ok = await allow(caller, context.uid ? API_DEFAULT : API_PUBLIC);
      if (ok && OPERATION_LIMITS[op]) ok = await allow(`${caller}|${op}`, OPERATION_LIMITS[op]);
    } catch (error) {
      logger.error('Rate limit check failed', { op, error: error.message });
    }
    if (!ok) throw new ApiError('resource-exhausted', 'That\'s too many requests: please wait a while and try again', { reason: 'rate-limited' });
  }

  async function sweep() {
    const old = await counters().where('expiresAt', '<', now()).limit(500).get();
    await Promise.all(old.docs.map(doc => doc.ref.delete()));
    return old.docs.length;
  }

  return { allow, assertWithinLimits, sweep };
}

export { createRateLimiter, OPERATION_LIMITS, API_DEFAULT, API_PUBLIC };
