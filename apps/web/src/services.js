/**
 * The app's connection to the engines: Firebase, then one client per engine.
 * This is the only place the app touches Firebase directly; everything else goes through
 * the identity, quest and territory clients (and their APIs).
 */

import firebase from 'firebase/compat/app';
import 'firebase/compat/auth';
import { initializeAuth, indexedDBLocalPersistence } from 'firebase/auth';
import 'firebase/compat/firestore';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from 'firebase/firestore';
import 'firebase/compat/functions';
import 'firebase/compat/app-check';

import { createApiClient, firebaseCallable, createAuditClient, createAlertsClient } from '@questconquer/platform/client';
import { createIdentityClient } from '@questconquer/identity/client';
import { createQuestClient } from '@questconquer/quest-engine/client';
import { createTerritoryClient, createStravaClient } from '@questconquer/territory/client';
import { installTerritoryQuests } from '@questconquer/territory';
import { firebaseConfig, showEnvironmentBadge, APP_PASSKEY_SITE, IDENTITY_ENGINE_ISSUER } from './firebase-config.js';
import { createEngineSignIn } from './identity-engine.js';
import { isNative, nativeSignIn, nativeVaultPasskeys } from './native.js';

function safeStorage() {
  try {
    return window.localStorage;
  } catch (error) {
    return null;
  }
}

/**
 * @param {Object} options - { offline: keep unsent writes on the device across reloads (the game app) }
 */
export function createServices({ offline = false } = {}) {
  const app = firebase.initializeApp(firebaseConfig);
  // App Check, once the project has a reCAPTCHA Enterprise key (the phone apps need their own providers)
  if (import.meta.env.VITE_APPCHECK_SITE_KEY) {
    firebase.appCheck(app).activate(new firebase.appCheck.ReCaptchaEnterpriseProvider(import.meta.env.VITE_APPCHECK_SITE_KEY), true);
  }
  // The game keeps a copy of what it has loaded on the device (the map shows it at once on the next
  // visit) and unsent writes (route uploads, finishes) across reloads, shared between tabs; without
  // IndexedDB, Firestore falls back to memory. firebase.firestore() then uses this same instance
  if (offline) initializeFirestore(app._delegate, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  const db = firebase.firestore();
  // In the iPhone app, sign-in is kept in the app's own storage, without the browser's popup
  // machinery (which doesn't work in an app); firebase.auth() then uses this same instance
  if (isNative()) initializeAuth(app._delegate, { persistence: indexedDBLocalPersistence });
  const auth = firebase.auth();
  const api = createApiClient(firebaseCallable(app));
  showEnvironmentBadge();

  // The game's quest metrics (land, flags) are a plugin to the generic quest engine
  installTerritoryQuests();

  // Passkey sign-in through Identity Engine: the website on the development project only (the
  // phone apps sign in with the phone's own account screens). Organisers' passkeys are the engine's
  // too, checked on its own site in a popup (one place for every passkey; localhost keeps the game's own)
  const identityEngine = IDENTITY_ENGINE_ISSUER && !isNative() ? createEngineSignIn({ issuer: IDENTITY_ENGINE_ISSUER, auth }) : null;

  return {
    db,
    identity: createIdentityClient({ firebase, db, auth, api: api('identity', 1), nativeSignIn: nativeSignIn(firebase),
      vaultPasskeys: nativeVaultPasskeys(APP_PASSKEY_SITE), engineStepUp: identityEngine && !['localhost', '127.0.0.1'].includes(location.hostname) ? identityEngine : null }),
    quests: createQuestClient({ db, api: api('quests', 1), patchApi: api('patches', 1) }),
    territory: createTerritoryClient({ db }),
    audit: createAuditClient({ api: api('audit', 1), piiApi: api('pii', 1), storage: safeStorage() }),
    alerts: createAlertsClient({ db, api: api('alerts', 1) }),
    strava: createStravaClient({ api: api('strava', 1) }),
    identityEngine
  };
}
