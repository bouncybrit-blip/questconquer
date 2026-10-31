// Team size limit, the patches-per-activity cap, captains' quests inside their team (a paid feature
// switched on the admin page), and each member's hatching on the team's land.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { rarestFirst, claimPatches, maxPatchesPerActivity } from '@questconquer/territory';
import { maxTeamSize } from '@questconquer/identity';
import { captainQuestsAllowed, captainQuestPrice, priceText, buildTeamQuest, QuestRules } from '@questconquer/quest-engine';
import { assignHatches } from '../apps/web/src/hatching.js';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;
const H = 3600e3;
const LAT0 = 41.0926, LNG0 = -73.9182, KL = 1 / 110.574, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y * KL, LNG0 + x * KG];

function world() {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), authAdmin: { deleteUser: async () => {} } });
  const ctx = uid => ({ uid, signInProvider: 'password', ip: '192.0.2.1', userAgent: 'Test', token: { authTime: AUTH_TIME } });
  return {
    ...fake, ...server,
    identityOp: (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid)),
    questOp: (uid, op, payload = {}) => server.quests.api.handle(op, payload, ctx(uid)),
    patchesOf: id => fake.docs('patches').filter(p => p.ownerType === 'player' && p.ownerId === id).map(p => p.patchId).sort()
  };
}

const errorOf = promise => promise.then(() => null, error => error);

// A walked square of `size` km a side, starting `ago` before now
function recordLoop(w, id, userId, size = 1.3, ago = 3 * H) {
  const corners = [[0, 0], [size, 0], [size, size], [0, size], [0, 0]];
  const pts = [];
  const ts = [];
  let t = Date.now() - ago;
  for (let i = 0; i < 4; i++) {
    for (let k = 0; k < 60; k++) {
      const [ax, ay] = corners[i];
      const [bx, by] = corners[i + 1];
      pts.push(at(ax + (bx - ax) * k / 60, ay + (by - ay) * k / 60));
      ts.push(t);
      t += size / 60 / 6 * H;
    }
  }
  pts.push(at(0, 0));
  ts.push(t);
  w.write(`sessions/${id}`, { userId, status: 'finished', mode: 'gps', category: 'run', startedAt: ts[0], finishedAt: t, pointCount: pts.length });
  w.write(`sessions/${id}/chunks/000000`, { seq: 0, lat: pts.map(p => p[0]), lng: pts.map(p => p[1]), t: ts });
  return w.territory.processSession(id);
}

describe('team size', () => {
  const w = world();
  let red;

  beforeAll(async () => {
    for (const id of ['ann', 'ben', 'cat', 'dev', 'eve']) w.write(`players/${id}`, { name: id });
    w.write('settings/game', { maxTeamSize: 3 });
    ({ teamId: red } = await w.identityOp('ann', 'team.create', { name: 'Red Runners' }));
  });

  test('the default is 10; organisers set 2 to 100', () => {
    expect(maxTeamSize(null)).toBe(10);
    expect(maxTeamSize({ maxTeamSize: 4 })).toBe(4);
    expect(maxTeamSize({ maxTeamSize: 1 })).toBe(10);
  });

  test('a full team takes no one else: not by joining, inviting or accepting an invitation', async () => {
    await w.identityOp('ann', 'team.invite', { toUserId: 'dev' });
    await w.identityOp('ben', 'team.join', { teamId: red });
    await w.identityOp('cat', 'team.join', { teamId: red });
    expect((await errorOf(w.identityOp('dev', 'team.join', { teamId: red }))).code).toBe('resource-exhausted');
    const invite = w.docs('invites').find(i => i.toUserId === 'dev');
    expect((await errorOf(w.identityOp('dev', 'team.respond', { inviteId: invite.id, accept: true }))).code).toBe('resource-exhausted');
    expect((await errorOf(w.identityOp('ann', 'team.invite', { toUserId: 'eve' }))).code).toBe('resource-exhausted');
  });

  test('when someone leaves there is room again', async () => {
    await w.identityOp('cat', 'team.leave');
    await w.identityOp('dev', 'team.join', { teamId: red });
    expect(w.get('players/dev').teamId).toBe(red);
  });
});

describe('patches per activity', () => {
  test('rarest first: the longest race distance, then firsts, then the biggest loop', () => {
    const order = rarestFirst(claimPatches({ result: 'claimed', kind: 'loop', loopPerimeterKm: 10.4 }, 'unsigned')).map(p => p.id);
    expect(order).toEqual(['loop-10k', 'loop-5k', 'loop-3k', 'first-loop', 'biggest-loop']);
    expect(maxPatchesPerActivity({})).toBe(null);
    expect(maxPatchesPerActivity({ maxPatchesPerActivity: 2 })).toBe(2);
  });

  test('with a cap of 1, a 5 km loop earns the 5K patch; the next loop earns the 3K one', async () => {
    const w = world();
    w.write('players/pat', { name: 'Pat' });
    w.write('settings/game', { maxPatchesPerActivity: 1 });
    await recordLoop(w, 's1', 'pat', 1.3, 6 * H);
    expect(w.patchesOf('pat')).toEqual(['loop-5k']);
    await recordLoop(w, 's2', 'pat', 0.8, 3 * H);
    expect(w.patchesOf('pat')).toEqual(['loop-3k', 'loop-5k']);
  });
});

describe('captains\' quests inside the team', () => {
  const w = world();
  let red;
  const now = Date.now();
  const form = { title: 'Most km this week', metric: 'distance', goal: { kind: 'leaderboard' }, startsAt: now, endsAt: now + 7 * 24 * H };

  beforeAll(async () => {
    for (const id of ['ann', 'ben', 'kim']) w.write(`players/${id}`, { name: id });
    w.write('admins/olive', {});
    w.write('players/olive', { name: 'Olive' });
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    ({ teamId: red } = await w.identityOp('ann', 'team.create', { name: 'Red Runners' }));
    await w.identityOp('ben', 'team.join', { teamId: red });
  });

  test('off by default; "paid" needs a team an organiser marked as paid; "free" is every team', async () => {
    expect(captainQuestsAllowed({}, {}).ok).toBe(false);
    expect((await errorOf(w.questOp('ann', 'teamQuest.create', form))).code).toBe('failed-precondition');
    w.write('settings/game', { captainQuests: 'paid' });
    expect((await errorOf(w.questOp('ann', 'teamQuest.create', form))).code).toBe('failed-precondition');
    expect((await errorOf(w.identityOp('ann', 'team.adminSetPaid', { teamId: red, paid: true, reason: 'Club plan' }))).code).toBe('permission-denied');
    await w.identityOp('olive', 'team.adminSetPaid', { teamId: red, paid: true, reason: 'Club plan' });
    expect(w.get(`teams/${red}`).paid).toBe(true);
    expect(w.docs('events').find(e => e.type === 'team_paid')).toMatchObject({ paidTeamId: red, paid: true, reason: 'Club plan' });
    w.write('settings/game', { captainQuests: 'free' });
    expect(captainQuestsAllowed({ paid: false }, { captainQuests: 'free' }).ok).toBe(true);
  });

  test('only the captain sets one, for their own team, with what it measures checked', async () => {
    expect((await errorOf(w.questOp('ben', 'teamQuest.create', form))).code).toBe('permission-denied');
    expect((await errorOf(w.questOp('kim', 'teamQuest.create', form))).code).toBe('failed-precondition');
    expect((await errorOf(w.questOp('ann', 'teamQuest.create', { ...form, metric: 'flagCaptures' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.questOp('ann', 'teamQuest.create', { ...form, endsAt: now + 40 * 24 * H }))).code).toBe('invalid-argument');
    const { questId } = await w.questOp('ann', 'teamQuest.create', form);
    expect(w.get(`quests/${questId}`)).toMatchObject({ teamId: red, participants: 'players', createdBy: 'ann', rewards: { places: [], completion: 0 } });
    expect(w.docs('events').find(e => e.type === 'team_quest_create')).toMatchObject({ teamId: red, questId });
  });

  test('only the team\'s members count, ranked against each other; no points or wins; members get patches, the team doesn\'t', async () => {
    const built = buildTeamQuest(form, { id: red, name: 'Red Runners' }, 'ann', now).quest;
    const quest = { id: 'tq', ...built, startsAt: now - 10 * H, endsAt: now - H };
    const records = {
      activities: [
        { userId: 'ann', teamId: red, counted: true, mode: 'gps', distanceKm: 5, timestamp: now - 5 * H },
        { userId: 'ben', teamId: red, counted: true, mode: 'gps', distanceKm: 8, timestamp: now - 4 * H },
        { userId: 'kim', teamId: null, counted: true, mode: 'gps', distanceKm: 20, timestamp: now - 4 * H }
      ]
    };
    const standings = QuestRules.standings(quest, records, now);
    expect(standings.map(r => r.key)).toEqual(['player:ben', 'player:ann']);
    w.write('quests/tq', quest);
    records.activities.forEach((a, i) => w.write(`activities/a${i}`, a));
    await w.quests.evaluateAll(now + 20 * 60e3);
    expect(w.docs('points').filter(p => p.questId === 'tq')).toEqual([]);
    expect(w.get('players/ben').questsWon || 0).toBe(0);
    expect(w.docs('patches').filter(p => p.patchId === 'quest-tq').map(p => `${p.ownerType}:${p.ownerId}:${p.level}`).sort())
      .toEqual(['player:ann:1', 'player:ben:3']);
    expect(w.docs('questResults').find(r => r.questId === 'tq' && r.userId === 'ben')).toMatchObject({ rank: 1 });
  });

  test('the captain can cancel one; up to five at a time', async () => {
    const mine = w.docs('quests').filter(q => q.teamId === red && q.endsAt > Date.now());
    for (let i = mine.length; i < 5; i++) await w.questOp('ann', 'teamQuest.create', { ...form, title: `Quest ${i}` });
    expect((await errorOf(w.questOp('ann', 'teamQuest.create', form))).code).toBe('resource-exhausted');
    const one = w.docs('quests').find(q => q.teamId === red && q.endsAt > Date.now());
    expect((await errorOf(w.questOp('ben', 'teamQuest.cancel', { questId: one.id }))).code).toBe('permission-denied');
    await w.questOp('ann', 'teamQuest.cancel', { questId: one.id });
    expect(w.get(`quests/${one.id}`)).toBeUndefined();
  });
});

describe('the price of captains\' quests', () => {
  test('organisers set it; a missing or broken one counts as no price', () => {
    expect(captainQuestPrice({})).toBe(null);
    expect(captainQuestPrice({ captainQuestPrice: null })).toBe(null);
    expect(captainQuestPrice({ captainQuestPrice: { amount: -1, currency: 'USD' } })).toBe(null);
    expect(captainQuestPrice({ captainQuestPrice: { amount: 5, currency: 'usd' } })).toBe(null);
    expect(priceText(captainQuestPrice({ captainQuestPrice: { amount: 5, currency: 'USD', per: 'year' } }))).toBe('5 USD per year');
  });

  test('a captain of an unpaid team is told the price; a paid team isn\'t held back by it', () => {
    const settings = { captainQuests: 'paid', captainQuestPrice: { amount: 5, currency: 'USD', per: 'month' } };
    expect(captainQuestsAllowed({}, settings).why).toContain('5 USD per month');
    expect(captainQuestsAllowed({ paid: true }, settings).ok).toBe(true);
    expect(captainQuestsAllowed({}, { captainQuests: 'paid' }).why).not.toContain('(');
  });
});

describe('hatching on team land', () => {
  test('every member of a team has their own hatching, and keeps it as others join', () => {
    const land = Array.from({ length: 10 }, (_, i) => ({ teamId: 'red', userId: `p${i}`, timestamp: i }));
    const hatchOf = assignHatches(land);
    expect(new Set(land.map(t => hatchOf('red', t.userId))).size).toBe(10);
    const later = assignHatches([...land, { teamId: 'red', userId: 'new', timestamp: 99 }]);
    for (const t of land) expect(later('red', t.userId)).toBe(hatchOf('red', t.userId));
  });
});
