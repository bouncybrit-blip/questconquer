/**
 * Cloud Functions for Territory Conquest: the composition root. Each engine is a package with a
 * server service; server.js creates and connects them, and this file exposes them as Cloud
 * Functions. Built into lib/index.js by scripts/build-functions.mjs (npm run deploy builds first).
 *
 *   identity_v1          identity API (sign-in check-in, teams, passkeys, step-up)    callable
 *   quests_v1            quest API (enter, withdraw)                                  callable
 *   audit_v1             audit API (read the log, device reports)                     callable
 *   pii_v1               reveal personal data after a passkey step-up                  callable, runs as pii-reveal
 *   alerts_v1            organisers acknowledge and resolve alerts                    callable
 *   feedback_v1          testers report what works (public page feedback.html)       callable
 *   ie_v1                Identity Engine: passkey sign-in beside Firebase Auth,       HTTPS, at /idp/** and
 *                        only in projects with IDENTITY_ENGINE_ISSUER                 /idp-app/** (Hosting)
 *                        (functions/.env.<project>; dev only for now)
 *   ie_erase             Identity Engine: erases the engine account of a deleted     Firestore trigger
 *                        game account (ie_erasures/{engineUid}); same projects
 *   strava_v1            connect Strava and import runs: only in projects with a      callable
 *                        STRAVA_CLIENT_ID (functions/.env.<project>) and the
 *                        STRAVA_CLIENT_SECRET secret; dev only for now
 *   processSession       finished activity → territory claim; a tester's new run →    on sessions/{id} write
 *                        its feedback email (only with MAIL_FROM and SMTP_URL set)
 *   finishStaleSessions  abandoned and unprocessed activities                         every 15 minutes
 *   evaluateQuests       quest standings, points and outcomes                         every 5 minutes
 *   sealAuditLog         hash-chain new audit events and copy them to the audit bucket every 5 minutes
 *   audit*Changes        direct database edits (quests, settings, nicknames, admins, passkeys, verifications, suspensions)   on write, with who did it
 *
 * Security setup (key, pii-reveal account, bucket): scripts/setup-security.mjs.
 */

import { onDocumentCreated, onDocumentWritten, onDocumentWrittenWithAuthContext } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { getAuth } from 'firebase-admin/auth';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { defineSecret, defineString } from 'firebase-functions/params';

import { functionName } from '@questconquer/platform';
import { toCallable, createKmsVault } from '@questconquer/platform/server';
import nodemailer from 'nodemailer';
import { createGameServer } from './server.js';
import { ERASURES_COLLECTION } from './identity-engine-links.js';
import { createEngineStepUp } from './identity-engine-grants.js';
import { siteOrigins } from './site-origins.js';

initializeApp();
const PROJECT = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '';
// localhost only on the development project and in the emulator (site-origins.js)
const SITE_ORIGINS = siteOrigins(PROJECT, { emulator: process.env.FUNCTIONS_EMULATOR === 'true' });

// Strava: the client ID is a setting (functions/.env.<project>), the client secret is in Secret Manager
// (firebase functions:secrets:set STRAVA_CLIENT_SECRET). A project without a client ID (QA for now) has
// no Strava function and doesn't need the secret; the app hides Strava when the function isn't there.
const STRAVA_ENABLED = Boolean(process.env.STRAVA_CLIENT_ID);
const STRAVA_CLIENT_ID = STRAVA_ENABLED ? defineString('STRAVA_CLIENT_ID') : null;
const STRAVA_CLIENT_SECRET = STRAVA_ENABLED ? defineSecret('STRAVA_CLIENT_SECRET') : null;

// Testers' per-run feedback emails: the sender is a setting (MAIL_FROM in functions/.env.<project>),
// the SMTP server and its login are a secret (firebase functions:secrets:set SMTP_URL, e.g.
// smtps://user:password@smtp.example.com:465). Without MAIL_FROM no email is sent; runs are still recorded.
const MAIL_ENABLED = Boolean(process.env.MAIL_FROM);
const SMTP_URL = MAIL_ENABLED ? defineSecret('SMTP_URL') : null;
let transport = null;
const mailer = MAIL_ENABLED ? {
  send: (message) => {
    transport = transport || nodemailer.createTransport(SMTP_URL.value());
    return transport.sendMail({ from: process.env.MAIL_FROM, ...message });
  }
} : null;

const kmsClient = new KeyManagementServiceClient();

// Personal data is sealed with the KMS key; only the pii-reveal account can open it
const vault = createKmsVault({
  kms: kmsClient,
  keyVersion: `projects/${PROJECT}/locations/us-central1/keyRings/questconquer/cryptoKeys/pii/cryptoKeyVersions/1`
});

const { identity, quests, territory, audit, alerts, changes, strava, feedback, migrations, patches, rateLimits } = createGameServer({
  db: getFirestore(),
  FieldValue,
  logger,
  vault,
  bucket: PROJECT ? getStorage().bucket(`${PROJECT}-audit-log`) : null,
  webauthn: { rpName: 'Patch Quest', origins: SITE_ORIGINS },
  authAdmin: getAuth(),
  mailer,
  siteUrl: SITE_ORIGINS[0],
  // Organiser passkeys are the engine's where it runs (identity-engine-grants.js)
  engineStepUp: process.env.IDENTITY_ENGINE_ISSUER ? createEngineStepUp(getFirestore()) : null,
  strava: STRAVA_ENABLED ? {
    config: () => ({ clientId: STRAVA_CLIENT_ID.value(), clientSecret: STRAVA_CLIENT_SECRET.value(), origins: SITE_ORIGINS })
  } : null
});

const firebase = { onCall, HttpsError, logger };
// App Check: set APP_CHECK_ENFORCE=true once the website and both phone apps send it (docs/security-assessment.md F10).
// The public tester pages don't, so feedback_v1 never needs it
const appCheck = process.env.APP_CHECK_ENFORCE === 'true' ? { enforceAppCheck: true } : {};

export const identity_v1 = toCallable(identity.api, firebase, appCheck);
export const quests_v1 = toCallable(quests.api, firebase, appCheck);
export const audit_v1 = toCallable(audit.api, firebase, appCheck);
export const alerts_v1 = toCallable(alerts.api, firebase, appCheck);
// Tester feedback: a public page, so the API checks and limits what it accepts
export const feedback_v1 = toCallable(feedback.api, firebase);
// Patches organisers award by hand (the rest are awarded by the game itself)
export const patches_v1 = toCallable(patches.api, firebase, appCheck);
export const strava_v1 = STRAVA_ENABLED ? toCallable(strava.api, firebase, { ...appCheck, secrets: [STRAVA_CLIENT_SECRET] }) : undefined;
// The only function that runs as the account allowed to decrypt
export const pii_v1 = toCallable(audit.piiApi, firebase, { ...appCheck, serviceAccount: 'pii-reveal@' });

// Identity Engine: passkey sign-in beside Firebase Auth, served at /idp/** and /idp-app/** through
// Hosting rewrites (firebase.json). Its token-signing key is in KMS (scripts/setup-identity-engine.mjs);
// its records and ledger are in this project's Firestore (ie_… collections).
// Only projects with IDENTITY_ENGINE_ISSUER load it: its code is a separate file of the build
// (scripts/build-functions.mjs), so the other functions never load it, and a build without the
// engine's checkout has a stand-in that stops a deploy to such a project here, before anything changes.
// Its functions run as their own account, the only one that may sign with its key.
const IE_ISSUER = process.env.IDENTITY_ENGINE_ISSUER || '';
const IE_ACCOUNT = { serviceAccount: 'identity-engine@' };
const ieModule = IE_ISSUER ? await import('./identity-engine.js') : null;
const ieService = ieModule ? ieModule.createIdentityEngineService({
  issuerUrl: IE_ISSUER,
  siteOrigins: SITE_ORIGINS,
  formerSites: (process.env.IDENTITY_ENGINE_FORMER_SITES || '').split(',').filter(Boolean),
  db: getFirestore(),
  auth: getAuth(),
  kms: { client: kmsClient, keyVersion: `projects/${PROJECT}/locations/us-central1/keyRings/questconquer/cryptoKeys/identity-engine-signing/cryptoKeyVersions/1` },
  logger
}) : null;
export const ie_v1 = ieService
  ? onRequest({ ...IE_ACCOUNT, invoker: 'public', memory: '512MiB' }, ieModule.toExpressHandler(ieService.fetch, new URL(IE_ISSUER).origin))
  : undefined;
// A game account was deleted (identity-engine-links.js): its engine account is erased too
export const ie_erase = ieService ? onDocumentCreated({ ...IE_ACCOUNT, document: `${ERASURES_COLLECTION}/{engineUid}` }, async (event) => {
  const { engineUid } = event.params;
  const removed = await ieService.eraseEngineAccount(engineUid);
  await event.data.ref.delete();
  logger.info('Identity Engine account erased', { removed });
}) : undefined;

// Waits up to ~75 s for anyone finishing at the same time (runoffs), so it gets longer than the default minute
// A new session by a signed-up tester also gets its feedback email (never holds up the claim)
export const processSession = onDocumentWritten({ document: 'sessions/{sessionId}', retry: false, timeoutSeconds: 300, ...(MAIL_ENABLED ? { secrets: [SMTP_URL] } : {}) }, async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  await feedback.onSessionWritten(event.params.sessionId, before, after);
  await territory.onSessionWritten(event.params.sessionId, before, after);
});

// Also runs any one-off data changes not yet done (functions/src/migrations.js)
export const finishStaleSessions = onSchedule('every 15 minutes', async () => {
  await migrations.run();
  await territory.finishStaleSessions();
  await rateLimits.sweep();
});
export const evaluateQuests = onSchedule('every 5 minutes', () => quests.evaluateAll());
export const sealAuditLog = onSchedule({ schedule: 'every 5 minutes', maxInstances: 1 }, () => audit.sealPending());

// Direct database edits, recorded with who made them
const watch = collection => onDocumentWrittenWithAuthContext({ document: `${collection}/{id}`, retry: false }, event =>
  changes.record(
    collection,
    event.params.id,
    event.data.before.exists ? event.data.before.data() : null,
    event.data.after.exists ? event.data.after.data() : null,
    { authType: event.authType, authId: event.authId }
  ));
// Quests: audited, and a deleted quest's players keep their results
export const auditQuestChanges = onDocumentWrittenWithAuthContext({ document: 'quests/{id}', retry: false }, async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  await changes.record('quests', event.params.id, before, after, { authType: event.authType, authId: event.authId });
  if (before && !after) await quests.onQuestDeleted(event.params.id, before);
});
export const auditSettingsChanges = watch('settings');
export const auditPlayerChanges = watch('players');
export const auditPasskeyChanges = watch('passkeys');
export const auditVerificationChanges = watch('verifiedAccounts');
export const auditSuspensionChanges = watch('suspensions');
export const auditSignupHoldChanges = watch('signupHolds');
export const auditAreaChanges = watch('areas');
// Organisers: audited, and an account without a verified email is refused
export const auditAdminChanges = onDocumentWrittenWithAuthContext({ document: 'admins/{id}', retry: false }, async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  await changes.record('admins', event.params.id, before, after, { authType: event.authType, authId: event.authId });
  if (after) await identity.refuseUnverifiedOrganiser(event.params.id);
});

// Keep the exported names in step with the API versions
if (functionName(identity.api) !== 'identity_v1' || functionName(quests.api) !== 'quests_v1'
  || functionName(audit.api) !== 'audit_v1' || functionName(audit.piiApi) !== 'pii_v1') {
  throw new Error('API version changed: rename the exported functions to match');
}
