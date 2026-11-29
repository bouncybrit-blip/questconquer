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
 *   quests.admin.publish(definition, steps?) → id / .save(id, definition, steps?) / .end(id) / .remove(id)
 *                                                     organisers (quests API quest.save, quest.end, quest.remove)
 *   Steps quests (steps.js):
 *   quests.subscribeMySteps({ userId, teamId }, cb)   cb([progress]) live: the player's and their team's
 *                                                     progress in steps quests (what's open, revealed)
 *   quests.steps.take / .release(questId, stepId), .assign(questId, stepId, userId),
 *     .answer(questId, stepId, answer) → { correct, opened }, .checkIn(questId, stepId, { lat, lng }) → { here, revealed }
 *   quests.admin.defineSteps(questId, { steps, secrets }) / .stepSecrets(questId)   organisers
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

    // Steps quests: the player's own progress and their team's (database rules allow only these)
    subscribeMySteps({ userId, teamId }, cb) {
      // Called once both lists are in (the player's and the team's), so the first call is complete
      const lists = { player: userId ? null : [], team: teamId ? null : [] };
      const emit = () => {
        if (lists.player && lists.team) cb([...lists.player, ...lists.team]);
      };
      const listen = (field, value, slot) => (value
        ? db.collection('questSteps').where(field, '==', value).onSnapshot((snapshot) => {
          lists[slot] = docs(snapshot);
          emit();
        }, (error) => {
          console.error('Failed to load quest steps:', error);
          lists[slot] = lists[slot] || [];
          emit();
        })
        : () => {});
      const stops = [listen('playerId', userId, 'player'), listen('teamId', teamId, 'team')];
      return () => stops.forEach(stop => stop());
    },
    steps: {
      take: (questId, stepId) => api('steps.take', { questId, stepId }),
      release: (questId, stepId) => api('steps.release', { questId, stepId }),
      assign: (questId, stepId, userId) => api('steps.assign', { questId, stepId, userId }),
      answer: (questId, stepId, answer) => api('steps.answer', { questId, stepId, answer }),
      checkIn: (questId, stepId, { lat, lng }) => api('steps.checkIn', { questId, stepId, lat, lng })
    },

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
      // Through the server, which checks an organiser limited to areas; steps: a steps quest's { steps, secrets }
      publish: async (definition, steps = null) => (await api('quest.save', { quest: definition, steps })).questId,
      save: (id, definition, steps = null) => api('quest.save', { questId: id, quest: definition, steps }),
      end: id => api('quest.end', { questId: id }),
      remove: id => api('quest.remove', { questId: id }),
      defineSteps: (questId, { steps, secrets }) => api('steps.define', { questId, steps, secrets }),
      stepSecrets: questId => api('steps.secrets', { questId })
    }
  };
}

export { createQuestClient };
