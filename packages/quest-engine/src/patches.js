/**
 * Patches: rewards players and teams earn and keep for good, shown on their profile (players: the
 * player card; teams: the team page). A patch is drawn by the app from an icon (an emoji) or short
 * text, and a colour; it shows the month it was earned, never the day or time (privacy).
 *
 * The engine knows quest patches ("Took part in <quest>", upgraded for completing and winning) and
 * patches organisers award by hand. A game adds its own (e.g. loop distances) and awards them through
 * the patch service.
 *
 *   patch = { id, label, icon | text, colour, detail, level?, value? }
 *     level: a patch earned again at a higher level is upgraded (took part 1 → completed 2 → won 3)
 *     value: a personal best (e.g. biggest loop): a better value replaces it
 *
 * Storage: patches/{ownerType_ownerId_patchId} = { ownerType: 'player' | 'team', ownerId, patchId,
 * label, icon, text, colour, detail, level, value, earnedMonth: 'YYYY-MM', questId, awardedBy }.
 * Everyone signed in can read them; only the server writes them.
 */

import { ApiError, defineApi, clean } from '@questconquer/platform';

const QUEST_LEVELS = { took_part: 1, failed: 1, cancelled: 1, completed: 2, won: 3 };
const COLOURS = ['#7c3aed', '#2563eb', '#059669', '#d97706', '#dc2626', '#db2777', '#0891b2', '#4b5563'];

// The patch for taking part in a quest, at the level of the outcome; a quest can design its own (quest.patch)
function questPatch(quest, outcome) {
  const level = QUEST_LEVELS[outcome] || 1;
  const own = quest.patch || {};
  const title = quest.title || 'a quest';
  const prefix = level === 3 ? 'Won' : level === 2 ? 'Completed' : 'Took part in';
  return {
    id: `quest-${quest.id}`,
    label: own.label ? `${own.label}${level === 3 ? ' (won)' : level === 2 ? ' (completed)' : ''}` : `${prefix} ${title}`,
    icon: own.icon || (level === 3 ? '🥇' : level === 2 ? '✅' : '🎖️'),
    colour: level === 3 ? '#ca8a04' : own.colour || '#7c3aed',
    detail: `${prefix} the quest "${title}"`,
    level,
    questId: quest.id
  };
}

const monthOf = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 7);

/** "Oct 2026" */
function patchMonth(earnedMonth) {
  if (!earnedMonth) return '';
  const [y, m] = earnedMonth.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString([], { month: 'short', year: 'numeric' });
}

/**
 * @param {Object} deps - { db, audit, requireOrganiser(context), now }
 * @returns {Object} { api (patches v1), award(ownerType, ownerId, patch, extra), list(ownerType, ownerId), forget(ownerType, ownerId) }
 *
 * API patches v1 (organisers with a live session):
 *   patch.award { ownerType, ownerId, label, icon, colour, reason } → { patchId }   a patch they design,
 *                                         audited with its reason
 *   patch.remove { ownerType, ownerId, patchId, reason } → { removed }
 */
function createPatchService({ db, audit, requireOrganiser, now = () => Date.now() }) {
  const patches = () => db.collection('patches');
  const docId = (ownerType, ownerId, patchId) => `${ownerType}_${ownerId}_${patchId}`;

  /**
   * Give a patch, or upgrade it (higher level, better value)
   * @returns {boolean} whether anything changed
   */
  async function award(ownerType, ownerId, patch, extra = {}) {
    if (!ownerId || !patch || !patch.id) return false;
    const ref = patches().doc(docId(ownerType, ownerId, patch.id));
    const doc = await ref.get();
    const have = doc.exists ? doc.data() : null;
    if (have) {
      const higher = (patch.level || 0) > (have.level || 0);
      const better = patch.value != null && (have.value == null || (patch.better === 'lower' ? patch.value < have.value : patch.value > have.value));
      if (!higher && !better) return false;
    }
    await ref.set(clean({
      ownerType, ownerId, patchId: patch.id, label: patch.label, icon: patch.icon || null, text: patch.text || null,
      colour: patch.colour || '#7c3aed', detail: patch.detail || null, level: patch.level || null, value: patch.value ?? null,
      questId: patch.questId || null, earnedMonth: monthOf(now()), ...extra
    }));
    return true;
  }

  async function list(ownerType, ownerId) {
    return (await patches().where('ownerId', '==', ownerId).get()).docs.map(d => d.data()).filter(p => p.ownerType === ownerType);
  }

  async function forget(ownerType, ownerId) {
    const snap = await patches().where('ownerId', '==', ownerId).get();
    for (const doc of snap.docs) if (doc.data().ownerType === ownerType) await doc.ref.delete();
    return snap.size;
  }

  const ownerOf = ({ ownerType, ownerId }) => {
    if (!['player', 'team'].includes(ownerType) || typeof ownerId !== 'string' || !ownerId) throw new ApiError('invalid-argument', 'Award it to which player or team?');
    return { ownerType, ownerId };
  };
  const reasonOf = (reason) => {
    const why = String(reason || '').trim();
    if (why.length < 5) throw new ApiError('invalid-argument', 'Say why (a few words)');
    return why.slice(0, 300);
  };

  const api = defineApi({
    name: 'patches',
    version: 1,
    operations: {
      'patch.award': async (payload, context) => {
        await requireOrganiser(context);
        const { ownerType, ownerId } = ownerOf(payload);
        const label = String(payload.label || '').trim().slice(0, 40);
        if (label.length < 2) throw new ApiError('invalid-argument', 'Name the patch');
        const icon = String(payload.icon || '⭐').trim().slice(0, 8);
        const colour = /^#[0-9a-f]{6}$/i.test(payload.colour || '') ? payload.colour : COLOURS[0];
        const reason = reasonOf(payload.reason);
        const id = `award-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'patch'}`;
        await award(ownerType, ownerId, { id, label, icon, colour, detail: String(payload.detail || '').trim().slice(0, 120) || null, level: 1 },
          { awardedBy: context.uid });
        await audit.log({ type: 'patch_awarded', userId: ownerType === 'player' ? ownerId : null, teamId: ownerType === 'team' ? ownerId : null,
          patchId: id, label, reason, by: context.uid }, context);
        return { patchId: id };
      },
      'patch.remove': async (payload, context) => {
        await requireOrganiser(context);
        const { ownerType, ownerId } = ownerOf(payload);
        const reason = reasonOf(payload.reason);
        const ref = patches().doc(docId(ownerType, ownerId, String(payload.patchId || '')));
        if (!(await ref.get()).exists) throw new ApiError('not-found', 'No such patch');
        await ref.delete();
        await audit.log({ type: 'patch_removed', userId: ownerType === 'player' ? ownerId : null, teamId: ownerType === 'team' ? ownerId : null,
          patchId: payload.patchId, reason, by: context.uid }, context);
        return { removed: true };
      }
    }
  });

  return { api, award, list, forget };
}

export { createPatchService, questPatch, patchMonth, QUEST_LEVELS, COLOURS as PATCH_COLOURS };
