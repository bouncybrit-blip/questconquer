/**
 * The PII vault (server only): encrypts personal data so it's stored only as ciphertext.
 *
 * Envelope encryption: each value gets a fresh AES-256-GCM key; that key is wrapped with the
 * vault's RSA-OAEP public key. Anyone holding the public key can seal; opening needs the private
 * key, which lives in Cloud KMS and only the `pii-reveal` service account may use. So the game's
 * functions can encrypt everything they write, and a compromised function, admin account or
 * database export still can't read it.
 *
 * Every envelope is bound to where it's stored (`aad`, e.g. 'events/abc123'), so ciphertext copied
 * onto another record won't open.
 *
 *   envelope = { v: 1, kid, alg, wk, iv, tag, ct }   (base64 strings; kid = key version)
 *
 * Phones seal their logs the same way (sealed-log.js), with the public key from publicKey(): one
 * wrapped key per log segment and many batches under it, so only openSegment() can read them.
 *   segment = { v: 1, kid, alg, id, wk, batches: [{ iv, ct }] }   (ct ends with the 16-byte GCM tag)
 */

import crypto from 'node:crypto';

const ALG = 'RSA-OAEP-SHA256+A256GCM';

/**
 * @param {Object} deps
 *   publicKey: async () => ({ pem, kid })        the current key version's public key
 *   unwrap: async (wrappedKey: Buffer, kid) => Buffer   decrypts a wrapped AES key (KMS)
 */
function createVault({ publicKey, unwrap }) {
  let cached = null;
  const current = async () => (cached = cached || await publicKey());

  return {
    // { pem, kid }: for devices that seal for the vault (it can only encrypt)
    publicKey: current,

    async seal(value, aad) {
      if (!aad) throw new Error('seal() needs the record the value belongs to (aad)');
      const { pem, kid } = await current();
      const key = crypto.randomBytes(32);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(aad));
      const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      const wk = crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
      return {
        v: 1, kid, alg: ALG,
        wk: wk.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64')
      };
    },

    async open(envelope, aad) {
      if (!envelope || envelope.v !== 1 || envelope.alg !== ALG) throw new Error('Not a vault envelope');
      const key = await unwrap(Buffer.from(envelope.wk, 'base64'), envelope.kid);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.ct, 'base64')), decipher.final()]);
      return JSON.parse(plain.toString('utf8'));
    },

    // A phone's log segment → the value of each batch, in order
    async openSegment(segment, aad) {
      if (!segment || segment.v !== 1 || segment.alg !== ALG) throw new Error('Not a sealed log segment');
      const key = await unwrap(Buffer.from(segment.wk, 'base64'), segment.kid);
      return segment.batches.map(({ iv, ct }) => {
        const data = Buffer.from(ct, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        decipher.setAAD(Buffer.from(aad));
        decipher.setAuthTag(data.subarray(data.length - 16));
        const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
        return JSON.parse(plain.toString('utf8'));
      });
    }
  };
}

/**
 * The vault backed by a Cloud KMS asymmetric key (RSA_DECRYPT_OAEP_3072_SHA256).
 * @param {Object} deps - { kms: KeyManagementServiceClient, keyVersion: 'projects/…/cryptoKeyVersions/1' }
 */
function createKmsVault({ kms, keyVersion }) {
  return createVault({
    async publicKey() {
      const [key] = await kms.getPublicKey({ name: keyVersion });
      return { pem: key.pem, kid: keyVersion };
    },
    async unwrap(wrappedKey, kid) {
      const [result] = await kms.asymmetricDecrypt({ name: kid, ciphertext: wrappedKey });
      return Buffer.from(result.plaintext);
    }
  });
}

// A vault with a key held in memory, for tests and local tools (never for real data)
function createLocalVault({ canOpen = true } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return createVault({
    async publicKey() {
      return { pem: publicKey.export({ type: 'spki', format: 'pem' }), kid: 'local' };
    },
    async unwrap(wrappedKey) {
      if (!canOpen) throw new Error('PERMISSION_DENIED: this account may not decrypt');
      return crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, wrappedKey);
    }
  });
}

export { createVault, createKmsVault, createLocalVault };
