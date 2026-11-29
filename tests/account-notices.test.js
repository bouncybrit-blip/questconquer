// Account notices: a suspension reaches every open copy of the game at once (as soon as each device
// is online), not when its sign-in runs out. The server writes accountNotices/{uid}; the app watches it.

import { describe, test, expect, beforeEach } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createIdentityClient } from '@questconquer/identity/client';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;

function world() {
  const fake = createFakeFirestore();
  const revoked = [];
  const authAdmin = {
    getUser: async uid => ({ uid, emailVerified: true, metadata: {}, providerData: [{ providerId: 'google.com' }] }),
    revokeRefreshTokens: async (uid) => { revoked.push(uid); },
    updateUser: async () => {},
    deleteUser: async () => {}
  };
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn, authAdmin });
  // The same player on a phone and in a browser, in different places
  const ctx = (uid, where = {}) => ({ uid, signInProvider: 'google.com', origin: ORIGIN, token: { authTime: AUTH_TIME }, ip: '192.0.2.1', userAgent: 'Test', ...where });
  const op = (uid, name, payload = {}, where) => server.identity.api.handle(name, payload, ctx(uid, where));
  fake.write('admins/olive', {});
  fake.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
  fake.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  for (const id of ['olive', 'pat']) fake.write(`players/${id}`, { name: id });
  return {
    ...fake, ...server, revoked, op,
    async passkey(uid, purpose, target) {
      const { challengeId, options } = await op(uid, 'stepUp.options', { purpose, target });
      return (await op(uid, 'stepUp.verify', { challengeId, purpose, response: { id: `key-${uid}`, challenge: options.challenge } })).grantId;
    }
  };
}

const errorOf = promise => promise.then(() => null, error => error);
const REASON = 'Repeated GPS spoofing';

describe('suspending a player signed in on two devices', () => {
  let w;
  beforeEach(() => { w = world(); });

  test('the notice tells every open copy at once; both devices are refused from that moment', async () => {
    const phone = { ip: '198.51.100.7', userAgent: 'Patch Quest iOS' };
    const browser = { ip: '203.0.113.9', userAgent: 'Firefox' };
    await w.op('pat', 'presence.update', { active: true, mode: 'gps', startedAt: Date.now() }, phone);

    await w.op('olive', 'player.suspend', { playerId: 'pat', grantId: await w.passkey('olive', 'account', 'pat'), reason: REASON, message: 'Your runs show GPS jumps.' });
    const notice = w.get('accountNotices/pat');
    expect(notice).toMatchObject({ suspended: true });
    expect(notice.since).toBe(w.get('suspensions/pat').since);
    // Only that it happened and when: never the organisers' reason, who they are, or the message
    expect(Object.keys(notice).sort()).toEqual(['changedAt', 'since', 'suspended']);
    expect(w.revoked).toEqual(['pat']);

    for (const where of [phone, browser]) {
      expect((await errorOf(w.op('pat', 'presence.update', { active: true, mode: 'gps', startedAt: Date.now() }, where))).details).toEqual({ reason: 'suspended' });
      expect(await w.op('pat', 'account.status', {}, where)).toMatchObject({ suspended: true, message: 'Your runs show GPS jumps.' });
    }
  });

  test('lifting the suspension removes the notice; so does deleting the account', async () => {
    await w.op('olive', 'player.suspend', { playerId: 'pat', grantId: await w.passkey('olive', 'account', 'pat'), reason: REASON, message: 'Your runs show GPS jumps.' });
    await w.op('olive', 'player.unsuspend', { playerId: 'pat', grantId: await w.passkey('olive', 'account', 'pat'), reason: 'Explained: a phone fault' });
    expect(w.get('accountNotices/pat')).toBeUndefined();

    w.write('accountNotices/pat', { suspended: true, since: 1, changedAt: 1 });
    await w.op('pat', 'profile.delete', { confirm: 'DELETE' });
    expect(w.get('accountNotices/pat')).toBeUndefined();
  });
});

// A stand-in for the app's database: each doc's listener is driven by hand, as the server's snapshots would arrive
function liveDb() {
  const listeners = {};
  const doc = path => ({
    onSnapshot(next) { listeners[path] = next; return () => { delete listeners[path]; }; }
  });
  return {
    listeners,
    collection: name => ({ doc: id => doc(`${name}/${id}`) }),
    send(path, data, { fromCache = false } = {}) {
      listeners[path]({ exists: data !== null, data: () => data, metadata: { fromCache } });
    }
  };
}

function client(db) {
  return createIdentityClient({ firebase: {}, db, auth: { currentUser: null }, api: async () => ({}) });
}

describe('the app watching its own account', () => {
  test('a suspension from the server stops it; the device\'s old copy doesn\'t', () => {
    const db = liveDb();
    const seen = [];
    const stop = client(db).watchAccount('pat', { onSuspended: n => seen.push(['suspended', n.since]), onDeleted: () => seen.push(['deleted']) });
    db.send('players/pat', { name: 'pat' });
    db.send('accountNotices/pat', null);
    db.send('accountNotices/pat', { suspended: true, since: 5 }, { fromCache: true });   // offline: waits
    expect(seen).toEqual([]);
    db.send('accountNotices/pat', { suspended: true, since: 5 });   // back online
    expect(seen).toEqual([['suspended', 5]]);
    stop();
    expect(Object.keys(db.listeners)).toEqual([]);
  });

  test('its record deleted from another device signs it out; a record never seen doesn\'t', () => {
    const db = liveDb();
    const seen = [];
    client(db).watchAccount('pat', { onSuspended: () => {}, onDeleted: () => seen.push('deleted') });
    db.send('players/pat', null);
    expect(seen).toEqual([]);
    db.send('players/pat', { name: 'pat' });
    db.send('players/pat', null, { fromCache: true });
    expect(seen).toEqual([]);
    db.send('players/pat', null);
    expect(seen).toEqual(['deleted']);
  });

  test('the admin page starts again when the organiser\'s levels or areas change, or they\'re removed', () => {
    const db = liveDb();
    let changes = 0;
    client(db).watchOrganiser('quinn', () => { changes += 1; });
    db.send('admins/quinn', { roles: ['questadmin'], passkeyEnrolUntil: 5 });
    db.send('admins/quinn', { roles: ['questadmin'] });   // enrolment closing isn't a change of rights
    expect(changes).toBe(0);
    db.send('admins/quinn', { roles: ['questadmin'], areaIds: ['a1'] });
    expect(changes).toBe(1);
    db.send('admins/quinn', null);
    expect(changes).toBe(2);
  });
});
