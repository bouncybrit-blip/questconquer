/**
 * Audits changes made directly to the database (not through an API): organisers editing quests
 * and settings, players changing their nickname, and admin rights granted or removed in the
 * Firebase console. Firestore tells the trigger who made the change (authType / authId), so the
 * record doesn't depend on the editor's own browser reporting it.
 */

import { checkContent } from '@questconquer/platform';

// Fields the server itself keeps on these records (not worth an audit event each time)
const SERVER_FIELDS = {
  quests: ['live', 'final', 'finalized', 'resultsWrittenAt'],
  players: ['teamId', 'teamJoinedAt', 'questPoints', 'questsWon', 'questsCompleted', 'questsFailed',
    'activeSince', 'activeMode', 'lastActiveAt', 'updatedAt', 'lastSeenAt']
};

// A time from Firestore (a Timestamp, or milliseconds) as milliseconds
const millisOf = value => (value && typeof value.toMillis === 'function' ? value.toMillis() : Number(value) || null);

function changedKeys(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter(k => JSON.stringify((before || {})[k]) !== JSON.stringify((after || {})[k])).sort();
}

export function createChangeAuditor({ audit, alerts = null }) {
  // A quest whose wording breaks the content rules (the builder refuses it, but quests can be
  // written directly) or is cheeky: organisers get an alert
  async function checkQuestWording(id, quest) {
    if (!alerts || !quest) return;
    for (const field of ['title', 'description']) {
      const text = quest[field];
      if (!text) continue;
      const check = checkContent(text);
      if (check.ok && !check.questionable) continue;
      await alerts.raise({
        key: `quest:${id}:${field}:${String(text).toLowerCase()}`,
        type: check.ok ? 'questionable_quest_text' : 'inappropriate_quest_text',
        severity: check.ok ? 'info' : 'warning',
        title: check.ok ? `Questionable quest ${field}` : `Quest ${field} breaks the wording rules`,
        detail: String(text).slice(0, 200),
        subject: { kind: 'quest', id }
      });
    }
  }

  /**
   * @param {string} collection - 'quests' | 'settings' | 'players' | 'admins'
   * @param {string} id - document ID
   * @param {Object|null} before, after - document data
   * @param {Object} by - { authType, authId } from the trigger
   */
  async function record(collection, id, before, after, by = {}) {
    const keys = changedKeys(before, after).filter(k => !(SERVER_FIELDS[collection] || []).includes(k));
    if (before && after && keys.length === 0) return null;
    const action = !before ? 'created' : !after ? 'deleted' : 'changed';
    // Console and tool edits identify the person by email: that's personal data, so it's sealed
    const email = by.authType !== 'authenticated' && by.authId && String(by.authId).includes('@') ? by.authId : null;
    const actor = { uid: by.authType === 'authenticated' ? by.authId || null : null, provider: by.authType || 'unknown', authId: email ? null : by.authId || null };
    const base = { userId: actor.uid, email, collection, docId: id, action, changedFields: keys, severity: collection === 'admins' ? 'high' : 'normal' };

    const log = event => audit.log(event, null, { actor });

    if (collection === 'quests') {
      const q = after || before;
      if (after && (keys.includes('title') || keys.includes('description'))) await checkQuestWording(id, after);
      return log({ ...base, type: `quest_${action}`, questId: id, title: q.title || null,
        window: q.startsAt ? { startsAt: q.startsAt, endsAt: q.endsAt } : null });
    }
    if (collection === 'settings') {
      const values = {};
      for (const k of keys) values[k] = { from: (before || {})[k] ?? null, to: (after || {})[k] ?? null };
      return log({ ...base, type: 'settings_change', settings: id, values });
    }
    if (collection === 'admins') {
      // Changes through the identity API are audited there, with the caller's details and reason
      if (by.authType === 'service_account') return null;
      if (before && after) {
        // Passkey enrolment opened by a project owner (or closed when the first passkey is added)
        const opened = keys.includes('passkeyEnrolUntil') && after.passkeyEnrolUntil;
        return log({ ...base, type: opened ? 'passkey_enrolment_opened' : 'admin_changed', targetUserId: id,
          ...(opened ? { until: millisOf(after.passkeyEnrolUntil) } : {}) });
      }
      return log({ ...base, type: after ? 'admin_granted' : 'admin_removed', targetUserId: id });
    }
    if (collection === 'players') {
      // Nickname changes through the identity API are audited there, with the caller's details
      if (!keys.includes('name') || by.authType === 'service_account') return null;
      return log({ ...base, type: 'nickname_change', userId: id, userName: (after || {}).name || null,
        from: (before || {}).name || null, to: (after || {}).name || null });
    }
    return null;
  }

  return { record };
}
