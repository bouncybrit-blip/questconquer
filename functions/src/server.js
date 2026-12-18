/**
 * The game's server, assembled from the engines' services. Kept free of Firebase imports, so
 * tests can run it against an in-memory database (tests/support/fake-firestore.js) and a local vault.
 */

import { createAuditService, createAlertService, createFeedbackService, createRateLimiter, createChangeIntents } from '@questconquer/platform/server';
import { guardApi } from '@questconquer/platform';
import { createIdentityService } from '@questconquer/identity/server';
import { createQuestService, createPatchService } from '@questconquer/quest-engine/server';
import { firstPatch } from '@questconquer/territory';
import { createTerritoryService, createStravaService } from '@questconquer/territory/server';
import { installTerritoryQuests } from '@questconquer/territory';
import { createChangeAuditor } from './change-audit.js';
import { createMigrations } from './migrations.js';
import { unlinkGameAccount } from './identity-engine-links.js';

/**
 * @param {Object} deps
 *   db (Firestore admin), FieldValue, logger
 *   vault: the PII vault (Cloud KMS in production)
 *   bucket: the audit bucket for the locked copy, or null
 *   webauthn: { origins } the site addresses passkeys may be used from
 *   strava: { config: () => ({ clientId, clientSecret, origins }), fetch } for Strava import (optional)
 *   engineStepUp: organiser passkey checks through Identity Engine (identity-engine-grants.js), in
 *     projects that run it; null elsewhere
 *   authAdmin: Firebase Auth (admin) { deleteUser(uid), getUser(uid) }, for account deletion and
 *     finding signed-up testers by their sign-in email
 *   mailer: { send({ to, subject, text, html }) } for testers' per-run feedback emails, or null
 *   siteUrl: the site the feedback links point at
 *   sleep, random: for tests (the territory service waits for simultaneous finishes, and picks runoff events)
 * @returns {Object} { identity, quests, territory, audit, alerts, changes, strava, feedback, migrations }
 */
export function createGameServer({ db, FieldValue, logger = console, vault, bucket = null, webauthn = {}, strava = null, authAdmin = null, mailer = null, siteUrl = '', sleep, random, zipLookup = null, engineStepUp = null }) {
  // The game's quest metrics (land, flags) are a plugin to the generic quest engine
  installTerritoryQuests();

  const audit = createAuditService({ db, FieldValue, vault, bucket, logger });
  const alerts = createAlertService({ db, requireOrganiser: context => identity.requireOrganiser(context, 'auditadmin') });
  const changeIntents = createChangeIntents({ db, FieldValue });
  const identity = createIdentityService({ db, FieldValue, audit, vault, webauthn, alerts, authAdmin, changeIntents, engineStepUp });
  audit.useIdentity(identity);
  audit.useAlerts(alerts);
  alerts.useAudit(audit);
  // Patches players and teams earn and keep (quest-engine patches.js; the game's own in territory patches.js)
  const patches = createPatchService({ db, audit, requireOrganiser: context => identity.requireOrganiser(context, 'useradmin', 'teamadmin', 'questadmin') });
  const questSources = {};   // filled in by the game below (quests read its activities, ledger and territories)
  const quests = createQuestService({
    db, identity, audit, logger, sources: questSources, patches, ...(zipLookup ? { zipLookup } : {}),
    settings: async () => {
      const doc = await db.collection('settings').doc('game').get();
      return doc.exists ? doc.data() : {};
    }
  });
  const rateLimits = createRateLimiter({ db, FieldValue, logger });
  const territory = createTerritoryService({ db, FieldValue, identity, quests, audit, patches, rateLimits, logger, ...(sleep ? { sleep } : {}), ...(random ? { random } : {}) });
  Object.assign(questSources, territory.questRecordSources);
  const changes = createChangeAuditor({ audit, alerts, changeIntents });
  // A tester is matched to a player by the email they sign in with (Firebase Auth, not the sealed copy)
  const emailOf = authAdmin && authAdmin.getUser
    ? async uid => (await authAdmin.getUser(uid).catch(() => null))?.email || null
    : null;
  const feedback = createFeedbackService({ db, vault, audit, alerts, emailOf, mailer, siteUrl, logger });
  audit.useFeedback(feedback);

  const stravaService = strava ? createStravaService({ db, audit, config: strava.config, fetch: strava.fetch }) : null;

  // Deleting an account: each engine removes its part of the player's data
  identity.onAccountDelete(uid => territory.forgetPlayer(uid));
  identity.onAccountDelete(uid => quests.forgetPlayer(uid));
  identity.onAccountDelete(uid => patches.forget('player', uid));
  identity.onAccountDelete(uid => audit.forgetAppLogs(uid));
  identity.onTeamJoined(uid => patches.award('player', uid, firstPatch('first-team')));
  if (stravaService) identity.onAccountDelete(uid => stravaService.forgetPlayer(uid));
  // Identity Engine (dev only): the passkey no longer signs in to the account, and the engine erases its own
  identity.onAccountDelete(uid => unlinkGameAccount(db, uid));

  // An organiser reviewing a player: each engine adds its part of the record
  identity.onPlayerFile('quests', uid => quests.playerFile(uid));
  identity.onPlayerFile('territory', uid => territory.playerFile(uid));
  if (stravaService) identity.onPlayerFile('strava', uid => stravaService.playerFile(uid));
  identity.onPlayerFile('trail', uid => audit.eventsFor(uid));
  identity.onPlayerFile('alerts', uid => alerts.aboutPlayer(uid));

  // A suspended player: every API refuses them before any operation runs, except seeing why and appealing.
  // Then every caller's rate limits
  const active = async (context, op) => {
    await identity.assertActive(context, op);
    await rateLimits.assertWithinLimits(context, op);
  };
  for (const service of [identity, quests, audit, alerts, stravaService, feedback, patches]) {
    if (service) service.api = guardApi(service.api, active);
  }
  audit.piiApi = guardApi(audit.piiApi, active);

  const migrations = createMigrations({ db, FieldValue, logger });

  return { identity, quests, territory, audit, alerts, changes, strava: stravaService, feedback, migrations, patches, rateLimits };
}
