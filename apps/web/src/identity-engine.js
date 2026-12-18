/**
 * Signing in with a passkey through Identity Engine, beside the usual sign-ins (the development
 * project only, for now; the server side is functions/src/identity-engine.js).
 *
 *   const engine = createEngineSignIn({ issuer, auth })
 *   engine.start()            off to the engine's sign-in page (authorization code with PKCE)
 *   await engine.finish()     back from it: true if this page load was its answer, and the player
 *                             is then signed in to Firebase (a custom token for their linked account)
 *   await engine.status()     → { linked, passkeys: [{ id, label, createdAt, lastUsedAt }] }
 *
 * The engine's passkeys belong to its own site, and only its own pages ask for them: each of these
 * opens its confirm page in a popup (call them straight from a click, before awaiting anything, or
 * the browser may block the popup), and the answer comes back to this page alone.
 *   await engine.enrol(label)  set up a passkey for the signed-in player (a first one needs a sign-in
 *                             in the last 10 minutes; another one needs one they have, on that page)
 *   await engine.stepUp(purpose, target?) → { grantId, expiresAt }   the player's engine passkey, for one
 *                             purpose: organisers' checks go this way (the game's server takes the grant,
 *                             stepUp.redeem; packages/identity/src/client.js engineStepUp)
 *   await engine.addPasskey(label, purpose) → { passkeyId, grantId }   a passkey for `purpose`: a new one,
 *                             or one they have (organisers adopting one, passkey.adopt)
 *
 *   startEngineUi({ engine, $ })   the sign-in button and the Profile section
 */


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
    if (!response.ok) throw Object.assign(new Error((json.error && json.error.message) || `Identity Engine: HTTP ${response.status}`), { details: (json.error && json.error.details) || null });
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

  // The engine's confirm page, in a popup: opened first (while the click still counts), then sent to
  // the request this page pushed. Its answer is a message from the engine's site, for this request
  function confirm(body) {
    const popup = window.open('about:blank', 'identity-engine-confirm', 'popup,width=480,height=640');
    if (!popup) return Promise.reject(new Error('Allow pop-ups for this site, then try again: your passkey is checked in a window of its own.'));
    return new Promise((resolve, reject) => {
      let requestId = null;
      let watch = null;
      const done = (error, result) => {
        window.removeEventListener('message', onMessage);
        clearInterval(watch);
        if (error) { if (!popup.closed) popup.close(); reject(error); } else resolve(result);
      };
      function onMessage(event) {
        if (event.origin !== site || !event.data || event.data.type !== 'identity-engine:confirm' || event.data.request !== requestId) return;
        done(null, event.data.result);
      }
      window.addEventListener('message', onMessage);
      watch = setInterval(() => { if (popup.closed) done(new Error('The passkey window was closed before it finished.')); }, 500);
      idToken()
        .then(token => call(`${issuer}/confirm/requests`, { method: 'POST', body, token }))
        .then(({ requestId: id, url }) => { requestId = id; popup.location.href = url; })
        .catch(error => done(error));
    });
  }

  const stepUp = (purpose, target = null) => confirm(target ? { kind: 'step-up', purpose, target } : { kind: 'step-up', purpose });
  const enrol = label => confirm({ kind: 'passkey', label });
  const addPasskey = (label, purpose) => confirm({ kind: 'passkey', label, purpose, allowExisting: true });

  return { start, finish, status, enrol, stepUp, addPasskey, site };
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
      enrolBtn.hidden = linked && passkeys.length > 0;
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
