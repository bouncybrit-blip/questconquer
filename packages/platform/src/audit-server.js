/**
 * Audit service (server): the trustworthy record of who did what.
 *
 * - Only the server writes audit events. Players' devices report what only they can see (e.g. a
 *   GPX check) through the API, and those are stamped with the caller's account, server time,
 *   IP address and device, and marked as client-reported. Devices may only report CLIENT_TYPES
 *   (including app_log: the app's console and activity traces, sent by the player from Help).
 * - App logs are sealed on the phone for the vault (sealed-log.js) and stay sealed: the segments
 *   are kept in appLogs/{eventId} (the event holds their hash, so the chain covers them). An
 *   organiser unlocks phone logs once per organiser session (passkey and a reason), then opens
 *   each without asking again; every opening is logged.
 * - Who did it (actor) and where it came from (source) are set by the server code that calls
 *   log(), never taken from the event's data, so data a player supplied can't pose as the server.
 *   Only server events raise alerts.
 * - Personal data in an event (PII_FIELDS: email, real name, IP, device, GPS routes, file names)
 *   is sealed into one encrypted envelope (`pii`); the rest stays readable for investigations.
 * - sealPending() (every few minutes) chains new events: each gets a sequence number and a hash
 *   over its content and the previous event's hash (audit-chain.js), then is copied to the audit
 *   bucket, whose retention policy stops anyone deleting or changing it.
 * - Admins read the log through the API, and every page they read is itself logged.
 *
 * API audit v1 (organisers with a live organiser session, except client.report):
 *   log.page { before, limit }       → { events (personal data still encrypted; piiFields lists it), more, head }
 *   client.report { id, type, details } → { recorded }    any signed-in player; idempotent by id
 *                                    (app_log details: { note, recorder, segments: sealed log segments })
 *   client.key {}                    → { pem, kid }   the vault's public key, for sealing app logs (any signed-in player)
 *
 * API pii v1 (admins with a fresh passkey step-up; deployed to run as the only account that can
 * decrypt):
 *   reveal { grantId, reason, eventId | playerId | feedbackId } → { fields }   every reveal is audited with its reason
 *          (feedbackId: a tester feedback response's email, through useFeedback)
 *   appLog.open { eventId, grantId?, reason? } → { segments: [{ id, entries: [[time, kind, sessionId, text]] }], unlockedUntil }
 *          an app_log event's phone logs (organisers with auditadmin). The first in an organiser
 *          session needs a pii grant and a reason (details.reason 'unlock-required' until then);
 *          the unlock lasts until the organiser session ends
 *
 * Storage: events/{id}, auditChain/head (seq, hash, exportedThrough), the audit bucket,
 * appLogs/{eventId} (sealed segments), appLogUnlocks/{organiser uid}. All server-only.
 */

import crypto from 'node:crypto';
import { ApiError, defineApi } from './api.js';
import { GENESIS, hashEvent } from './audit-chain.js';

// Personal data: never stored in the clear in the audit log
const PII_FIELDS = ['email', 'realName', 'ip', 'userAgent', 'device', 'route', 'gpxName', 'fileName'];
// Fields the server sets; a client report can't supply them
const RESERVED = ['id', 'type', 'userId', 'userName', 'teamId', 'timestamp', 'recordedAt', 'source', 'actor', 'pii', 'piiFields',
  'seq', 'prevHash', 'hash', 'sealed', 'sealedAt', 'clientEventId'];
// What a device may report (anything security-relevant is recorded by the server itself)
const CLIENT_TYPES = ['activity_start', 'activity_resume', 'activity_cancel', 'gpx_check', 'recording_trace', 'app_log'];
// Set by log() itself, never from the event
const SERVER_SET = ['actor', 'source', 'recordedAt', 'pii', 'piiFields', 'seq', 'prevHash', 'hash', 'sealed', 'sealedAt'];
const MAX_REPORT_BYTES = 20000;
const MAX_APP_LOG_BYTES = 500000;   // the phone keeps less than this (apps/web/src/app-log.js)
const MAX_APP_LOG_SEGMENTS = 200;
const SEAL_BATCH = 200;
const REVEAL_REASON_MIN = 8;

/**
 * @param {Object} deps
 *   db: Firestore (admin), FieldValue
 *   vault: { seal(value, aad), open(envelope, aad) } (platform/vault.js)
 *   identity: { requireOrganiser(context), getPlayer(uid), checkGrant(grantId, uid, purpose), privateEnvelope(uid) }
 *             (set later with useIdentity, since identity also logs through this service)
 *   bucket: { file(name).save(text, options) } for the locked copy, or null
 *   logger
 */
function createAuditService({ db, FieldValue, vault, bucket = null, logger = console }) {
  let identity = null;
  let alerts = null;
  let feedback = null;
  const events = () => db.collection('events');
  const headRef = () => db.collection('auditChain').doc('head');

  // The caller, as recorded with every event
  function actorOf(context = {}) {
    return context.uid ? { uid: context.uid, provider: context.signInProvider || null } : { uid: null, provider: 'server' };
  }

  /**
   * Record an event. Personal data fields are sealed; the caller's IP and device (from the API
   * context) are added as personal data.
   * @param {Object} event - { type, userId, … }
   * @param {Object} context - the API caller ({ uid, signInProvider, ip, userAgent }) or omitted for server jobs
   * @param {Object} options
   *   id: the document ID (idempotent writes)
   *   actor: who made the change, when it isn't the API caller (e.g. a console edit seen by a trigger)
   *   source: 'server' (default) or 'client' for device reports
   * @returns {Promise<string>} event ID
   */
  async function log(event, context = null, { id = null, actor = null, source = 'server' } = {}) {
    const ref = id ? events().doc(id) : events().doc();
    const now = Date.now();
    const pii = {};
    const doc = {};
    for (const [key, value] of Object.entries(event)) {
      if (value === undefined || SERVER_SET.includes(key)) continue;
      if (PII_FIELDS.includes(key)) { if (value !== null) pii[key] = value; } else doc[key] = value;
    }
    if (context && context.ip) pii.ip = context.ip;
    if (context && context.userAgent) pii.userAgent = String(context.userAgent).slice(0, 300);
    const record = JSON.parse(JSON.stringify({
      ...doc,
      timestamp: doc.timestamp || now,
      recordedAt: now,
      source: source === 'client' ? 'client' : 'server',
      actor: actor || actorOf(context || {}),
      piiFields: Object.keys(pii).sort(),
      sealed: false
    }));
    record.pii = Object.keys(pii).length ? await vault.seal(pii, `events/${ref.id}`) : null;
    await ref.set(record);
    // Security-relevant events also raise an alert for organisers (only the server's own events)
    if (alerts && record.source === 'server') {
      try {
        await alerts.fromAuditEvent(record, ref.id);
      } catch (error) {
        logger.error('Failed to raise alert', { type: record.type, error: error.message });
      }
    }
    return ref.id;
  }

  // --- Sealing: hash chain and the locked copy ---

  // Events written before this service existed: seal their personal data, then chain them
  async function migrateLegacy() {
    const head = await headRef().get();
    if (head.exists && head.data().legacyMigrated) return 0;
    let migrated = 0;
    for (const doc of (await events().get()).docs) {
      const data = doc.data();
      if (data.sealed !== undefined) continue;
      const pii = {};
      const update = {};
      for (const key of PII_FIELDS) {
        if (data[key] === undefined) continue;
        if (data[key] !== null) pii[key] = data[key];
        update[key] = FieldValue.delete();
      }
      // Admin events used to record the admin's email as their name
      if (typeof data.userName === 'string' && data.userName.includes('@')) {
        pii.email = data.userName;
        update.userName = null;
      }
      Object.assign(update, {
        pii: Object.keys(pii).length ? await vault.seal(pii, `events/${doc.id}`) : null,
        piiFields: Object.keys(pii).sort(),
        recordedAt: data.timestamp || Date.now(),
        source: data.source || 'client',
        sealed: false,
        migratedAt: Date.now()
      });
      await doc.ref.update(update);
      migrated++;
    }
    await headRef().set({ legacyMigrated: true }, { merge: true });
    return migrated;
  }

  async function sealPending() {
    const migrated = await migrateLegacy();
    let sealed = 0;
    for (;;) {
      const count = await db.runTransaction(async (tx) => {
        const head = await tx.get(headRef());
        const state = head.exists ? head.data() : {};
        let seq = state.seq || 0;
        let prevHash = state.hash || GENESIS;
        const pending = await tx.get(events().where('sealed', '==', false).orderBy('recordedAt').limit(SEAL_BATCH));
        if (pending.empty) return 0;
        const sealedAt = Date.now();
        for (const doc of pending.docs) {
          seq += 1;
          const hash = await hashEvent(doc.data(), seq, prevHash);
          tx.update(doc.ref, { seq, prevHash, hash, sealed: true, sealedAt });
          prevHash = hash;
        }
        tx.set(headRef(), { seq, hash: prevHash, updatedAt: sealedAt }, { merge: true });
        return pending.size;
      });
      sealed += count;
      if (count < SEAL_BATCH) break;
    }
    const exported = await exportSealed();
    if (sealed || migrated) logger.info('Sealed audit events', { sealed, migrated, exported });
    return { sealed, migrated, exported };
  }

  // Copy newly sealed events to the bucket as NDJSON, one object per batch
  async function exportSealed() {
    if (!bucket) return 0;
    const head = (await headRef().get()).data() || {};
    const from = head.exportedThrough || 0;
    const snap = await events().where('seq', '>', from).orderBy('seq').limit(1000).get();
    if (snap.empty) return 0;
    const rows = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const first = rows[0].seq;
    const last = rows[rows.length - 1].seq;
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '/');
    const name = `audit/${day}/${String(first).padStart(10, '0')}-${String(last).padStart(10, '0')}.ndjson`;
    await bucket.file(name).save(rows.map(r => JSON.stringify(r)).join('\n') + '\n', { contentType: 'application/x-ndjson', resumable: false });
    await headRef().set({ exportedThrough: last, lastExport: name }, { merge: true });
    return rows.length;
  }

  /**
   * A player's audit trail for the organisers' review: what they did, and what was done to them
   * (targetUserId), newest first. Personal data stays encrypted (piiFields says what's there).
   */
  async function eventsFor(userId, limit = 200) {
    const [own, about] = await Promise.all([
      events().where('userId', '==', userId).orderBy('recordedAt', 'desc').limit(limit).get(),
      events().where('targetUserId', '==', userId).orderBy('recordedAt', 'desc').limit(limit).get()
    ]);
    const byId = new Map();
    for (const doc of [...own.docs, ...about.docs]) {
      const { pii, ...rest } = doc.data();
      byId.set(doc.id, { id: doc.id, ...rest });
    }
    const list = [...byId.values()].sort((a, b) => b.recordedAt - a.recordedAt);
    return { events: list.slice(0, limit), more: own.size === limit || about.size === limit };
  }

  // --- Phone logs ---

  const appLogs = () => db.collection('appLogs');

  // Only the sealed parts, in the shape vault.openSegment reads
  function sealedSegments(segments) {
    const b64 = value => typeof value === 'string' && value.length > 0 && /^[A-Za-z0-9+/=]+$/.test(value);
    const bad = () => new ApiError('invalid-argument', 'Not sealed app logs');
    if (!Array.isArray(segments) || segments.length > MAX_APP_LOG_SEGMENTS) throw bad();
    return segments.map((s) => {
      if (!s || s.v !== 1 || typeof s.kid !== 'string' || typeof s.alg !== 'string' || !/^[A-Za-z0-9_-]{6,40}$/.test(s.id)
        || !b64(s.wk) || !Array.isArray(s.batches)) throw bad();
      return {
        v: 1, kid: s.kid, alg: s.alg, id: s.id, wk: s.wk,
        batches: s.batches.map((b) => {
          if (!b || !b64(b.iv) || !b64(b.ct)) throw bad();
          return { iv: b.iv, ct: b.ct, n: Number.isInteger(b.n) && b.n > 0 ? b.n : 0 };
        })
      };
    });
  }

  async function recordAppLog(id, docId, details, context) {
    const segments = sealedSegments(details.segments);
    const player = await identity.getPlayer(context.uid);
    const eventId = await log({
      type: 'app_log',
      userId: context.uid,
      userName: player.name || null,
      teamId: player.teamId || null,
      note: typeof details.note === 'string' ? details.note.slice(0, 500) : null,
      recorder: typeof details.recorder === 'string' ? details.recorder.slice(0, 20) : null,
      device: typeof details.device === 'string' ? details.device.slice(0, 200) : null,
      segments: segments.length,
      lines: segments.reduce((sum, s) => sum + s.batches.reduce((n, b) => n + b.n, 0), 0),
      logsHash: crypto.createHash('sha256').update(JSON.stringify(segments)).digest('hex'),
      clientEventId: id || null,
      clientTime: typeof details.timestamp === 'number' ? details.timestamp : null
    }, context, { id: docId, source: 'client' });
    await appLogs().doc(eventId).set({ userId: context.uid, recordedAt: Date.now(), segments });
    return { recorded: true };
  }

  // A deleted account's phone logs go with it (the audit events stay)
  async function forgetAppLogs(userId) {
    const snap = await appLogs().where('userId', '==', userId).get();
    await Promise.all(snap.docs.map(doc => doc.ref.delete()));
    return snap.size;
  }

  // --- APIs ---

  // Organisers, with a live organiser session (a passkey check in the last 30 minutes)
  async function requireAdmin(context, ...roles) {
    await identity.requireOrganiser(context, ...roles);
  }

  const api = defineApi({
    name: 'audit',
    version: 1,
    operations: {
      'log.page': async ({ before = null, limit = 500 }, context) => {
        await requireAdmin(context, 'auditadmin');
        const size = Math.min(Math.max(Number(limit) || 500, 1), 1000);
        let query = events().orderBy('recordedAt', 'desc').limit(size);
        if (before) query = query.where('recordedAt', '<', Number(before));
        const snap = await query.get();
        // Sealed personal data stays encrypted (the page can't open it); it's included so the page can check the chain
        const rows = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        const head = (await headRef().get()).data() || {};
        await log({ type: 'audit_view', userId: context.uid, page: before ? 'older' : 'newest', count: rows.length }, context);
        return { events: rows, more: rows.length === size, head: { seq: head.seq || 0, hash: head.hash || GENESIS, exportedThrough: head.exportedThrough || 0 } };
      },

      'client.report': async ({ id, type, details = {} }, context) => {
        if (!CLIENT_TYPES.includes(type)) throw new ApiError('invalid-argument', 'Unknown event type');
        if (JSON.stringify(details || {}).length > (type === 'app_log' ? MAX_APP_LOG_BYTES : MAX_REPORT_BYTES)) {
          throw new ApiError('invalid-argument', 'Event too large');
        }
        const docId = id && /^[A-Za-z0-9_-]{6,40}$/.test(id) ? `c_${context.uid}_${id}` : null;
        if (docId && (await events().doc(docId).get()).exists) return { recorded: true };
        if (type === 'app_log') return recordAppLog(id, docId, details || {}, context);
        const player = await identity.getPlayer(context.uid);
        const safe = {};
        for (const [key, value] of Object.entries(details || {})) if (!RESERVED.includes(key)) safe[key] = value;
        await log({
          ...safe,
          type,
          userId: context.uid,
          userName: player.name || null,
          teamId: player.teamId || null,
          clientEventId: id || null,
          clientTime: typeof details.timestamp === 'number' ? details.timestamp : null
        }, context, { id: docId, source: 'client' });
        return { recorded: true };
      },

      'client.key': async () => {
        const { pem, kid } = await vault.publicKey();
        return { pem, kid };
      }
    }
  });

  const piiApi = defineApi({
    name: 'pii',
    version: 1,
    operations: {
      reveal: async ({ grantId, reason, eventId, playerId, feedbackId }, context) => {
        // Whichever level looks after what's being revealed
        await requireAdmin(context, eventId ? 'auditadmin' : playerId ? 'useradmin' : 'feedbackadmin');
        const why = String(reason || '').trim();
        if (why.length < REVEAL_REASON_MIN) throw new ApiError('invalid-argument', 'Say why you need to see this personal data');
        if (!(await identity.checkGrant(grantId, context.uid, 'pii'))) {
          throw new ApiError('permission-denied', 'Confirm with your passkey first', { reason: 'step-up-required' });
        }
        let fields = {};
        let target;
        if (eventId) {
          const doc = await events().doc(String(eventId)).get();
          if (!doc.exists) throw new ApiError('not-found', 'No such event');
          target = { eventId: doc.id };
          if (doc.data().pii) fields = await vault.open(doc.data().pii, `events/${doc.id}`);
        } else if (playerId) {
          target = { playerId: String(playerId) };
          const envelope = await identity.privateEnvelope(String(playerId));
          if (envelope) fields = await vault.open(envelope, `identityPrivate/${playerId}`);
        } else if (feedbackId && feedback) {
          target = { feedbackId: String(feedbackId) };
          const sealed = await feedback.envelopeOf(String(feedbackId));
          if (sealed) fields = await vault.open(sealed.envelope, sealed.aad);
        } else {
          throw new ApiError('invalid-argument', 'Which event or player?');
        }
        await log({ type: 'pii_reveal', userId: context.uid, reason: why, grantId, fieldsRevealed: Object.keys(fields).sort(), ...target }, context);
        return { fields };
      },

      'appLog.open': async ({ eventId, grantId = null, reason = '' }, context) => {
        await requireAdmin(context, 'auditadmin');
        // Unlocked once per organiser session, from this same sign-in
        const unlockRef = db.collection('appLogUnlocks').doc(context.uid);
        const authTime = (context.token && context.token.authTime) || null;
        let unlock = (await unlockRef.get()).data();
        if (!unlock || unlock.expiresAt <= Date.now() || unlock.authTime !== authTime) {
          const why = String(reason || '').trim();
          if (why.length < REVEAL_REASON_MIN) {
            throw new ApiError('invalid-argument', 'Say why you need to see phone logs', { reason: 'unlock-required' });
          }
          if (!(await identity.checkGrant(grantId, context.uid, 'pii'))) {
            throw new ApiError('permission-denied', 'Confirm with your passkey first', { reason: 'step-up-required' });
          }
          const session = await identity.organiserSession(context);
          unlock = { reason: why, grantId, authTime, unlockedAt: Date.now(), expiresAt: session.expiresAt };
          await unlockRef.set(unlock);
          await log({ type: 'app_logs_unlocked', userId: context.uid, reason: why, grantId, until: unlock.expiresAt }, context);
        }
        const event = await events().doc(String(eventId)).get();
        if (!event.exists || event.data().type !== 'app_log') throw new ApiError('not-found', 'No such phone log');
        const stored = await appLogs().doc(event.id).get();
        if (!stored.exists) throw new ApiError('not-found', 'These phone logs were deleted with the player\'s account');
        const segments = [];
        for (const segment of stored.data().segments) {
          try {
            segments.push({ id: segment.id, entries: (await vault.openSegment(segment, `appLog/${segment.id}`)).flat() });
          } catch (error) {
            logger.warn('Phone log segment would not open', { eventId: event.id, segment: segment.id, error: error.message });
            segments.push({ id: segment.id, entries: [], error: 'This part could not be opened' });
          }
        }
        await log({ type: 'pii_reveal', userId: context.uid, reason: unlock.reason, grantId: unlock.grantId, fieldsRevealed: ['appLog'], eventId: event.id }, context);
        return { segments, unlockedUntil: unlock.expiresAt };
      }
    }
  });

  return {
    api,
    piiApi,
    log,
    sealPending,
    exportSealed,
    eventsFor,
    forgetAppLogs,
    PII_FIELDS,
    // identity logs through the audit service and the audit service asks identity who is an admin
    useIdentity(service) { identity = service; },
    useAlerts(service) { alerts = service; },
    useFeedback(service) { feedback = service; }
  };
}

export { createAuditService, PII_FIELDS, CLIENT_TYPES };
