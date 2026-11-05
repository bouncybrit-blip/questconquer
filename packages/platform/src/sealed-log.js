/**
 * A device's log, sealed for the vault (vault.js openSegment): the device can add to it but never
 * read it back. Each segment has a fresh AES-256-GCM key, wrapped with the vault's RSA-OAEP public
 * key; the plain key is kept only in memory, so once the app closes only the vault can open it.
 *
 *   const writer = await startSegment({ pem, kid }, id)   → { segment, seal(value) → { iv, ct } }
 *     segment: { v, kid, alg, id, wk, batches: [] } to store; add each sealed batch to its batches
 *   segmentAad(id)   what every batch is bound to
 *
 * Browser and Node (Web Crypto).
 */

const ALG = 'RSA-OAEP-SHA256+A256GCM';

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();

function toB64(bytes) {
  const array = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < array.length; i += 0x8000) text += String.fromCharCode(...array.subarray(i, i + 0x8000));
  return btoa(text);
}

const fromPem = pem => Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), c => c.charCodeAt(0));

const segmentAad = id => `appLog/${id}`;

async function startSegment({ pem, kid }, id) {
  const vaultKey = await subtle().importKey('spki', fromPem(pem), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const key = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const wk = await subtle().encrypt({ name: 'RSA-OAEP' }, vaultKey, await subtle().exportKey('raw', key));
  const additionalData = enc.encode(segmentAad(id));
  return {
    segment: { v: 1, kid, alg: ALG, id, wk: toB64(wk), batches: [] },
    async seal(value) {
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData }, key, enc.encode(JSON.stringify(value)));
      return { iv: toB64(iv), ct: toB64(ct) };
    }
  };
}

export { startSegment, segmentAad };
