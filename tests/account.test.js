// Deleting an account (App Store rule 5.1.1(v), and players' right to leave): what goes, what stays.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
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
    events: () => fake.docs('events')
  };
}

const errorOf = promise => promise.then(() => null, error => error);

describe('a player deletes their account', () => {
  const w = world();

  beforeAll(async () => {
    w.write('admins/olive', {});
    for (const id of ['olive', 'kim', 'pat']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    await w.identityOp('kim', 'profile.checkIn');
    await w.identityOp('pat', 'profile.checkIn');
    const { teamId } = await w.identityOp('kim', 'team.create', { name: 'Red Runners' });
    await w.identityOp('pat', 'team.join', { teamId });
    w.write(`teams/${teamId}`, { score: 3 }, true);

    w.write('territories/t-pat', { userId: 'pat', userName: 'Pat', teamId, area: 2 });
    w.write('territories/t-kim', { userId: 'kim', userName: 'Kim', teamId, area: 1 });
    w.write('sessions/s1', { userId: 'pat', status: 'done' });
    w.write('sessions/s1/chunks/000000', { seq: 0, lat: [1], lng: [2], t: [3] });
    w.write('activities/a1', { userId: 'pat', userName: 'Pat', distanceKm: 5 });
    w.write('ledger/l1', { userId: 'pat', userName: 'Pat', teamId, delta: 2 });
    w.write('entries/q1_pat', { questId: 'q1', userId: 'pat', userName: 'Pat', status: 'active' });
    w.write('questResults/q0_pat', { questId: 'q0', userId: 'pat', title: 'Old quest' });
    w.write('points/p1', { questId: 'q0', playerId: 'pat', points: 10 });
    w.write('invites/i1', { teamId: 'other', fromUserId: 'zed', toUserId: 'pat', status: 'pending' });
  });

  test('it needs DELETE typed, a recent sign-in, and isn\'t for organisers or captains with a team', async () => {
    expect((await errorOf(w.identityOp('pat', 'profile.delete', {}))).code).toBe('invalid-argument');
    const stale = await errorOf(w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' }, { token: { authTime: Date.now() - 3600e3 } }));
    expect(stale.details).toEqual({ reason: 'recent-sign-in-required' });
    expect((await errorOf(w.identityOp('olive', 'profile.delete', { confirm: 'DELETE' }))).details).toEqual({ reason: 'organiser' });
    expect((await errorOf(w.identityOp('kim', 'profile.delete', { confirm: 'DELETE' }))).code).toBe('failed-precondition');   // captain of Pat
    expect(w.get('players/pat')).toBeTruthy();
    expect(w.deletedUsers).toEqual([]);
  });

  test('their profile, private data, routes, land, results and invitations go; the sign-in account last', async () => {
    const teamId = w.get('players/kim').teamId;
    expect(await w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' })).toEqual({ deleted: true });

    expect(w.get('players/pat')).toBeUndefined();
    expect(w.get('identityPrivate/pat')).toBeUndefined();
    expect(w.get('sessions/s1')).toBeUndefined();
    expect(w.get('sessions/s1/chunks/000000')).toBeUndefined();
    expect(w.get('territories/t-pat')).toBeUndefined();
    expect(w.get('questResults/q0_pat')).toBeUndefined();
    expect(w.get('invites/i1').status).toBe('cancelled');
    expect(w.deletedUsers).toEqual(['pat']);

    // Their land is released from the team's score, with a ledger entry
    expect(w.get(`teams/${teamId}`).score).toBe(1);
    expect(w.docs('ledger').find(l => l.reason === 'account_deleted')).toMatchObject({ teamId, delta: -2, userId: null, territoryId: 't-pat' });
  });

  test('history other players depend on stays, without their nickname; teammates are untouched', async () => {
    expect(w.get('activities/a1')).toMatchObject({ userId: 'pat', distanceKm: 5 });
    expect(w.get('activities/a1')).not.toHaveProperty('userName');
    expect(w.get('ledger/l1')).toMatchObject({ delta: 2 });
    expect(w.get('ledger/l1')).not.toHaveProperty('userName');
    expect(w.get('entries/q1_pat')).toMatchObject({ status: 'withdrawn', userName: null });
    expect(w.get('points/p1')).toMatchObject({ points: 10 });
    expect(w.get('territories/t-kim')).toMatchObject({ userId: 'kim' });
    expect(w.get('players/kim').teamId).toBeTruthy();
  });

  test('the deletion is audited', async () => {
    expect(w.events().find(e => e.type === 'account_deleted')).toMatchObject({ userId: 'pat', userName: 'Pat', source: 'server' });
  });
});
