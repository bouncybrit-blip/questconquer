/**
 * The audit log's hash chain, shared by the server (which seals events) and the admin page (which
 * checks them). Each sealed event carries its position (`seq`), the previous event's hash and its
 * own hash over its content, so changing, removing or reordering a sealed event is detectable.
 *
 *   hash = SHA-256( prevHash + "\n" + seq + "\n" + canonical JSON of the event's content )
 *
 * The content is every field except the chain fields themselves, including the encrypted PII
 * envelope, so the ciphertext can't be swapped either. Works in browsers and Node (Web Crypto).
 */

const CHAIN_FIELDS = ['seq', 'prevHash', 'hash', 'sealed', 'sealedAt'];
const GENESIS = '0'.repeat(64);

// JSON with object keys sorted at every level, so the same content always hashes the same
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function content(event) {
  const out = {};
  for (const [key, value] of Object.entries(event)) {
    if (!CHAIN_FIELDS.includes(key) && key !== 'id') out[key] = value;
  }
  return out;
}

async function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashEvent(event, seq, prevHash) {
  return sha256(`${prevHash}\n${seq}\n${canonical(content(event))}`);
}

/**
 * Check a run of sealed events
 * @param {Array} events - sealed events (any order); checked from the lowest seq up
 * @returns {Object} { ok, checked, firstSeq, lastSeq, problems: [{ seq, id, problem }] }
 */
async function verifyChain(events) {
  const sealed = events.filter(e => e.sealed).sort((a, b) => a.seq - b.seq);
  const problems = [];
  for (let i = 0; i < sealed.length; i++) {
    const e = sealed[i];
    const prev = sealed[i - 1];
    if (prev && e.seq !== prev.seq + 1) problems.push({ seq: e.seq, id: e.id, problem: `events ${prev.seq + 1}–${e.seq - 1} are missing` });
    if (prev && e.prevHash !== prev.hash) problems.push({ seq: e.seq, id: e.id, problem: 'does not follow the previous event' });
    if (e.seq === 1 && e.prevHash !== GENESIS) problems.push({ seq: e.seq, id: e.id, problem: 'first event has the wrong start' });
    if (await hashEvent(e, e.seq, e.prevHash) !== e.hash) problems.push({ seq: e.seq, id: e.id, problem: 'content was changed after sealing' });
  }
  return {
    ok: problems.length === 0,
    checked: sealed.length,
    firstSeq: sealed.length ? sealed[0].seq : null,
    lastSeq: sealed.length ? sealed[sealed.length - 1].seq : null,
    problems
  };
}

export { CHAIN_FIELDS, GENESIS, canonical, hashEvent, verifyChain };
