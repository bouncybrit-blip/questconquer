// Organisers reviewing a player: the record needs a passkey check for that player and a reason;
// suspending and unlocking need their own. Every step is audited.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;   // when the test accounts signed in

function world() {
  const fake = createFakeFirestore();
  const auth = { disabled: {}, revoked: [] };
  const authAdmin = {
    getUser: async uid => ({
      uid, email: `${uid}@example.com`, emailVerified: true, disabled: Boolean(auth.disabled[uid]),
      metadata: { creationTime: 'Mon, 05 Oct 2026 10:00:00 GMT', lastSignInTime: 'Sun, 18 Oct 2026 09:30:00 GMT' },
      providerData: [{ providerId: 'google.com', email: `${uid}@example.com` }]
    }),
    updateUser: async (uid, { disabled }) => { auth.disabled[uid] = disabled; },
    revokeRefreshTokens: async (uid) => { auth.revoked.push(uid); },
    deleteUser: async () => {}
  };
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn, authAdmin });
  const ctx = (uid, extra = {}) => ({ uid, signInProvider: 'google.com', ip: '192.0.2.1', userAgent: 'Test', origin: ORIGIN, token: { authTime: AUTH_TIME }, ...extra });
  const identityOp = (uid, op, payload = {}, extra) => server.identity.api.handle(op, payload, ctx(uid, extra));
  return {
    ...fake, ...server, auth, identityOp,
    questOp: (uid, op, payload = {}) => server.quests.api.handle(op, payload, ctx(uid)),
    events: () => fake.docs('events'),
    // A passkey check, as the organiser's device would do it
    async passkey(uid, purpose, target) {
      const { challengeId, options } = await identityOp(uid, 'stepUp.options', { purpose, target });
      return (await identityOp(uid, 'stepUp.verify', { challengeId, purpose, response: { id: `key-${uid}`, challenge: options.challenge } })).grantId;
    }
  };
}

const errorOf = promise => promise.then(() => null, error => error);
const REASON = 'Checking a reported cheat';

describe('reviewing a player', () => {
  const w = world();

  beforeAll(async () => {
    for (const id of ['olive', 'oscar']) {
      w.write(`admins/${id}`, {});
      w.write(`passkeys/key-${id}`, { uid: id, publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
      w.write(`organiserSessions/${id}`, { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    }
    for (const id of ['olive', 'oscar', 'pat', 'kim']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    await w.identityOp('pat', 'profile.checkIn');
    const { teamId } = await w.identityOp('kim', 'team.create', { name: 'Red Runners' });
    await w.identityOp('pat', 'team.join', { teamId });
    w.write('quests/q1', { title: 'Hold the park', startsAt: Date.now() - 3600e3, endsAt: Date.now() + 3600e3, participants: 'anyone', metric: 'distance' });
    await w.questOp('pat', 'entry.enter', { questId: 'q1' });
    w.write('questResults/q0_pat', { userId: 'pat', questId: 'q0', title: 'Old quest', outcome: 'won', points: 30, endsAt: 1 });
    w.write('points/p1', { questId: 'q0', playerId: 'pat', points: 30 });
    w.write('territories/t1', { userId: 'pat', teamId, area: 1.5, mode: 'gps', startTime: 5 });
    w.write('sessions/s1', { userId: 'pat', mode: 'gps', status: 'done', startedAt: 10, finishedAt: 20, pointCount: 99, result: { result: 'claimed', reason: 'Claimed 1.5 km²' } });
    w.write('activities/a1', { userId: 'pat', distanceKm: 4.2, counted: true });
  });

  test('a passkey check is for one player: it can\'t open anyone else\'s record', async () => {
    expect((await errorOf(w.identityOp('olive', 'stepUp.options', { purpose: 'review' }))).code).toBe('invalid-argument');
    const forKim = await w.passkey('olive', 'review', 'kim');
    expect(w.get(`stepUpGrants/${forKim}`)).toMatchObject({ purpose: 'review', target: 'kim' });
    const refused = await errorOf(w.identityOp('olive', 'player.review', { playerId: 'pat', grantId: forKim, reason: REASON }));
    expect(refused.details).toEqual({ reason: 'step-up-required' });
    // Nor does a check for another purpose, or another organiser's
    const pii = await w.passkey('olive', 'pii');
    expect((await errorOf(w.identityOp('olive', 'player.review', { playerId: 'pat', grantId: pii, reason: REASON }))).details).toEqual({ reason: 'step-up-required' });
    const oscars = await w.passkey('oscar', 'review', 'pat');
    expect((await errorOf(w.identityOp('olive', 'player.review', { playerId: 'pat', grantId: oscars, reason: REASON }))).details).toEqual({ reason: 'step-up-required' });
  });

  test('only organisers with a live session, and with a reason', async () => {
    const grantId = await w.passkey('olive', 'review', 'pat');
    expect((await errorOf(w.identityOp('kim', 'player.review', { playerId: 'pat', grantId, reason: REASON }))).code).toBe('permission-denied');
    expect((await errorOf(w.identityOp('olive', 'player.review', { playerId: 'pat', grantId, reason: 'why' }))).code).toBe('invalid-argument');
    const otherSignIn = { token: { authTime: AUTH_TIME + 5000 } };
    expect((await errorOf(w.identityOp('olive', 'player.review', { playerId: 'pat', grantId, reason: REASON }, otherSignIn))).details).toEqual({ reason: 'organiser-session-required' });
  });

  test('the record: account, team, quests with payment, land, activities, audit trail and alerts; no personal data', async () => {
    const grantId = await w.passkey('olive', 'review', 'pat');
    const { file } = await w.identityOp('olive', 'player.review', { playerId: 'pat', grantId, reason: REASON });
    expect(file.player).toMatchObject({ id: 'pat', name: 'Pat' });
    expect(file.team).toMatchObject({ name: 'Red Runners', captain: false });
    expect(file.account).toEqual({ createdAt: Date.parse('2026-10-05T10:00:00Z'), lastSignInAt: Date.parse('2026-10-18T09:30:00Z'), providers: ['google.com'], emailVerified: true, disabled: false });
    expect(file.organiser).toBe(false);
    expect(file.suspension).toBe(null);
    expect(file.quests.entries).toEqual([expect.objectContaining({ questId: 'q1', title: 'Hold the park', status: 'active', payment: { status: 'not_required' } })]);
    expect(file.quests.results).toEqual([expect.objectContaining({ title: 'Old quest', outcome: 'won' })]);
    expect(file.quests.points).toBe(30);
    expect(file.territory.land).toMatchObject({ territories: 1, areaKm2: 1.5 });
    expect(file.territory.activities).toEqual({ count: 1, counted: 1, distanceKm: 4.2 });
    expect(file.territory.sessions[0]).toMatchObject({ id: 's1', result: 'claimed', points: 99 });
    expect(file.trail.events.map(e => e.type)).toEqual(expect.arrayContaining(['sign_in', 'team_change', 'quest_enter']));
    // What others did to them is in their trail too (the earlier review checks name them as the target)
    expect(file.trail.events.some(e => e.type === 'step_up' && e.targetUserId === 'pat')).toBe(true);
    // Personal data stays encrypted: no email, no IP, no sealed envelopes
    expect(JSON.stringify(file)).not.toMatch(/pat@example\.com|192\.0\.2\.1|"pii":/);
    expect(file.trail.events.find(e => e.type === 'sign_in').piiFields).toContain('ip');

    // Opening it is audited, with the reason, and raises an alert
    expect(w.events().find(e => e.type === 'player_review')).toMatchObject({ userId: 'olive', targetUserId: 'pat', targetName: 'Pat', reason: REASON });
    expect(w.docs('alerts').find(a => a.type === 'player_review')).toMatchObject({ title: 'Player record opened', subject: { kind: 'player', id: 'olive' } });
  });
});

describe('suspending and unlocking a player', () => {
  const w = world();

  beforeAll(async () => {
    w.write('admins/olive', {});
    w.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    for (const id of ['olive', 'pat']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
  });

  test('needs an account passkey check for that player and a reason; never yourself or an organiser', async () => {
    const review = await w.passkey('olive', 'review', 'pat');
    expect((await errorOf(w.identityOp('olive', 'player.suspend', { playerId: 'pat', grantId: review, reason: REASON }))).details).toEqual({ reason: 'step-up-required' });
    const self = await w.passkey('olive', 'account', 'olive');
    expect((await errorOf(w.identityOp('olive', 'player.suspend', { playerId: 'olive', grantId: self, reason: REASON }))).code).toBe('invalid-argument');
    w.write('admins/oscar', {});
    const organiser = await w.passkey('olive', 'account', 'oscar');
    expect((await errorOf(w.identityOp('olive', 'player.suspend', { playerId: 'oscar', grantId: organiser, reason: REASON }))).details).toEqual({ reason: 'organiser' });
    expect(w.docs('suspensions')).toHaveLength(0);
  });

  test('a suspended player is signed out and can\'t use any API or claim land; it\'s audited and raises an alert', async () => {
    const grantId = await w.passkey('olive', 'account', 'pat');
    // The player must be told something
    expect((await errorOf(w.identityOp('olive', 'player.suspend', { playerId: 'pat', grantId, reason: 'Repeated GPS spoofing' }))).code).toBe('invalid-argument');
    expect(await w.identityOp('olive', 'player.suspend', { playerId: 'pat', grantId, reason: 'Repeated GPS spoofing',
      message: 'Your runs show GPS jumps that look like a spoofing app.' })).toEqual({ suspended: true });
    expect(w.get('suspensions/pat')).toMatchObject({ by: 'olive', reason: 'Repeated GPS spoofing', message: 'Your runs show GPS jumps that look like a spoofing app.', appeals: [] });
    // Signed out everywhere, but still able to sign in and see why
    expect(w.auth.revoked).toEqual(['pat']);
    expect(w.auth.disabled.pat).toBeUndefined();

    const refused = await errorOf(w.identityOp('pat', 'team.create', { name: 'Sneaky' }));
    expect(refused.details).toEqual({ reason: 'suspended' });
    expect((await errorOf(w.questOp('pat', 'entry.enter', { questId: 'q1' }))).details).toEqual({ reason: 'suspended' });

    w.write('sessions/s9', { userId: 'pat', mode: 'gps', status: 'finished', startedAt: Date.now() - 600e3, finishedAt: Date.now() });
    w.write('sessions/s9/chunks/000000', { seq: 0, lat: [51.5, 51.501], lng: [0, 0.001], t: [Date.now() - 600e3, Date.now()] });
    await w.territory.processSession('s9');
    expect(w.get('sessions/s9')).toMatchObject({ status: 'done', result: { result: 'rejected', reason: 'This account is suspended' } });

    expect(w.events().find(e => e.type === 'player_suspended')).toMatchObject({ userId: 'olive', targetUserId: 'pat', reason: 'Repeated GPS spoofing', severity: 'high' });
    expect(w.docs('alerts').find(a => a.type === 'player_suspended')).toMatchObject({ severity: 'warning', subject: { kind: 'player', id: 'pat' } });

    // The record shows it
    const review = await w.passkey('olive', 'review', 'pat');
    const { file } = await w.identityOp('olive', 'player.review', { playerId: 'pat', grantId: review, reason: REASON });
    expect(file.suspension).toMatchObject({ by: 'olive', reason: 'Repeated GPS spoofing' });
    expect(file.account.disabled).toBe(false);
  });

  test('signing in, a suspended player sees the message (not the organisers\' reason) and can appeal', async () => {
    const status = await w.identityOp('pat', 'account.status');
    expect(status).toMatchObject({ suspended: true, message: 'Your runs show GPS jumps that look like a spoofing app.', appeals: [], appealsLeft: 3 });
    expect(JSON.stringify(status)).not.toMatch(/Repeated GPS spoofing|olive/);
    expect(await w.identityOp('kim', 'account.status')).toEqual({ suspended: false, verified: true });

    expect((await errorOf(w.identityOp('pat', 'account.appeal', { text: 'no' }))).code).toBe('invalid-argument');
    expect(await w.identityOp('pat', 'account.appeal', { text: 'My phone lost signal in the tunnel, it was not a spoofing app.' })).toEqual({ status: 'pending' });
    // One at a time
    expect((await errorOf(w.identityOp('pat', 'account.appeal', { text: 'Please look again at my run.' }))).code).toBe('failed-precondition');
    expect(w.events().find(e => e.type === 'appeal_submitted')).toMatchObject({ userId: 'pat', appealNumber: 1, appealText: 'My phone lost signal in the tunnel, it was not a spoofing app.' });
    expect(w.docs('alerts').find(a => a.type === 'appeal_submitted')).toMatchObject({ severity: 'warning', title: 'Suspension appeal', subject: { kind: 'player', id: 'pat' } });
  });

  test('organisers can reply without unlocking; the player sees the reply and can appeal again, up to 3 times', async () => {
    expect((await errorOf(w.identityOp('kim', 'player.appealReply', { playerId: 'pat', response: 'Nope, not you.' }))).code).toBe('permission-denied');
    expect(await w.identityOp('olive', 'player.appealReply', { playerId: 'pat', response: 'Three runs had the same jumps, not just the tunnel.' })).toEqual({ status: 'rejected' });
    expect((await errorOf(w.identityOp('olive', 'player.appealReply', { playerId: 'pat', response: 'Another reply here.' }))).code).toBe('failed-precondition');
    const status = await w.identityOp('pat', 'account.status');
    expect(status.appeals[0]).toMatchObject({ status: 'rejected', response: 'Three runs had the same jumps, not just the tunnel.' });
    expect(status.appealsLeft).toBe(2);
    await w.identityOp('pat', 'account.appeal', { text: 'Second appeal: I can send my Strava data too.' });
    await w.identityOp('olive', 'player.appealReply', { playerId: 'pat', response: 'Thanks, still not convinced.' });
    await w.identityOp('pat', 'account.appeal', { text: 'Third appeal: please check my watch data.' });
    expect((await w.identityOp('pat', 'account.status')).appealsLeft).toBe(0);
  });

  test('unlocking restores sign-in and the APIs, and is audited', async () => {
    const grantId = await w.passkey('olive', 'account', 'pat');
    expect(await w.identityOp('olive', 'player.unsuspend', { playerId: 'pat', grantId, reason: 'Appeal accepted' })).toEqual({ suspended: false });
    expect(w.get('suspensions/pat')).toBeUndefined();
    expect((await w.identityOp('pat', 'account.status')).suspended).toBe(false);
    expect(await w.identityOp('pat', 'team.create', { name: 'Back Again' })).toHaveProperty('teamId');
    expect(w.events().find(e => e.type === 'player_unsuspended')).toMatchObject({ userId: 'olive', targetUserId: 'pat', reason: 'Appeal accepted', appealAccepted: true });
  });
});
