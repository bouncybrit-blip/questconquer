/**
 * Cloud Functions for Territory Conquest: the composition root. Each engine is a package with a
 * server service; this file creates them, connects them, and exposes them as Cloud Functions.
 * Built into lib/index.js by scripts/build-functions.mjs (run automatically before deploying).
 *
 *   identity_v1          identity API (teams, captains, invitations)          callable
 *   quests_v1            quest API (enter, withdraw)                           callable
 *   processSession       finished activity → territory claim                   on sessions/{id} write
 *   finishStaleSessions  abandoned and unprocessed activities                  every 15 minutes
 *   evaluateQuests       quest standings, points and outcomes                  every 5 minutes
 */

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

import { functionName } from '@questconquer/platform';
import { toCallable } from '@questconquer/platform/server';
import { createGameServer } from './server.js';

initializeApp();
const { identity, quests, territory } = createGameServer({ db: getFirestore(), FieldValue, logger });

const firebase = { onCall, HttpsError, logger };

export const identity_v1 = toCallable(identity.api, firebase);
export const quests_v1 = toCallable(quests.api, firebase);

export const processSession = onDocumentWritten({ document: 'sessions/{sessionId}', retry: false }, (event) =>
  territory.onSessionWritten(
    event.params.sessionId,
    event.data.before.exists ? event.data.before.data() : null,
    event.data.after.exists ? event.data.after.data() : null
  ));

export const finishStaleSessions = onSchedule('every 15 minutes', () => territory.finishStaleSessions());

export const evaluateQuests = onSchedule('every 5 minutes', () => quests.evaluateAll());

// Keep the exported names in step with the API versions
if (functionName(identity.api) !== 'identity_v1' || functionName(quests.api) !== 'quests_v1') {
  throw new Error('API version changed: rename the exported functions to match');
}
