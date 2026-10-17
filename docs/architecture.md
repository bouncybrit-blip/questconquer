# Architecture

Territory Conquest is built from separate engines, each a package with its own API, so they can be
reused in other projects. The app is a front end over them.

```
apps/web                  the player app and the admin page (Vite)
   │  uses only the client SDKs
   ▼
packages/identity         sign-in, player profiles, teams, captains, invitations, admin roles
packages/quest-engine     generic quests: metrics, goals, points, entries, outcomes, units
packages/territory        the land-claiming game: rules, claims, sessions, GPX + its quest plugin
packages/platform         shared plumbing: the API kit and the audit log
   ▲
   │  server services, wired together
functions/src             Cloud Functions (the composition root)
```

Dependencies only point one way:

- `territory` → `quest-engine`: the game supplies quest metrics through a plugin.
- `quest-engine` → nothing game-specific.
- `identity` → nothing game-specific.
- All of them → `platform`.

## Each engine has three faces

| File | For | Contains |
|---|---|---|
| `src/index.js` | Anyone (browser or server) | Pure rules: no database, no Firebase |
| `src/client.js` | Apps | `create…Client(...)`: live data (subscriptions), commands, admin tools |
| `src/server.js` | Cloud Functions | `create…Service(...)`: the engine's API operations and its jobs |

The header comment of each `client.js` and `server.js` is that engine's API reference: every
operation, its input and output.

### The API

- An engine's server operations are a **named, versioned API** made with
  `defineApi({ name, version, operations })` (`packages/platform/src/api.js`).
- Operations are `'noun.verb': async (payload, { uid }) => result`, and throw an `ApiError` with a
  code such as `not-found` or `failed-precondition`.
- Today each API is deployed as one callable Cloud Function named `<name>_v<version>`:

  | API | Function | Operations |
  |---|---|---|
  | identity v1 | `identity_v1` | `team.create`, `team.join`, `team.leave`, `team.invite`, `team.cancelInvite`, `team.respond`, `team.remove`, `team.makeCaptain`, `team.setPolicy`, `team.dissolve` |
  | quests v1 | `quests_v1` | `entry.enter`, `entry.withdraw` |

- Clients call it through `createApiClient(...)('identity', 1)`.
- **Breaking changes** get a new version (`identity_v2`), deployed alongside the old one until no
  app uses it.
- **REST later:** the same `operations` can be served over HTTP. `toHttp(api, …)` would map
  `POST /identity/v1/team.create` to the handler and `ApiError` codes to HTTP statuses
  (`API_ERROR_CODES`), with no change to the engines.

### Reads are live, through the clients

Live updates matter here: the map, the team page and the quest standings change as people play.
So reads stay as Firestore listeners, wrapped by the client SDKs, for example
`identity.subscribeTeams(cb)` and `quests.subscribeQuests(cb)`. The app never names a collection.

A few writes stay direct too, guarded by the database rules:
- **The player's own profile:** name and presence.
- **Route uploads:** they need to work offline.
- **Organisers' quest and settings edits.**

Anything that needs trust goes through an API operation: team membership, quest entry, and
everything the server computes.

## Who owns what (Firestore)

| Engine | Collections |
|---|---|
| identity | `players` (profile, team, running totals), `teams`, `invites`, `admins` |
| quest-engine | `quests`, `entries`, `questEvents`, `points`, `questOutcomes` |
| territory | `territories`, `ledger`, `activities`, `conflicts`, `sessions` (+ `chunks`), `settings` |
| platform | `events` (audit log) |

When an engine needs another's data, it asks that engine's service. For example:
- The quest engine gets a player's team from `identity.getPlayer`.
- It adds quest points through `identity.addTotals`.
- The territory game records flag captures through `quests.recordEvents`.

Running totals still live on the player and team records, so the app reads them in one place.

## How the engines connect (server)

`functions/src/server.js` builds the server:

```js
installTerritoryQuests();                                  // the game's metrics, into the quest engine
const identity  = createIdentityService({ db, FieldValue, audit });
const quests    = createQuestService({ db, identity, audit, settings, sources });
const territory = createTerritoryService({ db, FieldValue, identity, quests, audit });
Object.assign(sources, territory.questRecordSources);      // quests read activities, ledger, territories
```

`functions/src/index.js` exposes the services as Cloud Functions:
- `identity_v1` and `quests_v1`: the APIs.
- `processSession`: runs on each finished activity.
- `finishStaleSessions`: every 15 minutes.
- `evaluateQuests`: every 5 minutes.

`scripts/build-functions.mjs` bundles everything into `functions/lib/index.js`, so Cloud Functions
only installs `firebase-admin` and `firebase-functions`.

### Quests are generic; the game plugs in

- **The quest engine's own metrics:** distance, activities and GPS markers.
- **The territory game's plugin** (`packages/territory/src/quest-plugin.js`) adds:
  - **Metrics:** land gained, land held, flag captures and flag hold time, plus the old
    fixed-type quests that used them.
  - **Hooks for the claim engine:** flag captures when a claim encloses a flag, and markers reached
    by an activity.
- Another game would register its own metrics with `registerMetrics(...)` and supply its own
  record sources.
- Without quests, the territory game runs on its own: `createTerritoryService({ quests: null })`
  and `NO_QUEST_HOOKS`.

## Reusing an engine in another project

1. **Copy the package.** For example `packages/identity` and `packages/platform`. Later they can be
   published to a private npm registry.
2. **Server:** create the service with your Firestore, then expose its API:
   `toCallable(service.api, { onCall, HttpsError })`.
3. **App:** create the client with your Firebase app and an API caller:
   `createIdentityClient({ firebase, db, auth, api: createApiClient(firebaseCallable(app))('identity', 1) })`.
4. **Database rules:** copy the engine's rules from `firestore.rules`.

## Working on it

```bash
npm install            # once, at the top of the repo (all packages and the app)
npm run dev            # the app with live reload on http://localhost:8000 (dev project)
npm test               # rules tests and server tests (in-memory database), ~3 seconds
npm run build          # the website (apps/web/dist) and the server bundle (functions/lib)
npm run deploy -- --only hosting            # build, then deploy to dev
npm run deploy -- --only functions --project qa
```

Tests:
- `tests/rules.test.js`: the game and quest rules.
- `tests/server.test.js`: the three services assembled as in production, against
  `tests/support/fake-firestore.js`.
