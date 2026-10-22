/**
 * This device's signing key: an ECDSA P-256 key pair made the first time the game runs on a device
 * (a browser, or an iPhone app install). The private key can't be exported: it stays in this
 * device's storage (IndexedDB) and only signs here. The device's ID is a fingerprint of its public key.
 *
 *   const key = await deviceKey()        → { deviceId, publicJwk, sign(text) → base64 signature } or null
 *                                          (null where there's no storage, e.g. some private windows)
 *   deviceIdOf(publicJwk)                → the ID (also used by the server to check a registration)
 *   verifySignature(publicJwk, text, signature) → boolean   (the server's check)
 */

const DB_NAME = 'questconquer-device';
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const toB64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const b64url = text => text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// The ID: SHA-256 of the public key's coordinates, 22 characters
async function deviceIdOf(publicJwk) {
  const digest = await subtle().digest('SHA-256', enc.encode(`${publicJwk.crv}:${publicJwk.x}:${publicJwk.y}`));
  return b64url(toB64(digest)).slice(0, 22);
}

function idb(action) {
  return new Promise((resolve) => {
    if (!globalThis.indexedDB) return resolve(undefined);
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('key');
    request.onerror = () => resolve(undefined);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('key', 'readwrite');
      const result = action(tx.objectStore('key'));
      tx.oncomplete = () => { db.close(); resolve(result ? result.result : undefined); };
      tx.onerror = () => { db.close(); resolve(undefined); };
    };
  });
}

let cached = null;

/**
 * This device's key, made on first use
 * @returns {Promise<Object|null>} { deviceId, publicJwk, sign(text) }
 */
async function deviceKey() {
  if (cached) return cached;
  let stored = await idb(store => store.get('device'));
  if (!stored || !stored.privateKey) {
    if (!globalThis.indexedDB) return null;
    const pair = await subtle().generateKey(ALG, false, ['sign', 'verify']);
    stored = { privateKey: pair.privateKey, publicJwk: await subtle().exportKey('jwk', pair.publicKey), createdAt: Date.now() };
    await idb(store => store.put(stored, 'device'));
    // Storage refused (e.g. a private window): no lasting key, so no device
    const check = await idb(store => store.get('device'));
    if (!check) return null;
  }
  const { privateKey, publicJwk } = stored;
  cached = {
    deviceId: await deviceIdOf(publicJwk),
    publicJwk,
    async sign(text) {
      return toB64(await subtle().sign(SIGN, privateKey, enc.encode(text)));
    }
  };
  return cached;
}

async function verifySignature(publicJwk, text, signature) {
  try {
    const key = await subtle().importKey('jwk', { kty: 'EC', crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y }, ALG, false, ['verify']);
    return await subtle().verify(SIGN, key, fromB64(signature), enc.encode(text));
  } catch (error) {
    return false;
  }
}

// Make a key without storage (tests, and the server's own checks)
async function makeDeviceKey() {
  const pair = await subtle().generateKey(ALG, true, ['sign', 'verify']);
  const publicJwk = await subtle().exportKey('jwk', pair.publicKey);
  return {
    deviceId: await deviceIdOf(publicJwk),
    publicJwk,
    sign: async text => toB64(await subtle().sign(SIGN, pair.privateKey, enc.encode(text)))
  };
}

export { deviceKey, deviceIdOf, verifySignature, makeDeviceKey };
