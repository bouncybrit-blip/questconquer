/**
 * One-time setup for the Identity Engine sign-in in a Firebase project (safe to re-run):
 *
 *   node scripts/setup-identity-engine.mjs questconquer-dev
 *
 * 1. The engine's token-signing key in Cloud KMS: key ring `questconquer` (made by
 *    setup-security.mjs), key `identity-engine-signing` (EC P-256, ES256). The private key never
 *    leaves KMS; the engine asks KMS to sign each token, and anchors the key's thumbprint on its ledger.
 * 2. The service account `identity-engine`, which the engine's functions (ie_v1, ie_erase) run
 *    as: the only account allowed to sign with that key. The game's other functions run as the
 *    default compute account and can't (an earlier version of this script let them: that's undone).
 * 3. Lets it sign Firebase custom tokens (Service Account Token Creator on itself), which is how a
 *    passkey sign-in through the engine becomes a Firebase sign-in, and gives it what the engine
 *    needs in the project: the database, reading Firebase Auth accounts, logs, and receiving
 *    database events (ie_erase).
 *
 * Then set IDENTITY_ENGINE_ISSUER in functions/.env.<project> (the development project has it) and
 * deploy the functions (ie_v1, ie_erase) and the website (its /idp rewrites).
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
const LOCATION = 'us-central1';
const KEY_RING = 'questconquer';
const KEY = 'identity-engine-signing';
if (!PROJECT) throw new Error('Usage: node scripts/setup-identity-engine.mjs <project-id>');

// --- Google APIs with the Firebase CLI's login (as setup-security.mjs) ---
const login = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8'));
const oauth = new OAuth2Client('563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com', 'j9iVZfS8kkCEFUPaAeJV0sAi');
oauth.setCredentials({ refresh_token: login.tokens.refresh_token });

async function call(method, url, body, { allow = [] } = {}) {
  const { token } = await oauth.getAccessToken();
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-goog-user-project': PROJECT },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 200) }; }
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${url} → ${res.status}: ${text}`);
  return { status: res.status, data };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function addBinding(getUrl, setUrl, role, member, verb = 'POST') {
  for (let attempt = 0; attempt < 5; attempt++) {
    // Resource Manager takes the policy version in the body; IAM's service accounts take an empty body
    const getBody = verb !== 'POST' ? undefined : getUrl.startsWith('https://iam.googleapis.com/') ? {} : { options: { requestedPolicyVersion: 3 } };
    const { data: policy } = await call(verb, getUrl, getBody);
    policy.bindings = policy.bindings || [];
    let binding = policy.bindings.find(b => b.role === role && !b.condition);
    if (binding && binding.members.includes(member)) return;
    if (!binding) policy.bindings.push(binding = { role, members: [] });
    binding.members.push(member);
    const res = await call('POST', setUrl, { policy }, { allow: [409, 400] });
    if (res.status < 300) return;
    await sleep(3000);
  }
  throw new Error(`Could not grant ${role} to ${member}`);
}

async function removeBinding(getUrl, setUrl, role, member, verb = 'POST') {
  for (let attempt = 0; attempt < 5; attempt++) {
    const getBody = verb !== 'POST' ? undefined : getUrl.startsWith('https://iam.googleapis.com/') ? {} : { options: { requestedPolicyVersion: 3 } };
    const { data: policy } = await call(verb, getUrl, getBody);
    const binding = (policy.bindings || []).find(b => b.role === role && !b.condition);
    if (!binding || !binding.members.includes(member)) return false;
    binding.members = binding.members.filter(m => m !== member);
    if (!binding.members.length) policy.bindings = policy.bindings.filter(b => b !== binding);
    const res = await call('POST', setUrl, { policy }, { allow: [409, 400] });
    if (res.status < 300) return true;
    await sleep(3000);
  }
  throw new Error(`Could not remove ${role} from ${member}`);
}

console.log(`Project ${PROJECT}`);
const { data: project } = await call('GET', `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`);
const defaultSa = `${project.projectNumber}-compute@developer.gserviceaccount.com`;
const ENGINE_SA = 'identity-engine';
const engineSa = `${ENGINE_SA}@${PROJECT}.iam.gserviceaccount.com`;

for (const service of ['cloudkms.googleapis.com', 'iamcredentials.googleapis.com']) {
  const enable = await call('POST', `https://serviceusage.googleapis.com/v1/projects/${PROJECT}/services/${service}:enable`, {});
  if (enable.data.name && !enable.data.done) {
    console.log(`Enabling ${service}…`);
    for (let i = 0; i < 30; i++) {
      const op = await call('GET', `https://serviceusage.googleapis.com/v1/${enable.data.name}`);
      if (op.data.done) break;
      await sleep(2000);
    }
  }
}

// --- 1. The signing key ---
const kms = `https://cloudkms.googleapis.com/v1/projects/${PROJECT}/locations/${LOCATION}`;
await call('POST', `${kms}/keyRings?keyRingId=${KEY_RING}`, {}, { allow: [409] });
const keyName = `projects/${PROJECT}/locations/${LOCATION}/keyRings/${KEY_RING}/cryptoKeys/${KEY}`;
const made = await call('POST', `${kms}/keyRings/${KEY_RING}/cryptoKeys?cryptoKeyId=${KEY}`, {
  purpose: 'ASYMMETRIC_SIGN',
  versionTemplate: { algorithm: 'EC_SIGN_P256_SHA256', protectionLevel: 'SOFTWARE' },
  labels: { app: 'questconquer', use: 'identity-engine-tokens' }
}, { allow: [409] });
const version = `${keyName}/cryptoKeyVersions/1`;
for (let i = 0; i < 30; i++) {
  const { data } = await call('GET', `https://cloudkms.googleapis.com/v1/${version}`);
  if (data.state === 'ENABLED') break;
  if (i === 29) throw new Error(`Key version ${version} is ${data.state}, not ENABLED`);
  await sleep(2000);
}
console.log(`✔ KMS key ${keyName} (${made.status === 409 ? 'already there' : 'created'}), version 1 enabled`);

// --- 2. The engine's own account, the only one that signs with it ---
await call('POST', `https://iam.googleapis.com/v1/projects/${PROJECT}/serviceAccounts`, {
  accountId: ENGINE_SA,
  serviceAccount: { displayName: 'Identity Engine sign-in (ie_v1, ie_erase only)' }
}, { allow: [409] });
await sleep(2000);
const keyUrl = `https://cloudkms.googleapis.com/v1/${keyName}`;
await addBinding(`${keyUrl}:getIamPolicy`, `${keyUrl}:setIamPolicy`, 'roles/cloudkms.signerVerifier', `serviceAccount:${engineSa}`, 'GET');
if (await removeBinding(`${keyUrl}:getIamPolicy`, `${keyUrl}:setIamPolicy`, 'roles/cloudkms.signerVerifier', `serviceAccount:${defaultSa}`, 'GET')) {
  console.log(`✔ ${defaultSa} may no longer sign with it`);
}
console.log(`✔ ${engineSa} may sign with it`);

// --- 3. Firebase custom tokens (signed as itself), and the project roles the engine needs ---
const engineSaUrl = `https://iam.googleapis.com/v1/projects/${PROJECT}/serviceAccounts/${engineSa}`;
await addBinding(`${engineSaUrl}:getIamPolicy`, `${engineSaUrl}:setIamPolicy`, 'roles/iam.serviceAccountTokenCreator', `serviceAccount:${engineSa}`);
const defaultSaUrl = `https://iam.googleapis.com/v1/projects/${PROJECT}/serviceAccounts/${defaultSa}`;
if (await removeBinding(`${defaultSaUrl}:getIamPolicy`, `${defaultSaUrl}:setIamPolicy`, 'roles/iam.serviceAccountTokenCreator', `serviceAccount:${defaultSa}`)) {
  console.log(`✔ ${defaultSa} may no longer sign Firebase custom tokens (nothing else in the game makes them)`);
}
const projectPolicy = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`;
// Auth read-only: the bridge checks a game account exists and isn't disabled, and that ID tokens
// aren't revoked. Event receiver: ie_erase is a database trigger
for (const role of ['roles/datastore.user', 'roles/firebaseauth.viewer', 'roles/logging.logWriter', 'roles/eventarc.eventReceiver']) {
  await addBinding(`${projectPolicy}:getIamPolicy`, `${projectPolicy}:setIamPolicy`, role, `serviceAccount:${engineSa}`);
}
console.log(`✔ ${engineSa} may sign Firebase custom tokens, use the database, read Auth accounts and receive events`);

console.log(`\nKey version for the engine: ${version}`);
