// Passkeys for private details (WebAuthn PRF): a passkey gives a secret only it can produce, on the
// player's device. It unlocks the vault there and can replace a forgotten passphrase; the server
// only ever stores a copy of the data key it can't open.

import { describe, test, expect, beforeAll, vi } from 'vitest';
import { PrivateVault } from '@questconquer/identity';
import { createVaultPasskey, vaultPasskeySecret, prfSupport, toB64url, fromB64url } from '../packages/identity/src/vault-passkey.js';
import { createPrivateProfileClient } from '../packages/identity/src/private-profile-client.js';
import { createFakeFirestore } from './support/fake-firestore.js';

const FAST = { iterations: 1000 };   // the app uses 600,000
const subtle = globalThis.crypto.subtle;
const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));

async function hmac(key, data) {
  const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}

/**
 * A fake authenticator behind navigator.credentials. PRF: an HMAC of the salt with a secret only the
 * passkey holds (as real ones do). mode: 'results' (gives the secret on creation), 'enabled' (only
 * on use), 'none' (no PRF)
 */
function fakeAuthenticator({ mode = 'results' } = {}) {
  const keys = new Map();   // id (base64url) -> { secret, rpId, userId }
  const events = [];
  let refuse = null;
  const credentials = {
    async create({ publicKey }) {
      events.push('create');
      if (refuse) throw refuse;
      const id = random(16);
      const secret = random(32);
      keys.set(toB64url(id), { secret, rpId: publicKey.rp.id, userId: new TextDecoder().decode(publicKey.user.id) });
      credentials.lastCreate = publicKey;
      const prf = mode === 'results' ? { enabled: true, results: { first: (await hmac(secret, publicKey.extensions.prf.eval.first)).buffer } }
        : mode === 'enabled' ? { enabled: true } : {};
      return { rawId: id.buffer, getClientExtensionResults: () => (mode === 'none' ? {} : { prf }) };
    },
    async get({ publicKey }) {
      events.push('get');
      if (refuse) throw refuse;
      credentials.lastGet = publicKey;
      // The player picks their first passkey this site allows
      const allowed = publicKey.allowCredentials.map(c => toB64url(c.id));
      const id = allowed.find(a => keys.has(a) && keys.get(a).rpId === publicKey.rpId);
      if (!id) throw Object.assign(new Error('no passkey'), { name: 'NotAllowedError' });
      const salt = publicKey.extensions.prf.evalByCredential[id].first;
      const results = mode === 'none' ? undefined : { first: (await hmac(keys.get(id).secret, salt)).buffer };
      return { rawId: fromB64url(id).buffer, getClientExtensionResults: () => ({ prf: { results } }) };
    },
    refuseNext(error) { refuse = error; }
  };
  return { credentials, keys, events };
}

describe('the vault with passkeys', () => {
  let pat;
  const passkey = { id: 'cred-1', salt: toB64url(random(32)), prfOutput: random(32) };

  beforeAll(async () => {
    pat = await PrivateVault.createVault('pat', 'correct horse battery', FAST);
  });

  test('adding a passkey needs the passphrase (or recovery code)', async () => {
    await expect(PrivateVault.addPasskey('pat', pat.record, {}, passkey)).rejects.toThrow(/passphrase/);
    await expect(PrivateVault.addPasskey('pat', pat.record, { passphrase: 'wrong one!' }, passkey)).rejects.toThrow(/doesn't match/);
    const byCode = await PrivateVault.addPasskey('pat', pat.record, { recoveryCode: pat.recoveryCode }, passkey);
    expect(byCode.passkeys).toHaveLength(1);
  });

  test('the passkey opens the vault; its secret is never stored', async () => {
    const record = await PrivateVault.addPasskey('pat', pat.record, { passphrase: 'correct horse battery' }, { ...passkey, label: 'Chrome on Mac' });
    const box = await PrivateVault.sealFields('pat', pat.keys, { phone: '555-0100' });
    const keys = await PrivateVault.unlockWithPasskey('pat', record, passkey);
    expect(await PrivateVault.openFields('pat', keys, box)).toEqual({ phone: '555-0100' });
    expect(record.passkeys[0]).toMatchObject({ id: 'cred-1', salt: passkey.salt, label: 'Chrome on Mac' });
    expect(JSON.stringify(record)).not.toContain(toB64url(passkey.prfOutput));
    // The rest of the vault is as it was
    expect(record.dekByPassphrase).toEqual(pat.record.dekByPassphrase);
    expect(record.dekByRecovery).toEqual(pat.record.dekByRecovery);
  });

  test('another secret, another passkey, or another player\'s record: refused', async () => {
    const record = await PrivateVault.addPasskey('pat', pat.record, { passphrase: 'correct horse battery' }, passkey);
    await expect(PrivateVault.unlockWithPasskey('pat', record, { ...passkey, prfOutput: random(32) })).rejects.toThrow(/doesn't match/);
    await expect(PrivateVault.unlockWithPasskey('pat', record, { ...passkey, id: 'cred-2' })).rejects.toThrow(/isn't set up/);
    // The copy is bound to its passkey and to its player
    const moved = { ...record, passkeys: [{ ...record.passkeys[0], id: 'cred-2' }] };
    await expect(PrivateVault.unlockWithPasskey('pat', moved, { ...passkey, id: 'cred-2' })).rejects.toThrow(/doesn't match/);
    await expect(PrivateVault.unlockWithPasskey('kim', record, passkey)).rejects.toThrow(/doesn't match/);
  });

  test('a forgotten passphrase: the passkey sets a new one; the recovery code and passkey still work', async () => {
    const record = await PrivateVault.addPasskey('pat', pat.record, { passphrase: 'correct horse battery' }, passkey);
    const renewed = await PrivateVault.rewrapPassphrase('pat', record, { passkey }, 'a brand new phrase');
    await expect(PrivateVault.unlock('pat', renewed, 'correct horse battery')).rejects.toThrow(/doesn't match/);
    await PrivateVault.unlock('pat', renewed, 'a brand new phrase');
    await PrivateVault.unlockWithRecovery('pat', renewed, pat.recoveryCode);
    await PrivateVault.unlockWithPasskey('pat', renewed, passkey);
  });

  test('a removed passkey no longer opens it; up to 5 passkeys', async () => {
    let record = await PrivateVault.addPasskey('pat', pat.record, { passphrase: 'correct horse battery' }, passkey);
    record = PrivateVault.removePasskey(record, 'cred-1');
    await expect(PrivateVault.unlockWithPasskey('pat', record, passkey)).rejects.toThrow(/isn't set up/);
    for (let i = 0; i < PrivateVault.MAX_PASSKEYS; i++) {
      record = await PrivateVault.addPasskey('pat', record, { passphrase: 'correct horse battery' }, { ...passkey, id: `c${i}` });
    }
    await expect(PrivateVault.addPasskey('pat', record, { passphrase: 'correct horse battery' }, { ...passkey, id: 'one-more' })).rejects.toThrow(/up to 5/);
  });
});

describe('passkeys in the browser (WebAuthn PRF)', () => {
  test('a new passkey: its own user ID (never replacing an organiser passkey), fingerprint or PIN required, no attestation', async () => {
    const { credentials } = fakeAuthenticator();
    const made = await createVaultPasskey({ rpId: 'questconquer-dev.web.app', uid: 'pat', name: 'Private details (Pat)', exclude: ['AAAA'], credentials });
    const options = credentials.lastCreate;
    expect(new TextDecoder().decode(options.user.id)).toBe('vault:pat');
    expect(options.rp.id).toBe('questconquer-dev.web.app');
    expect(options.authenticatorSelection.userVerification).toBe('required');
    expect(options.attestation).toBe('none');
    expect(options.excludeCredentials.map(c => toB64url(c.id))).toEqual(['AAAA']);
    expect(toB64url(options.extensions.prf.eval.first)).toBe(made.salt);
    expect(made.prfOutput).toHaveLength(32);
  });

  test('the same passkey and salt give the same secret; it\'s asked for by that salt', async () => {
    const { credentials } = fakeAuthenticator();
    const made = await createVaultPasskey({ rpId: 'site', uid: 'pat', name: 'x', credentials });
    const again = await vaultPasskeySecret({ rpId: 'site', passkeys: [{ id: made.id, salt: made.salt }], credentials });
    expect(again.id).toBe(made.id);
    expect(again.prfOutput).toEqual(made.prfOutput);
    expect(credentials.lastGet.userVerification).toBe('required');
    expect(Object.keys(credentials.lastGet.extensions.prf.evalByCredential)).toEqual([made.id]);
  });

  test('an authenticator that gives the secret only on use: asked straight after', async () => {
    const { credentials, events } = fakeAuthenticator({ mode: 'enabled' });
    const made = await createVaultPasskey({ rpId: 'site', uid: 'pat', name: 'x', credentials });
    expect(events).toEqual(['create', 'get']);
    const again = await vaultPasskeySecret({ rpId: 'site', passkeys: [made], credentials });
    expect(again.prfOutput).toEqual(made.prfOutput);
  });

  test('no PRF, a closed prompt, or no browser support: a clear message', async () => {
    const none = fakeAuthenticator({ mode: 'none' });
    await expect(createVaultPasskey({ rpId: 'site', uid: 'pat', name: 'x', credentials: none.credentials })).rejects.toMatchObject({ reason: 'unsupported' });
    const closed = fakeAuthenticator();
    closed.credentials.refuseNext(Object.assign(new Error('The operation either timed out or was not allowed'), { name: 'NotAllowedError' }));
    await expect(createVaultPasskey({ rpId: 'site', uid: 'pat', name: 'x', credentials: closed.credentials })).rejects.toThrow(/closed or timed out/);
    expect(await prfSupport(null)).toBe('no');
  });

  test('a passkey for another website address is no use here', async () => {
    const { credentials } = fakeAuthenticator();
    const made = await createVaultPasskey({ rpId: 'questconquer-dev.web.app', uid: 'pat', name: 'x', credentials });
    await expect(vaultPasskeySecret({ rpId: 'territory-conquest-a668b.web.app', passkeys: [made], credentials })).rejects.toThrow(/closed or timed out/);
  });
});

describe('the private details client with passkeys', () => {
  function setup(options = {}) {
    const fake = createFakeFirestore();
    const auth = fakeAuthenticator();
    const reads = [];
    // Note when the database is read, to check the passkey prompt opens first
    const db = {
      collection: (name) => {
        const col = fake.db.collection(name);
        return {
          ...col,
          doc: (id) => {
            const ref = col.doc(id);
            return { get: async () => { auth.events.push(`read:${name}`); reads.push(name); return ref.get(); }, set: (...a) => ref.set(...a), delete: () => ref.delete() };
          }
        };
      }
    };
    const client = createPrivateProfileClient({ db, api: async () => ({}), credentials: auth.credentials, rpId: 'questconquer-dev.web.app', ...options });
    return { fake, auth, client };
  }

  test('add, lock, unlock with the passkey, then choose a new passphrase with it', async () => {
    const { fake, auth, client } = setup();
    await client.create('pat', 'correct horse battery');
    await client.save('pat', { phone: '555-0100' }, { phone: 'private' });

    await expect(client.passkeys.checkPassphrase('pat', 'wrong one!')).rejects.toThrow(/doesn't match/);
    expect(auth.events).not.toContain('create');   // no passkey left behind for a typo
    await client.passkeys.checkPassphrase('pat', 'correct horse battery');
    await client.passkeys.add('pat', 'correct horse battery', { name: 'Private details (pat)', label: 'Chrome on Mac' });
    expect((await client.status('pat')).passkeys).toEqual([expect.objectContaining({ label: 'Chrome on Mac' })]);
    // What's stored: the passkey's id, salt and wrapped copy of the key, never its secret
    const stored = fake.get('privateProfiles/pat').vault.passkeys[0];
    expect(Object.keys(stored).sort()).toEqual(['createdAt', 'dek', 'id', 'label', 'salt']);

    await client.lock('pat');
    await expect(client.load('pat')).rejects.toThrow(/Unlock/);
    await client.passkeys.unlock('pat');
    expect((await client.load('pat')).fields).toEqual({ phone: '555-0100' });

    await client.lock('pat');
    await client.passkeys.recover('pat', 'a brand new phrase');
    await client.lock('pat');
    await expect(client.unlock('pat', 'correct horse battery')).rejects.toThrow(/doesn't match/);
    await client.unlock('pat', 'a brand new phrase');
    expect((await client.load('pat')).fields).toEqual({ phone: '555-0100' });
  }, 30000);

  test('the passkey prompt opens before anything slow (browsers allow it only straight after a tap)', async () => {
    const { auth, client } = setup();
    await client.create('pat', 'correct horse battery');
    await client.passkeys.checkPassphrase('pat', 'correct horse battery');
    auth.events.length = 0;
    await client.passkeys.add('pat', 'correct horse battery');
    expect(auth.events[0]).toBe('create');
    await client.lock('pat');
    await client.status('pat');   // the page reads the record when it draws
    auth.events.length = 0;
    await client.passkeys.unlock('pat');
    expect(auth.events[0]).toBe('get');
  }, 30000);

  test('a removed passkey no longer unlocks', async () => {
    const { client } = setup();
    await client.create('pat', 'correct horse battery');
    await client.passkeys.checkPassphrase('pat', 'correct horse battery');
    await client.passkeys.add('pat', 'correct horse battery');
    const [{ id }] = await client.passkeys.list('pat');
    await client.passkeys.remove('pat', id);
    await client.lock('pat');
    await expect(client.passkeys.unlock('pat')).rejects.toThrow(/haven't added a passkey/);
  }, 30000);

  test('in the phone apps, passkeys aren\'t offered (for now)', async () => {
    const { client } = setup({ passkeys: false });
    expect(await client.passkeys.support()).toBe('no');
  });
});
