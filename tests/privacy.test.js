// Location privacy: in a public game about places, each player decides how much of where and when
// they play others can see. Privacy zones keep land near home off the map; "questing now" is shown
// by name only as the player chooses; what every player reads holds IDs and scores, not times or devices.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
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
    events: () => fake.docs('events')
  };
}

const errorOf = promise => promise.then(() => null, error => error);

// A walked 1.2 km square from (x0, 0), at 5 km/h, finished an hour ago
function recordLoop(w, id, userId, x0 = 0) {
  const corners = [[x0, 0], [x0 + 1.2, 0], [x0 + 1.2, 1.2], [x0, 1.2], [x0, 0]];
  const pts = [];
  const ts = [];
  let t = Date.now() - 2 * H;
  for (let i = 0; i < corners.length - 1; i++) {
    const [ax, ay] = corners[i];
    const [bx, by] = corners[i + 1];
    for (let k = 0; k < 60; k++) {
      pts.push(at(ax + (bx - ax) * k / 60, ay + (by - ay) * k / 60));
      ts.push(t);
      t += 1.2 / 60 / 5 * H;
    }
  }
  pts.push(at(x0, 0));
  ts.push(t);
  w.write(`sessions/${id}`, { userId, status: 'finished', mode: 'gps', startedAt: ts[0], finishedAt: ts[ts.length - 1], pointCount: pts.length });
  w.write(`sessions/${id}/chunks/000000`, { seq: 0, lat: pts.map(p => p[0]), lng: pts.map(p => p[1]), t: ts });
  return w.territory.processSession(id);
}

describe('privacy zones', () => {
  const w = world();
  let teamId;

  beforeAll(async () => {
    for (const id of ['pat', 'kim']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    ({ teamId } = await w.identityOp('pat', 'team.create', { name: 'Red Runners' }));
  });

  test('a player sets up to three zones of 100 to 500 m; only the count goes in the audit log', async () => {
    const home = at(0, 0);
    expect((await errorOf(w.identityOp('pat', 'privacy.setZones', { zones: [{ lat: 95, lng: 0, radiusM: 200 }] }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('pat', 'privacy.setZones', { zones: [{ lat: home[0], lng: home[1], radiusM: 5000 }] }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('pat', 'privacy.setZones', { zones: [{ lat: home[0], lng: home[1], radiusM: 90 }] }))).code).toBe('invalid-argument');
    expect((await w.identityOp('pat', 'privacy.setZones', { zones: [{ lat: home[0], lng: home[1], radiusM: 270 }] })).zones[0].radiusM).toBe(270);
    const four = Array.from({ length: 4 }, () => ({ lat: home[0], lng: home[1], radiusM: 200 }));
    expect((await errorOf(w.identityOp('pat', 'privacy.setZones', { zones: four }))).code).toBe('invalid-argument');

    const { zones } = await w.identityOp('pat', 'privacy.setZones', { zones: [{ lat: home[0], lng: home[1], radiusM: 300, label: 'Home' }] });
    expect(zones).toEqual([{ lat: home[0], lng: home[1], radiusM: 300, label: 'Home' }]);
    expect((await w.identityOp('pat', 'privacy.zones')).zones).toEqual(zones);
    expect((await w.identityOp('kim', 'privacy.zones')).zones).toEqual([]);   // each player's own
    const event = w.events().find(e => e.type === 'privacy_zones_change');
    expect(event).toMatchObject({ userId: 'pat', zones: 1 });
    expect(JSON.stringify(event)).not.toContain(String(home[0]));
  });

  test('land claimed inside a zone counts for the player and team, but isn\'t on the map', async () => {
    const scoreBefore = w.get(`teams/${teamId}`).score || 0;
    await recordLoop(w, 'run1', 'pat');
    const result = w.get('sessions/run1').result;
    expect(result.result).toBe('claimed');
    expect(result.privateArea).toBeGreaterThan(0.05);

    const [privateLand] = w.docs('privateLand');
    expect(privateLand).toMatchObject({ userId: 'pat', teamId });
    expect(w.get('players/pat').privateLandKm2).toBeCloseTo(result.privateArea, 6);
    const shown = w.docs('territories').filter(t => t.userId === 'pat').reduce((sum, t) => sum + t.area, 0);
    expect(w.get(`teams/${teamId}`).score - scoreBefore).toBeCloseTo(shown + result.privateArea, 6);
    expect(w.docs('ledger').find(e => e.reason === 'private_gain')).toMatchObject({ userId: 'pat', teamId, territoryId: null });

    // The organisers' review shows how much, not where
    const file = await w.territory.playerFile('pat');
    expect(file.land.privateAreaKm2).toBeCloseTo(result.privateArea, 6);
  });

  test('another player\'s claim there is unaffected by Pat\'s zone', async () => {
    await recordLoop(w, 'run2', 'kim', 0.4);
    expect(w.get('sessions/run2').result.privateArea || 0).toBe(0);
    expect(w.docs('privateLand').filter(p => p.userId === 'kim')).toHaveLength(0);
  });

  test('deleting the account removes the zones and private land, and takes it off the team\'s score', async () => {
    w.write('players/kim', { teamId: null }, true);
    await w.identityOp('pat', 'team.leave');   // a lone captain leaving dissolves the team
    const score = w.get(`teams/${teamId}`).score;
    const privateArea = w.get('players/pat').privateLandKm2;
    const shown = w.docs('territories').filter(t => t.userId === 'pat').reduce((sum, t) => sum + t.area, 0);
    await w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' });
    expect(w.get('privacyZones/pat')).toBeUndefined();
    expect(w.docs('privateLand').filter(p => p.userId === 'pat')).toHaveLength(0);
    expect(w.docs('claimRecords').filter(r => r.userId === 'pat' || r.claimedBy === 'pat')).toHaveLength(0);
    expect(w.get(`teams/${teamId}`).score).toBeCloseTo(score - shown - privateArea, 6);
  });
});

describe('questing now', () => {
  const w = world();

  beforeAll(async () => {
    for (const id of ['pat', 'kim', 'lee']) w.write(`players/${id}`, { name: id });
    const { teamId } = await w.identityOp('pat', 'team.create', { name: 'Red Runners' });
    await w.identityOp('kim', 'team.join', { teamId });
  });

  const outNow = () => Object.keys((w.get('stats/questing') || {}).active || {}).length;

  test('by default nobody sees a player\'s name: they only count towards how many are out', async () => {
    await w.identityOp('pat', 'presence.update', { active: true, mode: 'gps', startedAt: 1000 });
    expect(w.get('presence/pat')).toBeUndefined();
    expect(outNow()).toBe(1);
    // The count's key isn't the player's ID, and is the same through one activity
    const [key] = Object.keys(w.get('stats/questing').active);
    expect(key).not.toContain('pat');
    await w.identityOp('pat', 'presence.update', { active: true, mode: 'gps', startedAt: 1000 });
    expect(Object.keys(w.get('stats/questing').active)).toEqual([key]);
  });

  test('a player can choose to be shown to their team or everyone, and stops being shown when they stop', async () => {
    expect((await errorOf(w.identityOp('pat', 'presence.setVisibility', { visibility: 'world' }))).code).toBe('invalid-argument');
    await w.identityOp('pat', 'presence.setVisibility', { visibility: 'team' });
    await w.identityOp('pat', 'presence.update', { active: true, mode: 'gps', startedAt: 1000 });
    expect(w.get('presence/pat')).toMatchObject({ visibility: 'team', teamId: w.get('players/pat').teamId, activeSince: 1000 });
    await w.identityOp('kim', 'presence.update', { active: true, mode: 'gps', startedAt: 2000 });
    expect(outNow()).toBe(2);

    await w.identityOp('pat', 'presence.update', { active: false });
    expect(w.get('presence/pat')).toBeUndefined();
    expect(outNow()).toBe(1);
  });

  test('switching back to nobody removes the name at once', async () => {
    await w.identityOp('lee', 'presence.setVisibility', { visibility: 'everyone' });
    await w.identityOp('lee', 'presence.update', { active: true, mode: 'gps', startedAt: 3000 });
    expect(w.get('presence/lee')).toMatchObject({ visibility: 'everyone' });
    await w.identityOp('lee', 'presence.setVisibility', { visibility: 'nobody' });
    expect(w.get('presence/lee')).toBeUndefined();
  });
});

describe('migrating stored records', () => {
  test('old territories, activities, quest events and players lose what other players shouldn\'t see, once', async () => {
    const w = world();
    w.write('territories/t1', { userId: 'pat', userName: 'Pat', teamId: 'red', area: 1, geometry: '{}', startTime: 5, sessionId: 's1', deviceId: 'd1', signature: 'verified', createdAt: '2026-10-01T10:00:00.000Z', mode: 'gps' });
    w.write('activities/a1', { userId: 'pat', userName: 'Pat', distanceKm: 5, timestamp: 10, startTime: 5, durationS: 600, sessionId: 's1', deviceId: 'd1', signature: 'verified' });
    w.write('questEvents/e1', { questId: 'q1', userId: 'pat', timestamp: 7, sessionId: 's1', deviceId: 'd1' });
    w.write('players/pat', { name: 'Pat', activeSince: 1, activeMode: 'gps', lastActiveAt: 2 });

    const first = await w.migrations.run();
    expect(first['privacy-1'].changed).toBe(4);
    expect(w.get('territories/t1')).toEqual({ userId: 'pat', teamId: 'red', area: 1, geometry: '{}', timestamp: Date.parse('2026-10-01T10:00:00.000Z') });
    expect(w.get('claimRecords/legacy-t1')).toMatchObject({ territoryId: 't1', userId: 'pat', sessionId: 's1', deviceId: 'd1', signature: 'verified', startedAt: 5 });
    expect(w.get('activities/a1')).toEqual({ userId: 'pat', distanceKm: 5, timestamp: 10 });
    expect(w.get('questEvents/e1')).toEqual({ questId: 'q1', userId: 'pat', timestamp: 7 });
    expect(w.get('players/pat')).toEqual({ name: 'Pat' });

    expect(await w.migrations.run()).toEqual({});
  });
});

describe('last visit', () => {
  test('check-in returns the previous visit, kept where only the server reads it', async () => {
    const w = world();
    w.write('players/pat', { name: 'Pat' });
    expect((await w.identityOp('pat', 'profile.checkIn')).previousVisitAt).toBe(null);
    const first = w.get('visits/pat').lastVisitAt;
    expect((await w.identityOp('pat', 'profile.checkIn')).previousVisitAt).toBe(first);
    expect(w.get('players/pat')).not.toHaveProperty('lastVisitAt');
  });
});
