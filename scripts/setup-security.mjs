/**
 * One-time security setup for a Firebase project (safe to re-run):
 *
 *   node scripts/setup-security.mjs questconquer-dev
 *
 * 1. Enables Cloud KMS and creates the key that protects personal data: key ring `questconquer`,
 *    key `pii` (RSA-OAEP 3072, asymmetric). Anyone can encrypt with its public key; decrypting
 *    needs the private key, which never leaves KMS.
 * 2. Creates the service account `pii-reveal`, the only identity allowed to decrypt. Only the
 *    `pii_v1` function runs as it, and only after an admin passes a passkey challenge.
 * 3. Creates the audit log bucket `<project>-audit-log` with a retention policy: sealed audit
 *    batches can't be deleted or changed until they expire. The policy is NOT locked here: locking
 *    is permanent (see --lock), so do it deliberately.
 *
 * Uses your Firebase CLI login (run `firebase login` first; needs Owner on the project).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { OAuth2Client } = require('google-auth-library');

const PROJECT = process.argv[2];
const LOCK = process.argv.includes('--lock');
const RETENTION_DAYS = 365;
const LOCATION = 'us-central1';
const KEY_RING = 'questconquer';
const KEY = 'pii';
const REVEAL_SA = 'pii-reveal';
if (!PROJECT) throw new Error('Usage: node scripts/setup-security.mjs <project-id> [--lock]');

// --- Google APIs with the Firebase CLI's login ---
const store = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8'));
const oauth = new OAuth2Client('563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com', 'j9iVZfS8kkCEFUPaAeJV0sAi');
oauth.setCredentials({ refresh_token: store.tokens.refresh_token });

async function call(method, url, body, { allow = [] } = {}) {
  const { token } = await oauth.getAccessToken();
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-goog-user-project': PROJECT },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (error) { data = { raw: text.slice(0, 200) }; }
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${url} → ${res.status}: ${text}`);
  return { status: res.status, data };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function addBinding(getUrl, setUrl, role, member, verb = 'POST') {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: policy } = await call(verb === 'POST' ? 'POST' : 'GET', getUrl, verb === 'POST' ? { options: { requestedPolicyVersion: 3 } } : undefined);
    policy.bindings = policy.bindings || [];
    let binding = policy.bindings.find(b => b.role === role && !b.condition);
    if (binding && binding.members.includes(member)) return;
    if (!binding) policy.bindings.push(binding = { role, members: [] });
    binding.members.push(member);
    const res = await call('POST', setUrl, { policy }, { allow: [409, 400] });
    if (res.status < 300) return;
    // A brand-new service account can take a few seconds to be accepted in policies
    await sleep(3000);
  }
  throw new Error(`Could not grant ${role} to ${member}`);
}

// --- 1. Cloud KMS ---
console.log(`Project ${PROJECT}`);
const { data: project } = await call('GET', `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`);
const defaultSa = `${project.projectNumber}-compute@developer.gserviceaccount.com`;

for (const service of ['cloudkms.googleapis.com', 'iam.googleapis.com', 'storage.googleapis.com']) {
  const enable = await call('POST', `https://serviceusage.googleapis.com/v1/projects/${PROJECT}/services/${service}:enable`, {});
  if (enable.data.name && !enable.data.done) {
    console.log(`Enabling ${service}… (new APIs can take a few minutes to work; re-run if a step fails)`);
    for (let i = 0; i < 30; i++) {
      const op = await call('GET', `https://serviceusage.googleapis.com/v1/${enable.data.name}`);
      if (op.data.done) break;
      await sleep(2000);
    }
  }
}

const kms = `https://cloudkms.googleapis.com/v1/projects/${PROJECT}/locations/${LOCATION}`;
await call('POST', `${kms}/keyRings?keyRingId=${KEY_RING}`, {}, { allow: [409] });
const keyName = `projects/${PROJECT}/locations/${LOCATION}/keyRings/${KEY_RING}/cryptoKeys/${KEY}`;
await call('POST', `${kms}/keyRings/${KEY_RING}/cryptoKeys?cryptoKeyId=${KEY}`, {
  purpose: 'ASYMMETRIC_DECRYPT',
  versionTemplate: { algorithm: 'RSA_DECRYPT_OAEP_3072_SHA256', protectionLevel: 'SOFTWARE' },
  labels: { app: 'questconquer', data: 'pii' }
}, { allow: [409] });
console.log(`✔ KMS key ${keyName}`);

// --- 2. The only account that can decrypt ---
const revealSa = `${REVEAL_SA}@${PROJECT}.iam.gserviceaccount.com`;
await call('POST', `https://iam.googleapis.com/v1/projects/${PROJECT}/serviceAccounts`, {
  accountId: REVEAL_SA,
  serviceAccount: { displayName: 'Reveals personal data after a passkey challenge (pii_v1 only)' }
}, { allow: [409] });
await sleep(2000);

const keyUrl = `https://cloudkms.googleapis.com/v1/${keyName}`;
await addBinding(`${keyUrl}:getIamPolicy`, `${keyUrl}:setIamPolicy`, 'roles/cloudkms.cryptoKeyDecrypter', `serviceAccount:${revealSa}`, 'GET');
await addBinding(`${keyUrl}:getIamPolicy`, `${keyUrl}:setIamPolicy`, 'roles/cloudkms.publicKeyViewer', `serviceAccount:${revealSa}`, 'GET');
await addBinding(`${keyUrl}:getIamPolicy`, `${keyUrl}:setIamPolicy`, 'roles/cloudkms.publicKeyViewer', `serviceAccount:${defaultSa}`, 'GET');
const projectPolicy = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`;
// Auth read-only: the organiser check asks Firebase Auth whether the organiser's email is verified
for (const role of ['roles/datastore.user', 'roles/logging.logWriter', 'roles/firebaseauth.viewer']) {
  await addBinding(`${projectPolicy}:getIamPolicy`, `${projectPolicy}:setIamPolicy`, role, `serviceAccount:${revealSa}`);
}
console.log(`✔ ${revealSa} may decrypt; ${defaultSa} may only encrypt`);

// --- 3. Audit log bucket with retention ---
const bucket = `${PROJECT}-audit-log`;
const created = await call('POST', `https://storage.googleapis.com/storage/v1/b?project=${PROJECT}`, {
  name: bucket,
  location: 'US-CENTRAL1',
  iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
  retentionPolicy: { retentionPeriod: String(RETENTION_DAYS * 24 * 3600) },
  labels: { app: 'questconquer', data: 'audit' }
}, { allow: [409] });
console.log(`✔ bucket gs://${bucket} (${created.status === 409 ? 'already there' : 'created'}), retention ${RETENTION_DAYS} days`);

if (LOCK) {
  const { data: b } = await call('GET', `https://storage.googleapis.com/storage/v1/b/${bucket}`);
  if (b.retentionPolicy && b.retentionPolicy.isLocked) {
    console.log('✔ retention policy already locked');
  } else {
    await call('POST', `https://storage.googleapis.com/storage/v1/b/${bucket}/lockRetentionPolicy?ifMetagenerationMatch=${b.metageneration}`);
    console.log('✔ retention policy LOCKED (permanent)');
  }
}

console.log(`\nFunctions config: PII_KEY=${keyName}/cryptoKeyVersions/1 AUDIT_BUCKET=${bucket} REVEAL_SA=${revealSa}`);
