/**
 * Telling the server's own changes from anyone else's. The game's server and a script using a service
 * account look the same to the database, so just before the server changes a sensitive record through
 * one of its tools, it notes that it's about to. When the change arrives, the auditor (functions/src/
 * change-audit.js) checks for that note: a change with no note was made some other way.
 *
 * This labels changes; it doesn't protect anything. Every change is logged either way, and someone
 * holding the server's own credentials could also write a note.
 */

const INTENT_TTL_MS = 10 * 60 * 1000;

function createChangeIntents({ db, FieldValue, now = () => Date.now() }) {
  const refOf = (collection, id) => db.collection('changeIntents').doc(`${collection}_${id}`);

  return {
    // Call just before the write
    async expect(collection, id) {
      await refOf(collection, id).set({ count: FieldValue.increment(1), at: now() }, { merge: true });
    },

    // Was this change expected? Each note covers one change
    async consume(collection, id) {
      const ref = refOf(collection, id);
      return db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (!doc.exists) return false;
        const { count = 0, at = 0 } = doc.data();
        const expected = count > 0 && now() - at <= INTENT_TTL_MS;
        if (expected && count > 1) tx.update(ref, { count: count - 1 });
        else tx.delete(ref);
        return expected;
      });
    }
  };
}

export { createChangeIntents, INTENT_TTL_MS };
