/**
 * Tester feedback (server): testers report, function by function, what works and what doesn't,
 * from a public page (apps/web/feedback.html). No sign-in is needed, so submissions are checked
 * and limited here, never written directly by browsers.
 *
 * Testers sign up first (apps/web/tester-signup.html) with their name, email, phone (iPhone or
 * Android), system version and phone brand. Each time a signed-up tester starts a GPS recording in
 * the app, they're emailed a link to the feedback page for that run (feedback.html?run=<token>), so
 * every run gets its own response, tied to its session for matching experiences to bugs. A tester
 * is matched to a player by the email they sign in to the app with (its hash).
 *
 * API feedback v1:
 *   tester.signUp   { name, email, os: 'iphone' | 'android', osVersion, brand, model } → { ok }
 *                     anyone (public); signing up again with the same email updates the details
 *   run.get         { run } → { name, platform, deviceModel, osVersion, startedAt, responded }
 *                     anyone holding the run's link (public): to fill in the feedback page
 *   response.submit { name, email, platform, deviceModel, osVersion, appVersion, results: { itemId:
 *                     { status: 'works' | 'broken' | 'untested', comment } }, comments, run } → { id }
 *                     anyone (public); with a run link the email may be left out (the tester's is used)
 *   All three: at most SUBMISSIONS_PER_DAY per network address per day (run.get isn't limited)
 *
 * Jobs: onSessionWritten(sessionId, before, after): a new GPS session by a signed-up tester gets a
 * run (testerRuns/{sessionId}) and the email with its link.
 *
 * Storage: testers/{emailHash} (name, phone, sealed email), testerRuns/{sessionId} (server only:
 * the run's secret link token, tester, player, when; respondedAt once answered), testerFeedback/{id}
 * (runId and testerId when it came from a run link). The email is personal data: sealed with the PII vault (organisers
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
const TESTER_OS = { iphone: 'iphone-app', android: 'android-app' };
const RUN_MODES = ['gps'];   // live recordings; GPX uploads and organisers' Click drawings get no email
const text = (value, max) => String(value == null ? '' : value).trim().slice(0, max);
const hashOf = email => crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
const validEmail = email => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * @param {Object} deps - { db, vault, audit, alerts (optional), now, and for the run emails:
 *   emailOf: async uid => the player's sign-in email (Firebase Auth), or null
 *   mailer: { send({ to, subject, text, html }) }, or null (no email: runs are still recorded)
 *   siteUrl: the site the feedback link points at, e.g. 'https://questconquer-dev.web.app'
 *   logger }
 */
function createFeedbackService({ db, vault, audit, alerts = null, now = () => Date.now(), emailOf = null, mailer = null, siteUrl = '', logger = console }) {
  const responses = () => db.collection('testerFeedback');
  const testers = () => db.collection('testers');
  const runs = () => db.collection('testerRuns');

  async function runByToken(token) {
    if (!/^[a-f0-9]{48}$/.test(String(token || ''))) return null;
    const snap = await runs().where('token', '==', String(token)).limit(1).get();
    return snap.empty ? null : { id: snap.docs[0].id, ...snap.docs[0].data() };
  }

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
    public: ['tester.signUp', 'run.get', 'response.submit'],
    operations: {
      'tester.signUp': async (payload, context) => {
        const name = text(payload.name, 80);
        const email = text(payload.email, 200).toLowerCase();
        const brand = text(payload.brand, 40);
        if (name.length < 2) throw new ApiError('invalid-argument', 'Please give your name');
        if (!validEmail(email)) throw new ApiError('invalid-argument', 'Please give a valid email address');
        if (!TESTER_OS[payload.os]) throw new ApiError('invalid-argument', 'Is your phone an iPhone or Android?');
        if (!text(payload.osVersion, 40)) throw new ApiError('invalid-argument', 'Which system version is your phone on?');
        if (!brand) throw new ApiError('invalid-argument', 'Which brand is your phone?');
        if (!(await withinLimit(context.ip))) throw new ApiError('failed-precondition', 'Too many sign-ups from here today: please try again tomorrow');

        const id = hashOf(email);
        const ref = testers().doc(id);
        const existing = await ref.get();
        await ref.set({
          name,
          pii: await vault.seal({ email }, `testers/${id}`),
          os: payload.os,
          osVersion: text(payload.osVersion, 40),
          brand,
          model: text(payload.model, 80) || null,
          signedUpAt: existing.exists ? existing.data().signedUpAt : now(),
          updatedAt: now(),
          runs: existing.exists ? existing.data().runs || 0 : 0
        });
        await audit.log({ type: existing.exists ? 'tester_updated' : 'tester_signed_up', testerId: id, testerName: name, os: payload.os }, context);
        if (alerts && !existing.exists) {
          await alerts.raise({ key: `tester:${id}`, type: 'tester_signed_up', severity: 'info',
            title: `New tester: ${name}`, detail: `${brand} · ${payload.os === 'iphone' ? 'iOS' : 'Android'} ${text(payload.osVersion, 40)}`, subject: { kind: 'tester', id } });
        }
        return { ok: true };
      },

      'run.get': async (payload) => {
        const run = await runByToken(payload.run);
        if (!run) throw new ApiError('not-found', 'This feedback link isn\'t valid. Use the latest email, or fill in the form without it.');
        const tester = (await testers().doc(run.testerId).get()).data() || {};
        return {
          name: tester.name || '',
          platform: TESTER_OS[tester.os] || 'other',
          deviceModel: [tester.brand, tester.model].filter(Boolean).join(' '),
          osVersion: tester.osVersion ? `${tester.os === 'iphone' ? 'iOS' : 'Android'} ${tester.osVersion}` : '',
          startedAt: run.startedAt || null,
          responded: Boolean(run.respondedAt)
        };
      },

      'response.submit': async (payload, context) => {
        const run = payload.run ? await runByToken(payload.run) : null;
        if (payload.run && !run) throw new ApiError('not-found', 'This feedback link isn\'t valid. Use the latest email, or fill in the form without it.');
        const name = text(payload.name, 80);
        const email = text(payload.email, 200).toLowerCase();
        if (name.length < 2) throw new ApiError('invalid-argument', 'Please give your name');
        if (!(run && !email) && !validEmail(email)) throw new ApiError('invalid-argument', 'Please give a valid email address');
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
          emailHash: email ? hashOf(email) : run.testerId,
          pii: email ? await vault.seal({ email }, `testerFeedback/${ref.id}`) : null,
          // From a run's link: which tester and which activity (sessions/{runId}), to match with bugs
          runId: run ? run.id : null,
          testerId: run ? run.testerId : null,
          runStartedAt: run ? run.startedAt || null : null,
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
          userId: context.uid || (run && run.userId) || null,
          submittedAt: now()
        });
        if (run) await runs().doc(run.id).update({ respondedAt: now(), feedbackIds: [...(run.feedbackIds || []), ref.id] });
        await audit.log({ type: 'feedback_submitted', userId: context.uid || null, feedbackId: ref.id, testerName: name, platform: payload.platform, broken, runId: run ? run.id : null }, context);
        if (alerts) {
          await alerts.raise({ key: `feedback:${ref.id}`, type: 'tester_feedback', severity: 'info',
            title: `Tester feedback from ${name}`, detail: `${payload.platform}${run ? ' · test run' : ''}${broken ? `: ${broken} not working` : ''}`, subject: { kind: 'feedback', id: ref.id } });
        }
        return { id: ref.id };
      }
    }
  });

  // A new GPS recording by a signed-up tester: a run with its own feedback link, emailed to them.
  // Never stops the activity: any failure is only logged.
  async function onSessionWritten(sessionId, before, after) {
    if (before || !after || !RUN_MODES.includes(after.mode) || !after.userId || !emailOf) return;
    try {
      const email = await emailOf(after.userId);
      if (!email) return;
      const testerId = hashOf(email);
      const testerRef = testers().doc(testerId);
      const tester = await testerRef.get();
      if (!tester.exists) return;

      const ref = runs().doc(sessionId);
      const token = crypto.randomBytes(24).toString('hex');
      const startedAt = after.startedAt || now();
      const created = await db.runTransaction(async (tx) => {
        if ((await tx.get(ref)).exists) return false;   // the trigger fired twice
        tx.set(ref, { token, testerId, userId: after.userId, mode: after.mode, startedAt, createdAt: now(), emailedAt: null });
        return true;
      });
      if (!created) return;
      await testerRef.update({ runs: (tester.data().runs || 0) + 1, lastRunAt: startedAt });

      if (!mailer) return;
      const link = `${siteUrl.replace(/\/$/, '')}/feedback.html?run=${token}`;
      const when = new Date(startedAt).toUTCString();
      const first = tester.data().name.split(/\s+/)[0];
      await mailer.send({
        to: email,
        subject: 'QuestConquer: how did this run go?',
        text: `Hi ${first},\n\nYou've just started a recording in QuestConquer (${when}). When you've finished, please tell us how it went:\n\n${link}\n\nThis link is for this run only, so we can match what you report with what the app recorded. Each run gets its own email.\n\nThanks for testing!`,
        html: `<p>Hi ${escapeHtml(first)},</p><p>You've just started a recording in QuestConquer (${escapeHtml(when)}). When you've finished, please tell us how it went:</p><p><a href="${escapeHtml(link)}">Give feedback on this run</a></p><p>This link is for this run only, so we can match what you report with what the app recorded. Each run gets its own email.</p><p>Thanks for testing!</p>`
      });
      await ref.update({ emailedAt: now() });
    } catch (error) {
      logger.error('Tester run email failed', { sessionId, error: error.message });
    }
  }

  // For pii_v1: a response's sealed email, and the record it's bound to. A response from a run
  // link without an email uses the tester's sign-up email.
  async function envelopeOf(feedbackId) {
    const doc = await responses().doc(String(feedbackId)).get();
    if (!doc.exists) return null;
    const data = doc.data();
    if (data.pii) return { envelope: data.pii, aad: `testerFeedback/${feedbackId}` };
    if (!data.testerId) return null;
    const tester = await testers().doc(data.testerId).get();
    return tester.exists && tester.data().pii ? { envelope: tester.data().pii, aad: `testers/${data.testerId}` } : null;
  }

  return { api, envelopeOf, onSessionWritten };
}

export { createFeedbackService, PLATFORMS as FEEDBACK_PLATFORMS };
