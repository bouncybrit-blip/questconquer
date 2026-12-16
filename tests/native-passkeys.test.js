// Passkeys for private details in the iPhone app: the native plugin (VaultPasskeyPlugin.swift),
// seen through apps/web/src/native-passkeys.js, works with the same vault-passkey.js as the browser.
// The plugin is faked here as iOS behaves: a secret per passkey, and the PRF answer an HMAC of the salt

import { describe, test, expect } from 'vitest';
import { nativeCredentials } from '../apps/web/src/native-passkeys.js';
import { createVaultPasskey, vaultPasskeySecret, prfSupport, PasskeyError, toB64url, fromB64url } from '../packages/identity/src/vault-passkey.js';

const subtle = globalThis.crypto.subtle;
const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
async function hmac(key, data) {
  const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}
const pluginError = code => Object.assign(new Error(code), { code });

/** mode: 'results' (iOS gives the secret when making the passkey), 'onUse' (only when it's used); ios18: PRF available */
function fakePlugin({ mode = 'results', ios18 = true } = {}) {
  const keys = new Map();   // id -> { secret, rpId, userId }
  const calls = [];
  let refuse = null;
  return {
    keys, calls,
    refuseNext(code) { refuse = pluginError(code); },
    async support() { return { prf: ios18 }; },
    async create(options) {
      calls.push(['create', options]);
      if (refuse) { const e = refuse; refuse = null; throw e; }
      if (!ios18) throw pluginError('UNSUPPORTED');
      if (options.exclude.some(id => keys.has(id))) throw pluginError('EXISTS');
      const id = toB64url(random(16));
      const secret = random(32);
      keys.set(id, { secret, rpId: options.rpId, userId: new TextDecoder().decode(fromB64url(options.userId)) });
      const prf = mode === 'results' ? toB64url(await hmac(secret, fromB64url(options.salt))) : null;
      return { id, prfSupported: true, prf };
    },
    async get(options) {
      calls.push(['get', options]);
      if (refuse) { const e = refuse; refuse = null; throw e; }
      const pick = options.allow.find(a => keys.has(a.id) && keys.get(a.id).rpId === options.rpId);
      if (!pick) throw pluginError('CANCELLED');
      return { id: pick.id, prf: toB64url(await hmac(keys.get(pick.id).secret, fromB64url(pick.salt))) };
    }
  };
}

const RP = 'patchquest.site';

describe('passkeys for private details in the iPhone app', () => {
  test('a passkey made in the app gives the same secret when it is used later, on the launch domain', async () => {
    const plugin = fakePlugin();
    const credentials = nativeCredentials(plugin);
    const made = await createVaultPasskey({ rpId: RP, uid: 'olive', name: 'Olive', credentials });
    expect(made.prfOutput).toHaveLength(32);

    const [, options] = plugin.calls[0];
    expect(options.rpId).toBe(RP);
    expect(new TextDecoder().decode(fromB64url(options.userId))).toBe('vault:olive');   // never an organiser passkey
    expect(fromB64url(options.salt)).toEqual(fromB64url(made.salt));

    const used = await vaultPasskeySecret({ rpId: RP, passkeys: [{ id: made.id, salt: made.salt }], credentials });
    expect(used.id).toBe(made.id);
    expect(used.prfOutput).toEqual(made.prfOutput);
  });

  test('when iOS gives the secret only on use, making the passkey asks once more and still unlocks', async () => {
    const plugin = fakePlugin({ mode: 'onUse' });
    const made = await createVaultPasskey({ rpId: RP, uid: 'olive', name: 'Olive', credentials: nativeCredentials(plugin) });
    expect(plugin.calls.map(c => c[0])).toEqual(['create', 'get']);
    expect(made.prfOutput).toEqual(await hmac(plugin.keys.get(made.id).secret, fromB64url(made.salt)));
  });

  test('each passkey uses its own salt, and the player\'s other passkeys are excluded when adding one', async () => {
    const plugin = fakePlugin();
    const credentials = nativeCredentials(plugin);
    const first = await createVaultPasskey({ rpId: RP, uid: 'olive', name: 'Olive', credentials });
    await expect(createVaultPasskey({ rpId: RP, uid: 'olive', name: 'Olive', exclude: [first.id], credentials }))
      .rejects.toMatchObject({ reason: 'exists' });
    expect(plugin.calls[1][1].exclude).toEqual([first.id]);

    const phone = await createVaultPasskey({ rpId: RP, uid: 'olive', name: 'Olive', credentials });
    const used = await vaultPasskeySecret({ rpId: RP, passkeys: [{ id: first.id, salt: first.salt }, { id: phone.id, salt: phone.salt }], credentials });
    const asked = plugin.calls.at(-1)[1].allow;
    expect(asked).toEqual([{ id: first.id, salt: first.salt }, { id: phone.id, salt: phone.salt }]);
    expect(used.prfOutput).toEqual(first.prfOutput);
  });

  test('closing the prompt reads as cancelled, like the browser', async () => {
    const plugin = fakePlugin();
    plugin.refuseNext('CANCELLED');
    const error = await createVaultPasskey({ rpId: RP, uid: 'olive', name: 'Olive', credentials: nativeCredentials(plugin) }).catch(e => e);
    expect(error).toBeInstanceOf(PasskeyError);
    expect(error.reason).toBe('cancelled');
  });

  test('before iOS 18 there is no PRF: support says no, and the vault keeps to the passphrase', async () => {
    const plugin = fakePlugin({ ios18: false });
    const credentials = nativeCredentials(plugin);
    expect(await prfSupport(credentials)).toBe('no');
    expect(await prfSupport(nativeCredentials(fakePlugin()))).toBe('yes');
  });

  test('a passkey for another site is not offered (each site has its own)', async () => {
    const plugin = fakePlugin();
    const credentials = nativeCredentials(plugin);
    const made = await createVaultPasskey({ rpId: 'territory-conquest-a668b.web.app', uid: 'olive', name: 'Olive', credentials });
    await expect(vaultPasskeySecret({ rpId: RP, passkeys: [{ id: made.id, salt: made.salt }], credentials }))
      .rejects.toMatchObject({ reason: 'cancelled' });
  });
});
