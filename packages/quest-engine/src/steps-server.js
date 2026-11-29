/**
 * Steps quests on the server (steps.js has the rules): the organiser's steps and secrets, taking
 * and assigning steps, answers, and each participant's progress.
 *
 * Operations (added to the quests API):
 *   steps.define { questId, steps, secrets }   an organiser (questadmin), before the quest starts: the
 *                                              outline goes on the quest, the secrets to questSecrets
 *   steps.take { questId, stepId }             take an open step (team quests; the player must have entered)
 *   steps.assign { questId, stepId, userId }   the captain gives an open step to a member who entered
 *   steps.release { questId, stepId }          its player gives it up, or the captain takes it back
 *   steps.answer { questId, stepId, answer }   → { correct, opened, wait }: the server checks it; the
 *                                              answer itself is never stored or logged
 *   steps.checkIn { questId, stepId, lat, lng } → { here, revealed }: at an activity step's place, the
 *                                              next step's reveal shows at once (the route completes
 *                                              the step); the position is never stored or logged
 *   steps.secrets { questId }                  an organiser (questadmin): the steps and their secrets,
 *                                              for the builder
 *
 * Server-side: evaluate(quest, records, now) every 5 minutes (opens steps, completes activity steps),
 * and claimQuests(list): the activity steps as quests, so claims record their markers and flags.
 *
 * Storage: questSecrets/{questId} (server only), questSteps/{questId_key} (readable by that player or
 * team only: what's open, who has it, and what's been revealed).
 */

import { ApiError, clean } from '@questconquer/platform';
import { QuestRules } from './quest-rules.js';
import { StepRules, subQuestId } from './steps.js';

function createStepsService({ db, identity, audit, loadQuest, places = { assertInside: async () => {} } }) {
  const secretsRef = questId => db.collection('questSecrets').doc(questId);
  const progressRef = (questId, key) => db.collection('questSteps').doc(`${questId}_${key}`);

  async function secretsOf(questId, tx = null) {
    const snap = tx ? await tx.get(secretsRef(questId)) : await secretsRef(questId).get();
    return snap.exists ? (snap.data().steps || {}) : {};
  }

  async function stepsQuest(questId) {
    const quest = await loadQuest(questId);
    if (quest.metric !== 'steps') throw new ApiError('failed-precondition', 'This quest has no steps');
    return quest;
  }

  const stepOf = (quest, stepId) => {
    const step = (quest.steps || []).find(s => s.id === stepId);
    if (!step) throw new ApiError('not-found', 'That step isn\'t part of this quest');
    return step;
  };

  // The caller's part in a quest: entered, for the team they're on now
  async function participantOf(quest, userId) {
    const entry = await db.collection('entries').doc(`${quest.id}_${userId}`).get();
    const player = await identity.getPlayer(userId);
    if (!entry.exists || entry.data().status !== 'active') throw new ApiError('failed-precondition', 'Enter the quest first');
    if ((entry.data().teamId || null) !== (player.teamId || null)) {
      throw new ApiError('failed-precondition', 'You entered with another team: enter the quest again first');
    }
    const key = QuestRules.participantKey(quest, userId, player.teamId);
    if (!key) throw new ApiError('failed-precondition', 'This quest isn\'t for your team');
    return { key, player };
  }

  async function isCaptain(teamId, userId) {
    if (!teamId) return false;
    const team = await db.collection('teams').doc(teamId).get();
    return team.exists && (team.data().captainId || team.data().founder) === userId;
  }

  // Read a participant's progress in a transaction, opening whatever is due
  async function readProgress(tx, quest, key, now) {
    const [snap, secrets] = await Promise.all([tx.get(progressRef(quest.id, key)), secretsOf(quest.id, tx)]);
    const progress = snap.exists ? snap.data() : StepRules.emptyProgress(quest, key);
    StepRules.advance(quest, secrets, progress, now);
    return { progress, secrets };
  }

  const live = (quest, now) => {
    const status = QuestRules.status(quest, now);
    if (status === 'upcoming') throw new ApiError('failed-precondition', 'The quest hasn\'t started');
    if (status === 'ended') throw new ApiError('failed-precondition', 'This quest has ended');
  };

  // Steps and their secrets for a steps quest that hasn't started (the caller has checked who and where)
  async function defineSteps(quest, steps, secrets, context) {
    if (Date.now() >= quest.startsAt) throw new ApiError('failed-precondition', 'The quest has started: its steps can\'t change now');
    const problems = StepRules.validate(quest, steps, secrets || {});
    if (problems.length) throw new ApiError('invalid-argument', problems[0], { problems });
    await secretsRef(quest.id).set(clean({ questId: quest.id, steps: StepRules.secretsOf(steps, secrets), updatedAt: Date.now() }));
    await db.collection('quests').doc(quest.id).update({ steps: StepRules.outline(steps) });
    await audit.log({ type: 'quest_steps_define', userId: context.uid, questId: quest.id, title: quest.title || null, steps: steps.length }, context);
    return { steps: steps.length };
  }

  const operations = {
    'steps.define': async ({ questId, steps, secrets }, context) => {
      await identity.requireOrganiser(context, 'questadmin');
      const quest = await stepsQuest(questId);
      // An organiser limited to areas: the quest is theirs, and its new places are inside them
      await places.assertInside(context, quest, await secretsOf(quest.id));
      await places.assertInside(context, quest, secrets || {});
      return defineSteps(quest, steps, secrets, context);
    },

    'steps.secrets': async ({ questId }, context) => {
      await identity.requireOrganiser(context, 'questadmin');
      const quest = await stepsQuest(questId);
      await places.assertInside(context, quest, await secretsOf(quest.id));
      await audit.log({ type: 'quest_steps_read', userId: context.uid, questId: quest.id }, context);
      return { steps: quest.steps || [], secrets: await secretsOf(quest.id) };
    },

    'steps.checkIn': async ({ questId, stepId, lat, lng }, context) => {
      const quest = await stepsQuest(questId);
      const step = stepOf(quest, stepId);
      if (step.kind !== 'activity') throw new ApiError('failed-precondition', 'This step is answered, not reached');
      if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) throw new ApiError('invalid-argument', 'Where are you?');
      const now = Date.now();
      live(quest, now);
      const { key } = await participantOf(quest, context.uid);
      const result = await db.runTransaction(async (tx) => {
        const { progress, secrets } = await readProgress(tx, quest, key, now);
        if (!StepRules.canCheckIn(progress, stepId)) throw new ApiError('failed-precondition', 'That step isn\'t open');
        const doer = StepRules.doerOf(quest, step, progress);
        if (doer !== '*' && doer !== context.uid) throw new ApiError('failed-precondition', doer ? 'A teammate has this step' : 'Take this step first');
        const outcome = StepRules.checkIn(quest, secrets, progress, stepId, { lat: Number(lat), lng: Number(lng) }, now, context.uid);
        if (!outcome.wait) tx.set(progressRef(quest.id, key), clean(progress));
        return outcome;
      });
      if (result.wait) throw new ApiError('resource-exhausted', `Too many check-ins away from it: try again in ${Math.ceil(result.wait / 60000)} min`);
      await audit.log({ type: 'quest_step_checkin', userId: context.uid, questId: quest.id, stepId, here: result.here }, context);
      return { here: result.here, revealed: result.revealed };
    },

    'steps.take': async ({ questId, stepId }, context) => {
      const quest = await stepsQuest(questId);
      const step = stepOf(quest, stepId);
      const now = Date.now();
      live(quest, now);
      if (quest.participants !== 'teams' || (step.by || 'assignee') === 'team') return { taken: true };   // nothing to take
      const { key } = await participantOf(quest, context.uid);
      await db.runTransaction(async (tx) => {
        const { progress } = await readProgress(tx, quest, key, now);
        if (!StepRules.isOpen(progress, stepId)) throw new ApiError('failed-precondition', 'That step isn\'t open');
        const mine = progress.steps[stepId];
        if (mine.assignee && mine.assignee !== context.uid) {
          throw new ApiError('failed-precondition', 'A teammate has that step: they can give it up, or the captain can reassign it');
        }
        if (mine.assignee !== context.uid) progress.steps[stepId] = { ...mine, assignee: context.uid, assignedAt: now, assignedBy: context.uid };
        tx.set(progressRef(quest.id, key), clean(progress));
      });
      await audit.log({ type: 'quest_step_take', userId: context.uid, questId: quest.id, stepId }, context);
      return { taken: true };
    },

    'steps.assign': async ({ questId, stepId, userId }, context) => {
      const quest = await stepsQuest(questId);
      const step = stepOf(quest, stepId);
      const now = Date.now();
      live(quest, now);
      if (quest.participants !== 'teams' || (step.by || 'assignee') === 'team') throw new ApiError('failed-precondition', 'Anyone on the team can do this step');
      const { key, player } = await participantOf(quest, context.uid);
      if (!(await isCaptain(player.teamId, context.uid))) throw new ApiError('permission-denied', 'Only the captain assigns steps');
      const { key: theirs } = await participantOf(quest, userId).catch(() => {
        throw new ApiError('failed-precondition', 'They need to enter the quest, with this team, first');
      });
      if (theirs !== key) throw new ApiError('failed-precondition', 'They\'re not on your team');
      await db.runTransaction(async (tx) => {
        const { progress } = await readProgress(tx, quest, key, now);
        if (!StepRules.isOpen(progress, stepId)) throw new ApiError('failed-precondition', 'That step isn\'t open');
        progress.steps[stepId] = { ...progress.steps[stepId], assignee: userId, assignedAt: now, assignedBy: context.uid };
        tx.set(progressRef(quest.id, key), clean(progress));
      });
      await audit.log({ type: 'quest_step_assign', userId: context.uid, questId: quest.id, stepId, assignee: userId }, context);
      return { assigned: true };
    },

    'steps.release': async ({ questId, stepId }, context) => {
      const quest = await stepsQuest(questId);
      stepOf(quest, stepId);
      const now = Date.now();
      live(quest, now);
      const { key, player } = await participantOf(quest, context.uid);
      const captain = await isCaptain(player.teamId, context.uid);
      await db.runTransaction(async (tx) => {
        const { progress } = await readProgress(tx, quest, key, now);
        if (!StepRules.isOpen(progress, stepId)) throw new ApiError('failed-precondition', 'That step isn\'t open');
        const mine = progress.steps[stepId];
        if (mine.assignee !== context.uid && !captain) throw new ApiError('permission-denied', 'Only its player or the captain can give it up');
        progress.steps[stepId] = { ...mine, assignee: null, assignedAt: null, assignedBy: null, released: { from: mine.assignee || null, by: context.uid, at: now } };
        tx.set(progressRef(quest.id, key), clean(progress));
      });
      await audit.log({ type: 'quest_step_release', userId: context.uid, questId: quest.id, stepId }, context);
      return { released: true };
    },

    'steps.answer': async ({ questId, stepId, answer }, context) => {
      const quest = await stepsQuest(questId);
      const step = stepOf(quest, stepId);
      if (step.kind !== 'answer') throw new ApiError('failed-precondition', 'This step isn\'t answered: it\'s done out there');
      if (typeof answer !== 'string' || answer.length > 500) throw new ApiError('invalid-argument', 'Type the answer');
      const now = Date.now();
      live(quest, now);
      const { key } = await participantOf(quest, context.uid);
      const result = await db.runTransaction(async (tx) => {
        const { progress, secrets } = await readProgress(tx, quest, key, now);
        if (!StepRules.isOpen(progress, stepId)) throw new ApiError('failed-precondition', 'That step isn\'t open');
        const doer = StepRules.doerOf(quest, step, progress);
        if (doer !== '*' && doer !== context.uid) throw new ApiError('failed-precondition', doer ? 'A teammate has this step' : 'Take this step first');
        const { correct, wait } = StepRules.checkAnswer(secrets, progress, stepId, answer, now);
        const opened = correct ? StepRules.complete(quest, secrets, progress, stepId, now, context.uid) || [] : [];
        tx.set(progressRef(quest.id, key), clean(progress));
        return { correct, opened, wait };
      });
      if (!result.wait) await audit.log({ type: 'quest_step_answer', userId: context.uid, questId: quest.id, stepId, correct: result.correct }, context);
      if (result.wait) throw new ApiError('resource-exhausted', `Too many wrong answers: try again in ${Math.ceil(result.wait / 60000)} min`);
      return result;
    }
  };

  /**
   * A participant's progress, opening what's due (when someone enters, so their first steps show at once)
   */
  async function ensureProgress(quest, key, now = Date.now()) {
    if (quest.metric !== 'steps' || !key || QuestRules.status(quest, now) !== 'active') return;
    await db.runTransaction(async (tx) => {
      const { progress } = await readProgress(tx, quest, key, now);
      tx.set(progressRef(quest.id, key), clean(progress));
    });
  }

  /**
   * Every 5 minutes, for a live steps quest: open what's due and complete activity steps whose goal
   * was reached, for everyone taking part
   * @param {Object} records - the quest's records (questEvents of its steps, entries, the game's sources)
   * @returns {Array} every participant's progress (records.questSteps)
   */
  async function evaluate(quest, records, now) {
    const secrets = await secretsOf(quest.id);
    const existing = (await db.collection('questSteps').where('questId', '==', quest.id).get()).docs.map(d => d.data());
    const byKey = new Map(existing.map(p => [p.key, p]));
    // Everyone entered takes part, even before they've done anything
    for (const e of (records.entries || []).filter(x => x.questId === quest.id && x.status === 'active')) {
      const key = QuestRules.participantKey(quest, e.userId, e.teamId);
      if (key && !byKey.has(key)) byKey.set(key, StepRules.emptyProgress(quest, key));
    }
    const subEvents = new Map();
    const out = [];
    for (const [key, progress] of byKey) {
      const before = JSON.stringify(progress);
      StepRules.advance(quest, secrets, progress, now);
      // Activity steps: reached their goal? (Completing one can open another, so go round again)
      let more = true;
      while (more) {
        more = false;
        for (const step of (quest.steps || []).filter(s => s.kind === 'activity' && StepRules.isOpen(progress, s.id))) {
          const sub = QuestRules.normalize(StepRules.subQuest(quest, step, secrets[step.id] || {}));
          if (!subEvents.has(sub.id)) subEvents.set(sub.id, (records.questEvents || []).filter(e => e.questId === sub.id));
          const entries = StepRules.stepEntries(quest, step, progress, records.entries || []);
          const row = QuestRules.standings(sub, { ...records, questEvents: subEvents.get(sub.id), entries }, now)
            .find(r => r.key === key);
          if (!row || !row.completed) continue;
          const by = Object.entries(row.contributors || {}).sort((a, b) => b[1].value - a[1].value)[0];
          if (StepRules.complete(quest, secrets, progress, step.id, row.completedAt, by ? by[0] : null)) more = true;
        }
      }
      if (JSON.stringify(progress) !== before) await progressRef(quest.id, key).set(clean(progress));
      out.push(progress);
    }
    return out;
  }

  /**
   * The activity steps of steps quests, as quests the game records markers and flags for
   * @param {Array} quests - every quest definition
   */
  async function claimQuests(quests) {
    const out = [];
    for (const raw of quests.filter(q => q.metric === 'steps' && !q.finalized && (q.steps || []).some(s => s.kind === 'activity'))) {
      const quest = QuestRules.normalize(raw);
      const secrets = await secretsOf(quest.id);
      for (const step of quest.steps.filter(s => s.kind === 'activity')) {
        if (secrets[step.id]) out.push(StepRules.subQuest(quest, step, secrets[step.id]));
      }
    }
    return out;
  }

  // Every quest event of a steps quest's activity steps
  async function stepEvents(quest) {
    const ids = (quest.steps || []).filter(s => s.kind === 'activity').map(s => subQuestId(quest.id, s.id));
    const lists = await Promise.all(ids.map(id => db.collection('questEvents').where('questId', '==', id).get()));
    return lists.flatMap(snap => snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
  }

  return { operations, evaluate, claimQuests, stepEvents, ensureProgress, defineSteps, secretsOf };
}

export { createStepsService };
