/**
 * Organiser passkey checks through Identity Engine, as the game's own server sees them. One place
 * holds organisers' passkeys: the engine. The game keeps no copy of any key, only which of a
 * person's engine passkeys a super admin's enrolment approved for organiser tools
 * (admins/{uid}.enginePasskeys, ids only).
 *
 * The organiser proves it's them on the engine's own page (a pushed request from the game's page,
 * then /idp/confirm in a popup), which gives a short, once-only grant for that purpose. The game's server then
 * takes the grant here (stepUp.redeem in the identity service) and issues its own grant or
 * organiser session as before, so everything that checks grants works unchanged.
 *
 * Kept apart from identity-engine.js, like identity-engine-links.js: the game's server uses this
 * without loading the engine's packages. It reads the engine's records in this project's Firestore
 * (prefix ie_), which are the engine's Store documents:
 *   ie_appLinks/fb:<game uid>  → { engineUid }                     the link (identity-engine-links.js)
 *   ie_stepUpGrants/<grantId>  → { uid, purpose, target, passkeyId, authTime, expiresAt, usedAt? }
 *   ie_passkeys/<credential>   → { uid, label, createdAt, lastUsedAt }   deleted when removed
 * Taking a grant marks it used (usedAt) in one transaction, as the engine's own useGrant does, so
 * it works once, whichever side takes it.
 *
 *   const engineStepUp = createEngineStepUp(db)
 *   await engineStepUp.passkeys(gameUid)  → [{ id, label, createdAt, lastUsedAt }]   the person's engine passkeys
 *   await engineStepUp.takeGrant(gameUid, { grantId, purpose, target, authTime })
 *     → { passkeyId, grantId, approvedBy } | null   approvedBy: for a grant made by registering a new
 *       passkey, the passkey that agreed to adding it (the engine's own record). null unless it's a live, unused grant of theirs for exactly
 *       this purpose and target, made from this same game sign-in (authTime), with a passkey that's
 *       still registered
 */

import { LINKS_COLLECTION, linkIds } from './identity-engine-links.js';

export const GRANTS_COLLECTION = 'ie_stepUpGrants';
export const PASSKEYS_COLLECTION = 'ie_passkeys';

export function createEngineStepUp(db, { now = () => Date.now() } = {}) {
  const engineUidOf = async (gameUid) => {
    const link = await db.collection(LINKS_COLLECTION).doc(linkIds.game(gameUid)).get();
    return link.exists ? link.data().engineUid || null : null;
  };

  async function passkeys(gameUid) {
    const engineUid = await engineUidOf(gameUid);
    if (!engineUid) return [];
    const snap = await db.collection(PASSKEYS_COLLECTION).where('uid', '==', engineUid).get();
    return snap.docs.map(doc => ({ id: doc.id, label: doc.data().label || 'Passkey', createdAt: doc.data().createdAt || null, lastUsedAt: doc.data().lastUsedAt || null }));
  }

  async function takeGrant(gameUid, { grantId, purpose, target = null, authTime = null }) {
    if (typeof grantId !== 'string' || !grantId || grantId.includes('/')) return null;
    const linkRef = db.collection(LINKS_COLLECTION).doc(linkIds.game(gameUid));
    const grantRef = db.collection(GRANTS_COLLECTION).doc(grantId);
    return db.runTransaction(async (t) => {
      const link = await t.get(linkRef);
      const grantDoc = await t.get(grantRef);
      if (!link.exists || !grantDoc.exists) return null;
      const engineUid = link.data().engineUid;
      const grant = grantDoc.data();
      if (!engineUid || grant.uid !== engineUid || grant.purpose !== purpose || grant.usedAt || !(grant.expiresAt > now())) return null;
      if ((grant.target || null) !== (target || null)) return null;
      // Made from this same sign-in to the game, not another session's
      if (!authTime || grant.authTime !== authTime) return null;
      const key = grant.passkeyId ? await t.get(db.collection(PASSKEYS_COLLECTION).doc(grant.passkeyId)) : null;
      if (!key || !key.exists || key.data().uid !== engineUid) return null;
      t.update(grantRef, { usedAt: now(), usedBy: 'questconquer' });
      return { passkeyId: grant.passkeyId, grantId, approvedBy: grant.approvedBy || null };
    });
  }

  return { passkeys, takeGrant };
}
