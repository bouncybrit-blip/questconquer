/**
 * Quest service (server): entries, standings, points and outcomes.
 *
 * API quests v1 (operations, all for signed-in players):
 *   entry.enter { questId }    → { entered, enteredAt }   fails with details.reason 'needs-team'; after
 *                                changing team, entering again counts for the new team from then
 *                                                          for a team quest when the player has no team.
 *                                                          Quests open to everyone can be joined too: it
 *                                                          puts them on the player's list (activities
 *                                                          count either way)
 *   entry.withdraw { questId } → { entered: false }
 *   teamQuest.create { title, description, metric, goal, startsAt, endsAt, units } → { questId }
 *                              a captain's quest for their own team (team-quests.js), when the admin
 *                              page allows it for the team; up to MAX_TEAM_QUESTS not yet ended
 *   teamQuest.cancel { questId } → { cancelled }   the team's captain (or whoever built it, while captain)
 *   quest.save { questId?, quest, steps? } → { questId, steps }   organisers (questadmin), from the quest
 *                              builder: publishes or saves a quest (and a steps quest's steps and secrets,
 *                              as steps.define). An organiser limited to areas (identity organiserAreas)
 *                              can only save, end or delete quests whose places (flags, markers, quest
 *                              area, steps' places) are all inside their zip codes (quest-places.js)
 *   quest.end { questId } / quest.remove { questId }   organisers (questadmin)
 *
 * Steps quests (steps.js, steps-server.js): steps.define, steps.take, steps.assign, steps.release,
 * steps.answer, for quests made of steps (spy hunts, story quests, relays).
 *
 * Server-side, for the game and the scheduler:
 *   allQuests()                    every quest definition
 *   questsForClaims()              those plus the activity steps of steps quests (the game checks claims
 *                                  and activities against them)
 *   recordEvents(tx, events)       store quest events a game produced (flag captures, markers reached)
 *   evaluateAll(now)               every 5 minutes: live standings, points and outcomes written once each,
 *                                  running totals, final results 15 minutes after a quest ends
 *   onQuestDeleted(id, before)     an organiser deleted a quest: players keep a result (cancelled if it
 *                                  hadn't finished)
 *
 * Lasting results: when a quest's results are final, each participant gets a questResults record
 * with the quest's details, their outcome, rank, score and points, and the winner. It stays when the
 * quest is deleted, and players can hide it from their own list (the only field they can change).
 *
 * What the engine reads comes from record sources: it loads its own quest events and entries; the
 * game supplies the rest (e.g. activities, ledger, territories) as
 *   sources: { name: async (quest) => [records] }
 * Who is on which team, and the running totals on players and teams, come from the identity service.
 *
 * Storage: quests/{id}, entries/{questId_userId}, questEvents/{id}, points/{id}, questOutcomes/{id},
 * questResults/{questId_userId}; for steps quests questSecrets/{questId} (server only) and
 * questSteps/{questId_key}.
 */

import { ApiError, defineApi, clean, createZipLookup } from '@questconquer/platform';
import { QuestRules, QUEST_METRICS, QUEST_SETTLE_GRACE_MS } from './quest-rules.js';
import { questPatch } from './patches.js';
import { captainQuestsAllowed, buildTeamQuest, MAX_TEAM_QUESTS } from './team-quests.js';
import { createStepsService } from './steps-server.js';
import { createPlaceCheck } from './quest-places.js';

/**
 * @param {Object} deps
 *   db: Firestore (admin)
 *   identity: { getPlayer(userId), addTotals(tx, { players, teams }) }
 *   audit: { log(event, context) }
 *   settings: async () => ({ paymentsEnabled })
 *   sources: { name: async (quest) => [records] } from the game
 *   patches: the patch service (patches.js), for "Took part in <quest>" patches, or null
 *   logger: { info, error } (optional)
 */
function createQuestService({ db, identity, audit, settings = async () => ({}), sources = {}, patches = null, logger = console,
  zipLookup = createZipLookup() }) {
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

  // Steps quests (steps-server.js): their operations join this API, and they're evaluated with the rest
  const places = createPlaceCheck({ identity, zipLookup });
  const steps = createStepsService({ db, identity, audit, loadQuest, places });

  // Fields the server sets on organisers' quests, never taken from the builder
  const SERVER_SET = ['id', 'createdBy', 'createdAt', 'updatedBy', 'updatedAt', 'steps', 'teamId', 'live', 'final', 'finalized', 'resultsWrittenAt'];

  // An organiser's quest (not a captain's), checked for an organiser limited to areas
  // (a captain's team quest can be ended or deleted, e.g. one breaking the rules, but not edited here)
  async function organisersQuest(questId, context, { editing = false } = {}) {
    const quest = await loadQuest(questId);
    if (editing && quest.teamId) throw new ApiError('failed-precondition', 'That\'s a captain\'s team quest: their captain changes it');
    await places.assertInside(context, quest, quest.metric === 'steps' ? await steps.secretsOf(quest.id) : {});
    return quest;
  }

  // Every quest, plus the activity steps of steps quests, for the game to check claims against
  async function questsForClaims() {
    const all = await allQuests();
    return [...all, ...(await steps.claimQuests(all))];
  }

  function recordEvents(tx, events) {
    for (const event of events) tx.set(db.collection('questEvents').doc(), clean(event));
  }

  const api = defineApi({
    name: 'quests',
    version: 1,
    operations: {
      ...steps.operations,
      'entry.enter': async ({ questId }, context) => {
        const userId = context.uid;
        const quest = await loadQuest(questId);
        if (QuestRules.status(quest) === 'ended') throw new ApiError('failed-precondition', 'This quest has ended');
        await identity.assertVerified(userId);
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
        const before = existing.exists ? existing.data() : null;
        const was = before && before.status === 'active' ? before : null;
        if (was && (was.teamId || null) === (player.teamId || null)) return { entered: true, enteredAt: was.enteredAt };

        // Entering again after changing team or withdrawing: from now on it counts for their team now,
        // and what they did while entered before still counts for the team they were entered with
        const enteredAt = Date.now();
        const to = was ? enteredAt : before && before.withdrawnAt;
        const earlier = before && to != null
          ? [...(before.earlier || []), { teamId: before.teamId || null, from: before.enteredAt, to }] : null;
        await ref.set({
          questId: quest.id, userId, userName: player.name || null, teamId: player.teamId || null,
          enteredAt, status: 'active', payment: { status: 'not_required' }, ...(earlier ? { earlier } : {})
        });
        await audit.log({
          type: 'quest_enter', userId, userName: player.name || null, teamId: player.teamId || null,
          questId: quest.id, title: quest.title || null, timestamp: enteredAt
        }, context);
        // A steps quest: the player's (or team's) first steps show at once
        await steps.ensureProgress(quest, QuestRules.participantKey(quest, userId, player.teamId), enteredAt);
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
      },

      // --- Organisers' quests (questadmin), from the quest builder. Organisers limited to areas can
      // only save, end or delete quests whose flags, markers, quest area and steps are inside them ---

      'quest.save': async ({ questId, quest, steps: stepDefinition }, context) => {
        await identity.requireOrganiser(context, 'questadmin');
        if (!quest || typeof quest !== 'object') throw new ApiError('invalid-argument', 'Which quest?');
        const definition = Object.fromEntries(Object.entries(quest).filter(([key]) => !SERVER_SET.includes(key)));
        const problems = QuestRules.validate(definition);
        if (problems.length) throw new ApiError('invalid-argument', problems[0], { problems });
        const existing = questId ? await organisersQuest(questId, context, { editing: true }) : null;
        const isSteps = definition.metric === 'steps';
        const secrets = stepDefinition ? stepDefinition.secrets || {} : existing && isSteps ? await steps.secretsOf(existing.id) : {};
        await places.assertInside(context, definition, secrets);
        const now = Date.now();
        let id;
        if (existing) {
          id = existing.id;
          await quests().doc(id).update(clean({ ...definition, updatedBy: context.uid, updatedAt: now }));
        } else {
          id = (await quests().add(clean({ ...definition, createdBy: context.uid, createdAt: now }))).id;
        }
        await audit.log({ type: existing ? 'quest_saved' : 'quest_published', userId: context.uid, questId: id, title: definition.title || null,
          window: { startsAt: definition.startsAt, endsAt: definition.endsAt } }, context);
        let stepsResult = null;
        if (stepDefinition && isSteps) {
          stepsResult = await steps.defineSteps(await loadQuest(id), stepDefinition.steps || [], secrets, context);
        }
        return { questId: id, steps: stepsResult ? stepsResult.steps : null };
      },

      'quest.end': async ({ questId }, context) => {
        await identity.requireOrganiser(context, 'questadmin');
        const quest = await organisersQuest(questId, context);
        const now = Date.now();
        if (quest.endsAt <= now) return { ended: true };
        await quests().doc(quest.id).update({ endsAt: now, updatedBy: context.uid, updatedAt: now });
        await audit.log({ type: 'quest_ended', userId: context.uid, questId: quest.id, title: quest.title || null }, context);
        return { ended: true };
      },

      'quest.remove': async ({ questId }, context) => {
        await identity.requireOrganiser(context, 'questadmin');
        const quest = await organisersQuest(questId, context);
        await quests().doc(quest.id).delete();
        await audit.log({ type: 'quest_removed', userId: context.uid, questId: quest.id, title: quest.title || null }, context);
        return { removed: true };
      },

      'teamQuest.create': async (payload, context) => {
        const { team } = await captainsTeam(context.uid);
        const allowed = captainQuestsAllowed(team, await settings());
        if (!allowed.ok) throw new ApiError('failed-precondition', allowed.why);
        const now = Date.now();
        const current = (await quests().where('teamId', '==', team.id).get()).docs.filter(d => d.data().endsAt > now);
        if (current.length >= MAX_TEAM_QUESTS) throw new ApiError('resource-exhausted', `Up to ${MAX_TEAM_QUESTS} team quests at a time: wait for one to end, or cancel one`);
        const { quest, problems } = buildTeamQuest(payload || {}, team, context.uid, now);
        if (problems) throw new ApiError('invalid-argument', problems[0], { problems });
        const ref = await quests().add(clean(quest));
        await audit.log({ type: 'team_quest_create', userId: context.uid, teamId: team.id, questId: ref.id, title: quest.title,
          metric: quest.metric, window: { startsAt: quest.startsAt, endsAt: quest.endsAt } }, context);
        return { questId: ref.id };
      },

      'teamQuest.cancel': async ({ questId }, context) => {
        const { team } = await captainsTeam(context.uid);
        const quest = await loadQuest(questId);
        if (quest.teamId !== team.id) throw new ApiError('permission-denied', 'Only your own team\'s quests');
        await quests().doc(quest.id).delete();
        await audit.log({ type: 'team_quest_cancel', userId: context.uid, teamId: team.id, questId: quest.id, title: quest.title || null }, context);
        return { cancelled: true };
      }
    }
  });

  // The team the caller captains (a captain's own quests)
  async function captainsTeam(userId) {
    const player = await identity.getPlayer(userId);
    const doc = player.teamId ? await db.collection('teams').doc(player.teamId).get() : null;
    if (!doc || !doc.exists || doc.data().dissolved) throw new ApiError('failed-precondition', 'Join a team first');
    const team = { id: doc.id, ...doc.data() };
    if ((team.captainId || team.founder) !== userId) throw new ApiError('permission-denied', 'Only the team captain builds team quests');
    return { team, player };
  }

  // --- Standings, points and outcomes ---

  async function questRecords(quest) {
    const data = snap => snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    const [questEvents, entries] = await Promise.all([
      db.collection('questEvents').where('questId', '==', quest.id).get(),
      db.collection('entries').where('questId', '==', quest.id).get()
    ]);
    const records = { questEvents: data(questEvents), entries: data(entries) };
    if (quest.metric === 'steps') {
      records.questEvents.push(...await steps.stepEvents(quest));
      records.questSteps = data(await db.collection('questSteps').where('questId', '==', quest.id).get());
    }
    await Promise.all(Object.entries(sources).map(async ([name, load]) => { records[name] = await load(quest); }));
    return records;
  }

  // --- Lasting results ---

  async function writeResults(quest, standings, awards, outcomes, { cancelled = false, now = Date.now() } = {}) {
    const [players, teamSnap] = await Promise.all([identity.getPlayers(), db.collection('teams').get()]);
    const teamNames = {};
    teamSnap.forEach((doc) => { teamNames[doc.id] = doc.data().name || null; });
    const label = (key) => {
      const teamId = QuestRules.teamFromKey(key);
      if (teamId) return teamNames[teamId] || 'A team';
      const playerId = QuestRules.playerFromKey(key);
      return (players[playerId] && players[playerId].name) || 'A player';
    };
    const outcomeOf = Object.fromEntries(outcomes.map(o => [o.key, o.outcome]));
    const metric = QUEST_METRICS[quest.metric];
    const winner = !cancelled && standings[0] && standings[0].value > 0 ? label(standings[0].key) : null;
    const rows = [];
    for (const row of standings) {
      const people = Object.entries(row.contributors || {});
      const soloPlayer = QuestRules.playerFromKey(row.key);
      if (!people.length && soloPlayer) people.push([soloPlayer, { value: row.value, teamId: null }]);
      for (const [playerId, info] of people) {
        const teamId = QuestRules.teamFromKey(row.key) || info.teamId || null;
        rows.push([`${quest.id}_${playerId}`, clean({
          userId: playerId,
          questId: quest.id,
          title: quest.title || 'Quest',
          description: quest.description || null,
          metricLabel: metric ? metric.label : quest.metric,
          goal: metric ? QuestRules.describeGoal(quest) : null,
          participants: quest.participants,
          startsAt: quest.startsAt,
          endsAt: quest.endsAt,
          entryRequired: Boolean(quest.entry.required),
          teamId,
          teamName: teamId ? teamNames[teamId] || null : null,
          rank: cancelled ? null : row.rank,
          of: standings.length,
          score: metric ? QuestRules.formatValue(quest, row.value) : String(row.value),
          yourPart: quest.participants === 'teams' && metric ? QuestRules.formatValue(quest, info.value || 0) : null,
          completed: Boolean(row.completed),
          timeMs: row.timeMs ?? null,
          outcome: cancelled ? 'cancelled' : (outcomeOf[row.key] || 'took_part'),
          points: Math.round(awards.filter(a => a.playerId === playerId && a.key === row.key).reduce((sum, a) => sum + a.points, 0)),
          winner,
          recordedAt: now
        })]);
      }
    }
    // Batches of 400 writes; merge keeps each player's choice to hide it
    for (let i = 0; i < rows.length; i += 400) {
      const batch = db.batch();
      for (const [id, data] of rows.slice(i, i + 400)) batch.set(db.collection('questResults').doc(id), data, { merge: true });
      await batch.commit();
    }
    // Patches: everyone who took part (upgraded for completing or winning), and teams in team quests.
    // A captain's quest inside the team (team-quests.js) gives the players theirs, never the team one
    if (patches) {
      for (const [, data] of rows) {
        await patches.award('player', data.userId, questPatch(quest, data.outcome));
        await patches.award('player', data.userId, { id: 'first-quest', label: 'First quest', icon: '🏁', colour: '#2563eb', detail: 'Took part in a quest', level: 1 });
      }
      if (quest.participants === 'teams' && !quest.teamId) {
        for (const row of standings) {
          const teamId = QuestRules.teamFromKey(row.key);
          if (teamId) await patches.award('team', teamId, questPatch(quest, cancelled ? 'cancelled' : outcomeOf[row.key] || 'took_part'));
        }
      }
    }
    return rows.length;
  }

  /**
   * A player's quests for the organisers' review: every entry (with how it was paid for), their
   * lasting results and points. Paid entry isn't built yet, so payment is 'not_required' for now;
   * when it is, the payment record (provider, amount, status, refunds) shows here.
   */
  async function playerFile(userId) {
    const [entrySnap, resultSnap, pointSnap] = await Promise.all([
      db.collection('entries').where('userId', '==', userId).get(),
      db.collection('questResults').where('userId', '==', userId).get(),
      db.collection('points').where('playerId', '==', userId).get()
    ]);
    const titles = {};
    for (const questId of new Set(entrySnap.docs.map(d => d.data().questId))) {
      const doc = await quests().doc(questId).get();
      titles[questId] = doc.exists ? doc.data().title || 'Quest' : null;
    }
    return {
      entries: entrySnap.docs.map((doc) => {
        const e = doc.data();
        return {
          questId: e.questId, title: titles[e.questId] ?? null, questDeleted: titles[e.questId] === null,
          status: e.status, enteredAt: e.enteredAt || null, withdrawnAt: e.withdrawnAt || null,
          teamId: e.teamId || null, payment: e.payment || { status: 'not_required' }
        };
      }).sort((a, b) => (b.enteredAt || 0) - (a.enteredAt || 0)),
      results: resultSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })).sort((a, b) => (b.endsAt || 0) - (a.endsAt || 0)),
      points: pointSnap.docs.reduce((sum, doc) => sum + (doc.data().points || 0), 0)
    };
  }

  /**
   * A deleted account: everything of theirs goes. Live quests drop what they did (their entries,
   * events, standings and points, which also come off their team's total). Finished quests keep
   * their final results, with the player shown as a former player and their name off other
   * players' results. In a team's step quest, the team keeps its progress without their ID.
   */
  async function forgetPlayer(userId) {
    const key = `player:${userId}`;
    const name = ((await identity.getPlayer(userId)) || {}).name || null;
    const ofPlayer = async (collection, field = 'userId') => (await db.collection(collection).where(field, '==', userId).get()).docs;
    const questCache = new Map();
    const questOf = async (id) => {
      if (!questCache.has(id)) {
        const doc = await quests().doc(id).get();
        questCache.set(id, doc.exists ? { id, ...doc.data() } : null);
      }
      return questCache.get(id);
    };
    const live = quest => quest && !quest.finalized;

    // Finished quests they won: other players' results no longer carry their name
    const results = await ofPlayer('questResults');
    if (name) {
      for (const doc of results) {
        const { questId, rank } = doc.data();
        if (rank !== 1) continue;
        for (const other of (await db.collection('questResults').where('questId', '==', questId).get()).docs) {
          if (other.id !== doc.id && other.data().winner === name) await other.ref.update({ winner: 'A former player' });
        }
      }
    }
    for (const doc of results) await doc.ref.delete();

    const entries = await ofPlayer('entries');
    for (const doc of entries) await doc.ref.delete();
    for (const doc of await ofPlayer('questEvents')) await doc.ref.delete();

    // Points: a live quest's come off their team's total too
    for (const doc of await ofPlayer('points', 'playerId')) {
      const { questId, teamId, points = 0 } = doc.data();
      await db.runTransaction(async (tx) => {
        tx.delete(doc.ref);
        if (teamId && points && live(await questOf(questId))) identity.addTotals(tx, { teams: { [teamId]: { questPoints: -points } } });
      });
    }
    for (const doc of (await db.collection('questOutcomes').where('key', '==', key).get()).docs) await doc.ref.delete();
    for (const doc of (await db.collection('questOutcomes').where('players', 'array-contains', userId).get()).docs) {
      await doc.ref.update({ players: (doc.data().players || []).filter(id => id !== userId) });
    }

    // Step quests: their own progress goes; a team's keeps going without their ID
    for (const doc of await ofPlayer('questSteps', 'playerId')) await doc.ref.delete();
    const teamProgress = (await db.collection('questSteps').get()).docs.filter(doc => doc.data().teamId && JSON.stringify(doc.data().steps || {}).includes(userId));
    for (const doc of teamProgress) {
      const steps = {};
      for (const [id, step] of Object.entries(doc.data().steps || {})) {
        const next = { ...step };
        for (const field of ['assignee', 'assignedBy', 'checkedInBy', 'completedBy']) if (next[field] === userId) next[field] = null;
        if (next.released) next.released = { ...next.released, from: next.released.from === userId ? null : next.released.from, by: next.released.by === userId ? null : next.released.by };
        steps[id] = next;
      }
      await doc.ref.update({ steps });
    }

    // Standings: off live quests; a former player in finished ones. Their captain's quests stay, without their ID
    for (const doc of (await quests().get()).docs) {
      const quest = doc.data();
      const update = {};
      const rename = rows => rows.map(r => (r.key === key ? { ...r, key: 'former' } : r));
      if (quest.live && (quest.live.standings || []).some(r => r.key === key)) {
        update.live = { ...quest.live, standings: quest.finalized ? rename(quest.live.standings) : quest.live.standings.filter(r => r.key !== key) };
      }
      if (quest.final && (quest.final.standings || []).some(r => r.key === key)) update.final = { ...quest.final, standings: rename(quest.final.standings) };
      if (quest.completions && key in quest.completions) {
        const completions = { ...quest.completions };
        delete completions[key];
        update.completions = completions;
      }
      if (quest.createdBy === userId) update.createdBy = null;
      if (Object.keys(update).length) await doc.ref.update(update);
    }
    return { entries: entries.length, results: results.length };
  }

  async function onQuestDeleted(questId, before, now = Date.now()) {
    if (!before || (before.finalized && before.resultsWrittenAt)) return 0;
    const { paymentsEnabled } = await settings();
    const raw = { id: questId, ...before };
    const ended = QuestRules.status(raw, now) === 'ended';
    const records = await questRecords(QuestRules.normalize(raw));
    // An ended quest's results stand; a quest deleted before its end is cancelled
    const at = ended ? Math.max(now, raw.endsAt + QUEST_SETTLE_GRACE_MS + 1) : now;
    const { quest, standings, awards, outcomes } = QuestRules.settle(raw, records, at, { paymentsEnabled: Boolean(paymentsEnabled) });
    const written = await writeResults(quest, standings, awards, outcomes, { cancelled: !ended, now });
    logger.info('Kept results of a deleted quest', { questId, written, cancelled: !ended });
    return written;
  }

  async function evaluateAll(now = Date.now()) {
    const { paymentsEnabled } = await settings();
    const all = await allQuests();
    // Finished quests from before lasting results existed get theirs once
    for (const quest of all.filter(q => q.finalized && !q.resultsWrittenAt)) {
      try {
        const records = await questRecords(QuestRules.normalize(quest));
        const settled = QuestRules.settle(quest, records, Math.max(now, quest.endsAt + QUEST_SETTLE_GRACE_MS + 1), { paymentsEnabled: Boolean(paymentsEnabled) });
        await writeResults(settled.quest, settled.standings, settled.awards, settled.outcomes, { now });
        await quests().doc(quest.id).set({ resultsWrittenAt: now }, { merge: true });
      } catch (error) {
        logger.error('Failed to write quest results', { questId: quest.id, error: error.message });
      }
    }
    const live = all.filter(q => !q.finalized && q.startsAt <= now);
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
    if (rawQuest.metric === 'steps') records.questSteps = await steps.evaluate(QuestRules.normalize(rawQuest), records, now);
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
        if (quest.teamId) continue;   // a captain's quest inside the team: no wins or losses on the scoreboard
        const counted = QuestRules.outcomeTotals([[outcome]]);
        for (const table of ['players', 'teams']) {
          for (const [id, row] of Object.entries(counted[table])) {
            for (const [result, n] of Object.entries(row)) if (n) add(table, id, fields[result], n);
          }
        }
      }

      identity.addTotals(tx, totals);

      const update = { live: clean({ updatedAt: now, standings: trimmed }) };
      // Completed stays completed: save each completion the first time it's seen (QuestRules.standings)
      const saved = rawQuest.completions || {};
      const fresh = standings.filter(r => r.completed && r.completedAt != null && saved[r.key] == null);
      if (fresh.length) update.completions = { ...saved, ...Object.fromEntries(fresh.map(r => [r.key, r.completedAt])) };
      if (finalize) {
        update.finalized = true;
        update.final = clean({ finalizedAt: now, standings: trimmed });
      }
      tx.set(questRef, update, { merge: true });
    });

    if (finalize) {
      await writeResults(quest, standings, awards, outcomes, { now });
      await questRef.set({ resultsWrittenAt: now }, { merge: true });
    }

    logger.info('Evaluated quest', { questId: quest.id, participants: standings.length, awards: awards.length, outcomes: outcomes.length, finalize });
  }

  return { api, allQuests, questsForClaims, recordEvents, evaluateAll, evaluateQuest, onQuestDeleted, writeResults, forgetPlayer, playerFile };
}

export { createQuestService };
export { createPatchService } from './patches.js';
