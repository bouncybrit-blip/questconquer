/**
 * The game's server, assembled from the engines' services. Kept free of Firebase imports, so
 * tests can run it against an in-memory database (tests/support/fake-firestore.js).
 */

import { createAuditLog } from '@questconquer/platform/server';
import { createIdentityService } from '@questconquer/identity/server';
import { createQuestService } from '@questconquer/quest-engine/server';
import { createTerritoryService } from '@questconquer/territory/server';
import { installTerritoryQuests } from '@questconquer/territory';

/**
 * @param {Object} deps - { db (Firestore admin), FieldValue, logger }
 * @returns {Object} { identity, quests, territory }
 */
export function createGameServer({ db, FieldValue, logger = console }) {
  // The game's quest metrics (land, flags) are a plugin to the generic quest engine
  installTerritoryQuests();

  const audit = createAuditLog({ db });
  const identity = createIdentityService({ db, FieldValue, audit });
  const questSources = {};   // filled in by the game below (quests read its activities, ledger and territories)
  const quests = createQuestService({
    db, identity, audit, logger, sources: questSources,
    settings: async () => {
      const doc = await db.collection('settings').doc('game').get();
      return doc.exists ? doc.data() : {};
    }
  });
  const territory = createTerritoryService({ db, FieldValue, identity, quests, audit, logger });
  Object.assign(questSources, territory.questRecordSources);

  return { identity, quests, territory };
}
