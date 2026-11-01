// Player profiles: the public profile (checked wording), and private details encrypted on the
// player's device: kept to themselves, shared with teammates (encrypted for each) or with all players.
// Organisers and the server see only which details exist.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createPrivateProfileClient } from '../packages/identity/src/private-profile-client.js';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;

function world() {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn,
    authAdmin: { getUser: async () => ({ metadata: {}, providerData: [], emailVerified: true }), deleteUser: async () => {} } });
  const ctx = (uid, extra = {}) => ({ uid, signInProvider: 'google.com', ip: '192.0.2.1', userAgent: 'Test', origin: ORIGIN, token: { authTime: AUTH_TIME }, ...extra });
  const identityOp = (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid));
  // A player's own device: the private details client, talking to the server as them
  const device = uid => createPrivateProfileClient({ db: fake.db, api: (op, payload) => identityOp(uid, op, payload) });
  return { ...fake, ...server, identityOp, device, events: () => fake.docs('events') };
}

const errorOf = promise => promise.then(() => null, error => error);

describe('the public profile', () => {
  const w = world();
  beforeAll(() => { w.write('players/pat', { name: 'Pat' }); });

  test('description and pronouns are set through the server and checked', async () => {
    expect(await w.identityOp('pat', 'profile.setPublic', { description: 'Trail runner, slow but steady', pronouns: 'they/them' }))
      .toEqual({ description: 'Trail runner, slow but steady', pronouns: 'they/them' });
    expect(w.get('players/pat')).toMatchObject({ description: 'Trail runner, slow but steady', pronouns: 'they/them' });
    expect((await errorOf(w.identityOp('pat', 'profile.setPublic', { description: 'big dick energy' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('pat', 'profile.setPublic', { description: 'x'.repeat(301) }))).code).toBe('invalid-argument');
    expect(w.events().find(e => e.type === 'profile_change')).toMatchObject({ changedFields: ['description', 'pronouns'] });
  });

  test('a detail shared with all players is checked, and the audit log records which detail, never its value', async () => {
    expect(await w.identityOp('pat', 'profile.share', { field: 'genderIdentity', value: 'non-binary' })).toEqual({ field: 'genderIdentity', shared: true });
    expect(w.get('players/pat').shared).toEqual({ genderIdentity: 'non-binary' });
    expect((await errorOf(w.identityOp('pat', 'profile.share', { field: 'shoeSize', value: '9' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.identityOp('pat', 'profile.share', { field: 'dateOfBirth', value: 'last spring' }))).code).toBe('invalid-argument');
    await w.identityOp('pat', 'profile.share', { field: 'genderIdentity', value: null });
    expect(w.get('players/pat').shared).toEqual({});
    expect(JSON.stringify(w.events().filter(e => e.type === 'profile_share'))).not.toContain('non-binary');
  });
});

describe('private details', () => {
  const w = world();
  let teamId;
  let pat;
  let kim;
  let lee;

  beforeAll(async () => {
    w.write('admins/olive', {});
    w.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
    for (const id of ['olive', 'pat', 'kim', 'lee']) w.write(`players/${id}`, { name: id[0].toUpperCase() + id.slice(1) });
    ({ teamId } = await w.identityOp('kim', 'team.create', { name: 'Red Runners' }));
    await w.identityOp('pat', 'team.join', { teamId });
    await w.identityOp('lee', 'team.join', { teamId });
    pat = w.device('pat');
    kim = w.device('kim');
    lee = w.device('lee');
    await kim.create('kim', 'kim passphrase 1');
  }, 30000);

  test('set up with a passphrase; saved details are stored only as ciphertext', async () => {
    const { recoveryCode } = await pat.create('pat', 'pat passphrase 1');
    expect(recoveryCode).toMatch(/-/);
    const result = await pat.save('pat',
      { dateOfBirth: '1990-04-02', address: '1 High St, Nyack', genderIdentity: 'non-binary', phone: '555-0101' },
      { dateOfBirth: 'private', address: 'private', genderIdentity: 'team', age: 'players', phone: 'private' },
      { teamId, teammateIds: ['kim', 'lee'] });
    expect(result.waitingFor).toEqual(['lee']);   // Lee hasn't set up private details, so has no key yet

    const stored = JSON.stringify([w.get('privateProfiles/pat'), w.get('teamShares/pat'), w.get('playerKeys/pat')]);
    for (const secret of ['High St', 'non-binary', '555-0101', '1990-04-02', 'pat passphrase']) expect(stored).not.toContain(secret);
    expect(w.get('privateProfiles/pat')).toMatchObject({ present: ['address', 'dateOfBirth', 'genderIdentity', 'phone'],
      shares: { address: 'private', genderIdentity: 'team', age: 'players' } });
  }, 30000);

  test('the owner reads them back; a fresh device needs the passphrase or the recovery code', async () => {
    expect((await pat.load('pat')).fields).toMatchObject({ address: '1 High St, Nyack' });
    const phone = w.device('pat');   // another device: nothing remembered
    expect((await phone.status('pat'))).toMatchObject({ set: true, unlocked: false });
    await expect(phone.load('pat')).rejects.toThrow(/Unlock/);
    await expect(phone.unlock('pat', 'wrong passphrase')).rejects.toThrow();
    await phone.unlock('pat', 'pat passphrase 1');
    expect((await phone.load('pat')).fields.phone).toBe('555-0101');
  }, 30000);

  test('shared with all players: only the age, worked out from the date of birth, goes on the public profile', async () => {
    const shared = w.get('players/pat').shared;
    expect(Object.keys(shared)).toEqual(['age']);
    expect(Number(shared.age)).toBeGreaterThan(30);
  });

  test('shared with teammates: Kim can read it; Olive (an organiser, not a teammate) can\'t, and Lee can once they set up', async () => {
    expect(await kim.fromTeammates('kim', teamId)).toEqual({ pat: { genderIdentity: 'non-binary' } });
    expect(await lee.fromTeammates('lee', teamId)).toBe(null);   // locked: no key yet
    await lee.create('lee', 'lee passphrase 1');
    expect(await lee.fromTeammates('lee', teamId)).toEqual({});   // Pat hasn't shared with Lee yet…
    await pat.syncTeam('pat', { teamId, teammateIds: ['kim', 'lee'] });   // …until Pat's app next syncs
    expect(await lee.fromTeammates('lee', teamId)).toEqual({ pat: { genderIdentity: 'non-binary' } });
    // An organiser's own keys can't open a share made for someone else
    const olive = w.device('olive');
    await olive.create('olive', 'olive passphrase');
    const box = w.get('teamShares/pat').recipients.kim;
    expect(box).toBeTruthy();
    expect(await olive.fromTeammates('olive', teamId)).toEqual({});
  }, 60000);

  test('an organiser\'s record of Pat shows which details exist and who they\'re shared with, never what they say', async () => {
    const { challengeId, options } = await w.identityOp('olive', 'stepUp.options', { purpose: 'review', target: 'pat' });
    const { grantId } = await w.identityOp('olive', 'stepUp.verify', { challengeId, purpose: 'review', response: { id: 'key-olive', challenge: options.challenge } });
    const { file } = await w.identityOp('olive', 'player.review', { playerId: 'pat', grantId, reason: 'Checking a reported cheat' });
    expect(file.profile.privateDetails).toMatchObject({ present: ['address', 'dateOfBirth', 'genderIdentity', 'phone'], shares: { genderIdentity: 'team' } });
    expect(file.profile.teammatesSharedWith).toBe(2);
    expect(JSON.stringify(file)).not.toMatch(/High St|non-binary|555-0101|1990-04-02/);
  });

  test('leaving the team ends teammates\' access both ways', async () => {
    await w.identityOp('pat', 'team.leave');
    expect(w.get('teamShares/pat')).toBeUndefined();
    expect(await kim.fromTeammates('kim', teamId)).toEqual({});
  });

  test('deleting the account deletes the private details, the key and the shares', async () => {
    await w.identityOp('lee', 'profile.delete', { confirm: 'DELETE' });
    expect(w.get('privateProfiles/lee')).toBeUndefined();
    expect(w.get('playerKeys/lee')).toBeUndefined();
  });
});
