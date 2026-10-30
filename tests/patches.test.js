// Patches: players and teams earn them and keep them; anyone can see them. Loops at race distances
// from 3K to 100K, over 20 km only with a verified device signature.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { claimPatches, teamPatches } from '@questconquer/territory';
import { questPatch, patchMonth } from '@questconquer/quest-engine';
import { createFakeFirestore } from './support/fake-firestore.js';
import { assignFabrics } from '../apps/web/src/patches-view.js';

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
    patchOp: (uid, op, payload = {}) => server.patches.api.handle(op, payload, ctx(uid)),
    patchesOf: (type, id) => fake.docs('patches').filter(p => p.ownerType === type && p.ownerId === id).map(p => p.patchId).sort()
  };
}

const errorOf = promise => promise.then(() => null, error => error);
const ids = list => list.map(p => p.id);

// A walked square of `size` km a side (4 × size around), finished an hour ago
function recordLoop(w, id, userId, size = 1.3) {
  const corners = [[0, 0], [size, 0], [size, size], [0, size], [0, 0]];
  const pts = [];
  const ts = [];
  let t = Date.now() - 3 * H;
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

describe('patch rules', () => {
  test('a loop earns the first-loop patch, every race distance it covers, and the biggest loop', () => {
    const patches = claimPatches({ result: 'claimed', kind: 'loop', loopPerimeterKm: 5.4 }, 'unsigned');
    expect(ids(patches)).toEqual(['first-loop', 'loop-3k', 'loop-5k', 'biggest-loop']);
    expect(patches.find(p => p.id === 'biggest-loop').value).toBe(5.4);
  });

  test('over 20 km only counts with a verified signature from the phone that recorded it', () => {
    const unsigned = ids(claimPatches({ result: 'claimed', kind: 'loop', loopPerimeterKm: 43 }, 'unsigned'));
    expect(unsigned).toContain('loop-10mi');
    expect(unsigned).not.toContain('loop-half');
    expect(claimPatches({ result: 'claimed', kind: 'loop', loopPerimeterKm: 43 }, 'unsigned').find(p => p.id === 'biggest-loop').value).toBe(20);
    const verified = ids(claimPatches({ result: 'claimed', kind: 'loop', loopPerimeterKm: 43 }, 'verified'));
    expect(verified).toEqual(expect.arrayContaining(['loop-half', 'loop-25k', 'loop-30k', 'loop-marathon']));
    expect(verified).not.toContain('loop-50k');
  });

  test('expansions earn the first-expansion patch; rejected activities earn nothing', () => {
    expect(ids(claimPatches({ result: 'claimed', kind: 'expansion', loopPerimeterKm: 4 }, 'verified'))).toEqual(['first-expansion']);
    expect(claimPatches({ result: 'rejected', kind: 'loop', loopPerimeterKm: 4 }, 'verified')).toEqual([]);
  });

  test('teams earn their first land and land milestones; quest patches follow the outcome', () => {
    expect(ids(teamPatches({ claimed: true, score: 6 }))).toEqual(['team-first-land', 'team-land-1', 'team-land-5']);
    const quest = { id: 'q1', title: 'Weekend land grab' };
    expect(questPatch(quest, 'took_part')).toMatchObject({ id: 'quest-q1', label: 'Took part in Weekend land grab', level: 1 });
    expect(questPatch(quest, 'won')).toMatchObject({ label: 'Won Weekend land grab', level: 3 });
    expect(questPatch({ ...quest, patch: { label: 'Land grabber', icon: '🗺️' } }, 'completed')).toMatchObject({ label: 'Land grabber (completed)', icon: '🗺️' });
    expect(patchMonth('2026-10')).toMatch(/2026/);
  });
});

describe('tapestries', () => {
  const patch = (ownerId, patchId, earnedMonth = '2026-10') => ({ ownerType: 'player', ownerId, patchId, earnedMonth });

  test('every patch in a tapestry has its own fabric, and keeps it as the tapestry grows', () => {
    const many = Array.from({ length: 60 }, (_, i) => patch('pat', `award-${i}`, `2026-${String(1 + (i % 9)).padStart(2, '0')}`));
    const fabrics = assignFabrics(many);
    expect(new Set(many.map(p => fabrics.get(`player_pat_${p.patchId}`))).size).toBe(60);
    const grown = assignFabrics([...many, patch('pat', 'loop-5k', '2026-11')]);
    for (const p of many) expect(grown.get(`player_pat_${p.patchId}`)).toBe(fabrics.get(`player_pat_${p.patchId}`));
  });

  test('players and teams have tapestries of their own', () => {
    const fabrics = assignFabrics([patch('pat', 'first-loop'), { ...patch('t1', 'first-loop'), ownerType: 'team' }]);
    expect([...fabrics.keys()].sort()).toEqual(['player_pat_first-loop', 'team_t1_first-loop']);
  });
});

describe('earning patches', () => {
  const w = world();

  beforeAll(async () => {
    w.write('players/pat', { name: 'Pat' });
    w.write('players/olive', { name: 'Olive' });
    w.write('admins/olive', {});
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  });

  test('joining a team earns the first-team patch', async () => {
    await w.identityOp('pat', 'team.create', { name: 'Red Runners' });
    expect(w.patchesOf('player', 'pat')).toEqual(['first-team']);
  });

  test('a claimed loop earns the player\'s patches and the team\'s first land, kept with the month only', async () => {
    await recordLoop(w, 's1', 'pat', 1.3);   // 5.2 km around
    expect(w.get('sessions/s1').result.result).toBe('claimed');
    expect(w.patchesOf('player', 'pat')).toEqual(['biggest-loop', 'first-loop', 'first-team', 'loop-3k', 'loop-5k']);
    const teamId = w.get('players/pat').teamId;
    expect(w.patchesOf('team', teamId)).toContain('team-first-land');
    const patch = w.docs('patches').find(p => p.patchId === 'loop-5k');
    expect(patch.earnedMonth).toMatch(/^\d{4}-\d{2}$/);
    expect(Object.keys(patch)).not.toContain('earnedAt');
  });

  test('a smaller loop later doesn\'t lower the biggest loop', async () => {
    const before = w.docs('patches').find(p => p.patchId === 'biggest-loop').value;
    await recordLoop(w, 's2', 'pat', 0.8);
    expect(w.docs('patches').find(p => p.patchId === 'biggest-loop').value).toBe(before);
  });

  test('final quest results give everyone who took part a patch, upgraded for a win; team quests give the team one', async () => {
    const teamId = w.get('players/pat').teamId;
    const quest = { id: 'q9', title: 'Weekend land grab', participants: 'teams', metric: 'areaGained', startsAt: 0, endsAt: 1, entry: {}, goal: { kind: 'leaderboard' }, rewards: { places: [] } };
    const standings = [{ key: `team:${teamId}`, value: 2, rank: 1, completed: false, contributors: { pat: { value: 2, teamId } } }];
    await w.quests.writeResults(quest, standings, [], [{ key: `team:${teamId}`, outcome: 'won' }]);
    expect(w.docs('patches').find(p => p.ownerId === 'pat' && p.patchId === 'quest-q9')).toMatchObject({ label: 'Won Weekend land grab', level: 3 });
    expect(w.patchesOf('player', 'pat')).toContain('first-quest');
    expect(w.patchesOf('team', teamId)).toContain('quest-q9');
  });

  test('organisers award a patch they design, with a reason; players can\'t', async () => {
    expect((await errorOf(w.patchOp('pat', 'patch.award', { ownerType: 'player', ownerId: 'pat', label: 'Self-made', reason: 'because I can' }))).code).toBe('permission-denied');
    expect((await errorOf(w.patchOp('olive', 'patch.award', { ownerType: 'player', ownerId: 'pat', label: 'Club champion', reason: '' }))).code).toBe('invalid-argument');
    const { patchId } = await w.patchOp('olive', 'patch.award', { ownerType: 'player', ownerId: 'pat', label: 'Club champion', icon: '🦄', colour: '#db2777', reason: 'Won the club 10K' });
    expect(w.docs('patches').find(p => p.patchId === patchId)).toMatchObject({ label: 'Club champion', icon: '🦄', awardedBy: 'olive' });
    expect(w.docs('events').find(e => e.type === 'patch_awarded')).toMatchObject({ userId: 'pat', label: 'Club champion', reason: 'Won the club 10K' });
  });

  test('deleting the account removes the player\'s patches; the team keeps its own', async () => {
    const teamId = w.get('players/pat').teamId;
    await w.identityOp('pat', 'team.leave');
    await w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' });
    expect(w.patchesOf('player', 'pat')).toEqual([]);
    expect(w.patchesOf('team', teamId)).toContain('team-first-land');
  });
});
