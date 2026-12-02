/**
 * The player's private details vault: encryption that happens on the player's own device, with a
 * key only they can unlock. The server and organisers store and pass on ciphertext they can't read.
 * Uses Web Crypto only (browsers, the iPhone app's web view, and Node for tests).
 *
 *   createVault(uid, passphrase)            → { record, keys, recoveryCode }   a new vault
 *   unlock(uid, record, passphrase)         → keys        throws if the passphrase is wrong
 *   unlockWithRecovery(uid, record, code)   → keys
 *   addPasskey(uid, record, { passphrase | recoveryCode }, { id, salt, prfOutput, label }) → record
 *   unlockWithPasskey(uid, record, { id, prfOutput })   → keys
 *   removePasskey(record, id)               → record
 *   rewrapPassphrase(uid, record, { passphrase | recoveryCode | passkey }, newPassphrase) → record
 *                                           (after a recovery, or to change it)
 *   sealFields(uid, keys, fields)           → box         the private details, for storage
 *   openFields(uid, keys, box)              → fields
 *   shareFor(owner, keys, recipient, recipientPublicJwk, values) → box   for one teammate
 *   openShare(owner, recipient, recipientKeys, ownerPublicJwk, box)  → values
 *
 * How it fits together:
 * - A random data key (AES-256-GCM) encrypts the private details.
 * - The data key is wrapped twice: with a key derived from the passphrase (PBKDF2-SHA256), and with
 *   a key derived from a one-time recovery code. Lose both, and the details can't be recovered.
 * - It can also be wrapped once for each of the player's passkeys (up to MAX_PASSKEYS), with a key
 *   derived (HKDF-SHA256) from the passkey's PRF secret: 32 random bytes only that passkey can give,
 *   on the player's device, after their fingerprint, face or PIN (vault-passkey.js). The server
 *   never sees it, so it can't open these copies either; and being random, they can't be guessed.
 *   Adding one takes the passphrase (or recovery code), so a borrowed unlocked device can't.
 * - Each player also has an ECDH (P-256) key pair for sharing with teammates. The public key is
 *   published; the private key is stored wrapped by the data key.
 * - Sharing with a teammate: ECDH between the owner's private key and the teammate's public key
 *   gives a key only the two of them can derive; each share is bound to both IDs.
 * - Every ciphertext is bound to its owner and purpose (AES-GCM additional data), so it can't be
 *   moved to another player's record.
 *
 *   record = { v, kdf: { iterations, saltPassphrase, saltRecovery }, dekByPassphrase, dekByRecovery,
 *              publicKey (JWK), privateKey (wrapped),
 *              passkeys?: [{ id, salt, dek (wrapped), label, createdAt }] }   id and salt: base64url
 */

const ITERATIONS = 600000;
const MAX_PASSKEYS = 5;
const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

const toB64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));

// A recovery code: 25 letters and digits in groups of 5 (about 128 bits)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newRecoveryCode() {
  const bytes = random(25);
  const chars = [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return chars.match(/.{5}/g).join('-');
}
const normaliseCode = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function deriveKey(secret, salt, iterations) {
  const base = await subtle().importKey('raw', enc.encode(secret), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function seal(key, bytes, aad) {
  const iv = random(12);
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, bytes);
  return { iv: toB64(iv), ct: toB64(ct) };
}

async function open(key, box, aad) {
  return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: fromB64(box.iv), additionalData: enc.encode(aad) }, key, fromB64(box.ct)));
}

const importDek = (raw, extractable = false) => subtle().importKey('raw', raw, { name: 'AES-GCM' }, extractable, ['encrypt', 'decrypt']);

async function keysFrom(uid, record, dekRaw) {
  const dek = await importDek(dekRaw);
  const pkcs8 = await open(dek, record.privateKey, `qc:privkey:${uid}`);
  const privateKey = await subtle().importKey('pkcs8', pkcs8, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
  return { dek, privateKey, publicJwk: record.publicKey };
}

/**
 * A new vault for a player
 * @param {string} uid - the player's ID (binds every ciphertext to them)
 * @param {string} passphrase - at least 8 characters
 * @param {Object} options - { iterations } (tests use fewer)
 * @returns {Promise<Object>} { record, keys, recoveryCode }
 */
async function createVault(uid, passphrase, { iterations = ITERATIONS } = {}) {
  if (String(passphrase || '').length < 8) throw new Error('Use a passphrase of at least 8 characters');
  const dekRaw = random(32);
  const saltPassphrase = random(16);
  const saltRecovery = random(16);
  const recoveryCode = newRecoveryCode();
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  const dek = await importDek(dekRaw);
  const record = {
    v: 1,
    kdf: { alg: 'PBKDF2-SHA256', iterations, saltPassphrase: toB64(saltPassphrase), saltRecovery: toB64(saltRecovery) },
    dekByPassphrase: await seal(await deriveKey(passphrase, saltPassphrase, iterations), dekRaw, `qc:dek:${uid}`),
    dekByRecovery: await seal(await deriveKey(normaliseCode(recoveryCode), saltRecovery, iterations), dekRaw, `qc:dek:${uid}`),
    publicKey: await subtle().exportKey('jwk', pair.publicKey),
    privateKey: await seal(dek, await subtle().exportKey('pkcs8', pair.privateKey), `qc:privkey:${uid}`)
  };
  return { record, keys: await keysFrom(uid, record, dekRaw), recoveryCode };
}

async function unwrap(uid, record, secret, salt, box) {
  try {
    return await open(await deriveKey(secret, fromB64(salt), record.kdf.iterations), box, `qc:dek:${uid}`);
  } catch (error) {
    throw new Error('That doesn\'t match');
  }
}

async function unlock(uid, record, passphrase) {
  return keysFrom(uid, record, await unwrap(uid, record, passphrase, record.kdf.saltPassphrase, record.dekByPassphrase));
}

async function unlockWithRecovery(uid, record, code) {
  return keysFrom(uid, record, await unwrap(uid, record, normaliseCode(code), record.kdf.saltRecovery, record.dekByRecovery));
}

// A passkey's copy of the data key: keyed by its PRF secret, bound to the player and the passkey
const passkeyAad = (uid, id) => `qc:dek:passkey:${uid}:${id}`;
async function passkeyKey(uid, prfOutput) {
  const bytes = new Uint8Array(prfOutput);
  if (bytes.length < 32) throw new Error('The passkey didn\'t give a usable secret');
  const base = await subtle().importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(`qc:passkey:${uid}`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const passkeysOf = record => record.passkeys || [];

async function unwrapPasskey(uid, record, { id, prfOutput }) {
  const entry = passkeysOf(record).find(p => p.id === id);
  if (!entry) throw new Error('That passkey isn\'t set up for your private details');
  try {
    return await open(await passkeyKey(uid, prfOutput), entry.dek, passkeyAad(uid, id));
  } catch (error) {
    throw new Error('That doesn\'t match');
  }
}

// The data key's raw bytes, from whichever secret the player gave
function dekFrom(uid, record, { passphrase, recoveryCode, passkey }) {
  if (passkey) return unwrapPasskey(uid, record, passkey);
  if (recoveryCode) return unwrap(uid, record, normaliseCode(recoveryCode), record.kdf.saltRecovery, record.dekByRecovery);
  return unwrap(uid, record, passphrase, record.kdf.saltPassphrase, record.dekByPassphrase);
}

/**
 * The same vault with a passkey added. The passkey's id and salt are stored as they are (neither is
 * secret); its PRF secret (for that salt) is never stored. Needs the passphrase or recovery code.
 */
async function addPasskey(uid, record, secret, { id, salt, prfOutput, label = 'Passkey', createdAt = Date.now() }) {
  if (!secret.passphrase && !secret.recoveryCode) throw new Error('Enter your passphrase to add a passkey');
  if (!id || !salt) throw new Error('Missing the passkey\'s details');
  const others = passkeysOf(record).filter(p => p.id !== id);
  if (others.length >= MAX_PASSKEYS) throw new Error(`You can have up to ${MAX_PASSKEYS} passkeys: remove one first`);
  const dekRaw = await dekFrom(uid, record, secret);
  const entry = { id, salt, dek: await seal(await passkeyKey(uid, prfOutput), dekRaw, passkeyAad(uid, id)), label: String(label).slice(0, 60), createdAt };
  return { ...record, passkeys: [...others, entry] };
}

async function unlockWithPasskey(uid, record, passkey) {
  return keysFrom(uid, record, await unwrapPasskey(uid, record, passkey));
}

function removePasskey(record, id) {
  return { ...record, passkeys: passkeysOf(record).filter(p => p.id !== id) };
}

/**
 * The same vault with a new passphrase (the data key, recovery code and passkeys stay the same)
 * Needs the data key's raw bytes, so it takes the old passphrase, recovery code or a passkey again.
 */
async function rewrapPassphrase(uid, record, secret, newPassphrase) {
  if (String(newPassphrase || '').length < 8) throw new Error('Use a passphrase of at least 8 characters');
  const dekRaw = await dekFrom(uid, record, secret);
  const saltPassphrase = random(16);
  return {
    ...record,
    kdf: { ...record.kdf, saltPassphrase: toB64(saltPassphrase) },
    dekByPassphrase: await seal(await deriveKey(newPassphrase, saltPassphrase, record.kdf.iterations), dekRaw, `qc:dek:${uid}`)
  };
}

async function sealFields(uid, keys, fields) {
  return seal(keys.dek, enc.encode(JSON.stringify(fields)), `qc:fields:${uid}`);
}

async function openFields(uid, keys, box) {
  return JSON.parse(dec.decode(await open(keys.dek, box, `qc:fields:${uid}`)));
}

// The key two players share: ECDH, then bound to who shares with whom
async function pairKey(myPrivateKey, theirPublicJwk) {
  const theirs = await subtle().importKey('jwk', theirPublicJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return subtle().deriveKey({ name: 'ECDH', public: theirs }, myPrivateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function shareFor(owner, keys, recipient, recipientPublicJwk, values) {
  return seal(await pairKey(keys.privateKey, recipientPublicJwk), enc.encode(JSON.stringify(values)), `qc:share:${owner}:${recipient}`);
}

async function openShare(owner, recipient, recipientKeys, ownerPublicJwk, box) {
  return JSON.parse(dec.decode(await open(await pairKey(recipientKeys.privateKey, ownerPublicJwk), box, `qc:share:${owner}:${recipient}`)));
}

export { createVault, unlock, unlockWithRecovery, addPasskey, unlockWithPasskey, removePasskey, rewrapPassphrase, sealFields, openFields, shareFor, openShare, newRecoveryCode, ITERATIONS, MAX_PASSKEYS };
