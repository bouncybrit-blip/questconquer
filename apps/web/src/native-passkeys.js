/**
 * Passkeys for private details in the iPhone app: the native VaultPasskey plugin
 * (ios/App/App/VaultPasskeyPlugin.swift) made to look like the browser's navigator.credentials, so
 * the identity package's vault-passkey.js works the same in the app as on the website.
 *
 *   nativeCredentials(plugin) → { create({ publicKey }), get({ publicKey }), prfSupport() }
 *
 * Only what vault-passkey.js asks for is passed on: the site (rpId), the user ID and name, the
 * passkeys to exclude or allow, and the PRF salts. Answers come back as WebAuthn-shaped objects
 * (rawId, getClientExtensionResults().prf). Errors keep the browser's names (NotAllowedError when
 * the prompt is closed, InvalidStateError when the passkey is already there), so the same messages show.
 */

const toB64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = text => Uint8Array.from(atob(String(text).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const bytes = value => (value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength));

// The plugin's error codes, as the errors a browser would give
function asBrowserError(error) {
  const code = error && error.code;
  const named = name => Object.assign(new Error(error.message || name), { name });
  if (code === 'CANCELLED') return named('NotAllowedError');
  if (code === 'EXISTS') return named('InvalidStateError');
  if (code === 'UNSUPPORTED') return named('NotSupportedError');
  return error;
}

async function call(plugin, method, options) {
  try {
    return await plugin[method](options);
  } catch (error) {
    throw asBrowserError(error);
  }
}

const credentialFrom = (id, prf) => ({
  rawId: fromB64url(id).buffer,
  getClientExtensionResults: () => ({ prf })
});

export function nativeCredentials(plugin) {
  return {
    async prfSupport() {
      try {
        return (await plugin.support()).prf ? 'yes' : 'no';
      } catch {
        return 'no';
      }
    },

    async create({ publicKey }) {
      const salt = publicKey.extensions && publicKey.extensions.prf && publicKey.extensions.prf.eval && publicKey.extensions.prf.eval.first;
      const made = await call(plugin, 'create', {
        rpId: publicKey.rp.id,
        userId: toB64url(bytes(publicKey.user.id)),
        name: publicKey.user.name,
        challenge: toB64url(bytes(publicKey.challenge)),
        exclude: (publicKey.excludeCredentials || []).map(c => toB64url(bytes(c.id))),
        salt: toB64url(bytes(salt))
      });
      const prf = made.prf ? { enabled: true, results: { first: fromB64url(made.prf).buffer } } : { enabled: Boolean(made.prfSupported) };
      return credentialFrom(made.id, prf);
    },

    async get({ publicKey }) {
      const evalByCredential = (publicKey.extensions && publicKey.extensions.prf && publicKey.extensions.prf.evalByCredential) || {};
      const allow = (publicKey.allowCredentials || []).map(c => {
        const id = toB64url(bytes(c.id));
        const salt = evalByCredential[id] && evalByCredential[id].first;
        return salt ? { id, salt: toB64url(bytes(salt)) } : null;
      }).filter(Boolean);
      const used = await call(plugin, 'get', { rpId: publicKey.rpId, challenge: toB64url(bytes(publicKey.challenge)), allow });
      return credentialFrom(used.id, used.prf ? { results: { first: fromB64url(used.prf).buffer } } : {});
    }
  };
}
