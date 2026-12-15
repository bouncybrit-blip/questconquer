/**
 * Passkeys for the private details vault (private-vault.js), in the browser: WebAuthn's PRF
 * extension gives a secret that only the passkey can produce, on the player's own device, after
 * their fingerprint, face or PIN. It unlocks the vault there; nothing about it goes to the server.
 *
 *   prfSupport(credentials?)                → 'yes' | 'no' | 'maybe'   (some browsers can't say until tried)
 *   createVaultPasskey({ rpId, uid, name, exclude, credentials? })   → { id, salt, prfOutput }
 *   vaultPasskeySecret({ rpId, passkeys, credentials? })             → { id, prfOutput }
 *   forgetPasskey(rpId, id)                 tells the password manager a removed passkey can go (where it can)
 *
 * These passkeys are separate from organiser passkeys (which the server checks): their user ID is
 * "vault:<uid>", so making one never replaces an organiser's passkey in the player's password
 * manager, and an organiser passkey can't open the vault. The challenge is random and never checked:
 * this proves nothing to the server, it only unlocks data on the device.
 *
 * A passkey belongs to one website address (rpId), so each address (dev, QA, the launch domain)
 * needs its own. In the phone apps the game isn't on a website address: the iPhone app passes its
 * native passkeys in as `credentials` (apps/web/src/native-passkeys.js), for the launch domain.
 * Such a credentials object can answer prfSupport() itself.
 */

const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const toB64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = text => Uint8Array.from(atob(String(text).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

const browserCredentials = () => (globalThis.navigator && globalThis.navigator.credentials) || null;

class PasskeyError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;   // 'unsupported' | 'cancelled'
  }
}

const UNSUPPORTED = 'This device or browser can\'t use a passkey to unlock private details. Try a recent phone, or Chrome, Safari, Edge or Firefox with a password manager that syncs passkeys.';

// The browser's own wording for a closed or timed-out prompt is unhelpful
function friendly(error) {
  if (error instanceof PasskeyError) return error;
  if (error && error.name === 'NotAllowedError') return new PasskeyError('The passkey prompt was closed or timed out.', 'cancelled');
  if (error && error.name === 'InvalidStateError') return new PasskeyError('That device already has a passkey for your private details.', 'exists');
  return error;
}

async function prfSupport(credentials = browserCredentials()) {
  if (credentials && typeof credentials.prfSupport === 'function') return credentials.prfSupport();
  const PKC = globalThis.PublicKeyCredential;
  if (!credentials || !PKC || globalThis.isSecureContext === false) return 'no';
  if (typeof PKC.getClientCapabilities === 'function') {
    try {
      const caps = await PKC.getClientCapabilities();
      if (caps && caps['extension:prf'] === false) return 'no';
      if (caps && caps['extension:prf'] === true) return 'yes';
    } catch {
      // fall through
    }
  }
  return 'maybe';
}

// The password manager may then offer to delete it (a browser feature, where there is one)
function forgetPasskey(rpId, id) {
  const PKC = globalThis.PublicKeyCredential;
  if (!PKC || typeof PKC.signalUnknownCredential !== 'function') return;
  PKC.signalUnknownCredential({ rpId, credentialId: id }).catch(() => {});
}

const prfResult = credential => {
  const ext = credential.getClientExtensionResults ? credential.getClientExtensionResults() : {};
  return ext.prf || {};
};

// The passkey's secret for one salt: a separate prompt, for authenticators that only give it on use
async function secretFor(credentials, rpId, id, salt) {
  const { prfOutput } = await vaultPasskeySecret({ rpId, passkeys: [{ id, salt }], credentials });
  return prfOutput;
}

/**
 * A new passkey for this player's private details
 * @param {Object} o - rpId (the website's address), uid, name (shown in the password manager),
 *                     exclude: ids of the player's existing vault passkeys
 * @returns {Promise<Object>} { id, salt, prfOutput } (id and salt base64url; prfOutput 32 bytes)
 */
async function createVaultPasskey({ rpId, uid, name, exclude = [], credentials = browserCredentials() }) {
  if (!credentials) throw new PasskeyError(UNSUPPORTED, 'unsupported');
  const salt = random(32);
  let credential;
  try {
    credential = await credentials.create({
      publicKey: {
        rp: { id: rpId, name: 'Patch Quest' },
        user: { id: new TextEncoder().encode(`vault:${uid}`), name, displayName: name },
        challenge: random(32),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        attestation: 'none',
        excludeCredentials: exclude.map(id => ({ type: 'public-key', id: fromB64url(id) })),
        timeout: 120000,
        extensions: { prf: { eval: { first: salt } } }
      }
    });
  } catch (error) {
    throw friendly(error);
  }
  if (!credential) throw new PasskeyError('No passkey was made.', 'cancelled');
  const id = toB64url(credential.rawId);
  const prf = prfResult(credential);
  // Some give the secret straight away; others say they can, and give it on first use
  if (prf.results && prf.results.first) return { id, salt: toB64url(salt), prfOutput: new Uint8Array(prf.results.first) };
  if (prf.enabled !== true) {
    // Made, but useless here
    forgetPasskey(rpId, id);
    throw new PasskeyError(UNSUPPORTED, 'unsupported');
  }
  return { id, salt: toB64url(salt), prfOutput: await secretFor(credentials, rpId, id, toB64url(salt)) };
}

/**
 * The secret from whichever of the player's vault passkeys they use
 * @param {Object} o - rpId, passkeys: [{ id, salt }] (from the vault record)
 * @returns {Promise<Object>} { id, prfOutput }
 */
async function vaultPasskeySecret({ rpId, passkeys, credentials = browserCredentials() }) {
  if (!credentials) throw new PasskeyError(UNSUPPORTED, 'unsupported');
  if (!passkeys.length) throw new PasskeyError('You haven\'t added a passkey for your private details', 'none');
  const evalByCredential = {};
  for (const p of passkeys) evalByCredential[p.id] = { first: fromB64url(p.salt) };
  let credential;
  try {
    credential = await credentials.get({
      publicKey: {
        rpId,
        challenge: random(32),
        allowCredentials: passkeys.map(p => ({ type: 'public-key', id: fromB64url(p.id) })),
        userVerification: 'required',
        timeout: 120000,
        extensions: { prf: { evalByCredential } }
      }
    });
  } catch (error) {
    throw friendly(error);
  }
  if (!credential) throw new PasskeyError('The passkey prompt was closed.', 'cancelled');
  const prf = prfResult(credential);
  if (!prf.results || !prf.results.first) throw new PasskeyError(UNSUPPORTED, 'unsupported');
  return { id: toB64url(credential.rawId), prfOutput: new Uint8Array(prf.results.first) };
}

export { prfSupport, createVaultPasskey, vaultPasskeySecret, forgetPasskey, PasskeyError, toB64url, fromB64url };
