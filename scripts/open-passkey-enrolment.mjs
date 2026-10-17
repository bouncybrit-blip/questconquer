/**
 * Let an organiser add their first passkey (project owners only):
 *
 *   node scripts/open-passkey-enrolment.mjs questconquer-dev someone@example.com [minutes]
 *
 * Organiser tools need a passkey, and the first one can only be added while enrolment is open for
 * that organiser (admins/{uid}.passkeyEnrolUntil). That way someone who has only stolen an
 * organiser's password can't register a passkey of their own. Opening enrolment is audited and
 * raises an alert; adding the first passkey closes it. Default: open for 30 minutes.
 *
 * The person must already be an organiser (admins/{uid} set in the Firebase console). Accepts an
 * email address or a user ID. Uses your Firebase CLI login (run `firebase login` first).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { OAuth2Client } = require('google-auth-library');

const [PROJECT, WHO, MINUTES = '30'] = process.argv.slice(2);
if (!PROJECT || !WHO) throw new Error('Usage: node scripts/open-passkey-enrolment.mjs <project-id> <email or user ID> [minutes]');
const minutes = Math.min(Math.max(Number(MINUTES) || 30, 5), 24 * 60);

// --- Google APIs with the Firebase CLI's login (as in setup-security.mjs) ---
const store = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8'));
const oauth = new OAuth2Client('563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com', 'j9iVZfS8kkCEFUPaAeJV0sAi');
oauth.setCredentials({ refresh_token: store.tokens.refresh_token });

async function call(method, url, body) {
  const { token } = await oauth.getAccessToken();
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-goog-user-project': PROJECT },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  return { status: res.status, data };
}

// The organiser's user ID, from their email if that's what was given
let uid = WHO;
if (WHO.includes('@')) {
  const { data } = await call('POST', `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:lookup`, { email: [WHO] });
  if (!data.users || !data.users.length) throw new Error(`No account with the email ${WHO} in ${PROJECT}`);
  uid = data.users[0].localId;
}

const doc = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/admins/${encodeURIComponent(uid)}`;
const existing = await call('GET', doc);
if (existing.status === 404) throw new Error(`${WHO} is not an organiser: add admins/${uid} in the Firebase console first`);
if (existing.status >= 300) throw new Error(`Could not read admins/${uid}: ${existing.status} ${JSON.stringify(existing.data)}`);

const until = new Date(Date.now() + minutes * 60e3);
const updated = await call('PATCH', `${doc}?updateMask.fieldPaths=passkeyEnrolUntil&currentDocument.exists=true`, {
  fields: { passkeyEnrolUntil: { timestampValue: until.toISOString() } }
});
if (updated.status >= 300) throw new Error(`Could not open enrolment: ${updated.status} ${JSON.stringify(updated.data)}`);

console.log(`✔ Passkey enrolment open for ${WHO} (${uid}) until ${until.toLocaleString()}.`);
console.log('  They sign out of the game and back in, open the admin page within 10 minutes, and add their passkey.');
