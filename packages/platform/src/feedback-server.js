/**
 * Tester feedback (server): testers report, function by function, what works and what doesn't,
 * from a public page (apps/web/feedback.html). No sign-in is needed, so submissions are checked
 * and limited here, never written directly by browsers.
 *
 * API feedback v1:
 *   response.submit { name, email, platform, deviceModel, osVersion, appVersion, results: { itemId:
 *                     { status: 'works' | 'broken' | 'untested', comment } }, comments } → { id }
 *                     anyone (public); at most SUBMISSIONS_PER_DAY per network address per day
 *
 * Storage: testerFeedback/{id}. The email is personal data: sealed with the PII vault (organisers
 * reveal it through pii_v1 with a passkey check); emailHash (SHA-256 of the lower-cased address)
 * groups a tester's responses without showing the address. Organisers read responses through the
 * database rules (admins with an organiser session). Each response raises an info alert.
 */

import crypto from 'node:crypto';
import { ApiError, defineApi } from './api.js';

const PLATFORMS = ['iphone-app', 'android-app', 'web-phone', 'web-computer', 'other'];
const STATUSES = ['works', 'broken', 'untested'];
const MAX_ITEMS = 120;
const SUBMISSIONS_PER_DAY = 20;
const text = (value, max) => String(value == null ? '' : value).trim().slice(0, max);

/**
 * @param {Object} deps - { db, vault, audit, alerts (optional), now }
 */
function createFeedbackService({ db, vault, audit, alerts = null, now = () => Date.now() }) {
  const responses = () => db.collection('testerFeedback');

  // A simple daily limit per network address (hashed), since the page needs no sign-in
  async function withinLimit(ip) {
    const day = new Date(now()).toISOString().slice(0, 10);
    const key = crypto.createHash('sha256').update(`${ip || 'unknown'}:${day}`).digest('hex').slice(0, 32);
    const ref = db.collection('feedbackLimits').doc(key);
    return db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const count = doc.exists ? doc.data().count || 0 : 0;
      if (count >= SUBMISSIONS_PER_DAY) return false;
      tx.set(ref, { count: count + 1, day });
      return true;
    });
  }

  const api = defineApi({
    name: 'feedback',
    version: 1,
    public: ['response.submit'],
    operations: {
      'response.submit': async (payload, context) => {
        const name = text(payload.name, 80);
        const email = text(payload.email, 200).toLowerCase();
        if (name.length < 2) throw new ApiError('invalid-argument', 'Please give your name');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError('invalid-argument', 'Please give a valid email address');
        if (!PLATFORMS.includes(payload.platform)) throw new ApiError('invalid-argument', 'Which platform did you test on?');
        const results = {};
        const entries = Object.entries(payload.results || {});
        if (entries.length > MAX_ITEMS) throw new ApiError('invalid-argument', 'Too many items');
        for (const [itemId, value] of entries) {
          if (!/^[a-z0-9-]{1,40}$/.test(itemId) || !value || !STATUSES.includes(value.status)) continue;
          results[itemId] = { status: value.status, comment: text(value.comment, 1000) || null };
        }
        const comments = text(payload.comments, 5000) || null;
        if (!Object.keys(results).length && !comments) throw new ApiError('invalid-argument', 'Mark at least one function, or leave a comment');
        if (!(await withinLimit(context.ip))) throw new ApiError('failed-precondition', 'Too many responses from here today: please try again tomorrow');

        const ref = responses().doc();
        const broken = Object.values(results).filter(r => r.status === 'broken').length;
        await ref.set({
          name,
          emailHash: crypto.createHash('sha256').update(email).digest('hex'),
          pii: await vault.seal({ email }, `testerFeedback/${ref.id}`),
          platform: payload.platform,
          deviceModel: text(payload.deviceModel, 80) || null,
          osVersion: text(payload.osVersion, 40) || null,
          appVersion: text(payload.appVersion, 40) || null,
          results,
          comments,
          counts: {
            works: Object.values(results).filter(r => r.status === 'works').length,
            broken,
            untested: Object.values(results).filter(r => r.status === 'untested').length
          },
          userId: context.uid || null,
          submittedAt: now()
        });
        await audit.log({ type: 'feedback_submitted', userId: context.uid || null, feedbackId: ref.id, testerName: name, platform: payload.platform, broken }, context);
        if (alerts) {
          await alerts.raise({ key: `feedback:${ref.id}`, type: 'tester_feedback', severity: 'info',
            title: `Tester feedback from ${name}`, detail: `${payload.platform}${broken ? `: ${broken} not working` : ''}`, subject: { kind: 'feedback', id: ref.id } });
        }
        return { id: ref.id };
      }
    }
  });

  // For pii_v1: a response's sealed email
  async function envelopeOf(feedbackId) {
    const doc = await responses().doc(String(feedbackId)).get();
    return doc.exists ? doc.data().pii || null : null;
  }

  return { api, envelopeOf };
}

export { createFeedbackService, PLATFORMS as FEEDBACK_PLATFORMS };
