// Organisers' passkeys in one place: Identity Engine's (functions/src/identity-engine-grants.js).
// On the engine's site an organiser proves it's them at the engine, and the game's server takes that
// once-only grant for its own (stepUp.redeem); a super admin's enrolment approves which of their
// engine passkeys count (passkey.adopt). The engine and the game's server share one Firestore here,
// as they do in the project. Localhost keeps the game's own passkeys.
// Needs the Identity Engine checkout beside this project (scripts/link-identity-engine.mjs).
import fs from 'node:fs';
import { beforeAll, describe, expect, test } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createEngineStepUp } from '../functions/src/identity-engine-grants.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn } from './support/fake-webauthn.js';

const linked = fs.existsSync(new URL('../node_modules/@identity-engine/server/package.json', import.meta.url));

const SITE = 'https://questconquer-dev.web.app';
const ISSUER = `${SITE}/idp`;
const LOCAL = 'http://localhost:8000';
const quiet = { info() {}, warn() {}, error() {} };
const errorOf = promise => promise.then(() => null, error => error);
const reasonOf = async promise => ((await errorOf(promise)) || {}).details?.reason;

describe.skipIf(!linked)('organiser passkeys through Identity Engine', () => {
  let mod, softwareAuthenticator;
  beforeAll(async () => {
    mod = await import('../functions/src/identity-engine.js');
    softwareAuthenticator = (await import('@identity-engine/core/testing')).createSoftwareAuthenticator;
  });

  // Firebase ID tokens "fb.<uid>.<auth_time s>": one sign-in per player unless a test says otherwise
  function world() {
    const fake = createFakeFirestore();
    const signIns = new Map();
    const signIn = (uid, agoMs = 60e3) => { signIns.set(uid, Math.floor((Date.now() - agoMs) / 1000)); };
    const tokenOf = uid => `fb.${uid}.${signIns.get(uid)}`;
    const auth = {
      async getUser(uid) { return { uid, disabled: false, metadata: {}, providerData: [], emailVerified: true }; },
      async verifyIdToken(token) {
        const [tag, uid, authTime] = token.split('.');
        if (tag !== 'fb') throw new Error('bad token');
        return { uid, auth_time: Number(authTime), firebase: { sign_in_provider: 'google.com' } };
      },
      async createCustomToken(uid) { return `custom.${uid}`; },
      deleteUser: async () => {}
    };
    const engine = mod.createIdentityEngineService({ issuerUrl: ISSUER, siteOrigins: [SITE, LOCAL], db: fake.db, auth });
    const server = createGameServer({
      db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(),
      webauthn: { ...fakeWebauthn, origins: [SITE, LOCAL] }, authAdmin: auth, engineStepUp: createEngineStepUp(fake.db)
    });

    // The engine, as the game's page calls it (with the player's Firebase ID token)
    const send = async (path, body, uid) => {
      const response = await engine.fetch(new Request(`${SITE}${path}`, {
        method: 'POST', headers: { origin: SITE, 'content-type': 'application/json', authorization: `Bearer ${tokenOf(uid)}` }, body: JSON.stringify(body)
      }));
      const json = await response.json();
      if (!response.ok) throw Object.assign(new Error(json.error && json.error.message), { status: response.status, details: json.error && json.error.details });
      return json;
    };
    const enrolAtEngine = async (uid, device, grantId = null) => {
      const { challengeId, options } = await send('/idp/passkeys/registration-options', grantId ? { grantId } : {}, uid);
      return (await send('/idp/passkeys/register', { challengeId, response: await device.register(options), label: 'Phone' }, uid)).id;
    };
    const engineGrant = async (uid, device, purpose, target = null) => {
      const { challengeId, options } = await send('/idp/step-up/options', target ? { purpose, target } : { purpose }, uid);
      return (await send('/idp/step-up/verify', { challengeId, response: await device.assert(options), purpose }, uid)).grantId;
    };

    // The game's server, as its callable sees the same sign-in
    const ctx = (uid, origin = SITE) => ({ uid, signInProvider: 'google.com', ip: '192.0.2.1', userAgent: 'Test', origin, token: { authTime: signIns.get(uid) * 1000 } });
    const op = (uid, name, payload = {}, origin = SITE) => server.identity.api.handle(name, payload, ctx(uid, origin));

    const organiser = (uid, { enrolling = true } = {}) => {
      fake.write(`players/${uid}`, { name: uid });
      fake.write(`admins/${uid}`, enrolling ? { passkeyEnrolUntil: Date.now() + 10 * 60e3 } : {});
      signIn(uid);
    };
    // A super admin's enrolment, then the organiser's engine passkey approved for organiser tools
    const adopted = async (uid) => {
      organiser(uid);
      const device = softwareAuthenticator({ origin: SITE });
      const id = await enrolAtEngine(uid, device);
      await op(uid, 'passkey.adopt', { grantId: await engineGrant(uid, device, 'organiser') });
      return { device, id };
    };
    // A check at the engine taken by the game's server: what the identity client does on the site
    const redeem = async (uid, device, purpose, target = null) =>
      op(uid, 'stepUp.redeem', { grantId: await engineGrant(uid, device, purpose, target), purpose, target });
    return { ...fake, signIn, op, organiser, adopted, redeem, enrolAtEngine, engineGrant };
  }

  test('an organiser adopts their engine passkey in the enrolment window, then opens organiser tools with it', async () => {
    const w = world();
    const { device, id } = await w.adopted('sue');
    expect(w.get('admins/sue')).toEqual({ enginePasskeys: [id] });   // the window is closed by it
    expect((await w.op('sue', 'passkey.list')).passkeys).toEqual([expect.objectContaining({ id, label: 'Phone' })]);
    expect(await w.op('sue', 'organiser.status')).toMatchObject({ hasPasskey: true });
    // The game keeps no copy of the key: only which one is approved
    expect(w.docs('passkeys')).toHaveLength(0);

    const session = await w.redeem('sue', device, 'organiser');
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    expect(w.get('organiserSessions/sue')).toMatchObject({ expiresAt: session.expiresAt });
    expect(w.docs('events').filter(e => e.via === 'identity-engine').map(e => e.type)).toEqual(expect.arrayContaining(['passkey_added', 'step_up']));

    // Grants for the game's own checks work as before
    const pii = await w.redeem('sue', device, 'pii');
    expect(pii.grantId).toBeTruthy();
    expect(w.get(`stepUpGrants/${pii.grantId}`)).toMatchObject({ uid: 'sue', purpose: 'pii', passkeyId: id });
  });

  test('adopting needs a super admin\'s open enrolment and a recent sign-in, or an approved passkey agreeing', async () => {
    const w = world();
    w.organiser('kim', { enrolling: false });
    const device = softwareAuthenticator({ origin: SITE });
    await w.enrolAtEngine('kim', device);
    expect(await reasonOf(w.op('kim', 'passkey.adopt', { grantId: await w.engineGrant('kim', device, 'organiser') }))).toBe('enrolment-closed');

    w.organiser('lee');
    const lees = softwareAuthenticator({ origin: SITE });
    await w.enrolAtEngine('lee', lees);
    const grantId = await w.engineGrant('lee', lees, 'organiser');
    w.signIn('lee', 11 * 60e3);
    expect(await reasonOf(w.op('lee', 'passkey.adopt', { grantId }))).toBe('recent-sign-in-required');

    // Not an organiser: nothing to adopt
    w.write('players/pat', { name: 'pat' });
    w.signIn('pat');
    expect(await errorOf(w.op('pat', 'passkey.adopt', { grantId: 'x' }))).toBeTruthy();

    // A second passkey: one already approved agrees, then the new one confirms
    const { device: first } = await w.adopted('sue');
    const second = softwareAuthenticator({ origin: SITE });
    const secondId = await w.enrolAtEngine('sue', second, await w.engineGrant('sue', first, 'passkey'));
    const proof = await w.engineGrant('sue', second, 'organiser');
    expect(await reasonOf(w.op('sue', 'passkey.adopt', { grantId: proof }))).toBe('step-up-required');
    const approvedBy = (await w.redeem('sue', first, 'passkey')).grantId;
    await w.op('sue', 'passkey.adopt', { grantId: await w.engineGrant('sue', second, 'organiser'), approvedBy });
    expect(w.get('admins/sue').enginePasskeys).toContain(secondId);
  });

  test('a passkey that isn\'t approved, a grant from another sign-in, used, removed, or for something else gets nothing', async () => {
    const w = world();
    const { device } = await w.adopted('sue');

    // Another engine passkey of theirs, never approved for organiser tools
    const other = softwareAuthenticator({ origin: SITE });
    await w.enrolAtEngine('sue', other, await w.engineGrant('sue', device, 'passkey'));
    expect(await reasonOf(w.redeem('sue', other, 'organiser'))).toBe('passkey-not-approved');

    // Made from another sign-in to the game
    const grantId = await w.engineGrant('sue', device, 'organiser');
    w.signIn('sue', 30e3);
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId, purpose: 'organiser' }))).toBe('step-up-required');

    // Once only, and only for its own purpose and player
    const once = await w.engineGrant('sue', device, 'organiser');
    await w.op('sue', 'stepUp.redeem', { grantId: once, purpose: 'organiser' });
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId: once, purpose: 'organiser' }))).toBe('step-up-required');
    const pii = await w.engineGrant('sue', device, 'pii');
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId: pii, purpose: 'organiser' }))).toBe('step-up-required');
    const review = await w.engineGrant('sue', device, 'review', 'pat');
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId: review, purpose: 'review', target: 'kim' }))).toBe('step-up-required');
    expect((await w.op('sue', 'stepUp.redeem', { grantId: review, purpose: 'review', target: 'pat' })).grantId).toBeTruthy();

    // Someone else's grant
    const { device: kims } = await w.adopted('kim');
    const kimsGrant = await w.engineGrant('kim', kims, 'organiser');
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId: kimsGrant, purpose: 'organiser' }))).toBe('step-up-required');

    // A passkey removed at the engine counts for nothing, even with a grant made before
    const late = await w.engineGrant('sue', device, 'organiser');
    for (const key of w.docs('ie_passkeys')) w.store.delete(`ie_passkeys/${key.id}`);
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId: late, purpose: 'organiser' }))).toBe('step-up-required');
    expect((await w.op('sue', 'organiser.status')).hasPasskey).toBe(false);
  });

  test('a super admin opens enrolment from the admin page for an organiser whose only passkey is the game\'s old one', async () => {
    const w = world();
    const sue = await w.adopted('sue');   // a super admin with an approved engine passkey
    w.write('players/olga', { name: 'olga' });
    w.write('admins/olga', { roles: ['questadmin'] });
    w.write('passkeys/key-olga', { uid: 'olga', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.signIn('olga');
    await w.redeem('sue', sue.device, 'organiser');

    const listed = async () => (await w.op('sue', 'organiser.list')).organisers.find(o => o.uid === 'olga');
    expect(await listed()).toMatchObject({ hasPasskey: false });   // the old one doesn't work on this site
    const open = async () => w.op('sue', 'organiser.openEnrolment', {
      playerId: 'olga', reason: 'Moving to Identity Engine passkeys', grantId: (await w.redeem('sue', sue.device, 'account', 'olga')).grantId
    });
    expect(await open()).toHaveProperty('until');

    // Olga adopts an engine passkey; after that she has one, and enrolment can't be opened again
    const olga = softwareAuthenticator({ origin: SITE });
    await w.enrolAtEngine('olga', olga);
    await w.op('olga', 'passkey.adopt', { grantId: await w.engineGrant('olga', olga, 'organiser') });
    expect(await listed()).toMatchObject({ hasPasskey: true });
    expect((await open().catch(e => e)).message).toBe('They already have a passkey');
    // On localhost the game's own passkeys are what count
    expect((await w.op('sue', 'organiser.list', {}, LOCAL)).organisers.find(o => o.uid === 'olga')).toMatchObject({ hasPasskey: true });
  });

  test('removing a passkey from organiser tools withdraws its approval; the engine keeps it for signing in', async () => {
    const w = world();
    const { device, id } = await w.adopted('sue');
    const grantId = (await w.redeem('sue', device, 'passkey')).grantId;
    await w.op('sue', 'passkey.remove', { id, grantId });
    expect(w.get('admins/sue').enginePasskeys).toEqual([]);
    expect(w.docs('ie_passkeys').map(k => k.id)).toEqual([id]);
    expect(await reasonOf(w.redeem('sue', device, 'organiser'))).toBe('passkey-not-approved');
  });

  test('on the site the game\'s own passkeys are refused; localhost keeps them and can\'t use the engine\'s', async () => {
    const w = world();
    w.organiser('sue');
    expect(await reasonOf(w.op('sue', 'passkey.registerOptions', {}))).toBe('identity-engine');
    expect(await reasonOf(w.op('sue', 'stepUp.options', { purpose: 'organiser' }))).toBe('identity-engine');
    expect(await reasonOf(w.op('sue', 'stepUp.verify', { challengeId: 'x', purpose: 'organiser', response: {} }))).toBe('identity-engine');

    const { challengeId, options } = await w.op('sue', 'passkey.registerOptions', {}, LOCAL);
    await w.op('sue', 'passkey.register', { challengeId, response: { id: 'local-key', challenge: options.challenge }, label: 'Laptop' }, LOCAL);
    expect((await w.op('sue', 'passkey.list', {}, LOCAL)).passkeys.map(k => k.id)).toEqual(['local-key']);
    expect(await reasonOf(w.op('sue', 'stepUp.redeem', { grantId: 'x', purpose: 'organiser' }, LOCAL))).toBe('no-identity-engine');
    expect(await reasonOf(w.op('sue', 'passkey.adopt', { grantId: 'x' }, LOCAL))).toBe('no-identity-engine');
    // A localhost passkey isn't an organiser passkey on the site
    expect((await w.op('sue', 'passkey.list')).passkeys).toEqual([]);
  });
});
