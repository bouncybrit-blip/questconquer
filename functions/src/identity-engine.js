/**
 * Identity Engine as the game's sign-in, beside Firebase Auth (the development project only, for
 * now). The engine (the Identity Engine project, checked out beside this one) is an OpenID provider
 * with passkeys, a hash-chained audit log and keys anchored on a ledger. This file serves it on a
 * site of its own (https://questconquer-dev-id.web.app/idp: a second Hosting site of the project,
 * firebase.identity-engine.json), never the game's, and connects it to Firebase Auth, which the
 * database rules still rely on. Its passkeys belong to its own site, and every prompt for them
 * comes from its own pages: the game's pages ask for a check or a new passkey with a pushed request
 * (POST /idp/confirm/requests, with the player's Firebase ID token) and open the engine's /confirm
 * page in a popup, which sends the answer back to the game's page only.
 *
 *   /idp/**       the engine: its sign-in page, passkeys, /authorize, /token, discovery …
 *   /idp-app/**   the bridge between the engine and the game's Firebase accounts:
 *     POST /idp-app/firebase-token { code, codeVerifier, redirectUri, nonce }
 *          → { token }: a Firebase custom token for the game account linked to the engine account
 *            that signed in. The code is the engine's (authorization code with PKCE); the bridge
 *            redeems it as a registered client (private_key_jwt), checks the ID token, and only
 *            then signs the player in to Firebase
 *     GET  /idp-app/status   (Firebase ID token) → { linked, passkeys: [{ id, label, createdAt, lastUsedAt }] }
 *
 * Accounts are linked by proof, never by email. A player signed in to the game the usual way
 * (Google, Apple, email) gets an engine account of their own the first time they set up a passkey
 * with it: the engine accepts their Firebase ID token as who they are (authenticate below), and
 * its own rule for a first passkey (a sign-in in the last 10 minutes) applies to that token's
 * auth_time. Every later passkey needs one they already have. The engine's account ID is random,
 * not the Firebase one, and the link between the two is kept in the engine's database.
 *
 * Deleting a game account (functions/src/identity-engine-links.js) removes the link at once and asks
 * for the engine account to be erased (eraseEngineAccount, run by the ie_erase function). The bridge
 * also checks the game account still exists and isn't disabled before it signs anyone in to it.
 *
 * Storage: the engine's records are in this project's Firestore, in collections named ie_… (no
 * security rules, so only the server reaches them). Its ledger is kept there too: hash-linked,
 * but not independent of whoever controls the project, so it's a development stand-in for a chain.
 * The engine's signing key is in Cloud KMS (scripts/setup-identity-engine.mjs).
 *
 * Firebase Hosting forwards only a cookie named __session to a function, so the engine's browser
 * session uses that name. The game's pages (localhost too) reach the bridge and the pushed requests
 * across sites (CORS, for the game's own addresses only).
 *
 * Moved from the game's own site: passkeys made there can't be used on the engine's site, so at
 * start-up the engine retires any still registered for a former site (formerSites; on the ledger,
 * audited), and people add new ones as if for the first time.
 */

import { createIdentityProvider } from '@identity-engine/server';
import { createStoreLedger, systemClock, DEFAULT_PURPOSES } from '@identity-engine/core';
import { createFirestoreStore } from '@identity-engine/store-firestore';
import { createClientAssertion, CLIENT_ASSERTION_TYPE, createKmsKeyStore, gcpKmsSigner } from '@identity-engine/tokens';
import { LINKS_COLLECTION, linkIds } from './identity-engine-links.js';

// The engine's step-up purposes, with the game's own: an organiser proves it's them at the engine,
// and the game's server takes the grant (identity-engine-grants.js) for its own purpose of the same
// name. Each is once-only and short, so a grant is taken once, by one side.
const MINUTE = 60 * 1000;
export const STEP_UP_PURPOSES = {
  ...DEFAULT_PURPOSES,
  organiser: { ttlMs: 5 * MINUTE, once: true },              // opening the organiser tools
  pii: { ttlMs: 5 * MINUTE, once: true },                    // revealing a player's personal data
  review: { ttlMs: 5 * MINUTE, once: true, targeted: true }  // deciding one review
};
// What the engine's confirm page says for the game's purposes
const PURPOSE_TEXT = {
  organiser: 'Open the Patch Quest organiser tools',
  pii: 'Reveal a player\'s personal details',
  review: 'Review a player\'s record',
  account: 'Change a player\'s account or organiser access',
  passkey: 'Change your passkeys'
};

export const CLIENT_ID = 'questconquer-web';
export const ENGINE_PATH = '/idp';
export const APP_PATH = '/idp-app';
// Where the engine sends players back to: the game's own page, marked so it isn't mistaken for
// another sign-in coming back (Strava's is ?strava=connected)
export const RETURN_QUERY = '?signin=identity-engine';
const STORE_PREFIX = 'ie_';
const LINKS = LINKS_COLLECTION.slice(STORE_PREFIX.length);   // the store adds the prefix
const MAX_FIELD = 4096;

const randomId = () => `u${Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(15))).toString('base64url').replace(/[-_]/g, 'x')}`;

// A JWT's claims, without checking its signature (only for one received directly from the issuer)
function claimsOf(jwt) {
  try {
    return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

const jsonResponse = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }
});
const appError = (status, code, message) => jsonResponse({ error: { code, message } }, status);

/**
 * @param {Object} deps
 *   issuerUrl: the engine's public URL, e.g. https://questconquer-dev-id.web.app/idp
 *   siteOrigins: the game's page addresses (site-origins.js); each may sign in and use the bridge
 *   db: Firestore (Admin SDK), or store: an engine Store (tests)
 *   auth: Firebase Admin Auth (verifyIdToken, createCustomToken)
 *   kms: { client, keyVersion }: the engine's signing key in Cloud KMS (anchored on the ledger), or
 *   keys: ({ ledger, clock }) → its signing keys; a local key store if neither is given (tests only)
 *   ledger: if left out, one kept in the store (createStoreLedger)
 *   webauthn: { origins, rpName } (default: the issuer's own origin)
 *   formerSites: relying party IDs the engine was served from before (their passkeys are retired)
 *   clock, logger
 */
export function createIdentityEngineService({ issuerUrl, siteOrigins, db = null, store: givenStore = null, auth, kms = null, keys = null, ledger: givenLedger = null,
  webauthn = null, formerSites = [], clock = systemClock, logger = null }) {
  const issuer = String(issuerUrl).replace(/\/+$/, '');
  const issuerOrigin = new URL(issuer).origin;
  const store = givenStore || createFirestoreStore({ db, prefix: STORE_PREFIX });
  const ledger = givenLedger || createStoreLedger({ store, clock, id: `firestore:${new URL(issuer).host}` });
  const redirectUris = siteOrigins.map(origin => `${origin}/${RETURN_QUERY}`);
  const corsOrigins = new Set(siteOrigins);

  // The engine account for a game account: made the first time they use it (linked by their sign-in)
  async function engineUidFor(firebaseUid, { create }) {
    const existing = await store.get(LINKS, linkIds.game(firebaseUid));
    if (existing || !create) return existing ? existing.engineUid : null;
    return store.transaction(async (tx) => {
      const again = await tx.get(LINKS, linkIds.game(firebaseUid));
      if (again) return again.engineUid;
      const engineUid = randomId();
      const now = clock.now();
      await tx.put(LINKS, linkIds.game(firebaseUid), { engineUid, createdAt: now });
      await tx.put(LINKS, linkIds.engine(engineUid), { firebaseUid, createdAt: now });
      await tx.put('accounts', engineUid, { createdAt: now, createdVia: 'questconquer' });
      return engineUid;
    });
  }

  // A Firebase ID token in the Authorization header: who they are in the game. Revoked tokens and
  // disabled accounts are refused (checkRevoked), and so are anonymous sign-ins
  async function firebaseUser(request) {
    const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(request.headers.get('authorization') || '');
    if (!match) return null;
    try {
      const decoded = await auth.verifyIdToken(match[1], true);
      if (!decoded || (decoded.firebase && decoded.firebase.sign_in_provider === 'anonymous')) return null;
      return decoded;
    } catch {
      return null;
    }
  }

  const keyStoreFor = () => keys || (kms ? ({ ledger: l, clock: c }) => createKmsKeyStore({
    signer: gcpKmsSigner(kms.client), ledger: l, clock: c, versions: [kms.keyVersion]
  }) : null);

  let ready = null;
  function engine() {
    if (!ready) {
      ready = (async () => {
        // The bridge is the engine's client, in this same process: its key is made here at start-up
        // and never leaves it (each instance registers its own; codes are in the shared store)
        const { privateKey, publicKey } = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
        const { kty, crv, x, y } = await globalThis.crypto.subtle.exportKey('jwk', publicKey);
        const idp = await createIdentityProvider({
          issuerUrl: issuer, store, ledger, clock, ...(keyStoreFor() ? { keys: keyStoreFor()({ ledger, clock }) } : {}),
          webauthn: webauthn || { origins: [issuerOrigin], rpName: 'Patch Quest (Identity Engine)' },
          sessionCookie: issuer.startsWith('https:') ? '__session' : null,
          clients: { [CLIENT_ID]: { publicJwk: { kty, crv, x, y }, redirectUris, mayExchangeTo: [] } },
          userAudiences: { [CLIENT_ID]: [] },
          purposes: STEP_UP_PURPOSES,
          // The game's pages ask for checks and passkeys on the engine's own page
          confirm: { origins: siteOrigins, describe: purpose => PURPOSE_TEXT[purpose] || null },
          authenticate: async (request) => {
            const user = await firebaseUser(request);
            if (!user) return null;
            return { uid: await engineUidFor(user.uid, { create: true }), authTime: user.auth_time * 1000 };
          },
          ...(logger ? { requestLog: entry => logger.info('identity engine request', entry) } : {})
        });
        for (const rpID of formerSites) {
          const { retired } = await idp.engine.stepUp.retireSite(rpID, { reason: 'site-moved' });
          if (retired && logger) logger.info('Identity Engine: passkeys for a former site retired', { rpID, retired });
        }
        return { idp, privateKey };
      })();
      ready.catch(() => { ready = null; });
    }
    return ready;
  }

  async function gameAccount(firebaseUid) {
    try {
      return await auth.getUser(firebaseUid);
    } catch (error) {
      if (error && error.code === 'auth/user-not-found') return null;
      throw error;
    }
  }

  /**
   * Erase an engine account whose game account was deleted (ie_erasures/<engine uid>): as the
   * engine's own account deletion does (core my-data.js), without the person's passkey, which the
   * game's deletion already stood in for. Marked deleted first, so nothing more is issued for it;
   * then each part's records; then its personal data in the audit log is crypto-shredded
   * @param {string} engineUid
   * @returns {Promise<Object>} what was removed
   */
  async function eraseEngineAccount(engineUid) {
    const { idp } = await engine();
    const { accounts, stepUp, devices, receipts, assurance, audit } = idp.engine;
    if (await accounts.isDeleted(engineUid)) return { alreadyDeleted: true };
    await accounts.markDeleted(engineUid);
    const removed = {};
    for (const [name, part] of Object.entries({ account: accounts, signIn: stepUp, devices, receipts, identityAssurance: assurance })) {
      if (part && typeof part.forget === 'function') removed[name] = await part.forget(engineUid);
    }
    // Its browser sessions on the engine's site (refused already, as the account is deleted)
    const sessions = await store.find('browserSessions', { uid: engineUid });
    for (const session of sessions) await store.remove('browserSessions', session.id);
    removed.sessions = { browserSessions: sessions.length };
    if (audit.keepsPersonalData) removed.auditLog = await audit.forget(engineUid);
    await audit.log({ type: 'account_deleted', userId: engineUid, via: 'game account deleted', severity: 'high' });
    return removed;
  }

  // The engine's code, redeemed as its client, and the player signed in to the linked game account
  async function firebaseToken(request) {
    let body;
    try { body = await request.json(); } catch { return appError(400, 'invalid-argument', 'Send JSON'); }
    const fields = ['code', 'codeVerifier', 'redirectUri', 'nonce'];
    if (!body || fields.some(f => typeof body[f] !== 'string' || !body[f] || body[f].length > MAX_FIELD)) {
      return appError(400, 'invalid-argument', `Send ${fields.join(', ')}`);
    }
    const { idp, privateKey } = await engine();
    const redeemed = await idp.fetch(new Request(`${issuer}/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: body.code, redirect_uri: body.redirectUri, code_verifier: body.codeVerifier, client_id: CLIENT_ID,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: await createClientAssertion({ clientId: CLIENT_ID, privateKey, audience: `${issuer}/token`, clock })
      })
    }));
    const tokens = await redeemed.json().catch(() => ({}));
    if (!redeemed.ok || !tokens.id_token) {
      return appError(400, 'sign-in-failed', 'That sign-in has expired or was already used: sign in again');
    }
    // The ID token came straight from the engine's token endpoint, in this process, so its claims
    // are checked and its signature needn't be (OpenID Connect Core 3.1.3.7)
    const claims = claimsOf(tokens.id_token);
    const audiences = claims ? [].concat(claims.aud) : [];
    if (!claims || claims.iss !== issuer || !audiences.includes(CLIENT_ID) || !(claims.exp * 1000 > clock.now()) || typeof claims.sub !== 'string') {
      return appError(400, 'sign-in-failed', 'The sign-in could not be checked');
    }
    if (claims.nonce !== body.nonce) return appError(400, 'sign-in-failed', 'That sign-in was for another page');
    const link = await store.get(LINKS, linkIds.engine(claims.sub));
    if (!link) return appError(404, 'not-linked', 'This passkey isn\'t linked to a game account');
    // A deleted game account would be made again by signing in with a custom token: never for one
    // that's gone, or one Firebase has disabled
    const account = await gameAccount(link.firebaseUid);
    if (!account) return appError(404, 'not-linked', 'This passkey isn\'t linked to a game account');
    if (account.disabled) return appError(403, 'account-disabled', 'This game account is disabled');
    const token = await auth.createCustomToken(link.firebaseUid, { ie_acr: String(claims.acr || '') });
    await idp.engine.audit.log({ type: 'app_sign_in', userId: claims.sub, app: CLIENT_ID, acr: String(claims.acr || '') });
    return jsonResponse({ token });
  }

  async function status(request) {
    const user = await firebaseUser(request);
    if (!user) return appError(401, 'unauthenticated', 'Sign in first');
    const engineUid = await engineUidFor(user.uid, { create: false });
    if (!engineUid) return jsonResponse({ linked: false, passkeys: [] });
    const { idp } = await engine();
    const passkeys = await idp.engine.stepUp.passkeys(engineUid);
    return jsonResponse({ linked: true, passkeys: passkeys.map(k => ({ id: k.id, label: k.label, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null })) });
  }

  // The bridge is called from the game's pages (localhost too, in development): CORS for those only
  function withCors(request, response) {
    const origin = request.headers.get('origin');
    if (!origin || !corsOrigins.has(origin)) return response;
    response.headers.set('access-control-allow-origin', origin);
    response.headers.set('vary', 'origin');
    return response;
  }

  /**
   * A Fetch request for /idp/** or /idp-app/** → a Response
   * @param {Request} request
   * @param {Object} [info] - { remoteAddress }
   */
  async function fetch(request, info = {}) {
    const { pathname } = new URL(request.url);
    if (pathname === ENGINE_PATH || pathname.startsWith(`${ENGINE_PATH}/`)) {
      const { idp } = await engine();
      return idp.fetch(request, info);
    }
    if (request.method === 'OPTIONS' && pathname.startsWith(`${APP_PATH}/`)) {
      return withCors(request, new Response(null, { status: 204, headers: {
        'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '600'
      } }));
    }
    try {
      if (request.method === 'POST' && pathname === `${APP_PATH}/firebase-token`) return withCors(request, await firebaseToken(request));
      if (request.method === 'GET' && pathname === `${APP_PATH}/status`) return withCors(request, await status(request));
    } catch (error) {
      if (logger) logger.error('identity engine bridge failed', error);
      return withCors(request, appError(500, 'internal', 'Something went wrong: try again'));
    }
    return appError(404, 'not-found', 'No such endpoint');
  }

  return { fetch, engine, engineUidFor, eraseEngineAccount, redirectUris };
}

/**
 * Serve a Fetch handler as a Cloud Functions (Express-style) request handler. Behind Firebase
 * Hosting the request's own host is the function's, so the URL is rebuilt on the public site
 * @param {Function} handler - (Request, info) → Response
 * @param {string} siteOrigin - e.g. https://questconquer-dev.web.app
 */
export function toExpressHandler(handler, siteOrigin) {
  return async (req, res) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) value.forEach(v => headers.append(name, v));
      else if (value !== undefined) headers.set(name, String(value));
    }
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const request = new Request(`${siteOrigin}${req.originalUrl || req.url}`, {
      method: req.method, headers, body: hasBody && req.rawBody && req.rawBody.length ? req.rawBody : undefined, redirect: 'manual'
    });
    const response = await handler(request, { remoteAddress: req.ip || null });
    res.status(response.status);
    for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.end(Buffer.from(await response.arrayBuffer()));
  };
}
