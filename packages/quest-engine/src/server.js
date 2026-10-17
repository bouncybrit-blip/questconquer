/**
 * Quest service (server): entries, standings, points and outcomes.
 *
 * API quests v1 (operations, all for signed-in players):
 *   entry.enter { questId }    → { entered, enteredAt }   fails with details.reason 'needs-team'
 *                                                          for a team quest when the player has no team
 *   entry.withdraw { questId } → { entered: false }
 *
 * Server-side, for the game and the scheduler:
 *   allQuests()                    every quest definition (the game checks claims and activities against them)
 *   recordEvents(tx, events)       store quest events a game produced (flag captures, markers reached)
 *   evaluateAll(now)               every 5 minutes: live standings, points and outcomes written once each,
 *                                  running totals, final results 15 minutes after a quest ends
 *
 * What the engine reads comes from record sources: it loads its own quest events and entries; the
 * game supplies the rest (e.g. activities, ledger, territories) as
 *   sources: { name: async (quest) => [records] }
 * Who is on which team, and the running totals on players and teams, come from the identity service.
 *
 * Storage: quests/{id}, entries/{questId_userId}, questEvents/{id}, points/{id}, questOutcomes/{id}.
 */

import { ApiError, defineApi, clean } from '@questconquer/platform';
import { QuestRules } from './quest-rules.js';

/**
 * @param {Object} deps
 *   db: Firestore (admin)
 *   identity: { getPlayer(userId), addTotals(tx, { players, teams }) }
 *   audit: { log(event, context) }
 *   settings: async () => ({ paymentsEnabled })
 *   sources: { name: async (quest) => [records] } from the game
 *   logger: { info, error } (optional)
 */
function createQuestService({ db, identity, audit, settings = async () => ({}), sources = {}, logger = console }) {
  const quests = () => db.collection('quests');

  async function loadQuest(questId) {
    if (typeof questId !== 'string' || !questId) throw new ApiError('invalid-argument', 'Which quest?');
    const doc = await quests().doc(questId).get();
    if (!doc.exists) throw new ApiError('not-found', 'That quest no longer exists');
    return QuestRules.normalize({ id: doc.id, ...doc.data() });
  }

  async function allQuests() {
    return (await quests().get()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }

  function recordEvents(tx, events) {
    for (const event of events) tx.set(db.collection('questEvents').doc(), clean(event));
  }

  const api = defineApi({
    name: 'quests',
    version: 1,
    operations: {
      'entry.enter': async ({ questId }, context) => {
        const userId = context.uid;
        const quest = await loadQuest(questId);
        if (QuestRules.status(quest) === 'ended') throw new ApiError('failed-precondition', 'This quest has ended');
        if (!quest.entry.required) throw new ApiError('failed-precondition', 'This quest is open to everyone, so there is nothing to enter');
        const { paymentsEnabled } = await settings();
        if (QuestRules.paymentRequired(quest, { paymentsEnabled: Boolean(paymentsEnabled) })) {
          // Paid entry is designed in but not built yet; payments stay off during testing
          throw new ApiError('failed-precondition', 'Paid entry is not available yet');
        }

        const player = await identity.getPlayer(userId);
        if (quest.participants === 'teams' && !player.teamId) {
          // The app sends the player to their team page, then enters them once they've joined
          throw new ApiError('failed-precondition', 'This is a team quest: join or create a team to enter it', { reason: 'needs-team' });
        }
        const ref = db.collection('entries').doc(`${quest.id}_${userId}`);
        const existing = await ref.get();
        if (existing.exists && existing.data().status === 'active') return { entered: true, enteredAt: existing.data().enteredAt };

        const enteredAt = Date.now();
        await ref.set({
          questId: quest.id, userId, userName: player.name || null, teamId: player.teamId || null,
          enteredAt, status: 'active', payment: { status: 'not_required' }
        });
        await audit.log({
          type: 'quest_enter', userId, userName: player.name || null, teamId: player.teamId || null,
          questId: quest.id, title: quest.title || null, timestamp: enteredAt
        }, context);
        return { entered: true, enteredAt };
      },

      'entry.withdraw': async ({ questId }, context) => {
        const userId = context.uid;
        const quest = await loadQuest(questId);
        if (QuestRules.status(quest) === 'ended') throw new ApiError('failed-precondition', 'This quest has ended');
        const ref = db.collection('entries').doc(`${quest.id}_${userId}`);
        const existing = await ref.get();
        if (!existing.exists || existing.data().status !== 'active') return { entered: false };
        await ref.update({ status: 'withdrawn', withdrawnAt: Date.now() });
        await audit.log({
          type: 'quest_withdraw', userId, teamId: existing.data().teamId || null,
          questId: quest.id, title: quest.title || null
        }, context);
        return { entered: false };
      }
    }
  });

  // --- Standings, points and outcomes ---

  async function questRecords(quest) {
    const data = snap => snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const [questEvents, entries] = await Promise.all([
      db.collection('questEvents').where('questId', '==', quest.id).get(),
      db.collection('entries').where('questId', '==', quest.id).get()
    ]);
    const records = { questEvents: data(questEvents), entries: data(entries) };
    await Promise.all(Object.entries(sources).map(async ([name, load]) => { records[name] = await load(quest); }));
    return records;
  }

  async function evaluateAll(now = Date.now()) {
    const { paymentsEnabled } = await settings();
    const live = (await allQuests()).filter(q => !q.finalized && q.startsAt <= now);
    for (const quest of live) {
      try {
        await evaluateQuest(quest, now, { paymentsEnabled: Boolean(paymentsEnabled) });
      } catch (error) {
        logger.error('Failed to evaluate quest', { questId: quest.id, error: error.message, stack: error.stack });
      }
    }
  }

  async function evaluateQuest(rawQuest, now, options) {
    const records = await questRecords(QuestRules.normalize(rawQuest));
    const { quest, standings, awards, outcomes, finalize } = QuestRules.settle(rawQuest, records, now, options);
    const questRef = quests().doc(quest.id);
    const trimmed = standings.slice(0, 50).map(r => ({
      key: r.key, value: r.value, progress: r.progress, completed: r.completed,
      completedAt: r.completedAt, timeMs: r.timeMs, rank: r.rank
    }));

    await db.runTransaction(async (tx) => {
      // Write each point award and outcome once, ever (their IDs are stable)
      const [pointSnap, outcomeSnap] = await Promise.all([
        tx.get(db.collection('points').where('questId', '==', quest.id)),
        tx.get(db.collection('questOutcomes').where('questId', '==', quest.id))
      ]);
      const havePoints = new Set(pointSnap.docs.map(d => d.id));
      const haveOutcomes = new Set(outcomeSnap.docs.map(d => d.id));

      const totals = { players: {}, teams: {} };
      const add = (table, id, field, amount) => {
        if (!id) return;
        const row = totals[table][id] || (totals[table][id] = {});
        row[field] = (row[field] || 0) + amount;
      };

      for (const award of awards) {
        if (havePoints.has(award.id)) continue;
        tx.set(db.collection('points').doc(award.id), clean({
          questId: quest.id, key: award.key, playerId: award.playerId, teamId: award.teamId,
          points: award.points, reason: award.reason, timestamp: now
        }));
        add('players', award.playerId, 'questPoints', award.points);
        add('teams', award.teamId, 'questPoints', award.points);
      }

      const fields = { won: 'questsWon', completed: 'questsCompleted', failed: 'questsFailed' };
      for (const outcome of outcomes) {
        if (haveOutcomes.has(outcome.id)) continue;
        tx.set(db.collection('questOutcomes').doc(outcome.id), clean({
          questId: quest.id, key: outcome.key, outcome: outcome.outcome,
          players: Object.keys(outcome.contributors || {}), timestamp: now
        }));
        const counted = QuestRules.outcomeTotals([[outcome]]);
        for (const table of ['players', 'teams']) {
          for (const [id, row] of Object.entries(counted[table])) {
            for (const [result, n] of Object.entries(row)) if (n) add(table, id, fields[result], n);
          }
        }
      }

      identity.addTotals(tx, totals);

      const update = { live: clean({ updatedAt: now, standings: trimmed }) };
      if (finalize) {
        update.finalized = true;
        update.final = clean({ finalizedAt: now, standings: trimmed });
      }
      tx.set(questRef, update, { merge: true });
    });

    logger.info('Evaluated quest', { questId: quest.id, participants: standings.length, awards: awards.length, outcomes: outcomes.length, finalize });
  }

  return { api, allQuests, recordEvents, evaluateAll, evaluateQuest };
}

export { createQuestService };
