/**
 * Signing in with a passkey through Identity Engine, beside the usual sign-ins (the development
 * project only, for now; the server side is functions/src/identity-engine.js).
 *
 *   const engine = createEngineSignIn({ issuer, auth })
 *   engine.start()            off to the engine's sign-in page (authorization code with PKCE)
 *   await engine.finish()     back from it: true if this page load was its answer, and the player
 *                             is then signed in to Firebase (a custom token for their linked account)
 *   engine.canEnrolHere       passkeys belong to the engine's site: they're set up there only
 *   await engine.status()     → { linked, passkeys: [{ id, label, createdAt, lastUsedAt }] }
 *   await engine.enrol(label, grantId?)   set up a passkey for the signed-in player (a first one needs a
 *                             sign-in in the last 10 minutes; another one needs a 'passkey' grant)
 *   await engine.stepUp(purpose, target?) → { grantId, expiresAt }   the player's engine passkey, for one
 *                             purpose: organisers' checks go this way (the game's server takes the grant,
 *                             stepUp.redeem; packages/identity/src/client.js engineStepUp)
 *
 *   startEngineUi({ engine, $ })   the sign-in button and the Profile section
 */

import { startRegistration, startAuthentication } from '@simplewebauthn/browser';

const PENDING = 'identityEngineSignIn';
const RETURN_QUERY = '?signin=identity-engine';

const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export function createEngineSignIn({ issuer, auth }) {
  const site = new URL(issuer).origin;
  const bridge = `${site}/idp-app`;

  async function call(url, { method = 'GET', body, token } = {}) {
    const response = await fetch(url, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((json.error && json.error.message) || `Identity Engine: HTTP ${response.status}`);
    return json;
  }

  async function start() {
    const verifier = random();
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const pending = { state: random(), nonce: random(), verifier, redirectUri: `${location.origin}/${RETURN_QUERY}` };
    sessionStorage.setItem(PENDING, JSON.stringify(pending));
    const url = new URL(`${issuer}/authorize`);
    const params = {
      client_id: 'questconquer-web', response_type: 'code', scope: 'openid', redirect_uri: pending.redirectUri,
      state: pending.state, nonce: pending.nonce, code_challenge: challenge, code_challenge_method: 'S256'
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    location.assign(url.toString());
  }

  async function finish() {
    const params = new URLSearchParams(location.search);
    if (params.get('signin') !== 'identity-engine') return false;
    history.replaceState(null, '', location.pathname + location.hash);
    let pending = null;
    try { pending = JSON.parse(sessionStorage.getItem(PENDING) || 'null'); } catch { /* none */ }
    sessionStorage.removeItem(PENDING);
    if (params.get('error')) throw new Error(params.get('error_description') || 'Passkey sign-in was cancelled.');
    // Only an answer to a sign-in this browser started, from the engine it went to
    if (!pending || params.get('state') !== pending.state || params.get('iss') !== issuer) throw new Error('That sign-in didn\'t start here: try again.');
    const { token } = await call(`${bridge}/firebase-token`, {
      method: 'POST', body: { code: params.get('code'), codeVerifier: pending.verifier, redirectUri: pending.redirectUri, nonce: pending.nonce }
    });
    await auth.signInWithCustomToken(token);
    return true;
  }

  const idToken = async () => {
    if (!auth.currentUser) throw new Error('Sign in first');
    return auth.currentUser.getIdToken();
  };

  async function status() {
    return call(`${bridge}/status`, { token: await idToken() });
  }

  async function enrol(label, grantId = null) {
    const token = await idToken();
    const { challengeId, options } = await call(`${issuer}/passkeys/registration-options`, { method: 'POST', body: grantId ? { grantId } : {}, token });
    const response = await startRegistration({ optionsJSON: options });
    return call(`${issuer}/passkeys/register`, { method: 'POST', body: { challengeId, response, label }, token });
  }

  async function stepUp(purpose, target = null) {
    const token = await idToken();
    const { challengeId, options } = await call(`${issuer}/step-up/options`, { method: 'POST', body: target ? { purpose, target } : { purpose }, token });
    const response = await startAuthentication({ optionsJSON: options });
    return call(`${issuer}/step-up/verify`, { method: 'POST', body: { challengeId, response, purpose }, token });
  }

  return { start, finish, status, enrol, stepUp, canEnrolHere: location.origin === site, site };
}

/**
 * The sign-in panel's passkey button and the Profile tab's section
 * @param {Object} deps - engine (createEngineSignIn) or null; $ (id → element); onError(text)
 */
export function startEngineUi({ engine, $, onError }) {
  const button = $('engineSignInBtn');
  const section = $('engineSection');
  if (!engine) return { refresh() {} };
  button.hidden = false;
  button.addEventListener('click', () => engine.start().catch(error => onError(error.message)));
  engine.finish().catch(error => onError(`Passkey sign-in: ${error.message}`));

  const status = $('engineStatus');
  const enrolBtn = $('engineEnrolBtn');
  const message = $('engineMessage');
  const say = (text, type = '') => { message.textContent = text; message.className = `message ${type}`; };

  async function refresh() {
    section.hidden = false;
    try {
      const { linked, passkeys } = await engine.status();
      status.textContent = linked && passkeys.length
        ? `Set up: ${passkeys.map(k => k.label).join(', ')}. Use "Sign in with a passkey" next time.`
        : 'Not set up yet.';
      enrolBtn.hidden = !engine.canEnrolHere || (linked && passkeys.length > 0);
      if (!engine.canEnrolHere && !(linked && passkeys.length)) say(`Passkeys belong to ${engine.site}: set one up there.`);
    } catch (error) {
      status.textContent = 'Couldn\'t check.';
      say(error.message, 'error');
    }
  }

  enrolBtn.addEventListener('click', async () => {
    say('');
    enrolBtn.disabled = true;
    try {
      await engine.enrol(navigator.userAgent.includes('Mobile') ? 'Phone' : 'Computer');
      say('Passkey set up. You can now sign in with it.', 'success');
      await refresh();
    } catch (error) {
      // A first passkey needs a fresh sign-in (the engine's rule): say so plainly
      say(/10 minutes/.test(error.message) ? 'Sign out and in again, then set up the passkey within 10 minutes.' : error.message, 'error');
    } finally {
      enrolBtn.disabled = false;
    }
  });

  return { refresh };
}
