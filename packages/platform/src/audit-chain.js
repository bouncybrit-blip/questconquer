/**
 * The audit log's hash chain, shared by the server (which seals events) and the admin page (which
 * checks them). Each sealed event carries its position (`seq`), the previous event's hash and its
 * own hash over its content, so changing, removing or reordering a sealed event is detectable.
 *
 *   hash = SHA-256( prevHash + "\n" + seq + "\n" + canonical JSON of the event's content )
 *
 * The content is every field except the chain fields themselves, including the encrypted PII
 * envelope, so the ciphertext can't be swapped either. Works in browsers and Node (Web Crypto).
 *
 * Events from 28 Nov (v: 2) are chained by their core only (CORE_FIELDS: type, player, times, a
 * short summary, the sealed envelope) plus detailHash, the hash of their readable details. The
 * details can then be removed when the player deletes their account without breaking the chain;
 * while they're there they're checked against detailHash. The sealed envelope holds a copy of
 * the details, so the player's key can still unlock and check the whole entry.
 */

const CHAIN_FIELDS = ['seq', 'prevHash', 'hash', 'sealed', 'sealedAt'];
const GENESIS = '0'.repeat(64);
const CORE_FIELDS = ['v', 'type', 'userId', 'timestamp', 'recordedAt', 'source', 'actor', 'summary', 'detailHash', 'pii', 'piiFields'];
// Kept on the event but neither core nor detail
const BOOKKEEPING = [...CHAIN_FIELDS, 'id', 'detailsRemovedAt'];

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
    if (event.v === 2 ? CORE_FIELDS.includes(key) : !CHAIN_FIELDS.includes(key) && key !== 'id') out[key] = value;
  }
  return out;
}

// A v2 event's readable details: everything that isn't core or bookkeeping
function detailOf(event) {
  const out = {};
  for (const [key, value] of Object.entries(event)) {
    if (!CORE_FIELDS.includes(key) && !BOOKKEEPING.includes(key) && value !== undefined) out[key] = value;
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

const hashDetail = detail => sha256(canonical(detail));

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
    else if (e.v === 2 && !e.detailsRemovedAt && await hashDetail(detailOf(e)) !== e.detailHash) {
      problems.push({ seq: e.seq, id: e.id, problem: 'details were changed after sealing' });
    }
  }
  return {
    ok: problems.length === 0,
    checked: sealed.length,
    firstSeq: sealed.length ? sealed[0].seq : null,
    lastSeq: sealed.length ? sealed[sealed.length - 1].seq : null,
    problems
  };
}

export { CHAIN_FIELDS, CORE_FIELDS, GENESIS, canonical, detailOf, hashDetail, hashEvent, verifyChain };
