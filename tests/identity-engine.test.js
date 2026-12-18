// Identity Engine as a sign-in beside Firebase Auth (functions/src/identity-engine.js): a player
// signed in the usual way sets up a passkey, then signs in with it through the engine and lands in
// the same game account. Needs the Identity Engine checkout beside this project
// (scripts/link-identity-engine.mjs, run by `npm test`); skipped without it.
import fs from 'node:fs';
import { beforeAll, describe, expect, test } from 'vitest';

const linked = fs.existsSync(new URL('../node_modules/@identity-engine/server/package.json', import.meta.url));

const SITE = 'https://questconquer-dev.web.app';          // the game's pages
const ID_SITE = 'https://questconquer-dev-id.web.app';    // the engine's own site
const ISSUER = `${ID_SITE}/idp`;
const LOCAL = 'http://localhost:8000';

describe.skipIf(!linked)('Identity Engine sign-in', () => {
  let mod, core, fakes, links;
  beforeAll(async () => {
    mod = await import('../functions/src/identity-engine.js');
    links = await import('../functions/src/identity-engine-links.js');
    core = await import('@identity-engine/core');
    fakes = {
      firestore: (await import('@identity-engine/store-firestore/testing')).createFakeFirestore,
      authenticator: (await import('@identity-engine/core/testing')).createSoftwareAuthenticator
    };
  });

  // Firebase Admin Auth, as far as the bridge uses it: ID tokens are "fb.<uid>.<auth_time s>.<provider>"
  function fakeAuth(clock) {
    const revoked = new Set();
    const deleted = new Set();
    const disabled = new Set();
    return {
      revoked, deleted, disabled,
      async getUser(uid) {
        if (deleted.has(uid)) throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' });
        return { uid, disabled: disabled.has(uid) };
      },
      tokenFor: (uid, { provider = 'google.com', signedInAgoMs = 0 } = {}) => `fb.${uid}.${Math.floor((clock.now() - signedInAgoMs) / 1000)}.${provider}`,
      async verifyIdToken(token, checkRevoked) {
        const [tag, uid, authTime, ...provider] = token.split('.');
        if (tag !== 'fb' || (checkRevoked && revoked.has(uid))) throw new Error('auth/id-token-revoked');
        return { uid, auth_time: Number(authTime), firebase: { sign_in_provider: provider.join('.') } };
      },
      async createCustomToken(uid, claims) { return `custom.${uid}.${JSON.stringify(claims)}`; }
    };
  }

  async function setUp({ formerSites = [] } = {}) {
    const clock = core.createManualClock(Date.now());
    const db = fakes.firestore();
    const auth = fakeAuth(clock);
    const service = mod.createIdentityEngineService({ issuerUrl: ISSUER, siteOrigins: [SITE, LOCAL], db, auth, clock, formerSites });
    const jar = { cookie: '' };
    // To the engine's site; from its own pages unless another origin is given
    const send = async (method, path, { body, token, origin = ID_SITE, cookies = true } = {}) => {
      const response = await service.fetch(new Request(path.startsWith('http') ? path : `${ID_SITE}${path}`, {
        method, redirect: 'manual',
        headers: {
          origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}),
          ...(cookies && jar.cookie ? { cookie: jar.cookie } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      }));
      const set = response.headers.getSetCookie();
      if (cookies && set.length) jar.cookie = set.map(c => c.split(';')[0]).join('; ');
      return response;
    };
    return { clock, db, auth, service, send, jar };
  }

  // Setting up a passkey: the game's page pushes the request, the engine's confirm page makes it
  async function enrol(env, uid, authenticator, opts = {}) {
    const token = env.auth.tokenFor(uid, opts);
    const asked = await env.send('POST', '/idp/confirm/requests', { body: { kind: 'passkey', label: 'Phone' }, token, origin: SITE });
    if (asked.status !== 200) return asked;
    const { requestId } = await asked.json();
    const options = await env.send('POST', '/idp/confirm/options', { body: { request: requestId, mode: 'create' } });
    if (options.status !== 200) return options;
    const { challengeId, options: creation } = await options.json();
    return env.send('POST', '/idp/confirm/verify', { body: { request: requestId, mode: 'create', challengeId, response: await authenticator.register(creation) } });
  }

  // The game page's side: start at /authorize, sign in on the engine's page, come back with a code
  async function signInWithPasskey(env, authenticator, { from = SITE } = {}) {
    const verifier = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const challenge = Buffer.from(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
    const redirectUri = `${from}/${mod.RETURN_QUERY}`;
    const url = new URL(`${ISSUER}/authorize`);
    const nonce = `n-${Math.random()}`;
    for (const [k, v] of Object.entries({ client_id: mod.CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', scope: 'openid', state: 'st', nonce, code_challenge: challenge, code_challenge_method: 'S256' })) url.searchParams.set(k, v);
    const toLogin = await env.send('GET', url.toString());
    expect(toLogin.status).toBe(302);
    let callback = new URL(toLogin.headers.get('location'));
    // Already signed in to the engine (its __session): straight back with a code
    if (callback.pathname === '/idp/login') {
      const request = callback.searchParams.get('request');
      const options = await (await env.send('POST', '/idp/login/passkey/options', { body: {} })).json();
      const verified = await env.send('POST', '/idp/login/passkey/verify', { body: { challengeId: options.challengeId, request, response: await authenticator.assert(options.options) } });
      expect(verified.status).toBe(200);
      const back = await env.send('GET', (await verified.json()).next);
      callback = new URL(back.headers.get('location'));
    }
    expect(callback.origin).toBe(from);
    expect(callback.searchParams.get('signin')).toBe('identity-engine');
    expect(callback.searchParams.get('iss')).toBe(ISSUER);
    return { code: callback.searchParams.get('code'), codeVerifier: verifier, redirectUri, nonce };
  }

  const exchange = (env, fields, origin = SITE) => env.send('POST', '/idp-app/firebase-token', { body: fields, origin, cookies: false });

  test('a player sets up a passkey from their game sign-in, then signs in with it to the same game account', async () => {
    const env = await setUp();
    const pat = fakes.authenticator({ origin: ID_SITE });

    expect(await (await env.send('GET', '/idp-app/status', { token: env.auth.tokenFor('pat') })).json()).toEqual({ linked: false, passkeys: [] });
    expect((await enrol(env, 'pat', pat)).status).toBe(200);
    const status = await (await env.send('GET', '/idp-app/status', { token: env.auth.tokenFor('pat') })).json();
    expect(status).toMatchObject({ linked: true, passkeys: [{ label: 'Phone' }] });

    // The engine's account is its own: a random ID, linked to the game account, never the Firebase UID
    const links = env.db.dump('ie_appLinks');
    const engineUid = links['fb:pat'].engineUid;
    expect(engineUid).toMatch(/^u[A-Za-z0-9]{20}$/);
    expect(links[`ie:${engineUid}`]).toMatchObject({ firebaseUid: 'pat' });

    const fields = await signInWithPasskey(env, pat);
    const response = await exchange(env, fields);
    expect(response.status).toBe(200);
    const { token } = await response.json();
    expect(token).toBe(`custom.pat.${JSON.stringify({ ie_acr: 'urn:identity-engine:acr:passkey' })}`);

    // The same code can't be used again, and it's audited in the engine's own hash-chained log
    expect((await exchange(env, fields)).status).toBe(400);
    const { idp } = await env.service.engine();
    expect(Object.values(env.db.dump('ie_auditEvents')).map(e => e.type)).toEqual(expect.arrayContaining(['passkey_added', 'app_sign_in']));
    expect(await idp.engine.ledger.verify()).toMatchObject({ ok: true });
  });

  test('a deleted game account isn\'t made again by its passkey; its engine account is erased', async () => {
    const env = await setUp();
    const pat = fakes.authenticator({ origin: ID_SITE });
    await enrol(env, 'pat', pat);
    const engineUid = env.db.dump('ie_appLinks')['fb:pat'].engineUid;

    // The game deletes the account (its onAccountDelete hook, server.js) and Firebase's copy goes
    expect(await links.unlinkGameAccount(env.db, 'pat')).toBe(engineUid);
    env.auth.deleted.add('pat');
    expect(env.db.dump('ie_appLinks')).toEqual({});
    expect(Object.keys(env.db.dump('ie_erasures'))).toEqual([engineUid]);
    expect(await links.unlinkGameAccount(env.db, 'pat')).toBeNull();

    // Before the engine account is erased, its passkey still signs in at the engine, but the bridge
    // has nothing to sign in to: no custom token, so no new Firebase account with the old ID
    const fields = await signInWithPasskey(env, pat);
    const refused = await exchange(env, fields);
    expect(refused.status).toBe(404);
    expect((await refused.json()).error.code).toBe('not-linked');

    // ie_erase: the account is marked deleted, its passkeys and sessions go, its details are shredded
    const removed = await env.service.eraseEngineAccount(engineUid);
    expect(removed.signIn).toMatchObject({ passkeys: 1 });
    const { idp } = await env.service.engine();
    expect(await idp.engine.accounts.isDeleted(engineUid)).toBe(true);
    expect(await idp.engine.stepUp.passkeys(engineUid)).toEqual([]);
    expect(Object.values(env.db.dump('ie_browserSessions') || {}).filter(s => s.uid === engineUid)).toEqual([]);
    expect(await env.service.eraseEngineAccount(engineUid)).toEqual({ alreadyDeleted: true });
    expect(Object.values(env.db.dump('ie_auditEvents')).map(e => e.type)).toContain('account_deleted');
    expect(await idp.engine.ledger.verify()).toMatchObject({ ok: true });

    // And the passkey no longer signs in at the engine at all
    const options = await (await env.send('POST', '/idp/login/passkey/options', { body: {} })).json();
    const again = await env.send('POST', '/idp/login/passkey/verify', { body: { challengeId: options.challengeId, response: await pat.assert(options.options) } });
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  test('a game account that\'s gone or disabled in Firebase isn\'t signed in to, even while still linked', async () => {
    const env = await setUp();
    const pat = fakes.authenticator({ origin: ID_SITE });
    await enrol(env, 'pat', pat);

    env.auth.disabled.add('pat');
    const disabled = await exchange(env, await signInWithPasskey(env, pat));
    expect(disabled.status).toBe(403);
    expect((await disabled.json()).error.code).toBe('account-disabled');

    env.auth.disabled.delete('pat');
    env.auth.deleted.add('pat');
    expect((await exchange(env, await signInWithPasskey(env, pat))).status).toBe(404);

    env.auth.deleted.delete('pat');
    expect((await exchange(env, await signInWithPasskey(env, pat))).status).toBe(200);
  });

  test('the code is only good with its verifier, its nonce and its return address', async () => {
    const env = await setUp();
    const pat = fakes.authenticator({ origin: ID_SITE });
    await enrol(env, 'pat', pat);
    const fields = await signInWithPasskey(env, pat);
    expect((await exchange(env, { ...fields, codeVerifier: 'x'.repeat(43) })).status).toBe(400);
    const again = await signInWithPasskey(env, pat);
    expect((await exchange(env, { ...again, nonce: 'another-page' })).status).toBe(400);
    const third = await signInWithPasskey(env, pat);
    expect((await exchange(env, { ...third, redirectUri: `${LOCAL}/${mod.RETURN_QUERY}` })).status).toBe(400);
    expect((await exchange(env, { code: 'x' })).status).toBe(400);
  });

  test('a first passkey needs a recent game sign-in; later ones need the passkey; anonymous and revoked sign-ins get nothing', async () => {
    const env = await setUp();
    const stale = await enrol(env, 'kim', fakes.authenticator({ origin: ID_SITE }), { signedInAgoMs: 11 * 60 * 1000 });
    expect(stale.status).toBe(412);
    expect((await stale.json()).error.details.reason).toBe('enrolment-not-allowed');

    expect((await enrol(env, 'kim', fakes.authenticator({ origin: ID_SITE }))).status).toBe(200);
    const second = await enrol(env, 'kim', fakes.authenticator({ origin: ID_SITE }));
    expect(second.status).toBe(403);
    expect((await second.json()).error.details.reason).toBe('step-up-required');

    expect((await env.send('POST', '/idp/confirm/requests', { body: { kind: 'passkey' }, token: env.auth.tokenFor('anon', { provider: 'anonymous' }), origin: SITE })).status).toBe(401);
    env.auth.revoked.add('kim');
    expect((await env.send('GET', '/idp-app/status', { token: env.auth.tokenFor('kim') })).status).toBe(401);
    expect((await env.send('GET', '/idp-app/status')).status).toBe(401);
  });

  test('only the engine\'s own pages ask for its passkeys: not the game\'s, nor another site\'s', async () => {
    const env = await setUp();
    const token = env.auth.tokenFor('pat');
    // The game's page can't run a passkey prompt for the engine itself, with the player's token or not
    for (const origin of [SITE, LOCAL]) {
      expect((await env.send('POST', '/idp/passkeys/registration-options', { body: {}, token, origin })).status).toBeGreaterThanOrEqual(400);
    }
    const asked = await (await env.send('POST', '/idp/confirm/requests', { body: { kind: 'passkey' }, token, origin: SITE })).json();
    expect((await env.send('POST', '/idp/confirm/options', { body: { request: asked.requestId, mode: 'create' }, origin: SITE })).status).toBe(403);
    // Options from the engine's page, answered by a page on the game's site
    const options = await (await env.send('POST', '/idp/confirm/options', { body: { request: asked.requestId, mode: 'create' } })).json();
    const elsewhere = fakes.authenticator({ origin: SITE });
    const registered = await env.send('POST', '/idp/confirm/verify', { body: { request: asked.requestId, mode: 'create', challengeId: options.challengeId, response: await elsewhere.register(options.options) } });
    expect(registered.status).toBe(400);
    expect(Object.keys(env.db.dump('ie_passkeys') || {})).toHaveLength(0);
    // Another site can't ask at all
    const evil = await env.send('POST', '/idp/confirm/requests', { body: { kind: 'passkey' }, token, origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    // The confirm page names the game's purposes
    const check = await (await env.send('POST', '/idp/confirm/requests', { body: { kind: 'step-up', purpose: 'organiser' }, token, origin: SITE })).json();
    expect(await (await env.send('GET', `/idp/confirm?request=${check.requestId}`)).text()).toContain('Open the Patch Quest organiser tools');
  });

  test('moved from the game\'s site: passkeys made there are retired when the engine starts', async () => {
    const env = await setUp({ formerSites: ['questconquer-dev.web.app'] });
    await env.db.collection('ie_passkeys').doc('old-key').set({ uid: 'uOld', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app', label: 'Phone', createdAt: 1 });
    const pat = fakes.authenticator({ origin: ID_SITE });
    expect((await enrol(env, 'pat', pat)).status).toBe(200);
    const left = Object.values(env.db.dump('ie_passkeys'));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ rpID: 'questconquer-dev-id.web.app' });
    expect(Object.values(env.db.dump('ie_auditEvents')).some(e => e.type === 'passkey_removed')).toBe(true);
  });

  test('signing in from localhost comes back to localhost; the bridge answers the game\'s pages only (CORS)', async () => {
    const env = await setUp();
    const pat = fakes.authenticator({ origin: ID_SITE });
    await enrol(env, 'pat', pat);
    const fields = await signInWithPasskey(env, pat, { from: LOCAL });
    const response = await exchange(env, fields, LOCAL);
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(LOCAL);

    const preflight = await env.send('OPTIONS', '/idp-app/firebase-token', { origin: LOCAL });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(LOCAL);
    const evil = await env.send('OPTIONS', '/idp-app/firebase-token', { origin: 'https://evil.example' });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    expect((await env.send('GET', '/idp-app/nothing')).status).toBe(404);
  });

  test('served as a Cloud Function: the request is rebuilt on the public site, cookies and all', async () => {
    const env = await setUp();
    const handler = mod.toExpressHandler(env.service.fetch, ID_SITE);
    const res = { headers: {}, status(code) { this.code = code; }, setHeader(name, value) { this.headers[name.toLowerCase()] = value; }, end(body) { this.body = body; } };
    await handler({ method: 'GET', originalUrl: '/idp/.well-known/openid-configuration', headers: { host: 'ie-v1-xyz.a.run.app' }, ip: '203.0.113.9' }, res);
    expect(res.code).toBe(200);
    expect(JSON.parse(res.body.toString())).toMatchObject({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize` });

    // A sign-in sets the engine's session as __session, the one cookie Firebase Hosting passes on
    const pat = fakes.authenticator({ origin: ID_SITE });
    await enrol(env, 'pat', pat);
    const options = await (await env.send('POST', '/idp/login/passkey/options', { body: {} })).json();
    const body = Buffer.from(JSON.stringify({ challengeId: options.challengeId, response: await pat.assert(options.options) }));
    const signIn = { headers: {}, status(code) { this.code = code; }, setHeader(name, value) { this.headers[name.toLowerCase()] = value; }, end(b) { this.body = b; } };
    await handler({ method: 'POST', originalUrl: '/idp/login/passkey/verify', headers: { origin: ID_SITE, 'content-type': 'application/json' }, rawBody: body, ip: '203.0.113.9' }, signIn);
    expect(signIn.code).toBe(200);
    expect(signIn.headers['set-cookie']).toEqual([expect.stringMatching(/^__session=[^;]+; Path=\/; .*HttpOnly; Secure; SameSite=Lax/)]);
  });
});

// The game's side, in every project (no engine needed): deleting an account removes its link
describe('deleting a game account linked to Identity Engine', () => {
  test('the link goes at once and the engine is asked to erase its account; no link, nothing to do', async () => {
    const { createGameServer } = await import('../functions/src/server.js');
    const { createLocalVault } = await import('@questconquer/platform/server');
    const { createFakeFirestore } = await import('./support/fake-firestore.js');
    const fake = createFakeFirestore();
    const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: { info() {}, warn() {}, error() {} }, sleep: async () => {},
      vault: createLocalVault(), authAdmin: { deleteUser: async () => {} } });
    const op = (uid, name, payload = {}) => server.identity.api.handle(name, payload, { uid, signInProvider: 'google.com', ip: '192.0.2.1', userAgent: 'Test', token: { authTime: Date.now() - 60e3 } });
    for (const id of ['pat', 'kim']) {
      fake.write(`players/${id}`, { name: id });
      await op(id, 'profile.checkIn');
    }
    fake.write('ie_appLinks/fb:pat', { engineUid: 'uPat', createdAt: 1 });
    fake.write('ie_appLinks/ie:uPat', { firebaseUid: 'pat', createdAt: 1 });
    fake.write('ie_appLinks/fb:kim', { engineUid: 'uKim', createdAt: 1 });
    fake.write('ie_appLinks/ie:uKim', { firebaseUid: 'kim', createdAt: 1 });

    await op('pat', 'profile.delete', { confirm: 'DELETE' });
    expect(fake.get('ie_appLinks/fb:pat')).toBeUndefined();
    expect(fake.get('ie_appLinks/ie:uPat')).toBeUndefined();
    expect(fake.get('ie_erasures/uPat')).toMatchObject({ requestedAt: expect.any(Number) });
    // Someone else's link stays
    expect(fake.get('ie_appLinks/ie:uKim')).toMatchObject({ firebaseUid: 'kim' });
  });
});
