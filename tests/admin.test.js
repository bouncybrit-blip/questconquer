// Organiser tools: alerts (raised by names and security events) and creating or dissolving teams.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;   // when the test accounts signed in

function world() {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault() });
  const ctx = uid => ({ uid, signInProvider: 'password', ip: '192.0.2.1', userAgent: 'Test', token: { authTime: AUTH_TIME } });
  return {
    ...fake, ...server,
    identityOp: (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid)),
    alertOp: (uid, op, payload = {}) => server.alerts.api.handle(op, payload, ctx(uid)),
    alerts: () => fake.docs('alerts'),
    // An organiser who has confirmed with their passkey (stepUp 'organiser')
    organiser: (uid) => {
      fake.write(`admins/${uid}`, {});
      fake.write(`organiserSessions/${uid}`, { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    },
    events: () => fake.docs('events')
  };
}

const errorOf = promise => promise.then(() => null, error => error);

describe('alerts', () => {
  const w = world();

  beforeAll(() => {
    w.organiser('olive');
    for (const id of ['olive', 'pat', 'sam']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
  });

  test('a cheeky but allowed nickname is accepted and raises one alert', async () => {
    expect(await w.identityOp('pat', 'profile.setNickname', { name: 'Big Bum Bags' })).toEqual({ name: 'Big Bum Bags' });
    expect(await w.identityOp('pat', 'profile.setNickname', { name: 'Big Bum Bags' })).toEqual({ name: 'Big Bum Bags' });
    const alerts = w.alerts().filter(a => a.type === 'questionable_name');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'info', title: 'Questionable nickname', detail: 'Big Bum Bags', subject: { kind: 'player', id: 'pat' }, status: 'open' });
  });

  test('a clean nickname raises nothing; a cheeky team name raises a team alert', async () => {
    const before = w.alerts().length;
    await w.identityOp('sam', 'profile.setNickname', { name: 'Trail Blazer' });
    expect(w.alerts()).toHaveLength(before);
    const { teamId } = await w.identityOp('sam', 'team.create', { name: 'Big Balls of Fire' });
    expect(w.alerts().find(a => a.subject && a.subject.id === teamId)).toMatchObject({ title: 'Questionable team name', subject: { kind: 'team' } });
  });

  test('security events raise alerts; repeats count up instead of piling up', async () => {
    await w.changes.record('admins', 'mallory', null, {}, { authType: 'unknown', authId: null });
    await w.changes.record('admins', 'mallory', null, {}, { authType: 'unknown', authId: null });
    const granted = w.alerts().filter(a => a.type === 'admin_granted');
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({ severity: 'critical', count: 2, subject: { kind: 'player', id: 'mallory' } });
    expect(granted[0].eventId).toBeTruthy();
  });

  test('a quest saved with wording that breaks the rules raises an alert; a cheeky one an info alert', async () => {
    await w.changes.record('quests', 'q9', null, { title: 'Take the titties', startsAt: 1, endsAt: 2 }, { authType: 'authenticated', authId: 'olive' });
    await w.changes.record('quests', 'q8', null, { title: 'Big Balls of Fire 5k', startsAt: 1, endsAt: 2 }, { authType: 'authenticated', authId: 'olive' });
    expect(w.alerts().find(a => a.subject && a.subject.id === 'q9')).toMatchObject({ type: 'inappropriate_quest_text', severity: 'warning', detail: 'Take the titties', subject: { kind: 'quest' } });
    expect(w.alerts().find(a => a.subject && a.subject.id === 'q8')).toMatchObject({ type: 'questionable_quest_text', severity: 'info' });
  });

  test('organisers acknowledge and resolve alerts, with notes, audited; a repeat reopens a resolved alert', async () => {
    const alert = w.alerts().find(a => a.type === 'admin_granted');
    expect((await errorOf(w.alertOp('pat', 'alert.update', { id: alert.id, status: 'resolved' }))).code).toBe('permission-denied');
    await w.alertOp('olive', 'alert.update', { id: alert.id, status: 'acknowledged' });
    await w.alertOp('olive', 'alert.update', { id: alert.id, status: 'resolved', note: 'Expected: new organiser' });
    const resolved = w.get(`alerts/${alert.id}`);
    expect(resolved.status).toBe('resolved');
    expect(resolved.history.map(h => h.status)).toEqual(['acknowledged', 'resolved']);
    expect(resolved.history[1]).toMatchObject({ by: 'olive', note: 'Expected: new organiser' });
    expect(w.events().filter(e => e.type === 'alert_update')).toHaveLength(2);

    await w.changes.record('admins', 'mallory', null, {}, { authType: 'unknown', authId: null });
    expect(w.get(`alerts/${alert.id}`)).toMatchObject({ status: 'open', count: 3 });
  });
});

describe('organisers create and dissolve teams', () => {
  const w = world();
  let blue;

  beforeAll(async () => {
    w.organiser('olive');
    for (const id of ['olive', 'pat', 'sam', 'kim']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    ({ teamId: blue } = await w.identityOp('kim', 'team.create', { name: 'Blue Bikers' }));
    await w.identityOp('pat', 'team.join', { teamId: blue });
  });

  test('only organisers; names follow the rules; invite-only teams need a captain', async () => {
    expect((await errorOf(w.identityOp('pat', 'team.adminCreate', { name: 'Green Walkers' }))).code).toBe('permission-denied');
    expect((await errorOf(w.identityOp('olive', 'team.adminCreate', { name: 'Big Dick Energy' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('olive', 'team.adminCreate', { name: 'Blue bikers' }))).code).toBe('already-exists');
    expect((await errorOf(w.identityOp('olive', 'team.adminCreate', { name: 'Green Walkers', joinPolicy: 'invite' }))).code).toBe('invalid-argument');
  });

  test('a team with a chosen captain: they move from their old team and lead the new one', async () => {
    const { teamId } = await w.identityOp('olive', 'team.adminCreate', { name: 'Red Runners', joinPolicy: 'invite', captainId: 'pat' });
    expect(w.get(`teams/${teamId}`)).toMatchObject({ captainId: 'pat', joinPolicy: 'invite', createdBy: 'olive' });
    expect(w.get('players/pat').teamId).toBe(teamId);
    expect(w.events().find(e => e.type === 'team_create' && e.newTeamId === teamId)).toMatchObject({ userId: 'olive', byOrganiser: true, captainId: 'pat' });
  });

  test('a team without a captain: the first player to join leads it', async () => {
    const { teamId } = await w.identityOp('olive', 'team.adminCreate', { name: 'Green Walkers' });
    expect(w.get(`teams/${teamId}`).captainId).toBe(null);
    await w.identityOp('sam', 'team.join', { teamId });
    expect(w.get(`teams/${teamId}`).captainId).toBe('sam');
  });

  test('dissolving a team removes every member and records the reason', async () => {
    expect((await errorOf(w.identityOp('pat', 'team.adminDissolve', { teamId: blue }))).code).toBe('permission-denied');
    await w.identityOp('olive', 'team.adminDissolve', { teamId: blue, reason: 'Inactive for a month' });
    expect(w.get(`teams/${blue}`).dissolved).toBe(true);
    expect(w.get('players/kim').teamId).toBe(null);
    expect(w.events().find(e => e.type === 'team_admin_dissolve')).toMatchObject({ userId: 'olive', dissolvedTeamId: blue, reason: 'Inactive for a month', severity: 'high' });
  });
});
