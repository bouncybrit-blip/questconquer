// Server tests: the engines' services assembled as in Cloud Functions (functions/src/server.js),
// running against an in-memory database. Run with `npm test`.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { TerritoryLib } from '@questconquer/territory';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const H = 3600e3;
const LAT0 = 41.0926, LNG0 = -73.9182, KL = 1 / 110.574, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y * KL, LNG0 + x * KG];

function world() {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault() });
  const context = (uid, provider = 'password') => ({ uid, signInProvider: provider, ip: '203.0.113.7', userAgent: 'TestBrowser/1.0' });
  return {
    ...fake,
    ...server,
    // API calls as a signed-in player
    team: (uid, op, payload) => server.identity.api.handle(`team.${op}`, payload, context(uid)),
    enter: (uid, questId, provider) => server.quests.api.handle('entry.enter', { questId }, uid ? context(uid, provider) : {}),
    withdraw: (uid, questId) => server.quests.api.handle('entry.withdraw', { questId }, context(uid)),
    // The Firestore trigger on sessions/{id}
    fire: (id, before, after) => server.territory.onSessionWritten(id, before, after || fake.get(`sessions/${id}`))
  };
}

const errorCode = async (promise) => {
  try {
    await promise;
    return 'no error';
  } catch (error) {
    return error.code;
  }
};

// A square loop 1.2 km a side walked at kmh, starting x0 km east
function timedLoop(x0, kmh, t0) {
  const legs = [[x0 + 1.2, 0], [x0 + 1.2, 1.2], [x0, 1.2], [x0, 0]];
  const pts = [at(x0, 0)];
  const ts = [t0];
  let [x, y] = [x0, 0];
  let t = t0;
  for (const [tx, ty] of legs) {
    const len = Math.hypot(tx - x, ty - y);
    const n = Math.round(len / 0.02);
    for (let i = 1; i <= n; i++) {
      pts.push(at(x + (tx - x) * i / n, y + (ty - y) * i / n));
      t += (len / n) / kmh * H;
      ts.push(t);
    }
    [x, y] = [tx, ty];
  }
  return { pts, ts };
}

function seedSession(w, id, data, pts, ts) {
  w.write(`sessions/${id}`, { userId: 'alice', userName: 'Alice', teamId: 'red', status: 'recording', pointCount: pts.length, ...data });
  for (let seq = 0, i = 0; i < pts.length; i += 50, seq++) {
    w.write(`sessions/${id}/chunks/${String(seq).padStart(6, '0')}`, {
      seq, lat: pts.slice(i, i + 50).map(p => p[0]), lng: pts.slice(i, i + 50).map(p => p[1]), t: ts.slice(i, i + 50)
    });
  }
}

describe('territory: activities become claims', () => {
  const w = world();
  const now = Date.now();
  let bobLand;

  beforeAll(() => {
    // Bob (blue) holds land overlapping Alice's route; a live capture-the-flag quest has a flag inside her loop
    w.write('players/alice', { name: 'Alice', teamId: 'red' });
    w.write('players/bob', { name: 'Bob', teamId: 'blue' });
    w.write('teams/red', { name: 'Red', score: 0 });
    w.write('teams/blue', { name: 'Blue', score: 5 });
    bobLand = TerritoryLib.buildTerritory([at(0.6, 0.3), at(2.6, 0.3), at(2.6, 0.9), at(0.6, 0.9), at(0.6, 0.3)]).feature;
    w.write('territories/b1', { userId: 'bob', userName: 'Bob', teamId: 'blue', geometry: TerritoryLib.serializeGeometry(bobLand) });
    const flag = at(0.3, 0.6);
    w.write('quests/q1', { type: 'capture_flag', title: 'Hold the park', startsAt: now - H, endsAt: now + H, flags: [{ lat: flag[0], lng: flag[1] }] });
    w.write('settings/game', { minPerimeterKm: 3 });
  });

  test('a finished GPS loop is claimed, clips the opponent and updates every record', async () => {
    const loop = timedLoop(0, 5, now - 2 * H);
    seedSession(w, 's1', { mode: 'gps', startedAt: loop.ts[0], lastActivityAt: loop.ts[loop.ts.length - 1] }, loop.pts, loop.ts);
    w.write('sessions/s1', { status: 'finished', finishedAt: loop.ts[loop.ts.length - 1] }, true);
    await w.fire('s1', { status: 'recording' });

    const s1 = w.get('sessions/s1');
    expect(s1.status).toBe('done');
    expect(s1.result.result).toBe('claimed');
    const alices = w.docs('territories').filter(t => t.userId === 'alice');
    expect(alices).toHaveLength(1);
    expect(alices[0]).toMatchObject({ teamId: 'red' });
    expect(alices[0]).not.toHaveProperty('sessionId');
    expect(w.get('claimRecords/s1')).toMatchObject({ territoryId: alices[0].id, userId: 'alice', sessionId: 's1', mode: 'gps' });
    expect(w.get('territories/b1').area).toBeLessThan(TerritoryLib.areaKm2(bobLand));
    expect(w.get('teams/red').score).toBeGreaterThan(0);
    expect(w.get('teams/blue').score).toBeLessThan(5);
    expect(w.docs('ledger')).toHaveLength(2);
    expect(w.docs('conflicts')).toHaveLength(1);
    expect(w.docs('activities')).toHaveLength(1);
    expect(w.docs('events').some(e => e.type === 'activity_finish' && e.source === 'server' && e.sessionId === 's1')).toBe(true);
    expect(w.docs('questEvents')).toHaveLength(1);   // the flag capture, recorded through the quest service
  });

  test('the same finish arriving twice is processed once', async () => {
    await w.fire('s1', { status: 'recording' }, { status: 'finished' });
    expect(w.docs('activities')).toHaveLength(1);
    expect(w.docs('territories').filter(t => t.userId === 'alice')).toHaveLength(1);
  });

  test('a GPX track uploaded twice is rejected', async () => {
    w.write('activities/old', { userId: 'alice', gpxTrackId: 'track-1', counted: true });
    const gpx = timedLoop(5, 5, now - 3 * H);
    seedSession(w, 's2', { mode: 'gpx', startedAt: gpx.ts[0], gpx: { name: 'Run', fileName: 'run.gpx', trackId: 'track-1' } }, gpx.pts, gpx.ts);
    w.write('sessions/s2', { status: 'finished', finishedAt: gpx.ts[gpx.ts.length - 1] }, true);
    await w.fire('s2', { status: 'recording' });
    const s2 = w.get('sessions/s2');
    expect(s2.result.result).toBe('rejected');
    expect(s2.result.reason).toMatch(/already been uploaded/);
  });

  test('abandoned sessions: a route is auto-finished and claimed, no route is cancelled, active ones are left', async () => {
    const lost = timedLoop(10, 5, now - 4 * H);
    seedSession(w, 's3', { mode: 'gps', startedAt: lost.ts[0], lastActivityAt: now - 2 * H }, lost.pts, lost.ts);
    w.write('sessions/s4', { userId: 'alice', status: 'recording', mode: 'gps', startedAt: now - 3 * H, lastActivityAt: now - 2 * H, pointCount: 0 });
    w.write('sessions/s5', { userId: 'alice', status: 'recording', mode: 'gps', startedAt: now - 10 * 60e3, lastActivityAt: now - 60e3, pointCount: 40 });
    await w.territory.finishStaleSessions();
    expect(w.get('sessions/s3')).toMatchObject({ status: 'finished', autoFinished: true });
    expect(w.get('sessions/s4').status).toBe('cancelled');
    expect(w.get('sessions/s5').status).toBe('recording');
    await w.fire('s3', { status: 'recording' });
    expect(w.get('sessions/s3').result.result).toBe('claimed');
  });

  test('an iPhone app recording isn\'t given up on while the phone may be locked, only after the 8-hour limit', async () => {
    // 2 hours in, nothing uploaded for 90 minutes (phone locked in a pocket): still recording
    w.write('sessions/locked', { userId: 'alice', status: 'recording', mode: 'gps', recorder: 'native', startedAt: now - 2 * H, lastActivityAt: now - 1.5 * H, pointCount: 120 });
    // The same from a browser is abandoned
    w.write('sessions/browser', { userId: 'alice', status: 'recording', mode: 'gps', recorder: 'browser', startedAt: now - 2 * H, lastActivityAt: now - 1.5 * H, pointCount: 0 });
    // An app recording silent past the time limit (9+ hours after starting) is finished with what reached the server
    w.write('sessions/forgotten', { userId: 'alice', status: 'recording', mode: 'gps', recorder: 'native', startedAt: now - 10 * H, lastActivityAt: now - 9 * H, pointCount: 0 });
    await w.territory.finishStaleSessions();
    expect(w.get('sessions/locked').status).toBe('recording');
    expect(w.get('sessions/browser').status).toBe('cancelled');
    expect(w.get('sessions/forgotten').status).toBe('cancelled');
  });

  test('a corrupted route ends as an error with a reason, not stuck in processing', async () => {
    w.write('sessions/s6', { userId: 'alice', status: 'finished', mode: 'gps', startedAt: now - H, finishedAt: now, pointCount: 2 });
    w.write('sessions/s6/chunks/000000', { seq: 0, lat: [41.1], lng: null, t: [now] });
    await w.fire('s6', { status: 'recording' });
    expect(w.get('sessions/s6').status).toBe('error');
    expect(w.get('sessions/s6').result.reason).toMatch(/Server error/);
  });

  test('missed and crashed sessions are processed by the scheduled job; just-finished ones are left for the trigger', async () => {
    const pts = [[20, 0], [21.2, 0], [21.2, 1.2], [20, 1.2], [20, 0]].map(([x, y]) => at(x, y));
    w.write('sessions/missed', { userId: 'alice', userName: 'Alice', status: 'finished', mode: 'click', startedAt: Date.now() - 3 * H, finishedAt: Date.now() - 2 * H, pointCount: 5 });
    w.write('sessions/missed/chunks/000000', { seq: 0, lat: pts.map(p => p[0]), lng: pts.map(p => p[1]), t: pts.map((_, i) => i) });
    w.write('sessions/crashed', { userId: 'alice', userName: 'Alice', status: 'processing', mode: 'click', startedAt: Date.now() - 3 * H, finishedAt: Date.now() - 2 * H, processingAt: Date.now() - 30 * 60e3, pointCount: 5 });
    w.write('sessions/crashed/chunks/000000', { seq: 0, lat: pts.map(p => p[0] + 0.05), lng: pts.map(p => p[1]), t: pts.map((_, i) => i) });
    w.write('sessions/fresh', { userId: 'alice', status: 'finished', mode: 'click', startedAt: Date.now() - 120e3, finishedAt: Date.now() - 30e3, pointCount: 5 });
    await w.territory.finishStaleSessions();
    expect(w.get('sessions/missed')).toMatchObject({ status: 'done', result: { result: 'claimed' } });
    expect(w.get('sessions/crashed')).toMatchObject({ status: 'done', result: { result: 'claimed' } });
    expect(w.get('sessions/fresh').status).toBe('finished');
  });
});

describe('quests: entries, standings, points and outcomes', () => {
  const w = world();
  const now = Date.now();

  beforeAll(() => {
    w.write('players/alice', { name: 'Alice', teamId: 'red' });
    w.write('players/bob', { name: 'Bob', teamId: 'red' });
    w.write('players/cara', { name: 'Cara', teamId: 'blue' });
    w.write('teams/red', { name: 'Red' });
    w.write('teams/blue', { name: 'Blue' });
    w.write('quests/entry', { title: 'Entry quest', metric: 'distance', startsAt: now - H, endsAt: now + H, entry: { required: true, fee: { amount: 5, currency: 'USD' } } });
    w.write('quests/open', { title: 'Open quest', metric: 'distance', startsAt: now - H, endsAt: now + H });
  });

  test('entering records the server time and team; entering again keeps the original time', async () => {
    const first = await w.enter('alice', 'entry');
    const entry = w.get('entries/entry_alice');
    expect(first.entered).toBe(true);
    expect(entry).toMatchObject({ status: 'active', teamId: 'red' });
    expect(Math.abs(entry.enteredAt - Date.now())).toBeLessThan(5000);
    expect((await w.enter('alice', 'entry')).enteredAt).toBe(entry.enteredAt);
  });

  test('joining an open quest; refusals: signed-out and anonymous callers, paid entry while payments are on', async () => {
    expect((await w.enter('bob', 'open')).entered).toBe(true);   // open quests can be joined (to list them)
    expect(await errorCode(w.enter(null, 'entry'))).toBe('unauthenticated');
    expect(await errorCode(w.enter('bob', 'entry', 'anonymous'))).toBe('unauthenticated');
    w.write('settings/game', { paymentsEnabled: true });
    expect(await errorCode(w.enter('cara', 'entry'))).toBe('failed-precondition');
    w.write('settings/game', { paymentsEnabled: false });
  });

  test('payments off: the paid quest is free; withdrawing works; both are audited', async () => {
    expect((await w.enter('cara', 'entry')).entered).toBe(true);
    await w.withdraw('cara', 'entry');
    expect(w.get('entries/entry_cara').status).toBe('withdrawn');
    expect(w.docs('events').filter(e => e.type === 'quest_enter')).toHaveLength(3);   // alice, bob (open quest), cara
    expect(w.docs('events').some(e => e.type === 'quest_withdraw')).toBe(true);
  });

  test('a live team target: completion points shared by contribution, outcome and totals written once', async () => {
    w.write('quests/target', { title: 'Team 10 km', metric: 'distance', participants: 'teams', startsAt: now - 2 * H, endsAt: now + H,
      goal: { kind: 'target', target: 10 }, rewards: { completion: 60 } });
    w.write('activities/a1', { userId: 'alice', teamId: 'red', distanceKm: 6, mode: 'gps', counted: true, timestamp: now - 90 * 60e3 });
    w.write('activities/a2', { userId: 'bob', teamId: 'red', distanceKm: 6, mode: 'gps', counted: true, timestamp: now - 60 * 60e3 });
    w.write('activities/a3', { userId: 'cara', teamId: 'blue', distanceKm: 3, mode: 'gps', counted: true, timestamp: now - 60 * 60e3 });
    await w.quests.evaluateAll();

    const points = w.docs('points').filter(p => p.questId === 'target');
    expect(points).toHaveLength(2);
    expect(points.reduce((sum, p) => sum + p.points, 0)).toBe(60);
    expect(w.docs('questOutcomes').filter(o => o.questId === 'target').map(o => `${o.key}:${o.outcome}`)).toEqual(['team:red:won']);
    expect(w.get('teams/red')).toMatchObject({ questPoints: 60, questsWon: 1 });
    expect(w.get('players/alice')).toMatchObject({ questPoints: 30, questsWon: 1 });
    expect(w.get('quests/target').live.standings.map(s => s.key)).toEqual(['team:red', 'team:blue']);

    await w.quests.evaluateAll();
    expect(w.docs('points').filter(p => p.questId === 'target')).toHaveLength(2);
    expect(w.get('teams/red').questPoints).toBe(60);
    expect(w.get('players/alice').questsWon).toBe(1);
  });

  test('an ended quest past the grace period gets final places and failures, then is left alone', async () => {
    w.write('quests/board', { title: 'Most distance', metric: 'distance', participants: 'players', startsAt: now - 3 * H, endsAt: now - H,
      goal: { kind: 'leaderboard' }, rewards: { places: [100, 60] } });
    await w.quests.evaluateAll();
    const board = w.get('quests/board');
    const outcomes = Object.fromEntries(w.docs('questOutcomes').filter(o => o.questId === 'board').map(o => [o.key, o.outcome]));
    expect(board.finalized).toBe(true);
    expect(board.final.standings).toHaveLength(3);
    expect([outcomes['player:alice'], outcomes['player:bob']]).toContain('won');
    expect(outcomes['player:cara']).toBe('failed');
    expect(w.docs('points').filter(p => p.questId === 'board').map(p => p.points).sort()).toEqual([100, 60]);

    const before = JSON.stringify(w.docs('points'));
    await w.quests.evaluateAll();
    expect(JSON.stringify(w.docs('points'))).toBe(before);
  });

  test('an activity passing a GPS marker records the hit', async () => {
    const corners = [[0, 0], [1.2, 0], [1.2, 1.2], [0, 1.2], [0, 0]].map(([x, y]) => at(x, y));
    const route = [];
    const times = [];
    const t0 = now - 40 * 60e3;
    for (let i = 0; i < corners.length - 1; i++) {
      for (let k = 0; k < 60; k++) {
        route.push([corners[i][0] + (corners[i + 1][0] - corners[i][0]) * k / 60, corners[i][1] + (corners[i + 1][1] - corners[i][1]) * k / 60]);
        times.push(t0 + (i * 60 + k) * 9000);
      }
    }
    route.push(corners[4]);
    times.push(t0 + 240 * 9000);
    const marker = at(1.2, 0.6);
    w.write('quests/course', { title: 'Course', metric: 'markers', startsAt: now - H, endsAt: now + H, map: { markers: [{ lat: marker[0], lng: marker[1], radiusM: 30 }] } });
    w.write('sessions/m1', { userId: 'alice', userName: 'Alice', teamId: 'red', status: 'finished', mode: 'gps', startedAt: times[0], finishedAt: times[times.length - 1], pointCount: route.length });
    w.write('sessions/m1/chunks/000000', { seq: 0, lat: route.map(p => p[0]), lng: route.map(p => p[1]), t: times });
    await w.fire('m1', { status: 'recording' });

    const hits = w.docs('questEvents').filter(e => e.questId === 'course' && e.kind === 'marker');
    expect(hits).toHaveLength(1);
    expect(hits[0].userId).toBe('alice');
    expect(w.get('sessions/m1').result.markersReached).toBe(1);
  });
});

describe('identity: teams, captains and invitations', () => {
  const w = world();
  let red;
  let blue;

  beforeAll(() => {
    for (const [id, name] of [['alice', 'Alice'], ['bob', 'Bob'], ['cara', 'Cara'], ['dan', 'Dan'], ['erin', 'Erin']]) w.write(`players/${id}`, { name });
  });

  test('creating a team makes the creator captain; duplicate names are refused', async () => {
    ({ teamId: red } = await w.team('alice', 'create', { name: 'Red Runners' }));
    expect(w.get(`teams/${red}`).captainId).toBe('alice');
    expect(w.get('players/alice').teamId).toBe(red);
    expect(await errorCode(w.team('bob', 'create', { name: 'red runners' }))).toBe('already-exists');
  });

  test('open teams can be joined; invite-only teams need an invitation from the captain', async () => {
    await w.team('bob', 'join', { teamId: red });
    expect(w.get('players/bob').teamId).toBe(red);
    await w.team('alice', 'setPolicy', { joinPolicy: 'invite' });
    expect(await errorCode(w.team('cara', 'join', { teamId: red }))).toBe('permission-denied');
    expect(await errorCode(w.team('bob', 'invite', { toUserId: 'cara' }))).toBe('permission-denied');
    await w.team('alice', 'invite', { toUserId: 'cara' });
    const invite = w.docs('invites').find(i => i.toUserId === 'cara');
    expect(invite).toMatchObject({ status: 'pending', teamName: 'Red Runners' });
    await w.team('cara', 'respond', { inviteId: invite.id, accept: true });
    expect(w.get('players/cara').teamId).toBe(red);
    expect(w.get(`invites/${invite.id}`).status).toBe('accepted');
  });

  test('only the captain removes members; captains hand over before leaving; the last one out dissolves the team', async () => {
    expect(await errorCode(w.team('bob', 'remove', { userId: 'cara' }))).toBe('permission-denied');
    await w.team('alice', 'remove', { userId: 'bob' });
    expect(w.get('players/bob').teamId).toBe(null);
    expect(await errorCode(w.team('alice', 'leave'))).toBe('failed-precondition');
    await w.team('alice', 'makeCaptain', { userId: 'cara' });
    expect(w.get(`teams/${red}`).captainId).toBe('cara');
    await w.team('alice', 'leave');
    expect(w.get('players/alice').teamId).toBe(null);
    await w.team('cara', 'leave');
    expect(w.get(`teams/${red}`).dissolved).toBe(true);
    expect(await errorCode(w.team('bob', 'join', { teamId: red }))).toBe('not-found');
  });

  test('dissolving clears every member and cancels pending invitations', async () => {
    ({ teamId: blue } = await w.team('dan', 'create', { name: 'Blue Bikers' }));
    await w.team('erin', 'join', { teamId: blue });
    await w.team('dan', 'invite', { toUserId: 'bob' });
    await w.team('dan', 'dissolve');
    expect(w.get('players/dan').teamId).toBe(null);
    expect(w.get('players/erin').teamId).toBe(null);
    expect(w.docs('invites').filter(i => i.teamId === blue).every(i => i.status === 'cancelled')).toBe(true);
  });

  test('a captain of a team with members cannot start another team', async () => {
    const { teamId: green } = await w.team('erin', 'create', { name: 'Green Walkers' });
    await w.team('dan', 'join', { teamId: green });
    expect(await errorCode(w.team('erin', 'create', { name: 'Another' }))).toBe('failed-precondition');
  });

  test('team quests: a player without a team is told to join one; members can enter', async () => {
    w.write('quests/tq', { title: 'Team quest', metric: 'distance', participants: 'teams', startsAt: Date.now() - H, endsAt: Date.now() + H, entry: { required: true } });
    const refusal = await w.enter('alice', 'tq').catch(error => error);
    expect(refusal.code).toBe('failed-precondition');
    expect(refusal.details).toEqual({ reason: 'needs-team' });
    expect((await w.enter('dan', 'tq')).entered).toBe(true);
    expect(w.get('entries/tq_dan').teamId).toBe(w.get('players/dan').teamId);
  });

  test('unknown operations are refused, and every team change is in the audit log', async () => {
    expect(await errorCode(w.identity.api.handle('team.explode', {}, { uid: 'dan' }))).toBe('invalid-argument');
    const types = new Set(w.docs('events').map(e => e.type));
    for (const type of ['team_create', 'team_change', 'team_invite', 'team_remove_member', 'team_captain', 'team_policy', 'team_dissolve']) {
      expect(types.has(type), type).toBe(true);
    }
  });
});

describe('lasting quest results', () => {
  const w = world();
  const now = Date.now();

  beforeAll(() => {
    w.write('players/alice', { name: 'Alice', teamId: 'red' });
    w.write('players/bob', { name: 'Bob', teamId: 'red' });
    w.write('players/cara', { name: 'Cara', teamId: 'blue' });
    w.write('teams/red', { name: 'Red' });
    w.write('teams/blue', { name: 'Blue' });
    w.write('activities/a1', { userId: 'alice', teamId: 'red', distanceKm: 6, mode: 'gps', counted: true, timestamp: now - 150 * 60e3 });
    w.write('activities/a2', { userId: 'cara', teamId: 'blue', distanceKm: 4, mode: 'gps', counted: true, timestamp: now - 140 * 60e3 });
  });

  test('when a quest is final, each participant gets a result with the details, their outcome and points', async () => {
    w.write('quests/done', { title: 'Most distance', description: 'Walk the most', metric: 'distance', participants: 'players',
      startsAt: now - 3 * H, endsAt: now - H, goal: { kind: 'leaderboard' }, rewards: { places: [100, 60] } });
    await w.quests.evaluateAll();
    expect(w.get('questResults/done_alice')).toMatchObject({ userId: 'alice', title: 'Most distance', outcome: 'won', rank: 1, of: 2, points: 100, winner: 'Alice', score: '6.00 km' });
    expect(w.get('questResults/done_cara')).toMatchObject({ outcome: 'completed', rank: 2, points: 60, winner: 'Alice' });
    expect(w.get('quests/done').resultsWrittenAt).toBeTruthy();
  });

  test('results stay after the quest is deleted, and a hidden result stays hidden when rewritten', async () => {
    w.write('questResults/done_alice', { hidden: true }, true);
    const before = w.get('quests/done');
    await w.store.delete('quests/done');
    await w.quests.onQuestDeleted('done', before);   // already final: nothing to change
    expect(w.get('questResults/done_alice')).toMatchObject({ title: 'Most distance', outcome: 'won', hidden: true });
  });

  test('a quest deleted before it ends leaves its entrants a cancelled result', async () => {
    const live = { title: 'Team 20 km', metric: 'distance', participants: 'teams', startsAt: now - 3 * H, endsAt: now + H,
      goal: { kind: 'target', target: 20 }, entry: { required: true } };
    w.write('quests/live', live);
    w.write('entries/live_bob', { questId: 'live', userId: 'bob', teamId: 'red', enteredAt: now - 3 * H, status: 'active' });
    await w.quests.onQuestDeleted('live', live);
    expect(w.get('questResults/live_bob')).toMatchObject({ title: 'Team 20 km', outcome: 'cancelled', teamName: 'Red', rank: null, winner: null });
  });
});
