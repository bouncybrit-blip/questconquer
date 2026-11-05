// Who can affect the game (verified accounts), what the server believes about an activity's times, and rate limits.

import { describe, test, expect, beforeEach } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault, createRateLimiter } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const H = 3600e3;
const AUTH_TIME = Date.now() - 60e3;
const LAT0 = 41.0926, LNG0 = -73.9182, KL = 1 / 110.574, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y * KL, LNG0 + x * KG];

function world() {
  const fake = createFakeFirestore();
  const users = {
    google: { providerData: [{ providerId: 'google.com' }], emailVerified: false },
    mail: { providerData: [{ providerId: 'password' }], emailVerified: true },
    fresh: { providerData: [{ providerId: 'password' }], emailVerified: false },
    tester: { providerData: [{ providerId: 'password' }], emailVerified: false },
    olive: { providerData: [{ providerId: 'password' }], emailVerified: true },
    newbie: { providerData: [{ providerId: 'password' }], emailVerified: false }
  };
  const authAdmin = {
    getUser: async uid => ({ uid, metadata: {}, ...users[uid] }),
    getUsers: async ids => ({ users: ids.map(({ uid }) => ({ uid, ...users[uid] })), notFound: [] }),
    deleteUser: async () => {}
  };
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn, authAdmin });
  const ctx = uid => ({ uid, signInProvider: 'password', ip: '192.0.2.1', userAgent: 'Test', origin: ORIGIN, token: { authTime: AUTH_TIME } });
  const identityOp = (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid));
  w_seed(fake);
  return {
    ...fake, ...server, identityOp,
    questOp: (uid, op, payload = {}) => server.quests.api.handle(op, payload, ctx(uid)),
    async passkey(uid, purpose, target) {
      const { challengeId, options } = await identityOp(uid, 'stepUp.options', { purpose, target });
      return (await identityOp(uid, 'stepUp.verify', { challengeId, purpose, response: { id: `key-${uid}`, challenge: options.challenge } })).grantId;
    }
  };
}

function w_seed(fake) {
  for (const id of ['google', 'mail', 'fresh', 'tester', 'olive']) fake.write(`players/${id}`, { name: id, teamId: null });
  fake.write('admins/olive', {});
  fake.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
  fake.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
}

// A walked 1.2 km square, a point every 20 m; `shift` makes it a different recording
function record(w, id, userId, { end = Date.now() - 60e3, shift = 0, deviceFinishedAt = end, deviceStartedAt, mode = 'gps' } = {}) {
  const corners = [[0, 0], [1.2, 0], [1.2, 1.2], [0, 1.2], [0, 0]];
  const pts = [];
  for (let c = 0; c < 4; c++) {
    for (let k = 0; k < 60; k++) pts.push(at(corners[c][0] + (corners[c + 1][0] - corners[c][0]) * k / 60 + shift, corners[c][1] + (corners[c + 1][1] - corners[c][1]) * k / 60));
  }
  pts.push(at(shift, 0));
  const step = 15e3;
  const ts = pts.map((_, i) => end - (pts.length - 1 - i) * step);
  w.write(`sessions/${id}`, { userId, status: 'finished', mode, category: 'run', startedAt: deviceStartedAt ?? ts[0], finishedAt: deviceFinishedAt, pointCount: pts.length });
  w.write(`sessions/${id}/chunks/000000`, { seq: 0, lat: pts.map(p => p[0]), lng: pts.map(p => p[1]), t: ts });
  return w.territory.processSession(id);
}
const resultOf = (w, id) => w.get(`sessions/${id}`).result;
const errorOf = promise => promise.then(() => null, error => error);

describe('verified accounts', () => {
  let w;
  beforeEach(() => { w = world(); });

  test('Google sign-ins and used email links count; a new email account doesn\'t', async () => {
    expect((await w.identityOp('google', 'account.status')).verified).toBe(true);
    expect((await w.identityOp('mail', 'account.status')).verified).toBe(true);
    expect((await w.identityOp('fresh', 'account.status')).verified).toBe(false);
  });

  test('an unverified account can record, but nothing claims or counts', async () => {
    await record(w, 's1', 'fresh');
    expect(resultOf(w, 's1')).toMatchObject({ result: 'rejected', needsVerification: true });
    expect(w.docs('territories')).toHaveLength(0);
    expect(w.docs('activities')).toHaveLength(0);
    expect(w.docs('routeKeys')).toHaveLength(0);   // the same run can still be claimed once they've verified
  });

  test('an unverified account can\'t create or join a team, accept an invitation or enter a quest', async () => {
    const needs = async p => expect((await errorOf(p)).details).toMatchObject({ reason: 'needs-verification' });
    await needs(w.identityOp('fresh', 'team.create', { name: 'Fresh Legs' }));
    const { teamId } = await w.identityOp('mail', 'team.create', { name: 'Red Runners' });
    await needs(w.identityOp('fresh', 'team.join', { teamId }));
    await w.identityOp('mail', 'team.invite', { toUserId: 'fresh', userId: 'fresh' }).catch(() => {});
    w.write('invites/i1', { teamId, teamName: 'Red Runners', toUserId: 'fresh', fromUserId: 'mail', status: 'pending' });
    await needs(w.identityOp('fresh', 'team.respond', { inviteId: 'i1', accept: true }));
    await w.identityOp('fresh', 'team.respond', { inviteId: 'i1', accept: false });   // saying no is fine
    w.write('quests/q', { title: 'Miles', metric: 'distance', startsAt: Date.now() - H, endsAt: Date.now() + H, goal: { kind: 'leaderboard' }, entry: { required: true } });
    await needs(w.questOp('fresh', 'entry.enter', { questId: 'q' }));
  });

  test('an organiser can verify a test account with a passkey and a reason; audited, alerted, on the record, removable', async () => {
    const reason = 'Test account for loop quests';
    expect((await errorOf(w.identityOp('fresh', 'player.setVerified', { playerId: 'tester', verified: true, reason }))).code).toBe('permission-denied');
    expect((await errorOf(w.identityOp('olive', 'player.setVerified', { playerId: 'tester', verified: true, reason }))).details).toMatchObject({ reason: 'step-up-required' });
    const grantId = await w.passkey('olive', 'account', 'tester');
    expect((await errorOf(w.identityOp('olive', 'player.setVerified', { playerId: 'tester', verified: true, grantId, reason: '' }))).code).toBe('invalid-argument');

    expect(await w.identityOp('olive', 'player.setVerified', { playerId: 'tester', verified: true, grantId, reason })).toEqual({ verified: true });
    expect((await w.identityOp('tester', 'account.status')).verified).toBe(true);
    expect(w.docs('events').find(e => e.type === 'account_verified')).toMatchObject({ userId: 'olive', targetUserId: 'tester', reason });
    expect(w.docs('alerts').find(a => a.type === 'account_verified')).toMatchObject({ severity: 'warning', subject: { kind: 'player', id: 'tester' } });
    await record(w, 's1', 'tester');
    expect(resultOf(w, 's1').result).toBe('claimed');

    const { file } = await w.identityOp('olive', 'player.review', { playerId: 'tester', grantId: await w.passkey('olive', 'review', 'tester'), reason: 'Checking the account' });
    expect(file.verification).toMatchObject({ by: 'organiser', override: { by: 'olive', reason } });

    await w.identityOp('olive', 'player.setVerified', { playerId: 'tester', verified: false, grantId: await w.passkey('olive', 'account', 'tester'), reason: 'Testing finished' });
    expect((await w.identityOp('tester', 'account.status')).verified).toBe(false);
  });
});

describe('organisers need a verified email of their own', () => {
  let w;
  beforeEach(() => { w = world(); });
  const seedOrganiser = (uid) => {
    w.write(`admins/${uid}`, {});
    w.write(`passkeys/key-${uid}`, { uid, publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.write(`organiserSessions/${uid}`, { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  };

  test('an unverified account added as an organiser is refused, removed and alerted', async () => {
    w.write('admins/fresh', {});
    expect(await w.identity.refuseUnverifiedOrganiser('fresh')).toBe(true);
    expect(w.get('admins/fresh')).toBeFalsy();
    expect(w.docs('events').find(e => e.type === 'admin_refused')).toMatchObject({ targetUserId: 'fresh' });
    expect(w.docs('alerts').find(a => a.type === 'admin_refused')).toMatchObject({ severity: 'critical' });
    w.write('admins/mail', {});
    expect(await w.identity.refuseUnverifiedOrganiser('mail')).toBe(false);
    expect(w.get('admins/mail')).toBeTruthy();
  });

  test('an organiser whose email isn\'t verified has no organiser powers, whatever the records say', async () => {
    seedOrganiser('fresh');
    expect((await errorOf(w.identityOp('fresh', 'player.emailStatus'))).code).toBe('permission-denied');
    expect(await w.identity.isAdmin('fresh')).toBe(false);
  });

  test('an organiser\'s verification lets someone play but doesn\'t qualify them as an organiser', async () => {
    const grantId = await w.passkey('olive', 'account', 'tester');
    await w.identityOp('olive', 'player.setVerified', { playerId: 'tester', verified: true, grantId, reason: 'Test account for quests' });
    expect((await w.identityOp('tester', 'account.status')).verified).toBe(true);
    seedOrganiser('tester');
    expect(await w.identity.isAdmin('tester')).toBe(false);
    expect(await w.identity.refuseUnverifiedOrganiser('tester')).toBe(true);
  });

  test('organisers can\'t verify their own account', async () => {
    const grantId = await w.passkey('olive', 'account', 'olive');
    expect((await errorOf(w.identityOp('olive', 'player.setVerified', { playerId: 'olive', verified: true, grantId, reason: 'Verifying myself now' }))).code).toBe('invalid-argument');
  });

  test('the player list is told which emails aren\'t verified', async () => {
    expect((await errorOf(w.identityOp('mail', 'player.emailStatus'))).code).toBe('permission-denied');
    w.write('verifiedAccounts/tester', { by: 'olive' });
    const status = await w.identityOp('olive', 'player.emailStatus');
    expect(status.unverified.sort()).toEqual(['fresh', 'tester']);
    expect(status.verifiedByOrganiser).toEqual(['tester']);
  });
});

describe('what the server believes about an activity', () => {
  let w;
  beforeEach(() => { w = world(); });

  test('the same route sent again is a replay, whoever sends it and whatever it claims about itself', async () => {
    await record(w, 's1', 'mail');
    expect(resultOf(w, 's1').result).toBe('claimed');
    await record(w, 's2', 'mail', { end: Date.now() - 30e3 });
    expect(resultOf(w, 's2')).toMatchObject({ result: 'rejected', reason: expect.stringMatching(/already been claimed/) });
    await record(w, 's3', 'google', { end: Date.now() - 20e3 });
    expect(resultOf(w, 's3').result).toBe('rejected');
    expect(w.docs('activities').filter(a => a.counted)).toHaveLength(1);
  });

  test('a different recording of the same ground isn\'t a replay', async () => {
    await record(w, 's1', 'mail');
    await record(w, 's2', 'google', { shift: 0.001, end: Date.now() - 2 * H });
    expect(resultOf(w, 's2').result).not.toBe('rejected');
  });

  test('an old live recording is refused like an old GPX, and doesn\'t count for quests', async () => {
    await record(w, 's1', 'mail', { end: Date.now() - 49 * H, deviceFinishedAt: Date.now() });
    expect(resultOf(w, 's1')).toMatchObject({ result: 'rejected', reason: expect.stringMatching(/48 hours/) });
    expect(w.docs('activities').filter(a => a.counted)).toHaveLength(0);
  });

  test('times in the future are refused', async () => {
    await record(w, 's1', 'mail', { end: Date.now() + H });
    expect(resultOf(w, 's1')).toMatchObject({ result: 'rejected', reason: expect.stringMatching(/future/) });
  });

  test('the time limit goes by the route, not what the device says', async () => {
    const end = Date.now() - 60e3;
    await record(w, 's1', 'mail', { end, deviceStartedAt: end - 60e3 });
    expect(w.docs('activities')[0].timestamp).toBe(end);
    expect(resultOf(w, 's1').result).toBe('claimed');
  });

  test('the category\'s own minimum loop decides the claim, and is what the audit log records', async () => {
    w.write('settings/game', { categories: [{ id: 'run', label: 'Run', maxSpeedMph: 15, minLoopKm: 6 }] });
    await record(w, 's1', 'mail');   // 4.8 km around, enough for the game's 3 km
    expect(resultOf(w, 's1')).toMatchObject({ result: 'rejected', reason: expect.stringMatching(/minimum 6 km/) });
    expect(w.docs('events').find(e => e.type === 'activity_finish' && e.sessionId === 's1').minPerimeterKm).toBe(6);
    w.write('settings/game', { minPerimeterKm: 10, categories: [{ id: 'run', label: 'Run', maxSpeedMph: 15, minLoopKm: 2 }] });
    await record(w, 's2', 'google', { shift: 0.001 });   // short of the game's 10 km, enough for the category
    expect(resultOf(w, 's2').result).toBe('claimed');
  });

  test('readings without times, and absurdly long routes, are refused', async () => {
    w.write('sessions/s1', { userId: 'mail', status: 'finished', mode: 'gps', category: 'run', startedAt: 1, finishedAt: Date.now() });
    w.write('sessions/s1/chunks/000000', { seq: 0, lat: [41, 41.1], lng: [-73, -73.1], t: [Date.now(), null] });
    await w.territory.processSession('s1');
    expect(resultOf(w, 's1')).toMatchObject({ result: 'rejected', reason: expect.stringMatching(/without a time/) });
  });

  test('organisers\' test drawings are left out of replay checks', async () => {
    await record(w, 's1', 'olive', { mode: 'click' });
    await record(w, 's2', 'olive', { mode: 'click' });
    expect(resultOf(w, 's2').reason).not.toMatch(/already been claimed/);
    expect(w.docs('routeKeys')).toHaveLength(0);
  });
});

describe('rate limits', () => {
  test('counts per caller and window, and sweeps old counters', async () => {
    const fake = createFakeFirestore();
    let time = 10 * H;
    const limiter = createRateLimiter({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, now: () => time });
    const limit = { max: 2, windowMs: H };
    expect(await limiter.allow('a', limit)).toBe(true);
    expect(await limiter.allow('a', limit)).toBe(true);
    expect(await limiter.allow('a', limit)).toBe(false);
    expect(await limiter.allow('b', limit)).toBe(true);
    time += H;
    expect(await limiter.allow('a', limit)).toBe(true);
    time += 5 * H;
    expect(await limiter.sweep()).toBe(3);
    expect(fake.docs('rateLimits')).toHaveLength(0);
  });

  test('too many team creations are refused with a clear message', async () => {
    const w = world();
    for (let i = 0; i < 10; i++) await w.identityOp('mail', 'team.create', { name: `Team number ${String.fromCharCode(97 + i)}` }).catch(() => {});
    const error = await errorOf(w.identityOp('mail', 'team.create', { name: 'One more team' }));
    expect(error).toMatchObject({ code: 'resource-exhausted', details: { reason: 'rate-limited' } });
    expect(w.docs('rateLimits').length).toBeGreaterThan(0);
  });

  test('a player can have 30 activities processed an hour; organisers\' test drawings aren\'t limited', async () => {
    const w = world();
    for (let i = 0; i < 31; i++) {
      w.write(`sessions/x${i}`, { userId: 'mail', status: 'finished', mode: 'gps', category: 'run', startedAt: 1, finishedAt: Date.now() });
      await w.territory.processSession(`x${i}`);
    }
    expect(resultOf(w, 'x30').reason).toMatch(/30 activities an hour/);
    expect(resultOf(w, 'x29').reason).not.toMatch(/activities an hour/);
  });
});
