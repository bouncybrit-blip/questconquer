/**
 * The link between a game account and its Identity Engine account, as the game's own server sees
 * it. Kept apart from identity-engine.js, which needs the engine's packages: the game's server
 * (server.js) uses this in every project, with or without the engine.
 *
 * identity-engine.js keeps the link through the engine's Firestore store (prefix ie_), as two
 * documents in ie_appLinks: fb:<game uid> → { engineUid } and ie:<engine uid> → { firebaseUid }.
 *
 * When a player deletes their game account, unlinkGameAccount removes both at once, so their
 * passkey can't sign anyone in to that account again, and asks the engine to erase its account
 * (ie_erasures/<engine uid>; the ie_erase function does it, in projects that run the engine).
 */

export const LINKS_COLLECTION = 'ie_appLinks';
export const ERASURES_COLLECTION = 'ie_erasures';
export const linkIds = { game: uid => `fb:${uid}`, engine: uid => `ie:${uid}` };

/**
 * @param {Object} db - Firestore (Admin SDK)
 * @param {string} firebaseUid - the deleted game account
 * @returns {Promise<string|null>} the engine account that was linked, or null if there wasn't one
 */
export async function unlinkGameAccount(db, firebaseUid) {
  const links = db.collection(LINKS_COLLECTION);
  const gameSide = links.doc(linkIds.game(firebaseUid));
  return db.runTransaction(async (t) => {
    const found = await t.get(gameSide);
    if (!found.exists) return null;
    const engineUid = found.data().engineUid || null;
    t.delete(gameSide);
    if (engineUid) {
      t.delete(links.doc(linkIds.engine(engineUid)));
      // Only when it was asked for: nothing about the game account, which is gone
      t.set(db.collection(ERASURES_COLLECTION).doc(engineUid), { requestedAt: Date.now() });
    }
    return engineUid;
  });
}
