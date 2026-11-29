// Deleting an account (App Store rule 5.1.1(v), and players' right to leave): what goes, what stays.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { verifyChain } from '@questconquer/platform';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;   // signed in a minute ago

function world() {
  const fake = createFakeFirestore();
  const deletedUsers = [];
  const server = createGameServer({
    db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(),
    authAdmin: { deleteUser: async uid => deletedUsers.push(uid) }
  });
  const ctx = (uid, extra = {}) => ({ uid, signInProvider: 'password', ip: '192.0.2.1', userAgent: 'Test', token: { authTime: AUTH_TIME }, ...extra });
  return {
    ...fake, ...server, deletedUsers,
    identityOp: (uid, op, payload = {}, extra) => server.identity.api.handle(op, payload, ctx(uid, extra)),
    piiOp: (uid, op, payload = {}, extra) => server.audit.piiApi.handle(op, payload, ctx(uid, extra)),
    events: () => fake.docs('events')
  };
}

const errorOf = promise => promise.then(() => null, error => error);

describe('a player deletes their account', () => {
  const w = world();

  const now = Date.now();
  let teamId;
  let download;

  beforeAll(async () => {
    w.write('admins/olive', {});
    for (const id of ['olive', 'kim', 'pat', 'zed']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    await w.identityOp('kim', 'profile.checkIn');
    await w.identityOp('pat', 'profile.checkIn');
    ({ teamId } = await w.identityOp('kim', 'team.create', { name: 'Red Runners' }));
    await w.identityOp('pat', 'team.join', { teamId });
    w.write(`teams/${teamId}`, { score: 3, questPoints: 30 }, true);
    // Something Pat did, sealed in the audit log with Pat's own key
    await w.audit.log({ type: 'activity_finish', userId: 'pat', userName: 'Pat', route: '[[40.7,-74]]' }, { uid: 'pat', ip: '192.0.2.1' });

    w.write('territories/t-pat', { userId: 'pat', userName: 'Pat', teamId, area: 2 });
    w.write('territories/t-kim', { userId: 'kim', userName: 'Kim', teamId, area: 1 });
    w.write('sessions/s1', { userId: 'pat', status: 'done' });
    w.write('sessions/s1/chunks/000000', { seq: 0, lat: [1], lng: [2], t: [3] });
    w.write('activities/a1', { userId: 'pat', userName: 'Pat', distanceKm: 5 });
    w.write('activities/a2', { userId: 'kim', distanceKm: 3 });
    w.write('ledger/l1', { userId: 'pat', userName: 'Pat', teamId, delta: 2 });
    w.write('ledger/l2', { userId: 'zed', teamId: 'blue', delta: -1, reason: 'loss', claimedBy: 'pat' });
    w.write('conflicts/c1', { userId: 'pat', claimedBy: 'pat', actions: [] });
    w.write('conflicts/c2', { userId: 'zed', claimedBy: 'zed', actions: [{ action: 'clip', territoryId: 't9', from: 'pat', areaLost: 1 }] });
    w.write('runoffs/r1', { status: 'open', playerIds: ['pat', 'zed'], results: { pat: 5, zed: 4 }, teams: { pat: teamId, zed: 'blue' }, firstClaimant: 'pat' });

    // A finished quest Pat won, and a live one
    w.write('quests/q0', { title: 'Old quest', finalized: true, final: { standings: [{ key: 'player:pat', rank: 1 }, { key: 'player:zed', rank: 2 }] } });
    w.write('quests/q1', { title: 'Live quest', startsAt: now - 3600e3, endsAt: now + 3600e3,
      live: { standings: [{ key: 'player:pat', rank: 1 }, { key: 'player:zed', rank: 2 }] }, completions: { 'player:pat': now } });
    w.write('questResults/q0_pat', { questId: 'q0', userId: 'pat', title: 'Old quest', rank: 1, winner: 'Pat' });
    w.write('questResults/q0_zed', { questId: 'q0', userId: 'zed', title: 'Old quest', rank: 2, winner: 'Pat' });
    w.write('entries/q1_pat', { questId: 'q1', userId: 'pat', userName: 'Pat', status: 'active' });
    w.write('questEvents/e1', { questId: 'q1', kind: 'marker', userId: 'pat', teamId, timestamp: now });
    w.write('points/p0', { questId: 'q0', playerId: 'pat', teamId, points: 10 });
    w.write('points/p1', { questId: 'q1', playerId: 'pat', teamId, points: 5 });
    w.write('questOutcomes/o0', { questId: 'q0', key: 'player:pat', outcome: 'won', players: ['pat'] });
    w.write('questOutcomes/o1', { questId: 'q2', key: `team:${teamId}`, outcome: 'completed', players: ['pat', 'kim'] });
    w.write('questSteps/q3_pat', { questId: 'q3', key: 'player:pat', playerId: 'pat', steps: {} });
    w.write(`questSteps/q4_${teamId}`, { questId: 'q4', key: `team:${teamId}`, teamId,
      steps: { s1: { assignee: 'pat', assignedBy: 'kim', checkedInBy: 'pat', completedBy: 'pat', completedAt: now }, s2: { released: { from: 'pat', by: 'kim', at: now } } } });
    w.write('invites/i1', { teamId: 'other', fromUserId: 'zed', toUserId: 'pat', status: 'pending' });
    w.write('invites/i2', { teamId: 'other', fromUserId: 'zed', toUserId: 'pat', status: 'declined' });
    w.write('alerts/al1', { type: 'questionable_name', subject: { kind: 'player', id: 'pat' }, detail: 'Pat' });
  });

  test('it needs confirming, a recent sign-in, and isn\'t for organisers or captains with a team', async () => {
    expect((await errorOf(w.identityOp('pat', 'profile.delete', {}))).code).toBe('invalid-argument');
    const stale = await errorOf(w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' }, { token: { authTime: Date.now() - 3600e3 } }));
    expect(stale.details).toEqual({ reason: 'recent-sign-in-required' });
    expect((await errorOf(w.identityOp('olive', 'profile.delete', { confirm: 'DELETE' }))).details).toEqual({ reason: 'organiser' });
    expect((await errorOf(w.identityOp('kim', 'profile.delete', { confirm: 'DELETE' }))).code).toBe('failed-precondition');   // captain of Pat
    expect(w.get('players/pat')).toBeTruthy();
    expect(w.deletedUsers).toEqual([]);
  });

  test('before deleting, they can download their data, with their audit entries unlocked and their key file', async () => {
    const stale = await errorOf(w.piiOp('pat', 'myData.download', {}, { token: { authTime: Date.now() - 3600e3 } }));
    expect(stale.details).toEqual({ reason: 'recent-sign-in-required' });
    ({ data: download } = await w.piiOp('pat', 'myData.download'));
    expect(download.player).toMatchObject({ id: 'pat', name: 'Pat' });
    expect(download.auditEntries.find(e => e.type === 'activity_finish')).toMatchObject({ userName: 'Pat', route: '[[40.7,-74]]', ip: '192.0.2.1' });
    expect(download.keyFile).toMatchObject({ kind: 'patch-quest-audit-key', userId: 'pat', kid: 'player:pat' });
    expect(download.keyFile.privateKey).toMatch(/BEGIN PRIVATE KEY/);
    expect(download).not.toHaveProperty('alerts');
  });

  test('everything of theirs goes, including routes, activities, ledger and invitations; the sign-in account last', async () => {
    expect(await w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' })).toEqual({ deleted: true });

    for (const path of ['players/pat', 'identityPrivate/pat', 'sessions/s1', 'sessions/s1/chunks/000000', 'territories/t-pat',
      'activities/a1', 'ledger/l1', 'conflicts/c1', 'invites/i1', 'invites/i2', 'alerts/al1']) expect(w.get(path), path).toBeUndefined();
    expect(w.deletedUsers).toEqual(['pat']);

    // Their land is released from the team's score, with an anonymous ledger entry
    expect(w.get(`teams/${teamId}`).score).toBe(1);
    expect(w.docs('ledger').find(l => l.reason === 'account_deleted')).toMatchObject({ teamId, delta: -2, userId: null, territoryId: 't-pat' });
  });

  test('other players keep what happened to them, without the deleted player\'s ID', async () => {
    expect(w.get('ledger/l2')).toMatchObject({ userId: 'zed', delta: -1, claimedBy: null });
    expect(w.get('conflicts/c2').actions[0]).toMatchObject({ from: null, areaLost: 1 });
    expect(w.get('runoffs/r1')).toMatchObject({ playerIds: ['zed'], results: { zed: 4 }, teams: { zed: 'blue' }, firstClaimant: 'zed' });
    expect(w.get('activities/a2')).toMatchObject({ userId: 'kim' });
    expect(w.get('territories/t-kim')).toMatchObject({ userId: 'kim' });
    expect(w.get('players/kim').teamId).toBeTruthy();
  });

  test('quests: finished ones keep their results with a former player; live ones drop their points', async () => {
    for (const path of ['questResults/q0_pat', 'entries/q1_pat', 'questEvents/e1', 'points/p0', 'points/p1', 'questOutcomes/o0', 'questSteps/q3_pat']) {
      expect(w.get(path), path).toBeUndefined();
    }
    expect(w.get('quests/q0').final.standings.map(r => r.key)).toEqual(['former', 'player:zed']);
    expect(w.get('questResults/q0_zed')).toMatchObject({ rank: 2, winner: 'A former player' });
    expect(w.get('quests/q1').live.standings.map(r => r.key)).toEqual(['player:zed']);
    expect(w.get('quests/q1').completions).toEqual({});
    // Only the live quest's points come off the team
    expect(w.get(`teams/${teamId}`).questPoints).toBe(25);
    expect(w.get('questOutcomes/o1').players).toEqual(['kim']);
    // The team's step progress stays, without their ID
    const steps = w.get(`questSteps/q4_${teamId}`).steps;
    expect(steps.s1).toMatchObject({ assignee: null, assignedBy: 'kim', checkedInBy: null, completedBy: null, completedAt: now });
    expect(steps.s2.released).toMatchObject({ from: null, by: 'kim' });
    expect(JSON.stringify(w.docs('questSteps'))).not.toContain('pat');
  });

  test('their audit events stay, chained, with only a summary; the server can no longer open them', async () => {
    await w.audit.sealPending();
    const old = w.events().find(e => e.type === 'activity_finish');
    expect(old).toMatchObject({ userId: 'pat', summary: 'Territory claim', detailsRemovedAt: expect.any(Number) });
    expect(old.pii.kid).toBe('player:pat');
    expect(w.get('auditKeys/pat')).toEqual({ deletedAt: expect.any(Number) });
    expect(await w.audit.openPii(old.pii, `events/${old.id}`)).toBeNull();
    expect(await w.audit.exportKey('pat')).toBeNull();
    const deleted = w.events().find(e => e.type === 'account_deleted');
    expect(deleted).toMatchObject({ userId: 'pat', summary: 'Account deleted', pii: null, piiFields: [] });
    // Nothing readable is left about them, and the chain still checks
    expect(JSON.stringify(w.events().filter(e => e.userId === 'pat'))).not.toMatch(/"Pat"|192\.0\.2\.1|40\.7|"teamId"/);
    expect((await verifyChain(w.events())).ok).toBe(true);
  });

  test('organisers can unlock them only with the key file the player sends, with a passkey and a reason', async () => {
    w.write('players/olive', { name: 'Olive' }, true);
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    w.write('stepUpGrants/g1', { uid: 'olive', purpose: 'pii', expiresAt: Date.now() + 5 * 60e3 });
    const open = payload => w.piiOp('olive', 'formerPlayer.open', { grantId: 'g1', reason: 'Player asked us to check a claim', ...payload });
    expect((await errorOf(open({ keyFile: { kind: 'nope' } }))).code).toBe('invalid-argument');
    expect((await errorOf(w.piiOp('pat', 'formerPlayer.open', { keyFile: download.keyFile, grantId: 'g1', reason: 'Checking my own claim' }))).code)
      .toBe('permission-denied');
    const { userId, entries } = await open({ keyFile: download.keyFile });
    expect(userId).toBe('pat');
    const claim = entries.find(e => e.type === 'activity_finish');
    expect(claim).toMatchObject({ summary: 'Territory claim', matchesChain: true, fields: { userName: 'Pat', route: '[[40.7,-74]]' } });
    expect(w.events().find(e => e.type === 'pii_reveal' && e.formerPlayerId === 'pat')).toMatchObject({ userId: 'olive', count: entries.length });
  });
});
