// Devices: each browser or app install has a signing key; every activity is signed by the device that
// recorded it, and the server checks the signature against the route it stored, for disputes.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { makeDeviceKey } from '@questconquer/identity';
import { routeText } from '@questconquer/territory';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;

function world() {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn,
    authAdmin: { getUser: async () => ({ metadata: {}, providerData: [], emailVerified: true }), deleteUser: async () => {} } });
  const ctx = uid => ({ uid, signInProvider: 'google.com', ip: '192.0.2.1', userAgent: 'Test', origin: ORIGIN, token: { authTime: AUTH_TIME } });
  const identityOp = (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid));
  const register = async (uid, key, { platform = 'ios-app', signedAt = Date.now(), proofFor = uid } = {}) => identityOp(uid, 'device.register', {
    publicKey: key.publicJwk, platform, signedAt, proof: await key.sign(`register:${proofFor}:${key.deviceId}:${signedAt}`)
  });
  return { ...fake, ...server, identityOp, register, events: () => fake.docs('events') };
}

const errorOf = promise => promise.then(() => null, error => error);

// A recorded activity as the app leaves it: chunks uploaded, then finished with the device's signature
async function recordActivity(w, { id, userId, key, tamper = false, sign = true }) {
  const now = Date.now();
  const points = [[51.5, 0], [51.501, 0.001], [51.502, 0]];
  const times = [now - 600e3, now - 300e3, now - 1000];
  const fields = { userId, mode: 'gps', startedAt: times[0], finishedAt: now, deviceId: key ? key.deviceId : null };
  const signature = key && sign ? await key.sign(routeText({ sessionId: id, ...fields, points, times })) : null;
  w.write(`sessions/${id}`, { ...fields, status: 'finished', pointCount: 3, ...(signature ? { signature } : {}) });
  const stored = tamper ? points.map(([lat, lng], i) => (i === 1 ? [lat + 0.001, lng] : [lat, lng])) : points;
  w.write(`sessions/${id}/chunks/000000`, { seq: 0, lat: stored.map(p => p[0]), lng: stored.map(p => p[1]), t: times });
  await w.territory.processSession(id);
  return w.get(`sessions/${id}`);
}

describe('devices', () => {
  const w = world();
  let phone;
  let laptop;

  beforeAll(async () => {
    for (const id of ['olive', 'pat', 'kim']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    w.write('admins/olive', {});
    w.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    phone = await makeDeviceKey();
    laptop = await makeDeviceKey();
  });

  test('a device registers by proving it holds its key; a stale or borrowed proof is refused', async () => {
    expect((await errorOf(w.register('pat', phone, { proofFor: 'kim' }))).code).toBe('permission-denied');
    expect((await errorOf(w.register('pat', phone, { signedAt: Date.now() - 3600e3 }))).code).toBe('invalid-argument');
    expect((await errorOf(w.register('pat', phone, { platform: 'toaster' }))).code).toBe('invalid-argument');
    expect(await w.register('pat', phone)).toEqual({ deviceId: phone.deviceId });
    expect(w.get(`devices/${phone.deviceId}`)).toMatchObject({ platform: 'ios-app', userIds: ['pat'] });
    await w.register('pat', laptop, { platform: 'browser' });
    expect(w.events().filter(e => e.type === 'device_registered')).toHaveLength(2);
    await w.register('pat', phone);   // every sign-in: no new event
    expect(w.events().filter(e => e.type === 'device_registered')).toHaveLength(2);
  });

  test('a shared device is recorded for each account (nothing blocked); players see only their own view of it', async () => {
    await w.register('kim', phone);
    expect(w.get(`devices/${phone.deviceId}`).userIds).toEqual(['pat', 'kim']);
    expect(w.events().find(e => e.type === 'device_registered' && e.userId === 'kim')).toMatchObject({ sharedWith: ['pat'] });
    const { devices } = await w.identityOp('kim', 'device.list');
    expect(devices).toEqual([expect.objectContaining({ deviceId: phone.deviceId, platform: 'ios-app' })]);
    expect(JSON.stringify(devices)).not.toContain('pat');
  });

  test('players rename and retire their own devices; using one again brings it back', async () => {
    await w.identityOp('pat', 'device.rename', { deviceId: phone.deviceId, name: 'Running phone' });
    await w.identityOp('pat', 'device.retire', { deviceId: laptop.deviceId });
    expect((await errorOf(w.identityOp('kim', 'device.retire', { deviceId: laptop.deviceId }))).code).toBe('not-found');
    let mine = (await w.identityOp('pat', 'device.list')).devices;
    expect(mine.find(d => d.deviceId === phone.deviceId).name).toBe('Running phone');
    expect(mine.find(d => d.deviceId === laptop.deviceId).retiredAt).toBeTruthy();
    await w.register('pat', laptop, { platform: 'browser' });
    mine = (await w.identityOp('pat', 'device.list')).devices;
    expect(mine.find(d => d.deviceId === laptop.deviceId).retiredAt).toBe(null);
  });

  test('a signed activity is verified, and the device is recorded on the session and the audit log (not on what other players read)', async () => {
    const session = await recordActivity(w, { id: 'run1', userId: 'pat', key: phone });
    expect(session.signatureStatus).toBe('verified');
    expect(w.docs('activities').some(a => 'deviceId' in a || 'signature' in a || 'sessionId' in a)).toBe(false);
    expect(w.events().find(e => e.type === 'activity_finish' && e.sessionId === 'run1')).toMatchObject({ deviceId: phone.deviceId, signature: 'verified' });
  });

  test('a route changed after signing is flagged, with an alert; unsigned and unregistered devices are marked', async () => {
    expect((await recordActivity(w, { id: 'run2', userId: 'pat', key: phone, tamper: true })).signatureStatus).toBe('invalid');
    expect(w.docs('alerts').find(a => a.type === 'activity_finish')).toMatchObject({ severity: 'warning', title: 'Activity signature doesn\'t match', subject: { id: 'pat' } });
    expect((await recordActivity(w, { id: 'run3', userId: 'pat', key: phone, sign: false })).signatureStatus).toBe('unsigned');
    expect((await recordActivity(w, { id: 'run4', userId: 'pat', key: null })).signatureStatus).toBe('unsigned');
    const stranger = await makeDeviceKey();   // never registered to Pat
    expect((await recordActivity(w, { id: 'run5', userId: 'pat', key: stranger })).signatureStatus).toBe('unknown_device');
    // Unsigned activities still count: the claim isn't refused for it
    expect(w.get('sessions/run4').result.result).not.toBe('error');
  });

  test('the organisers\' record shows each device, who else used it, and the device behind each activity', async () => {
    const { challengeId, options } = await w.identityOp('olive', 'stepUp.options', { purpose: 'review', target: 'pat' });
    const { grantId } = await w.identityOp('olive', 'stepUp.verify', { challengeId, purpose: 'review', response: { id: 'key-olive', challenge: options.challenge } });
    const { file } = await w.identityOp('olive', 'player.review', { playerId: 'pat', grantId, reason: 'Disputed claim check' });
    expect(file.devices.find(d => d.deviceId === phone.deviceId)).toMatchObject({ name: 'Running phone', otherAccounts: ['kim'] });
    expect(file.territory.sessions.find(s => s.id === 'run1')).toMatchObject({ deviceId: phone.deviceId, signature: 'verified' });
    expect(file.territory.sessions.find(s => s.id === 'run2').signature).toBe('invalid');
  });

  test('deleting an account forgets its devices; a device another account uses keeps that record', async () => {
    await w.identityOp('kim', 'profile.delete', { confirm: 'DELETE' });
    expect(w.get(`devices/${phone.deviceId}`).userIds).toEqual(['pat']);
    await w.identityOp('pat', 'profile.delete', { confirm: 'DELETE' });
    expect(w.get(`devices/${phone.deviceId}`)).toBeUndefined();
    expect(w.get(`devices/${laptop.deviceId}`)).toBeUndefined();
  });
});
