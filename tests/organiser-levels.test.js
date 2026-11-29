// Organiser levels: what each can do, and super admins managing organisers from the admin page.

import { describe, test, expect, beforeEach } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { rolesOf, hasRole } from '@questconquer/identity';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;
const errorOf = promise => promise.then(() => null, error => error);

function world() {
  const fake = createFakeFirestore();
  const authAdmin = {
    getUser: async uid => ({ uid, metadata: {}, providerData: [], emailVerified: uid !== 'unverified' }),
    deleteUser: async () => {}
  };
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn, authAdmin });
  const ctx = uid => ({ uid, signInProvider: 'password', ip: '192.0.2.1', userAgent: 'Test', origin: ORIGIN, token: { authTime: AUTH_TIME } });
  const identityOp = (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid));
  const organiser = (uid, roles) => {
    fake.write(`admins/${uid}`, roles ? { roles } : {});
    fake.write(`passkeys/key-${uid}`, { uid, publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    fake.write(`organiserSessions/${uid}`, { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  };
  for (const id of ['sue', 'una', 'quinn', 'pat', 'unverified', 'bea']) fake.write(`players/${id}`, { name: id });
  organiser('sue');                    // from before levels: a super admin
  organiser('una', ['useradmin']);
  organiser('quinn', ['questadmin', 'teamadmin']);
  return {
    ...fake, ...server, identityOp, organiser,
    auditOp: (uid, op, payload = {}) => server.audit.api.handle(op, payload, ctx(uid)),
    piiOp: (uid, op, payload = {}) => server.audit.piiApi.handle(op, payload, ctx(uid)),
    alertOp: (uid, op, payload = {}) => server.alerts.api.handle(op, payload, ctx(uid)),
    patchOp: (uid, op, payload = {}) => server.patches.api.handle(op, payload, ctx(uid)),
    async passkey(uid, purpose, target) {
      const { challengeId, options } = await identityOp(uid, 'stepUp.options', { purpose, target });
      return (await identityOp(uid, 'stepUp.verify', { challengeId, purpose, response: { id: `key-${uid}`, challenge: options.challenge } })).grantId;
    }
  };
}

const REASON = 'Running the spring quests';

describe('organiser levels', () => {
  let w;
  beforeEach(() => { w = world(); });
  const refused = async p => expect((await errorOf(p)).details).toMatchObject({ reason: 'organiser-level' });

  test('a record without levels is a super admin; unknown levels count for nothing', () => {
    expect(rolesOf({})).toEqual(['superadmin']);
    expect(rolesOf({ roles: ['questadmin', 'nonsense'] })).toEqual(['questadmin']);
    expect(hasRole(['superadmin'], 'questadmin')).toBe(true);
    expect(hasRole(['questadmin'])).toBe(false);
    expect(hasRole(['questadmin', 'teamadmin'], 'teamadmin')).toBe(true);
  });

  test('each level opens only its own tools; one organiser can hold several', async () => {
    await refused(w.identityOp('quinn', 'player.emailStatus'));
    await refused(w.identityOp('quinn', 'player.review', { playerId: 'pat', grantId: 'x', reason: REASON }));
    await refused(w.auditOp('quinn', 'log.page'));
    await refused(w.alertOp('una', 'alert.update', { id: 'a', status: 'resolved' }));
    await refused(w.auditOp('una', 'log.page'));
    await refused(w.identityOp('una', 'team.adminCreate', { name: 'New team' }));
    expect(await w.identityOp('una', 'player.emailStatus')).toBeTruthy();
    expect((await w.identityOp('quinn', 'team.adminCreate', { name: 'New team' })).teamId).toBeTruthy();
    expect(await w.auditOp('sue', 'log.page')).toBeTruthy();
  });

  test('personal data is revealed by the level that looks after it', async () => {
    const grantId = await w.passkey('quinn', 'pii');
    await refused(w.piiOp('quinn', 'reveal', { grantId, reason: REASON, playerId: 'pat' }));
    const unaGrant = await w.passkey('una', 'pii');
    await refused(w.piiOp('una', 'reveal', { grantId: unaGrant, reason: REASON, eventId: 'e1' }));
    expect(await w.piiOp('una', 'reveal', { grantId: unaGrant, reason: REASON, playerId: 'pat' })).toBeTruthy();
  });

  test('the status tells the page which levels they hold', async () => {
    expect((await w.identityOp('quinn', 'organiser.status')).roles).toEqual(['questadmin', 'teamadmin']);
    expect((await w.identityOp('sue', 'organiser.status')).roles).toEqual(['superadmin']);
  });
});

describe('managing organisers', () => {
  let w;
  beforeEach(() => { w = world(); });

  test('only a super admin, with a passkey for that player and a reason', async () => {
    expect((await errorOf(w.identityOp('una', 'organiser.list'))).details).toMatchObject({ reason: 'organiser-level' });
    const unaGrant = await w.passkey('una', 'account', 'pat');
    expect((await errorOf(w.identityOp('una', 'organiser.set', { playerId: 'pat', roles: ['questadmin'], grantId: unaGrant, reason: REASON }))).details).toMatchObject({ reason: 'organiser-level' });
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'pat', roles: ['questadmin'], reason: REASON }))).details).toMatchObject({ reason: 'step-up-required' });
    const grantId = await w.passkey('sue', 'account', 'pat');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'pat', roles: ['questadmin'], grantId, reason: '' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'pat', roles: ['nonsense'], grantId, reason: REASON }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'pat', roles: [], grantId, reason: REASON }))).code).toBe('invalid-argument');
  });

  test('adding one sets their levels, opens enrolment, and is audited and alerted', async () => {
    const grantId = await w.passkey('sue', 'account', 'pat');
    await w.identityOp('sue', 'organiser.set', { playerId: 'pat', roles: ['questadmin', 'useradmin'], grantId, reason: REASON });
    expect(w.get('admins/pat').roles).toEqual(['questadmin', 'useradmin']);
    expect(await w.identityOp('pat', 'organiser.status')).toMatchObject({ admin: true, roles: ['questadmin', 'useradmin'], hasPasskey: false, canEnrol: true });
    expect(w.docs('events').find(e => e.type === 'admin_granted')).toMatchObject({ userId: 'sue', targetUserId: 'pat', roles: ['questadmin', 'useradmin'], reason: REASON });
    expect(w.docs('alerts').find(a => a.type === 'admin_granted')).toMatchObject({ severity: 'critical' });
    expect((await w.identityOp('sue', 'organiser.list')).organisers.find(o => o.uid === 'pat')).toMatchObject({ name: 'pat', hasPasskey: false, emailVerified: true });
  });

  test('an unverified email can\'t be added', async () => {
    const grantId = await w.passkey('sue', 'account', 'unverified');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'unverified', roles: ['questadmin'], grantId, reason: REASON }))).details).toMatchObject({ reason: 'needs-verified-email' });
    expect(w.get('admins/unverified')).toBeFalsy();
  });

  test('changing levels takes effect at once, and removing takes their passkeys and session', async () => {
    let grantId = await w.passkey('sue', 'account', 'una');
    await w.identityOp('sue', 'organiser.set', { playerId: 'una', roles: ['questadmin'], grantId, reason: REASON });
    expect((await errorOf(w.identityOp('una', 'player.emailStatus'))).details).toMatchObject({ reason: 'organiser-level' });
    expect(w.docs('alerts').find(a => a.type === 'admin_changed')).toBeTruthy();
    expect(w.docs('events').find(e => e.type === 'admin_changed')).toMatchObject({ previousRoles: ['useradmin'], roles: ['questadmin'] });
    grantId = await w.passkey('sue', 'account', 'una');
    await w.identityOp('sue', 'organiser.remove', { playerId: 'una', grantId, reason: 'Stepped down from it' });
    expect(w.get('admins/una')).toBeFalsy();
    expect(w.get('passkeys/key-una')).toBeFalsy();
    expect(w.get('organiserSessions/una')).toBeFalsy();
    expect((await w.identityOp('una', 'organiser.status')).admin).toBe(false);
  });

  test('nobody changes their own record, and the last super admin with a passkey stays', async () => {
    const own = await w.passkey('sue', 'account', 'sue');
    expect((await errorOf(w.identityOp('sue', 'organiser.remove', { playerId: 'sue', grantId: own, reason: REASON }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('sue', 'organiser.set', { playerId: 'sue', roles: ['superadmin', 'questadmin'], grantId: own, reason: REASON }))).code).toBe('invalid-argument');

    w.write('players/sam', { name: 'sam' });
    w.organiser('sam', ['superadmin']);
    w.organiser('bea', ['superadmin']);
    await w.identityOp('sue', 'organiser.remove', { playerId: 'bea', grantId: await w.passkey('sue', 'account', 'bea'), reason: 'No longer needed' });
    await w.identityOp('sam', 'organiser.remove', { playerId: 'sue', grantId: await w.passkey('sam', 'account', 'sue'), reason: 'Moving on from this' });
    // Bea is a super admin again but has lost their passkey: Sam is the last with one, so Bea can't remove them
    w.organiser('bea', ['superadmin']);
    const beaGrant = await w.passkey('bea', 'account', 'sam');
    await w.db.collection('passkeys').doc('key-bea').delete();
    expect((await errorOf(w.identityOp('bea', 'organiser.remove', { playerId: 'sam', grantId: beaGrant, reason: 'Taking this over now' }))).details).toMatchObject({ reason: 'last-superadmin' });
    expect((await errorOf(w.identityOp('bea', 'organiser.set', { playerId: 'sam', roles: ['questadmin'], grantId: beaGrant, reason: 'Taking this over now' }))).details).toMatchObject({ reason: 'last-superadmin' });
  });

  test('every tool that writes a sensitive record leaves the note that marks it as the game\'s own', async () => {
    const noted = id => w.get(`changeIntents/${id}`);
    await w.identityOp('sue', 'organiser.set', { playerId: 'pat', roles: ['questadmin'], grantId: await w.passkey('sue', 'account', 'pat'), reason: REASON });
    expect(noted('admins_pat')).toBeTruthy();
    w.write('passkeys/key-pat', { uid: 'pat', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    await w.identityOp('sue', 'organiser.remove', { playerId: 'pat', grantId: await w.passkey('sue', 'account', 'pat'), reason: REASON });
    expect(noted('admins_pat').count).toBe(2);
    expect(noted('passkeys_key-pat')).toBeTruthy();
    w.write('admins/nia', { roles: ['questadmin'] });
    await w.identityOp('sue', 'organiser.openEnrolment', { playerId: 'nia', grantId: await w.passkey('sue', 'account', 'nia'), reason: REASON });
    expect(noted('admins_nia')).toBeTruthy();
    await w.identityOp('sue', 'player.setVerified', { playerId: 'unverified', verified: true, grantId: await w.passkey('sue', 'account', 'unverified'), reason: REASON });
    expect(noted('verifiedAccounts_unverified')).toBeTruthy();
    await w.identityOp('sue', 'player.suspend', { playerId: 'pat', grantId: await w.passkey('sue', 'account', 'pat'), reason: REASON, message: 'Your runs look wrong to us' });
    expect(noted('suspensions_pat')).toBeTruthy();
    await w.identityOp('pat', 'account.appeal', { text: 'I did run these, here is why it looks odd' });
    expect(noted('suspensions_pat').count).toBe(2);
    await w.identityOp('sue', 'player.appealReply', { playerId: 'pat', response: 'We looked and it stands' });
    expect(noted('suspensions_pat').count).toBe(3);
    await w.identityOp('sue', 'player.unsuspend', { playerId: 'pat', grantId: await w.passkey('sue', 'account', 'pat'), reason: REASON });
    expect(noted('suspensions_pat').count).toBe(4);
    await w.identityOp('quinn', 'profile.setNickname', { name: 'QuinnTheQuick' });
    expect(noted('players_quinn')).toBeTruthy();
  });

  test('enrolment can be reopened only for someone without a passkey', async () => {
    w.write('players/nia', { name: 'nia' });
    w.write('admins/nia', { roles: ['questadmin'] });
    let grantId = await w.passkey('sue', 'account', 'nia');
    await w.identityOp('sue', 'organiser.openEnrolment', { playerId: 'nia', grantId, reason: 'They missed the window' });
    expect((await w.identityOp('nia', 'organiser.status')).canEnrol).toBe(true);
    expect(w.docs('events').find(e => e.type === 'passkey_enrolment_opened')).toMatchObject({ userId: 'sue', targetUserId: 'nia' });
    grantId = await w.passkey('sue', 'account', 'una');
    expect((await errorOf(w.identityOp('sue', 'organiser.openEnrolment', { playerId: 'una', grantId, reason: 'They missed the window' }))).code).toBe('failed-precondition');
  });
});
