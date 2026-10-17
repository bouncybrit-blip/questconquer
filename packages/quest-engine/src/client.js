/**
 * Quest client: what an app uses to show quests and enter them, and (for organisers) publish them.
 *
 *   const quests = createQuestClient({ db, api });
 *
 *   quests.subscribeQuests(cb)   cb([quest])          live
 *   quests.subscribeEntries(cb)  cb([entry])          live
 *   quests.subscribeEvents(cb)   cb([questEvent])     live (flag captures, markers reached)
 *   quests.enter(questId) / quests.withdraw(questId)  through the quests API; a team quest without a
 *                                                     team fails with error.details.reason 'needs-team'
 *   quests.loadRecords(questId)  { questEvents, entries } for one quest (e.g. a dry run)
 *   quests.admin.publish(definition) → id / .update(id, fields) / .end(id) / .remove(id)
 *                                                     organisers only (database rules check)
 *
 * Standings, wording and validation come from QuestRules (the same code the server runs).
 */

/**
 * @param {Object} deps - { db (Firestore compat), api: (op, payload) => Promise for quests v1 }
 */
function createQuestClient({ db, api }) {
  const live = (name, cb) => db.collection(name).onSnapshot((snapshot) => {
    const docs = [];
    snapshot.forEach(doc => docs.push({ id: doc.id, ...doc.data() }));
    cb(docs);
  }, error => console.error(`Failed to load ${name}:`, error));
  const docs = snap => snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

  return {
    subscribeQuests: cb => live('quests', cb),
    subscribeEntries: cb => live('entries', cb),
    subscribeEvents: cb => live('questEvents', cb),

    enter: questId => api('entry.enter', { questId }),
    withdraw: questId => api('entry.withdraw', { questId }),

    async loadRecords(questId) {
      const [questEvents, entries] = await Promise.all([
        db.collection('questEvents').where('questId', '==', questId).get(),
        db.collection('entries').where('questId', '==', questId).get()
      ]);
      return { questEvents: docs(questEvents), entries: docs(entries) };
    },

    admin: {
      async publish(definition) {
        return (await db.collection('quests').add(definition)).id;
      },
      update: (id, fields) => db.collection('quests').doc(id).update(fields),
      end: id => db.collection('quests').doc(id).update({ endsAt: Date.now() }),
      remove: id => db.collection('quests').doc(id).delete()
    }
  };
}

export { createQuestClient };
