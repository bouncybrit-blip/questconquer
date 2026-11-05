/**
 * Alerts (server): things an organiser should look at, raised by any engine.
 *
 * An alert has a type, a severity ('info' | 'warning' | 'critical'), a title, details, what it's
 * about (subject: { kind: 'player' | 'team' | …, id }) and a status: open → acknowledged → resolved.
 * Alerts with the same key are one alert: raising it again counts it again and reopens it if it
 * was resolved, so a repeated problem doesn't flood the page.
 *
 *   alerts.raise({ key, type, severity, title, detail, subject, eventId })
 *
 * Raised today: questionable (cheeky but allowed) names, and security events from the audit log
 * (organiser rights, passkey enrolment and passkeys, failed passkey checks, personal data viewed,
 * refused names).
 *
 * API alerts v1 (organisers, with a live organiser session):
 *   alert.update { id, status: 'open' | 'acknowledged' | 'resolved', note } → { status }   audited
 *
 * Organisers read alerts live (database rules: admins only). Storage: alerts/{id}.
 */

import crypto from 'node:crypto';
import { ApiError, defineApi } from './api.js';

const SEVERITIES = ['info', 'warning', 'critical'];
const STATUSES = ['open', 'acknowledged', 'resolved'];

// Audit events that raise an alert
const FROM_AUDIT = {
  admin_granted: e => ({ severity: 'critical', title: 'Organiser rights granted', subject: { kind: 'player', id: e.targetUserId }, key: `admin:${e.targetUserId}:granted` }),
  admin_changed: e => (e.roles ? { severity: 'warning', title: 'Organiser levels changed', detail: e.roles.join(', '), subject: { kind: 'player', id: e.targetUserId }, key: `admin:${e.targetUserId}:changed:${Date.now()}` } : null),
  direct_db_change: e => ({ severity: 'critical', title: `Database changed outside the game's tools: ${e.collection}`, detail: `${e.action} ${e.docId} (${(e.changedFields || []).join(', ')}) by ${e.how}`, subject: { kind: 'player', id: e.targetUserId }, key: `direct:${e.collection}:${e.docId}:${Date.now()}` }),
  admin_refused: e => ({ severity: 'critical', title: 'Organiser refused: email not verified', detail: e.reason || null, subject: { kind: 'player', id: e.targetUserId }, key: `admin:${e.targetUserId}:refused:${Date.now()}` }),
  admin_removed: e => ({ severity: 'warning', title: 'Organiser rights removed', subject: { kind: 'player', id: e.targetUserId }, key: `admin:${e.targetUserId}:removed` }),
  passkey_enrolment_opened: e => ({ severity: 'warning', title: 'Passkey enrolment opened', subject: { kind: 'player', id: e.targetUserId }, key: `enrol:${e.targetUserId}:${e.until}` }),
  passkey_added: e => ({ severity: 'warning', title: 'Passkey added', detail: e.label || null, subject: { kind: 'player', id: e.userId }, key: `passkey:${e.passkeyId}:added` }),
  passkey_removed: e => ({ severity: 'warning', title: 'Passkey removed', subject: { kind: 'player', id: e.userId }, key: `passkey:${e.passkeyId}:removed` }),
  step_up_failed: e => ({ severity: 'warning', title: 'Failed passkey check', subject: { kind: 'player', id: e.userId }, key: `stepup:${e.userId}:${day()}` }),
  player_review: e => ({ severity: 'info', title: 'Player record opened', detail: e.reason || null, subject: { kind: 'player', id: e.userId }, key: `review:${e.userId}:${day()}` }),
  player_suspended: e => ({ severity: 'warning', title: 'Player suspended', detail: e.reason || null, subject: { kind: 'player', id: e.targetUserId }, key: `suspend:${e.targetUserId}:${Date.now()}` }),
  // An activity whose route doesn't match its device's signature (changed after signing)
  activity_finish: e => (e.signature === 'invalid'
    ? { severity: 'warning', title: 'Activity signature doesn\'t match', detail: `Session ${e.sessionId}: the route changed after the device signed it`, subject: { kind: 'player', id: e.userId }, key: `signature:${e.sessionId}` }
    : null),
  account_verified: e => ({ severity: 'warning', title: 'Account verified by an organiser', detail: e.reason || null, subject: { kind: 'player', id: e.targetUserId }, key: `verified:${e.targetUserId}:${Date.now()}` }),
  account_unverified: e => ({ severity: 'info', title: 'Organiser verification removed', detail: e.reason || null, subject: { kind: 'player', id: e.targetUserId }, key: `unverified:${e.targetUserId}:${Date.now()}` }),
  appeal_submitted: e => ({ severity: 'warning', title: 'Suspension appeal', detail: (e.appealText || '').slice(0, 200), subject: { kind: 'player', id: e.userId }, key: `appeal:${e.userId}:${e.appealNumber || 1}` }),
  player_unsuspended: e => ({ severity: 'warning', title: 'Player unlocked', detail: e.reason || null, subject: { kind: 'player', id: e.targetUserId }, key: `unsuspend:${e.targetUserId}:${Date.now()}` }),
  pii_reveal: e => ({ severity: 'info', title: 'Personal data viewed', detail: e.reason || null, subject: { kind: 'player', id: e.userId }, key: `pii:${e.userId}:${day()}` }),
  nickname_refused: e => ({ severity: 'info', title: 'Refused nickname attempt', detail: e.attempted || null, subject: { kind: 'player', id: e.userId }, key: `refused:${e.userId}:${day()}` })
};

const day = () => new Date().toISOString().slice(0, 10);
const idFor = key => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 32);

/**
 * @param {Object} deps - { db, requireOrganiser: async context => throws unless an organiser with a live session }
 *   (audit is set later with useAudit)
 */
function createAlertService({ db, requireOrganiser = async () => { throw new ApiError('permission-denied', 'Organisers only'); } }) {
  let audit = null;
  const alerts = () => db.collection('alerts');

  async function raise({ key, type, severity = 'warning', title, detail = null, subject = null, eventId = null }) {
    if (!SEVERITIES.includes(severity)) severity = 'warning';
    const ref = alerts().doc(idFor(key || `${type}:${Date.now()}:${Math.random()}`));
    const now = Date.now();
    return db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (doc.exists) {
        const data = doc.data();
        const reopen = data.status === 'resolved';
        tx.update(ref, {
          count: (data.count || 1) + 1,
          lastSeenAt: now,
          detail: detail ?? data.detail ?? null,
          eventId: eventId || data.eventId || null,
          ...(reopen ? { status: 'open', reopenedAt: now } : {})
        });
        return ref.id;
      }
      tx.set(ref, JSON.parse(JSON.stringify({
        key: key || null, type, severity, title, detail, subject, eventId,
        status: 'open', count: 1, createdAt: now, lastSeenAt: now, history: []
      })));
      return ref.id;
    });
  }

  // Called by the audit service for every event it records
  async function fromAuditEvent(event, eventId) {
    const rule = FROM_AUDIT[event.type];
    if (!rule) return null;
    const alert = rule(event);
    if (!alert) return null;
    return raise({ type: event.type, eventId, ...alert });
  }

  const api = defineApi({
    name: 'alerts',
    version: 1,
    operations: {
      'alert.update': async ({ id, status, note }, context) => {
        await requireOrganiser(context);
        if (!STATUSES.includes(status)) throw new ApiError('invalid-argument', 'Unknown status');
        const ref = alerts().doc(String(id || ''));
        const doc = await ref.get();
        if (!doc.exists) throw new ApiError('not-found', 'No such alert');
        const entry = { status, by: context.uid, at: Date.now(), note: String(note || '').slice(0, 500) || null };
        await ref.update({ status, updatedAt: entry.at, history: [...(doc.data().history || []), entry] });
        if (audit) await audit.log({ type: 'alert_update', userId: context.uid, alertId: ref.id, alertType: doc.data().type, status, note: entry.note }, context);
        return { status };
      }
    }
  });

  // Alerts about a player, for the organisers' review
  async function aboutPlayer(userId) {
    const snap = await alerts().get();
    return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(a => a.subject && a.subject.kind === 'player' && a.subject.id === userId)
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  }

  return { api, raise, fromAuditEvent, aboutPlayer, useAudit(service) { audit = service; } };
}

export { createAlertService, FROM_AUDIT };
