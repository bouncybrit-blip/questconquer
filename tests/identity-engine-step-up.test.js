// Organisers' passkeys in one place: Identity Engine's (functions/src/identity-engine-grants.js).
// The engine has a site of its own: an organiser proves it's them on its confirm page (the game's
// page pushes the request; the page answers in a popup), and the game's server takes that once-only
// grant for its own (stepUp.redeem). A super admin's enrolment, or a passkey already approved,
// approves which of their engine passkeys count (passkey.adopt). The engine and the game's server
// share one Firestore here, as they do in the project. Localhost keeps the game's own passkeys.
// Needs the Identity Engine checkout beside this project (scripts/link-identity-engine.mjs).
import fs from 'node:fs';
import { beforeAll, describe, expect, test } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createEngineStepUp } from '../functions/src/identity-engine-grants.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn } from './support/fake-webauthn.js';

const linked = fs.existsSync(new URL('../node_modules/@identity-engine/server/package.json', import.meta.url));

const SITE = 'https://questconquer-dev.web.app';          // the game's pages
const ID_SITE = 'https://questconquer-dev-id.web.app';    // the engine's own site
const ISSUER = `${ID_SITE}/idp`;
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
  const device = () => softwareAuthenticator({ origin: ID_SITE });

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

    // The engine's site: the game's page pushing a request (with the player's Firebase ID token), or
    // the engine's own confirm page answering it
    const send = async (path, body, { uid = null, origin = ID_SITE } = {}) => {
      const response = await engine.fetch(new Request(`${ID_SITE}${path}`, {
        method: 'POST', headers: { origin, 'content-type': 'application/json', ...(uid ? { authorization: `Bearer ${tokenOf(uid)}` } : {}) }, body: JSON.stringify(body)
      }));
      const json = await response.json();
      if (!response.ok) throw Object.assign(new Error(json.error && json.error.message), { status: response.status, details: json.error && json.error.details });
      return json;
    };
    const push = async (uid, body) => (await send('/idp/confirm/requests', body, { uid, origin: SITE })).requestId;
    const answer = async (request, mode, key) => {
      const { challengeId, options } = await send('/idp/confirm/options', { request, mode });
      const response = mode === 'create' ? await key.register(options) : await key.assert(options);
      return send('/idp/confirm/verify', { request, mode, challengeId, response });
    };
    // A passkey for signing in (Profile): a new one, after one they have agrees if they have any
    const enrolAtEngine = async (uid, key, approver = null) => {
      const request = await push(uid, { kind: 'passkey', label: 'Phone' });
      if (approver) await answer(request, 'approve', approver);
      return (await answer(request, 'create', key)).result.passkeyId;
    };
    const engineGrant = async (uid, key, purpose, target = null) =>
      (await answer(await push(uid, target ? { kind: 'step-up', purpose, target } : { kind: 'step-up', purpose }), 'use', key)).result.grantId;
    // Adding an organiser passkey (identity client passkeys.add): a new one, or one they have
    const organiserPasskey = async (uid, key, { approver = null, existing = false } = {}) => {
      const request = await push(uid, { kind: 'passkey', purpose: 'organiser', label: 'Phone', allowExisting: true });
      if (existing) return (await answer(request, 'use', key)).result.grantId;
      if (approver) await answer(request, 'approve', approver);
      return (await answer(request, 'create', key)).result.grantId;
    };

    // The game's server, as its callable sees the same sign-in
    const ctx = (uid, origin = SITE) => ({ uid, signInProvider: 'google.com', ip: '192.0.2.1', userAgent: 'Test', origin, token: { authTime: signIns.get(uid) * 1000 } });
    const op = (uid, name, payload = {}, origin = SITE) => server.identity.api.handle(name, payload, ctx(uid, origin));

    const organiser = (uid, { enrolling = true } = {}) => {
      fake.write(`players/${uid}`, { name: uid });
      fake.write(`admins/${uid}`, enrolling ? { passkeyEnrolUntil: Date.now() + 10 * 60e3 } : {});
      signIn(uid);
    };
    // A super admin's enrolment, then a new engine passkey approved for organiser tools
    const adopted = async (uid) => {
      organiser(uid);
      const key = device();
      const result = await op(uid, 'passkey.adopt', { grantId: await organiserPasskey(uid, key) });
      return { device: key, ...result };
    };
    // A check on the engine's page taken by the game's server: what the identity client does
    const redeem = async (uid, key, purpose, target = null) =>
      op(uid, 'stepUp.redeem', { grantId: await engineGrant(uid, key, purpose, target), purpose, target });
    return { ...fake, signIn, op, organiser, adopted, redeem, enrolAtEngine, engineGrant, organiserPasskey };
  }

  test('an organiser adds a passkey in the enrolment window, which opens the organiser tools, then uses it', async () => {
    const w = world();
    const { device: phone, id, session } = await w.adopted('sue');
    expect(w.get('admins/sue')).toEqual({ enginePasskeys: [id] });   // the window is closed by it
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    expect(w.get('organiserSessions/sue')).toMatchObject({ expiresAt: session.expiresAt, passkeyId: id });
    expect((await w.op('sue', 'passkey.list')).passkeys).toEqual([expect.objectContaining({ id, label: 'Phone' })]);
    expect(await w.op('sue', 'organiser.status')).toMatchObject({ hasPasskey: true });
    // The game keeps no copy of the key: only which one is approved
    expect(w.docs('passkeys')).toHaveLength(0);

    const again = await w.redeem('sue', phone, 'organiser');
    expect(again.expiresAt).toBeGreaterThan(Date.now());
    expect(w.docs('events').filter(e => e.via === 'identity-engine').map(e => e.type)).toEqual(expect.arrayContaining(['passkey_added', 'step_up']));

    // Grants for the game's own checks work as before
    const pii = await w.redeem('sue', phone, 'pii');
    expect(pii.grantId).toBeTruthy();
    expect(w.get(`stepUpGrants/${pii.grantId}`)).toMatchObject({ uid: 'sue', purpose: 'pii', passkeyId: id });
  });

  test('adopting needs a super admin\'s open enrolment and a recent sign-in, or an approved passkey agreeing to the new one', async () => {
    const w = world();
    w.organiser('kim', { enrolling: false });
    expect(await reasonOf(w.op('kim', 'passkey.adopt', { grantId: await w.organiserPasskey('kim', device()) }))).toBe('enrolment-closed');

    w.organiser('lee');
    const grantId = await w.organiserPasskey('lee', device());
    w.signIn('lee', 11 * 60e3);
    expect(await reasonOf(w.op('lee', 'passkey.adopt', { grantId }))).toBe('recent-sign-in-required');

    // Not an organiser: nothing to adopt
    w.write('players/pat', { name: 'pat' });
    w.signIn('pat');
    expect(await errorOf(w.op('pat', 'passkey.adopt', { grantId: 'x' }))).toBeTruthy();

    // Another passkey: one already approved agrees on the engine's page, the engine records it
    const { device: first } = await w.adopted('sue');
    const second = device();
    const { id: secondId } = await w.op('sue', 'passkey.adopt', { grantId: await w.organiserPasskey('sue', second, { approver: first }) });
    expect(w.get('admins/sue').enginePasskeys).toEqual([expect.any(String), secondId]);

    // A passkey for signing in only (never approved) can't agree to one, or be adopted itself
    const signInKey = device();
    const signInKeyId = await w.enrolAtEngine('sue', signInKey, first);
    expect(await reasonOf(w.op('sue', 'passkey.adopt', { grantId: await w.organiserPasskey('sue', device(), { approver: signInKey }) })))
      .toBe('not-approved-by-organiser-passkey');
    expect(await reasonOf(w.op('sue', 'passkey.adopt', { grantId: await w.organiserPasskey('sue', signInKey, { existing: true }) })))
      .toBe('not-approved-by-organiser-passkey');
    expect(w.get('admins/sue').enginePasskeys).not.toContain(signInKeyId);
  });

  test('a passkey that isn\'t approved, a grant from another sign-in, used, removed, or for something else gets nothing', async () => {
    const w = world();
    const { device } = await w.adopted('sue');

    // Another engine passkey of theirs, never approved for organiser tools
    const other = softwareAuthenticator({ origin: ID_SITE });
    await w.enrolAtEngine('sue', other, device);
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
    await w.op('olga', 'passkey.adopt', { grantId: await w.organiserPasskey('olga', device()) });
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
