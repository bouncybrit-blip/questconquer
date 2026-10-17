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
 *   processSession       finished activity → territory claim                          on sessions/{id} write
 *   finishStaleSessions  abandoned and unprocessed activities                         every 15 minutes
 *   evaluateQuests       quest standings, points and outcomes                         every 5 minutes
 *   sealAuditLog         hash-chain new audit events and copy them to the audit bucket every 5 minutes
 *   audit*Changes        direct database edits (quests, settings, nicknames, admins)   on write, with who did it
 *
 * Security setup (key, pii-reveal account, bucket): scripts/setup-security.mjs.
 */

import { onDocumentWritten, onDocumentWrittenWithAuthContext } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { KeyManagementServiceClient } from '@google-cloud/kms';

import { functionName } from '@questconquer/platform';
import { toCallable, createKmsVault } from '@questconquer/platform/server';
import { createGameServer } from './server.js';

initializeApp();
const PROJECT = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '';

// Personal data is sealed with the KMS key; only the pii-reveal account can open it
const vault = createKmsVault({
  kms: new KeyManagementServiceClient(),
  keyVersion: `projects/${PROJECT}/locations/us-central1/keyRings/questconquer/cryptoKeys/pii/cryptoKeyVersions/1`
});

const { identity, quests, territory, audit, alerts, changes } = createGameServer({
  db: getFirestore(),
  FieldValue,
  logger,
  vault,
  bucket: PROJECT ? getStorage().bucket(`${PROJECT}-audit-log`) : null,
  webauthn: {
    rpName: 'QuestConquer',
    origins: [`https://${PROJECT}.web.app`, `https://${PROJECT}.firebaseapp.com`, 'http://localhost:8000', 'http://localhost:4173']
  }
});

const firebase = { onCall, HttpsError, logger };

export const identity_v1 = toCallable(identity.api, firebase);
export const quests_v1 = toCallable(quests.api, firebase);
export const audit_v1 = toCallable(audit.api, firebase);
export const alerts_v1 = toCallable(alerts.api, firebase);
// The only function that runs as the account allowed to decrypt
export const pii_v1 = toCallable(audit.piiApi, firebase, { serviceAccount: 'pii-reveal@' });

export const processSession = onDocumentWritten({ document: 'sessions/{sessionId}', retry: false }, (event) =>
  territory.onSessionWritten(
    event.params.sessionId,
    event.data.before.exists ? event.data.before.data() : null,
    event.data.after.exists ? event.data.after.data() : null
  ));

export const finishStaleSessions = onSchedule('every 15 minutes', () => territory.finishStaleSessions());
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
export const auditAdminChanges = watch('admins');

// Keep the exported names in step with the API versions
if (functionName(identity.api) !== 'identity_v1' || functionName(quests.api) !== 'quests_v1'
  || functionName(audit.api) !== 'audit_v1' || functionName(audit.piiApi) !== 'pii_v1') {
  throw new Error('API version changed: rename the exported functions to match');
}
