/**
 * Quest client: what an app uses to show quests and enter them, and (for organisers) publish them.
 *
 *   const quests = createQuestClient({ db, api });
 *
 *   quests.subscribeQuests(cb)   cb([quest])          live
 *   quests.subscribeEntries(cb)  cb([entry])          live
 *   quests.subscribeEvents(cb)   cb([questEvent])     live (flag captures, markers reached)
 *   quests.createTeamQuest(quest) / quests.cancelTeamQuest(questId)  a captain's quests for their own team
 *   quests.enter(questId) / quests.withdraw(questId)  through the quests API; a team quest without a
 *                                                     team fails with error.details.reason 'needs-team'
 *   quests.loadRecords(questId)  { questEvents, entries } for one quest (e.g. a dry run)
 *   quests.subscribeMyResults(userId, cb)  cb([result])  the player's lasting quest results (kept even
 *                                                     if a quest is deleted)
 *   quests.setResultHidden(resultId, hidden)          hide a result from the player's own list, or show it again
 *   quests.subscribePatches(cb)  cb([patch])          live: every player's and team's patches (patches.js)
 *   quests.patches.award({ ownerType, ownerId, label, icon, colour, reason }) / .remove({ ownerType, ownerId, patchId, reason })
 *                                                     organisers (patches API)
 *   quests.admin.publish(definition) → id / .update(id, fields) / .end(id) / .remove(id)
 *                                                     organisers only (database rules check)
 *
 * Standings, wording and validation come from QuestRules (the same code the server runs).
 */

/**
 * @param {Object} deps - { db (Firestore compat), api: (op, payload) => Promise for quests v1,
 *   patchApi: (op, payload) => Promise for patches v1 (organiser pages) }
 */
function createQuestClient({ db, api, patchApi = null }) {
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
    subscribePatches: cb => live('patches', cb),
    patches: {
      award: payload => patchApi('patch.award', payload),
      remove: payload => patchApi('patch.remove', payload)
    },

    subscribeMyResults: (userId, cb) => db.collection('questResults').where('userId', '==', userId).onSnapshot((snapshot) => {
      const results = [];
      snapshot.forEach(doc => results.push({ id: doc.id, ...doc.data() }));
      cb(results.sort((a, b) => b.endsAt - a.endsAt));
    }, error => console.error('Failed to load quest results:', error)),
    setResultHidden: (resultId, hidden) => db.collection('questResults').doc(resultId).update({ hidden: Boolean(hidden) }),

    enter: questId => api('entry.enter', { questId }),
    withdraw: questId => api('entry.withdraw', { questId }),
    // A captain's quests for their own team (team-quests.js)
    createTeamQuest: quest => api('teamQuest.create', quest),
    cancelTeamQuest: questId => api('teamQuest.cancel', { questId }),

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
