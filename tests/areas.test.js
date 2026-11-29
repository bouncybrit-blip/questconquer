// Areas (sets of zip codes): who can sign up, and where an organiser limited to areas can set up
// quests. Players play anywhere either way.

import { describe, test, expect, beforeEach } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { cleanZip, parseZips } from '@questconquer/platform';
import { spyHuntSteps, placesOf } from '@questconquer/quest-engine';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;
const errorOf = promise => promise.then(() => null, error => error);
const DAY = 24 * 3600e3;

// A stand-in for the Census map: south of latitude 41 is zip 10001, north of it 12401
const zipAt = p => (p.lat < 41 ? '10001' : '12401');
function fakeZipLookup() {
  const calls = [];
  return {
    calls,
    async touching({ points = [], polygons = [] }) {
      calls.push({ points, polygons });
      const vertices = polygons.flatMap(g => (g.type === 'Feature' ? g.geometry : g).coordinates.flat()).map(([lng, lat]) => ({ lat, lng }));
      return new Set([...points, ...vertices].map(zipAt));
    }
  };
}

function world() {
  const fake = createFakeFirestore();
  const vault = createLocalVault();
  const zipLookup = fakeZipLookup();
  const authAdmin = {
    getUser: async uid => ({ uid, metadata: {}, providerData: [], emailVerified: true }),
    deleteUser: async () => {}
  };
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault, webauthn: fakeWebauthn, authAdmin, zipLookup });
  const ctx = uid => ({ uid, signInProvider: 'password', ip: '192.0.2.1', userAgent: 'Test', origin: ORIGIN, token: { authTime: AUTH_TIME, email: `${uid}@example.com` } });
  const organiser = (uid, roles) => {
    fake.write(`players/${uid}`, { name: uid });
    fake.write(`admins/${uid}`, roles ? { roles } : {});
    fake.write(`passkeys/key-${uid}`, { uid, publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    fake.write(`organiserSessions/${uid}`, { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  };
  const identityOp = (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid));
  organiser('sue');                          // super admin
  organiser('sam', ['settingsadmin']);
  organiser('quinn', ['questadmin']);
  return {
    ...fake, ...server, vault, zipLookup, identityOp, organiser,
    questOp: (uid, op, payload = {}) => server.quests.api.handle(op, payload, ctx(uid)),
    piiOp: (uid, op, payload = {}) => server.audit.piiApi.handle(op, payload, ctx(uid)),
    async passkey(uid, purpose, target) {
      const { challengeId, options } = await identityOp(uid, 'stepUp.options', { purpose, target });
      return (await identityOp(uid, 'stepUp.verify', { challengeId, purpose, response: { id: `key-${uid}`, challenge: options.challenge } })).grantId;
    }
  };
}

const quest = extra => ({
  title: 'Harbour markers', metric: 'markers', goal: { kind: 'leaderboard' },
  startsAt: Date.now() + DAY, endsAt: Date.now() + 2 * DAY, ...extra
});
const marker = (lat, lng) => ({ lat, lng, radiusM: 40, name: '' });

test('zip codes: what a player types, and a pasted list', () => {
  expect(cleanZip(' 10001 ')).toBe('10001');
  expect(cleanZip('10001-1234')).toBe('10001');
  expect(cleanZip('1000')).toBeNull();
  expect(cleanZip('SW1A 1AA')).toBeNull();
  expect(parseZips('10002, 10001 10001;x 12401-0001')).toEqual({ zips: ['10001', '10002', '12401'], bad: ['x'] });
});

test('a quest\'s places: flags, markers, its area and its steps\' places', () => {
  const area = JSON.stringify({ type: 'Polygon', coordinates: [[[-74, 40.7], [-73.9, 40.7], [-73.9, 40.8], [-74, 40.7]]] });
  const { steps, secrets } = spyHuntSteps([marker(41.5, -74)]);
  const places = placesOf({ map: { flags: [{ lat: 40.7, lng: -74 }], markers: [marker(40.8, -73.9)], area } }, secrets);
  expect(places.points).toEqual([{ lat: 40.7, lng: -74 }, { lat: 40.8, lng: -73.9 }, { lat: 41.5, lng: -74 }, { lat: 41.5, lng: -74 }]);
  expect(places.polygons).toHaveLength(1);
  expect(steps).toHaveLength(1);
});

describe('signing up with a zip code', () => {
  let w;
  beforeEach(() => { w = world(); });

  test('a new account is held until it gives its zip code; anyone can sign up when there\'s no limit', async () => {
    expect(await w.identityOp('nia', 'account.status')).toMatchObject({ suspended: false, signingUp: true });
    expect(await w.identityOp('nia', 'profile.checkIn')).toMatchObject({ signingUp: true, zipNeeded: true });
    expect(w.get('signupHolds/nia')).toBeDefined();
    expect(w.get('players/nia')).toBeUndefined();
    // Nothing else works yet
    expect((await errorOf(w.identityOp('nia', 'team.create', { name: 'Early Birds' }))).details).toEqual({ reason: 'signup-needed' });
    expect((await errorOf(w.identityOp('nia', 'profile.setZip', { zip: 'nope' }))).code).toBe('invalid-argument');

    expect(await w.identityOp('nia', 'profile.setZip', { zip: '90210' })).toEqual({ joined: true });
    expect(w.get('signupHolds/nia')).toBeUndefined();
    expect(w.get('players/nia').joinedAt).toBeGreaterThan(0);
    expect(await w.identityOp('nia', 'account.status')).toMatchObject({ signingUp: false });
    expect(await w.identityOp('nia', 'team.create', { name: 'Early Birds' })).toHaveProperty('teamId');
    // Signing in again: nothing more to give
    expect(await w.identityOp('nia', 'profile.checkIn')).toMatchObject({ signingUp: false, zipNeeded: false });

    // The zip code is sealed with the private details, and in the audit log
    const stored = w.get('identityPrivate/nia');
    expect(JSON.stringify(stored)).not.toContain('90210');
    expect(await w.vault.open(stored.zip, 'identityPrivate/nia/zip')).toEqual({ zipCode: '90210' });
    expect(stored.pii).toBeDefined();   // the sign-in details are still there
    const signup = w.docs('events').find(e => e.type === 'signup' && e.userId === 'nia');
    expect(signup).toMatchObject({ summary: 'Signed up' });
    expect(JSON.stringify(signup)).not.toContain('90210');
  });

  test('limited to areas: only their zip codes can sign up; players already in keep playing whatever theirs is', async () => {
    w.write('players/old', { name: 'Old timer' });
    await w.identityOp('old', 'profile.checkIn');
    const { areaId } = await w.identityOp('sam', 'area.save', { name: 'New York launch', zips: '10001 10002' });
    w.write('settings/game', { signupLimit: { areaIds: [areaId] } });

    await w.identityOp('nia', 'profile.checkIn');
    const closed = await errorOf(w.identityOp('nia', 'profile.setZip', { zip: '12401' }));
    expect(closed.details).toEqual({ reason: 'area-not-open' });
    expect(w.get('signupHolds/nia')).toBeDefined();
    expect(w.docs('events').find(e => e.type === 'signup_refused')).toMatchObject({ userId: 'nia', summary: 'Sign-up not open in their area' });
    expect(await w.identityOp('nia', 'profile.setZip', { zip: '10002' })).toEqual({ joined: true });

    // A player from before zip codes is asked for one, and can give any
    expect(await w.identityOp('old', 'profile.checkIn')).toMatchObject({ signingUp: false, zipNeeded: true });
    expect(await w.identityOp('old', 'profile.setZip', { zip: '12401' })).toEqual({ joined: false });
    expect(w.docs('events').find(e => e.type === 'zip_change' && e.userId === 'old')).toBeDefined();
    // So can anyone changing theirs later
    expect(await w.identityOp('nia', 'profile.setZip', { zip: '12401' })).toEqual({ joined: false });
  });

  test('a held account can delete itself', async () => {
    await w.identityOp('nia', 'profile.checkIn');
    expect(await w.identityOp('nia', 'profile.delete', { confirm: 'DELETE' })).toEqual({ deleted: true });
    expect(w.get('signupHolds/nia')).toBeUndefined();
    expect(w.get('identityPrivate/nia')).toBeUndefined();
  });

  test('the player\'s download and organisers\' reveal include the zip code', async () => {
    await w.identityOp('nia', 'profile.checkIn');
    await w.identityOp('nia', 'profile.setZip', { zip: '10001' });
    const { data } = await w.piiOp('nia', 'myData.download');
    expect(data.account).toMatchObject({ zipCode: '10001', email: 'nia@example.com' });
    const grantId = await w.passkey('sue', 'pii');
    const { fields } = await w.piiOp('sue', 'reveal', { playerId: 'nia', grantId, reason: 'Checking a sign-up' });
    expect(fields).toMatchObject({ zipCode: '10001' });
  });

  test('skipping the check-in doesn\'t get round the limit: giving a zip code first, or calling anything else', async () => {
    const { areaId } = await w.identityOp('sam', 'area.save', { name: 'New York launch', zips: '10001' });
    w.write('settings/game', { signupLimit: { areaIds: [areaId] } });
    // A zip code first, from outside the areas: still signing up, so refused
    expect((await errorOf(w.identityOp('nia', 'profile.setZip', { zip: '12401' }))).details).toEqual({ reason: 'area-not-open' });
    expect(w.get('identityPrivate/nia')).toBeUndefined();
    expect(await w.identityOp('nia', 'profile.checkIn')).toMatchObject({ signingUp: true });
    // Anything else first: refused, and no public record made
    expect((await errorOf(w.identityOp('ned', 'profile.setNickname', { name: 'Sneaky Fox' }))).details).toEqual({ reason: 'signup-needed' });
    expect((await errorOf(w.questOp('ned', 'entry.enter', { questId: 'q1' }))).details).toEqual({ reason: 'signup-needed' });
    expect(w.get('players/ned')).toBeUndefined();
    expect(await w.identityOp('ned', 'account.status')).toMatchObject({ signingUp: true });
    // A zip code inside the areas, without ever checking in: that's signing up
    expect(await w.identityOp('ned', 'profile.setZip', { zip: '10001' })).toEqual({ joined: true });
    expect(w.get('players/ned').joinedAt).toBeGreaterThan(0);
    expect(await w.identityOp('ned', 'profile.setNickname', { name: 'Sneaky Fox' })).toEqual({ name: 'Sneaky Fox' });
  });

  test('a player who has joined is never held again (a hold left over from before is lifted)', async () => {
    await w.identityOp('nia', 'profile.checkIn');
    await w.identityOp('nia', 'profile.setZip', { zip: '10001' });
    w.write('signupHolds/nia', { createdAt: Date.now() });   // e.g. a check-in that raced the zip code
    expect(await w.identityOp('nia', 'profile.checkIn')).toMatchObject({ signingUp: false });
    expect(w.get('signupHolds/nia')).toBeUndefined();
  });

  test('a held account can download its data', async () => {
    await w.identityOp('nia', 'profile.checkIn');
    const { data } = await w.piiOp('nia', 'myData.download');
    expect(data.account).toMatchObject({ email: 'nia@example.com' });
    expect(data.player).toBeNull();
  });

  test('the server announces its writes to holds and areas; anything else is a direct database change', async () => {
    const noted = id => w.get(`changeIntents/${id}`);
    await w.identityOp('nia', 'profile.checkIn');
    expect(noted('signupHolds_nia')).toBeTruthy();
    const { areaId } = await w.identityOp('sam', 'area.save', { name: 'New York launch', zips: '10001' });
    expect(noted(`areas_${areaId}`)).toBeTruthy();
    const server = { authType: 'service_account', authId: 'game@example.iam' };
    await w.changes.record('signupHolds', 'nia', null, { createdAt: 1 }, server);
    expect(w.docs('events').find(e => e.collection === 'signupHolds')).toMatchObject({ type: 'server_record_change' });
    // A hold deleted in the console: logged as a direct change, with a high severity
    await w.changes.record('signupHolds', 'ned', { createdAt: 1 }, null, { authType: 'unknown' });
    expect(w.docs('events').find(e => e.collection === 'signupHolds' && e.docId === 'ned')).toMatchObject({ type: 'direct_db_change', severity: 'high' });
  });
});

describe('areas', () => {
  let w;
  beforeEach(() => { w = world(); });

  test('settings admins make them; zip codes are checked; one in use can\'t be deleted', async () => {
    expect((await errorOf(w.identityOp('quinn', 'area.save', { name: 'Mine', zips: ['10001'] }))).details).toMatchObject({ reason: 'organiser-level' });
    expect((await errorOf(w.identityOp('sam', 'area.save', { name: 'Bad', zips: '10001 abc' }))).message).toContain('abc');
    expect((await errorOf(w.identityOp('sam', 'area.save', { name: '', zips: '10001' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('sam', 'area.save', { name: 'Empty', zips: '' }))).code).toBe('invalid-argument');

    const { areaId } = await w.identityOp('sam', 'area.save', { name: 'New York launch', zips: ['10002', '10001', '10001'] });
    expect(w.get(`areas/${areaId}`)).toMatchObject({ name: 'New York launch', zips: ['10001', '10002'], createdBy: 'sam' });
    await w.identityOp('sam', 'area.save', { areaId, name: 'New York launch', zips: '10001 10003' });
    expect(w.docs('events').find(e => e.type === 'area_changed')).toMatchObject({ areaId, zips: 2, added: 1, removed: 1 });

    w.write('settings/game', { signupLimit: { areaIds: [areaId] } });
    expect((await errorOf(w.identityOp('sam', 'area.remove', { areaId }))).details).toEqual({ reason: 'area-in-use' });
    w.write('settings/game', { signupLimit: { areaIds: [] } });
    w.write('admins/quinn', { areaIds: [areaId] }, true);
    expect((await errorOf(w.identityOp('sam', 'area.remove', { areaId }))).details).toEqual({ reason: 'area-in-use' });
    w.write('admins/quinn', { areaIds: [] }, true);
    expect(await w.identityOp('sam', 'area.remove', { areaId })).toEqual({ removed: true });
    expect(w.get(`areas/${areaId}`)).toBeUndefined();
  });

  test('super admins limit an organiser to areas (not another super admin)', async () => {
    const { areaId } = await w.identityOp('sam', 'area.save', { name: 'New York launch', zips: '10001' });
    const grantId = await w.passkey('sue', 'account', 'quinn');
    expect(await w.identityOp('sue', 'organiser.set', { playerId: 'quinn', roles: ['questadmin'], areaIds: [areaId], grantId, reason: 'Runs the city quests' }))
      .toEqual({ roles: ['questadmin'], areaIds: [areaId] });
    expect(w.docs('events').find(e => e.type === 'admin_changed')).toMatchObject({ areaIds: [areaId], previousAreaIds: [] });
    expect((await w.identityOp('quinn', 'organiser.status')).areas).toEqual({ areaIds: [areaId], names: ['New York launch'] });
    expect((await w.identityOp('sue', 'organiser.status')).areas).toBeNull();

    const again = await w.passkey('sue', 'account', 'quinn');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'quinn', roles: ['superadmin'], areaIds: [areaId], grantId: again, reason: 'Runs the city quests' }))).message)
      .toContain('super admin works everywhere');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'quinn', roles: ['questadmin'], areaIds: ['gone'], grantId: again, reason: 'Runs the city quests' }))).code)
      .toBe('invalid-argument');
  });
});

describe('quests from an organiser limited to areas', () => {
  let w;
  let areaId;
  beforeEach(async () => {
    w = world();
    ({ areaId } = await w.identityOp('sam', 'area.save', { name: 'New York launch', zips: '10001' }));
    w.write('admins/quinn', { areaIds: [areaId] }, true);
  });

  test('inside their zip codes they publish, save, end and delete; outside, or nowhere on the map, they can\'t', async () => {
    const { questId } = await w.questOp('quinn', 'quest.save', { quest: quest({ map: { markers: [marker(40.7, -74)] } }) });
    expect(w.get(`quests/${questId}`)).toMatchObject({ title: 'Harbour markers', createdBy: 'quinn' });
    expect(w.docs('events').find(e => e.type === 'quest_published')).toMatchObject({ userId: 'quinn', questId });

    const outside = await errorOf(w.questOp('quinn', 'quest.save', { quest: quest({ map: { markers: [marker(40.7, -74), marker(41.5, -74)] } }) }));
    expect(outside.details).toEqual({ reason: 'outside-areas', outside: ['12401'] });
    expect(outside.message).toContain('New York launch');
    const area = JSON.stringify({ type: 'Polygon', coordinates: [[[-74, 40.7], [-74, 41.5], [-73.9, 40.7], [-74, 40.7]]] });
    expect((await errorOf(w.questOp('quinn', 'quest.save', { quest: quest({ metric: 'areaGained', map: { area } }) }))).details).toMatchObject({ reason: 'outside-areas' });
    expect((await errorOf(w.questOp('quinn', 'quest.save', { quest: quest({ metric: 'distance' }) }))).message).toContain('put this one on the map');

    await w.questOp('quinn', 'quest.save', { questId, quest: quest({ title: 'Harbour markers 2', map: { markers: [marker(40.71, -74)] } }) });
    expect(w.get(`quests/${questId}`)).toMatchObject({ title: 'Harbour markers 2', updatedBy: 'quinn', createdBy: 'quinn' });
    expect((await errorOf(w.questOp('quinn', 'quest.save', { questId, quest: quest({ map: { markers: [marker(41.5, -74)] } }) }))).details).toMatchObject({ reason: 'outside-areas' });
    expect(await w.questOp('quinn', 'quest.end', { questId })).toEqual({ ended: true });
    expect(await w.questOp('quinn', 'quest.remove', { questId })).toEqual({ removed: true });
  });

  test('they can\'t change quests outside their areas; organisers without areas work anywhere', async () => {
    const { questId } = await w.questOp('sue', 'quest.save', { quest: quest({ metric: 'distance' }) });
    expect(w.zipLookup.calls).toHaveLength(0);   // nothing to check for an organiser who works anywhere
    const upstate = (await w.questOp('sue', 'quest.save', { quest: quest({ map: { markers: [marker(41.5, -74)] } }) })).questId;
    for (const id of [questId, upstate]) {
      expect((await errorOf(w.questOp('quinn', 'quest.end', { questId: id }))).details).toMatchObject({ reason: 'outside-areas' });
      expect((await errorOf(w.questOp('quinn', 'quest.remove', { questId: id }))).details).toMatchObject({ reason: 'outside-areas' });
    }
    // Other levels still can't use the quest tools; the builder's fields set by the server are ignored
    expect((await errorOf(w.questOp('sam', 'quest.save', { quest: quest({ metric: 'distance' }) }))).details).toMatchObject({ reason: 'organiser-level' });
    const { questId: own } = await w.questOp('sue', 'quest.save', { quest: { ...quest({ metric: 'distance' }), createdBy: 'someone', teamId: 't1', final: {} } });
    expect(w.get(`quests/${own}`)).toMatchObject({ createdBy: 'sue' });
    expect(w.get(`quests/${own}`).teamId).toBeUndefined();
    expect((await errorOf(w.questOp('sue', 'quest.save', { quest: quest({ title: '' }) }))).code).toBe('invalid-argument');
    // A captain's team quest: organisers can end or delete it, not edit it here
    w.write('quests/team1', { ...quest({ metric: 'distance' }), teamId: 't1', startsAt: Date.now() - DAY });
    expect((await errorOf(w.questOp('sue', 'quest.save', { questId: 'team1', quest: quest({ metric: 'distance' }) }))).message).toContain('captain');
    expect((await errorOf(w.questOp('quinn', 'quest.remove', { questId: 'team1' }))).details).toMatchObject({ reason: 'outside-areas' });
    expect(await w.questOp('sue', 'quest.end', { questId: 'team1' })).toEqual({ ended: true });
    expect(await w.questOp('sue', 'quest.remove', { questId: 'team1' })).toEqual({ removed: true });
  });

  test('a spy hunt\'s hidden markers count too', async () => {
    const hunt = quest({ title: 'Spy hunt', metric: 'steps', participants: 'teams', goal: { kind: 'target', target: 'all' }, rewards: { places: [], completion: 0 } });
    const outside = await errorOf(w.questOp('quinn', 'quest.save', { quest: hunt, steps: spyHuntSteps([marker(40.7, -74), marker(41.5, -74)]) }));
    expect(outside.details).toMatchObject({ reason: 'outside-areas' });
    expect(w.docs('quests')).toHaveLength(0);

    const { questId, steps } = await w.questOp('quinn', 'quest.save', { quest: hunt, steps: spyHuntSteps([marker(40.7, -74), marker(40.75, -74)]) });
    expect(steps).toBe(2);
    expect(w.get(`questSecrets/${questId}`).steps.m1).toBeDefined();
    expect((await errorOf(w.questOp('quinn', 'steps.define', { questId, ...spyHuntSteps([marker(41.5, -74)]) }))).details).toMatchObject({ reason: 'outside-areas' });
    expect((await w.questOp('quinn', 'steps.secrets', { questId })).steps).toHaveLength(2);
  });
});
