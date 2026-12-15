/**
 * The private details client (part of the identity client): a player's private details, encrypted
 * on their device with their passphrase (private-vault.js). The server and organisers only ever
 * get ciphertext, plus which details exist and how each is shared.
 *
 *   status(uid)                    → { set, unlocked, present, shares, passkeys: [{ id, label, createdAt }] }
 *   create(uid, passphrase)        → { recoveryCode }   a new vault (shown once: the player keeps it)
 *   unlock(uid, passphrase, { remember })   remember: keep the key on this device (can't be exported)
 *   recover(uid, recoveryCode, newPassphrase)   a forgotten passphrase
 *   passkeys.support()             → 'yes' | 'no' | 'maybe'   (always 'no' in the phone apps, for now)
 *   passkeys.list(uid)             → [{ id, label, createdAt }]
 *   passkeys.checkPassphrase(uid, passphrase)      before add: a wrong passphrase shouldn't leave a passkey behind
 *   passkeys.add(uid, passphrase, { name, label })   a passkey that unlocks the details (needs the passphrase)
 *   passkeys.remove(uid, id)
 *   passkeys.unlock(uid, { remember })               unlock with a passkey
 *   passkeys.recover(uid, newPassphrase, { remember })   a forgotten passphrase: a passkey, then a new one
 *   Browsers (Safari especially) only open the passkey prompt straight after a tap, so these start it
 *   before anything slow: from the record status() last read, then the passphrase or saving.
 *   lock(uid)                      forget the key on this device
 *   load(uid)                      → { fields, shares }
 *   save(uid, fields, shares, { teamId, teammateIds })   seals the details; publishes what's shared with
 *                                  all players (through the API, which checks it), and encrypts what's
 *                                  shared with teammates for each current teammate who has a key
 *                                  → { waitingFor: [teammates without a key yet] }
 *   syncTeam(uid, { teamId, teammateIds })   the same teammate step, e.g. after the team changed
 *   fromTeammates(uid, teamId)     → { ownerId: { field: value } }   what teammates share with this player
 *
 * Storage: privateProfiles/{uid} { vault, fields, present, shares } (owner only), playerKeys/{uid}
 * { publicKey } (anyone signed in), teamShares/{uid} { teamId, recipientIds, recipients } (owner and
 * those teammates).
 */

import * as Vault from './private-vault.js';
import { prfSupport, createVaultPasskey, vaultPasskeySecret, forgetPasskey } from './vault-passkey.js';
import { PRIVATE_FIELDS, shareValue } from './profile-fields.js';

const DB_NAME = 'questconquer-private';

// The unlocked keys, remembered on this device (CryptoKeys stored as they are: not exportable)
function idb(action) {
  return new Promise((resolve) => {
    if (!globalThis.indexedDB) return resolve(null);
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('keys');
    request.onerror = () => resolve(null);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('keys', 'readwrite');
      const result = action(tx.objectStore('keys'));
      tx.oncomplete = () => { db.close(); resolve(result && result.result !== undefined ? result.result : null); };
      tx.onerror = () => { db.close(); resolve(null); };
    };
  });
}

/**
 * @param {Object} deps - db, api; passkeys: false where WebAuthn can't reach the game's website
 *   address (the phone apps without native passkeys); credentials and rpId: the iPhone app's
 *   native passkeys and the launch domain, or fakes in tests (default: the browser's, and this
 *   page's address)
 */
function createPrivateProfileClient({ db, api, passkeys: passkeysAllowed = true, credentials, rpId }) {
  const site = () => rpId || globalThis.location.hostname;
  const unlocked = new Map();   // uid -> keys
  const profiles = () => db.collection('privateProfiles');

  async function keysFor(uid) {
    if (unlocked.has(uid)) return unlocked.get(uid);
    const stored = await idb(store => store.get(uid));
    if (stored && stored.dek && stored.privateKey) {
      unlocked.set(uid, stored);
      return stored;
    }
    return null;
  }

  async function requireKeys(uid) {
    const keys = await keysFor(uid);
    if (!keys) throw new Error('Unlock your private details first');
    return keys;
  }

  async function remember(uid, keys, keep) {
    unlocked.set(uid, keys);
    if (keep) await idb(store => store.put(keys, uid));
  }

  const lastRead = new Map();   // uid -> the record as last read (for the passkey prompts)
  async function readDoc(uid) {
    const doc = await profiles().doc(uid).get();
    const data = doc.exists ? doc.data() : null;
    lastRead.set(uid, data);
    return data;
  }
  const recordFor = async uid => (lastRead.get(uid) || await readDoc(uid));
  async function vaultFor(uid) {
    const data = await recordFor(uid);
    if (!data || !data.vault) throw new Error('Set up your private details first');
    return data;
  }
  async function write(uid, data) {
    await profiles().doc(uid).set(data);
    lastRead.set(uid, data);
  }

  // Shares for current teammates who have a key; the rest wait until they set up private details
  async function syncTeam(uid, { teamId, teammateIds = [] }) {
    const ref = db.collection('teamShares').doc(uid);
    const data = await readDoc(uid);
    const keys = await keysFor(uid);
    if (!data || !keys) return { waitingFor: [] };
    const fields = data.fields ? await Vault.openFields(uid, keys, data.fields) : {};
    const values = {};
    for (const { key } of PRIVATE_FIELDS) {
      if ((data.shares || {})[key] === 'team') {
        const value = shareValue(key, fields);
        if (value != null) values[key] = value;
      }
    }
    if (!teamId || !Object.keys(values).length || !teammateIds.length) {
      await ref.delete().catch(() => {});
      return { waitingFor: [] };
    }
    const recipients = {};
    const waitingFor = [];
    for (const id of teammateIds) {
      const keyDoc = await db.collection('playerKeys').doc(id).get();
      if (!keyDoc.exists || !keyDoc.data().publicKey) {
        waitingFor.push(id);
        continue;
      }
      recipients[id] = await Vault.shareFor(uid, keys, id, keyDoc.data().publicKey, values);
    }
    await ref.set({ teamId, recipientIds: Object.keys(recipients), recipients, updatedAt: Date.now() });
    return { waitingFor };
  }

  return {
    async status(uid) {
      const data = await readDoc(uid);
      return {
        set: Boolean(data && data.vault),
        unlocked: Boolean(await keysFor(uid)),
        present: (data && data.present) || [],
        shares: (data && data.shares) || {},
        passkeys: ((data && data.vault && data.vault.passkeys) || []).map(({ id, label, createdAt }) => ({ id, label, createdAt }))
      };
    },

    async create(uid, passphrase, { remember: keep = true } = {}) {
      const { record, keys, recoveryCode } = await Vault.createVault(uid, passphrase);
      await write(uid, { vault: record, fields: await Vault.sealFields(uid, keys, {}), present: [], shares: {}, updatedAt: Date.now() });
      await db.collection('playerKeys').doc(uid).set({ publicKey: record.publicKey, updatedAt: Date.now() });
      await remember(uid, keys, keep);
      return { recoveryCode };
    },

    async unlock(uid, passphrase, { remember: keep = true } = {}) {
      const data = await readDoc(uid);
      if (!data || !data.vault) throw new Error('Set up your private details first');
      await remember(uid, await Vault.unlock(uid, data.vault, passphrase), keep);
    },

    async recover(uid, recoveryCode, newPassphrase, { remember: keep = true } = {}) {
      const data = await readDoc(uid);
      if (!data || !data.vault) throw new Error('Set up your private details first');
      const keys = await Vault.unlockWithRecovery(uid, data.vault, recoveryCode);
      const vault = await Vault.rewrapPassphrase(uid, data.vault, { recoveryCode }, newPassphrase);
      await write(uid, { ...data, vault, updatedAt: Date.now() });
      await remember(uid, keys, keep);
    },

    passkeys: {
      support: async () => (passkeysAllowed ? prfSupport(credentials) : 'no'),

      async list(uid) {
        const data = await readDoc(uid);
        return ((data && data.vault && data.vault.passkeys) || []).map(({ id, label, createdAt }) => ({ id, label, createdAt }));
      },

      async checkPassphrase(uid, passphrase) {
        const data = await readDoc(uid);
        if (!data || !data.vault) throw new Error('Set up your private details first');
        if (!passphrase) throw new Error('Enter your passphrase to add a passkey');
        await Vault.unlock(uid, data.vault, passphrase);
        const count = (data.vault.passkeys || []).length;
        if (count >= Vault.MAX_PASSKEYS) throw new Error(`You can have up to ${Vault.MAX_PASSKEYS} passkeys: remove one first`);
      },

      // After checkPassphrase: the passkey prompt opens at once, then the vault takes its copy
      async add(uid, passphrase, { name = 'Private details', label = 'Passkey' } = {}) {
        const data = await vaultFor(uid);
        const made = await createVaultPasskey({ rpId: site(), uid, name, exclude: (data.vault.passkeys || []).map(p => p.id), credentials });
        const fresh = await readDoc(uid);
        const vault = await Vault.addPasskey(uid, fresh.vault, { passphrase }, { ...made, label });
        await write(uid, { ...fresh, vault, updatedAt: Date.now() });
      },

      async remove(uid, id) {
        const data = await readDoc(uid);
        if (!data || !data.vault) return;
        await write(uid, { ...data, vault: Vault.removePasskey(data.vault, id), updatedAt: Date.now() });
        forgetPasskey(site(), id);
      },

      async unlock(uid, { remember: keep = true } = {}) {
        const data = await vaultFor(uid);
        const secret = await vaultPasskeySecret({ rpId: site(), passkeys: data.vault.passkeys || [], credentials });
        await remember(uid, await Vault.unlockWithPasskey(uid, data.vault, secret), keep);
      },

      async recover(uid, newPassphrase, { remember: keep = true } = {}) {
        if (String(newPassphrase || '').length < 8) throw new Error('Use a new passphrase of at least 8 characters');
        const data = await vaultFor(uid);
        const secret = await vaultPasskeySecret({ rpId: site(), passkeys: data.vault.passkeys || [], credentials });
        const keys = await Vault.unlockWithPasskey(uid, data.vault, secret);
        const fresh = await readDoc(uid);
        const vault = await Vault.rewrapPassphrase(uid, fresh.vault, { passkey: secret }, newPassphrase);
        await write(uid, { ...fresh, vault, updatedAt: Date.now() });
        await remember(uid, keys, keep);
      }
    },

    async lock(uid) {
      unlocked.delete(uid);
      await idb(store => store.delete(uid));
    },

    async load(uid) {
      const data = await readDoc(uid);
      const keys = await requireKeys(uid);
      return { fields: data && data.fields ? await Vault.openFields(uid, keys, data.fields) : {}, shares: (data && data.shares) || {} };
    },

    async save(uid, fields, shares, team = {}) {
      const keys = await requireKeys(uid);
      const data = await readDoc(uid);
      const clean = {};
      for (const { key, max } of PRIVATE_FIELDS) {
        const value = fields[key] == null ? '' : String(fields[key]).trim().slice(0, max);
        if (value) clean[key] = value;
      }
      const levels = {};
      for (const { key } of PRIVATE_FIELDS) levels[key] = clean[key] || key === 'age' ? (shares[key] || 'private') : 'private';
      await write(uid, {
        vault: data.vault,
        fields: await Vault.sealFields(uid, keys, clean),
        present: Object.keys(clean).sort(),
        shares: levels,
        updatedAt: Date.now()
      });
      // Shared with all players: published through the API (which checks it); everything else is withdrawn
      const before = (data && data.shares) || {};
      for (const { key } of PRIVATE_FIELDS) {
        const value = levels[key] === 'players' ? shareValue(key, clean) : null;
        if (value != null || before[key] === 'players') await api('profile.share', { field: key, value });
      }
      return syncTeam(uid, team);
    },

    syncTeam,

    async fromTeammates(uid, teamId) {
      if (!teamId) return {};
      const keys = await keysFor(uid);
      if (!keys) return null;   // locked: the player must unlock to read what teammates share
      const snap = await db.collection('teamShares').where('teamId', '==', teamId).where('recipientIds', 'array-contains', uid).get();
      const result = {};
      for (const doc of snap.docs) {
        const box = (doc.data().recipients || {})[uid];
        const keyDoc = await db.collection('playerKeys').doc(doc.id).get();
        if (!box || !keyDoc.exists) continue;
        try {
          result[doc.id] = await Vault.openShare(doc.id, uid, keys, keyDoc.data().publicKey, box);
        } catch (error) {
          // Made for an earlier key of ours: it's re-shared when its owner next opens the app
        }
      }
      return result;
    }
  };
}

export { createPrivateProfileClient };
