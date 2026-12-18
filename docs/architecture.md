# Architecture

Patch Quest (Territory Conquest in the code and the package names) is built from separate engines,
each a package with its own API, so they can be reused in other projects. The app is a front end
over them.

Pictures of everything below: [architecture-diagrams.md](architecture-diagrams.md) (Mermaid, drawn
by GitHub) and [architecture.html](../apps/web/public/architecture.html) (served at https://patchquest.site/architecture.html) (open it in a browser).

```
apps/web                  the game, the admin page, tester sign-up and feedback pages (Vite);
   │                      the same web part runs in the iPhone and Android apps (Capacitor)
   │  uses only the client SDKs
   ▼
packages/identity         sign-in, profiles, teams, captains, invitations, organisers, passkeys,
                          devices, privacy zones, suspensions
packages/quest-engine     generic quests: metrics, goals, points, entries, outcomes, units; patches
packages/territory        the land-claiming game: rules, claims, runoffs, sessions, GPX, Strava,
                          the game's patches + its quest plugin
packages/platform         shared plumbing: the API kit, rate limits, the audit log, the PII vault,
                          alerts, tester feedback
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
- Today each API is deployed as one callable Cloud Function named `<name>_v<version>`. There are 8:

  | API | Engine | Function | Operations |
  |---|---|---|---|
  | identity v1 | identity | `identity_v1` | `profile.*` (checkIn, setNickname, setPublic, share, delete), `team.*` (create, join, leave, invite, cancelInvite, respond, remove, makeCaptain, setPolicy, dissolve; organisers: adminCreate, adminDissolve, adminSetPaid), `passkey.*` (list, registerOptions, register, remove), `stepUp.options`, `stepUp.verify`, `device.*` (register, list, rename, retire), `privacy.zones`, `privacy.setZones`, `presence.update`, `presence.setVisibility`, `account.status`, `account.appeal`; organisers: `player.*` (review, suspend, unsuspend, emailStatus, setVerified, appealReply), `organiser.*` (status, list, set, remove, openEnrolment) |
  | quests v1 | quest-engine | `quests_v1` | `entry.enter`, `entry.withdraw`; captains: `teamQuest.create`, `teamQuest.cancel`; steps quests: `steps.take`, `steps.assign`, `steps.release`, `steps.answer`, `steps.checkIn`, organisers `steps.define`, `steps.secrets` |
  | patches v1 | quest-engine | `patches_v1` | `patch.award`, `patch.remove` (organisers, by hand; the game awards the rest itself) |
  | strava v1 | territory | `strava_v1` | `connect.start`, `connect.finish`, `status`, `disconnect`, `activities.list`, `activities.route`, `activities.import` (only where Strava is set up: dev for now) |
  | audit v1 | platform | `audit_v1` | `log.page` (organisers), `client.report` and `client.key` (any player) |
  | pii v1 | platform | `pii_v1` | `reveal`, `appLog.open` (organisers, with a passkey grant and a reason; runs as the `pii-reveal` account) |
  | alerts v1 | platform | `alerts_v1` | `alert.update` (organisers: acknowledge, resolve, reopen) |
  | feedback v1 | platform | `feedback_v1` | `tester.signUp`, `run.get`, `response.submit` (all public: tester sign-up and feedback pages) |

- **Every API is guarded the same way** (`guardApi`, wired in `functions/src/server.js`). Before
  any operation runs, `identity.assertActive` refuses suspended players (except `account.status`
  and `account.appeal`), and `rateLimits.assertWithinLimits` applies the caller's rate limits.
- **App Check** is passed to every API but `feedback_v1`, and is enforced only once
  `APP_CHECK_ENFORCE=true` is set (not yet: plan F10).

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
- **The player's own private details** (encrypted on their device) and teammate shares.
- **Route uploads:** they need to work offline.
- **Organisers' quest and settings edits.**

Anything that needs trust goes through an API operation: team membership, quest entry, and
everything the server computes.

## Who owns what (Firestore)

| Engine | Collections |
|---|---|
| identity | `players` (public: nickname, team, running totals, shared profile fields), `identityPrivate` (sealed: email, real name, sign-in details; zip code), `signupHolds` (server only: new accounts that haven't given a zip code), `areas` (named sets of zip codes, read by organisers), `teams`, `invites`, `admins` (organisers, their levels and any areas they're limited to), `organiserSessions` (server only), `passkeys`, `webauthnChallenges`, `stepUpGrants`, `devices` (server only), `privacyZones` (server only), `presence` (read per each player's choice), `presenceKeys` (server only), `stats/questing` (anonymous count), `visits` (each player's last visit), `suspensions`, `accountNotices` (read only by that player: a suspension reaches every open device at once), `verifiedAccounts`, `privateProfiles` and `playerKeys` (private details, encrypted on the player's device), `teamShares` (private details shared with teammates) |
| quest-engine | `quests`, `entries`, `questEvents`, `points`, `questOutcomes`, `questResults` (each player's lasting result), `patches` (players' and teams' patches; only the server writes), `questSteps` (a steps quest's progress, readable by that player or team), `questSecrets` (answers and hidden places, server only) |
| territory | `territories`, `ledger`, `activities`, `conflicts` (public: IDs and scores only), `sessions` (+ `chunks`; owner only), `runoffs` (readable by their players), `privateLand` (owner only), `claimRecords` (server only), `routeKeys` (hash of each claimed route, to refuse replays; server only), `stravaLinks` (encrypted Strava tokens) and `stravaStates` (sign-in round trips), both server only, `settings` (`settings/game`: the organisers' game settings) |
| platform | `events` (audit log, hash-chained), `auditChain` (chain head), `appLogs` (phone logs, sealed on the phone; server only), `appLogUnlocks` (organisers' phone-log unlocks, server only), the `<project>-audit-log` bucket (locked copy), `alerts`, `rateLimits` (counters, named by a hash), `changeIntents` (the server's notes before its own sensitive edits), `testers` (signed-up testers, ID: hash of their email; the email is sealed; organisers read), `testerRuns` (each run's secret feedback link; server only), `testerFeedback` (testers' responses; organisers read), `feedbackLimits` (limits on the public pages) |
| functions | `migrations` (which one-off conversions have run) |

When an engine needs another's data, it asks that engine's service. For example:
- The quest engine gets a player's team from `identity.getPlayer`.
- It adds quest points through `identity.addTotals`.
- The territory game records flag captures through `quests.recordEvents`.

Running totals still live on the player and team records, so the app reads them in one place.

## How the engines connect (server)

`functions/src/server.js` (`createGameServer`) builds the server. It has no Firebase imports, so the
tests run it against an in-memory database. Engines never import each other's services: they are
handed in here.

```js
installTerritoryQuests();                                  // the game's metrics, into the quest engine
const audit     = createAuditService({ db, FieldValue, vault, bucket });
const alerts    = createAlertService({ db, requireOrganiser });
const identity  = createIdentityService({ db, FieldValue, audit, vault, webauthn, alerts, authAdmin, changeIntents });
audit.useIdentity(identity); audit.useAlerts(alerts); alerts.useAudit(audit);
const patches   = createPatchService({ db, audit, requireOrganiser });
const quests    = createQuestService({ db, identity, audit, sources, patches, settings });
const rateLimits = createRateLimiter({ db, FieldValue });
const territory = createTerritoryService({ db, FieldValue, identity, quests, audit, patches, rateLimits });
Object.assign(sources, territory.questRecordSources);      // quests read activities, ledger, territories
const feedback  = createFeedbackService({ db, vault, audit, alerts, emailOf, mailer, siteUrl });
const strava    = createStravaService({ db, audit, config });   // only where Strava is set up
```

Then it connects them through identity's hooks, so identity never needs to know the other engines:

| Hook | Who takes part |
|---|---|
| `onAccountDelete` | `territory.forgetPlayer`, `quests.forgetPlayer`, `patches.forget`, `audit.forgetAppLogs`, `strava.forgetPlayer` |
| `onPlayerFile` (organisers' player review) | quests, territory, strava, the audit trail, alerts |
| `onTeamJoined` | the "first team" patch |

Last, every API is wrapped with `guardApi` (suspension check, then rate limits).

`functions/src/index.js` exposes the services as Cloud Functions:

| Function | Runs | Does |
|---|---|---|
| the 8 `*_v1` APIs | when called | the operations in the table above |
| `processSession` | on each write to `sessions/{id}` | a finished activity becomes a claim; a signed-up tester's new run gets its feedback email |
| `finishStaleSessions` | every 15 minutes | runs one-off conversions not yet done, finishes abandoned activities, retries unprocessed ones, decides runoffs, sweeps old rate-limit counters |
| `evaluateQuests` | every 5 minutes | quest standings, points, outcomes and quest patches |
| `sealAuditLog` | every 5 minutes | hash-chains new audit events and copies them to the audit bucket |
| `audit*Changes` | on writes to quests, settings, players, admins, passkeys, verifiedAccounts, suspensions | records direct database edits with who made them (`functions/src/change-audit.js`) |

`scripts/build-functions.mjs` bundles everything into `functions/lib/index.js`, so Cloud Functions
only installs `firebase-admin`, `firebase-functions`, `@google-cloud/kms` and `nodemailer`.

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

## Claims and runoffs

Players' devices only record GPS and upload it; the server makes every claim
(`packages/territory/src/server.js`).
1. The app writes `sessions/{id}`, uploading the route in batches to `chunks` (this works offline).
   Finishing sets the status to `finished`.
2. `processSession` checks the player (suspended, verified), the rate limit (30 activities an hour)
   and the device's signature, and refuses a replayed route (`routeKeys`).
3. It waits for the runoff window, so players finishing together see each other's claims.
4. `ClaimEngine` (the same code the app uses to preview) applies the rules: teammates' land is cut
   out first, the claim takes rivals' ground, and small GPS drift stays with the holder
   (`conflict-resolver.js`, `territory-lib.js` on Turf).
5. One transaction writes the territories, ledger, activity, conflicts, `claimRecords`, any runoff
   and the team totals. Then the audit event, the quest events (flags, markers) and the patches.

**Runoffs** (`runoffs.js`): when rival players claim the same ground at the same time, neither gets
it yet. A runoff event, picked at random from `settings/game.runoffEvents` (for example the fastest
100 m in the next 48 hours), decides it; `finishStaleSessions` settles the ones that are due.
Teammates never have a runoff.

## Patches

Patches are rewards players and teams keep for good: an emoji or short text and a colour, showing
the month earned, never the day (`packages/quest-engine/src/patches.js`).
- **The store and service are the quest engine's** (`patches`, only the server writes). It awards
  quest patches itself (took part → completed → won, upgraded in place).
- **The game adds its own** (`packages/territory/src/patches.js`): firsts, loops at race distances,
  the biggest loop, team land milestones and the first team. The territory service awards them
  after each claim; the rules are in the package so the app can explain them.
- **Organisers** award or remove patches by hand through `patches_v1`.
- **The app** shows them on the player card, the team page and in Tapestries (`patches-view.js`).

## Rate limits and change labels

- **Rate limits** (`packages/platform/src/rate-limit.js`): a small counter per caller, action and
  window, named by a hash so it doesn't say who it's for. Every API call is checked (`guardApi`),
  and so is each activity. `finishStaleSessions` sweeps old counters.
- **Change labels** (`packages/platform/src/change-intents.js`): just before the server changes a
  sensitive record, it notes that it's about to (`changeIntents`). The change auditor then tells
  the server's own changes from edits made some other way (the console, a script). It labels; it
  doesn't protect.

## Name and wording rules

The wording rules live in `packages/platform/src/content-rules.js` and apply to:
- nicknames and team names (through `packages/identity/src/names.js`);
- quest titles and descriptions. `QuestRules.validate` refuses them, so the quest builder won't
  publish them, and the server raises an alert if one is saved some other way.

Nicknames and team names are checked by `packages/identity/src/names.js`.
- **The app** runs the check for instant feedback.
- **The identity server** enforces it:
  - `profile.setNickname` sets nicknames, and the database rules stop the browser writing names
    directly;
  - `team.create` checks team names.

What it refuses:
- swearing and slurs;
- explicit sexual words;
- body-part words in a sexual context: "big dick 69" is refused, "Moby Dick" is fine.

Look-alike spellings are caught too: "b1g d1ck", "f u c k", "titz", "fvck".

There's a middle tier: cheeky but allowed names. A milder body-part word with only a size word
("Big Balls of Fire", "Big Bum Bags") is accepted but marked `questionable`. That raises an alert
for organisers, and the admin Teams tab flags it in amber; names that break the rules are flagged
in red.

On sign-in, a nickname that breaks the rules (or is the account's real name) is cleared, and the
player is asked for a new one. Refusals and clearances are audited. Add words to the lists in `names.js`, and examples to
`tests/names.test.js`.

## Strava import

`packages/territory/src/strava-server.js` lets players connect Strava (read-only) and claim runs
from their recent activities.

**How a claim works:**
1. The server fetches the route from Strava, so it can't be edited on the device.
2. It writes the route as a GPX-style session, which goes through the same rules: within 48 hours,
   once per activity, the speed limit, and loops. Motor-assisted activities (e-bikes) are refused.

**Keys and tokens:**
- **Settings:** the Strava app's client ID is set in `functions/.env.<project>` (`STRAVA_CLIENT_ID`).
  A project without one has no `strava_v1` function and needs no secret, and the app hides
  Strava. Only dev has it for now: QA doesn't.
  The client secret is in Secret Manager (`firebase functions:secrets:set STRAVA_CLIENT_SECRET`).
- **Players' tokens** are stored only encrypted, with a key derived from the client secret, in the
  server-only `stravaLinks` collection.
- **One account each:** a Strava account can be linked to one player.

**Sign-in round trip:** Strava returns players to `/?strava=connected`, so the Strava app's
callback domain must be the site's domain. Strava always allows localhost for testing.

## Passkey sign-in through Identity Engine (development only)

The development project also signs players in through **Identity Engine**, a separate open-source
identity service (checked out beside this project as `IdentityEngine`). Firebase Auth stays: the
engine is an OpenID provider in front of it, and a passkey sign-in becomes a Firebase sign-in to
the same game account, so the database rules work unchanged. The server side is
`functions/src/identity-engine.js` (the `ie_v1` function); the website side is
`apps/web/src/identity-engine.js`.

**A site of its own:** the engine is served at `https://questconquer-dev-id.web.app/idp`, a second
Hosting site of the project (`firebase.identity-engine.json`), never on the game's site. Its passkeys
belong to that site, and every prompt for them comes from its own pages: the game's pages can't
drive one, even with a scripting flaw, and the person sees the engine say what they're confirming
and which site asked. For a check or a new passkey, the game's page pushes a request
(`POST /idp/confirm/requests`, with the player's Firebase ID token; CORS for the game's addresses
only), opens the engine's `/idp/confirm` page in a popup, and gets the answer back by `postMessage`,
sent to the game's page only. The bridge (`/idp-app/**`) is called across sites the same way.

**Signing in:** "Sign in with a passkey" sends the player to the engine's own page at `/idp/login`
(an authorization code request with PKCE). They sign in with their passkey; the engine sends them
back to `/?signin=identity-engine` with a code; the page gives it to `/idp-app/firebase-token`,
which redeems it at the engine as its registered client (a signed client assertion; its key is
made in the function at start-up and never leaves it), checks the ID token, and returns a Firebase
custom token for the linked game account. A custom-token sign-in has `sign_in_provider: 'custom'`
and the claim `ie_acr` (how the engine's sign-in was made).

**Linking, never by email:** a player sets up a passkey in the Profile tab while signed in the usual
way. The engine takes their Firebase ID token as who they are, and its rule for a first passkey (a
sign-in in the last 10 minutes) applies to that token. That makes their engine account (a random
ID, not their Firebase UID) and links the two. Every later passkey needs one they already have.

**Where things are:**
- **Records:** in this project's Firestore, in server-only `ie_…` collections (no rules, so no
  browser can read them): the engine's accounts, passkeys, sessions, hash-chained audit log and the
  links (`ie_appLinks`).
- **Ledger:** kept in Firestore too (`ie_ledgerBlocks`). It's hash-linked, so an edit that doesn't
  rewrite every later block shows, but it isn't independent of whoever controls the project. It
  stands in for a chain on development only.
- **Signing key:** Cloud KMS, `questconquer/identity-engine-signing` (ES256), made by
  `scripts/setup-identity-engine.mjs`. Only the `identity-engine` service account may sign with it;
  `ie_v1` and `ie_erase` run as that account, and the game's other functions can't use the key.
- **Deleting a game account** (`functions/src/identity-engine-links.js`, an `onAccountDelete` hook)
  removes the link at once and leaves a request in `ie_erasures`; `ie_erase` then erases the engine
  account as the engine's own deletion does (marked deleted, passkeys, sessions and the rest
  removed, its audit details crypto-shredded). The bridge also checks the game account still exists
  and isn't disabled before it makes a custom token, which would otherwise create the account again.
- **Address:** `https://questconquer-dev-id.web.app/idp` (the site `questconquer-dev-id`, whose
  Hosting rewrites `/idp/**` and `/idp-app/**` to `ie_v1`). Hosting passes a function only the
  cookie named `__session`, so that is the engine's session cookie. Every game address (localhost
  and `firebaseapp.com` too) signs in and sets up passkeys through the engine's site.
- **Moved from the game's site:** the engine was at `https://questconquer-dev.web.app/idp` before.
  Passkeys made there can't work on its own site, so at start-up it retires any still registered
  for the old one (`IDENTITY_ENGINE_FORMER_SITES`; on its ledger, audited), and people set up new
  ones as if for the first time.

**Organisers' passkeys: one place, the engine's.** On the engine's site, organisers' passkey
checks are made at the engine, not by the game's own WebAuthn code, so a person has one passkey
list and every check uses the same key, revocation and audit. The game keeps no key, only which of
the person's engine passkeys are approved for organiser tools (`admins/{uid}.enginePasskeys`, ids):
- **A check:** the page asks the engine, on its confirm page, for a grant for one purpose (`organiser`, `pii`, `passkey`, or
  `review` / `account` for one player). The engine's grants for those are once-only and last
  5 minutes. The page gives the grant to `stepUp.redeem`; the game's server takes it in one
  transaction (`functions/src/identity-engine-grants.js`: marked used, so it works once, whichever
  side takes it), and issues its own grant or organiser session as before. A grant is taken only if
  it's for this person (through `ie_appLinks`), this purpose and player, unused, unexpired, made
  from this same Firebase sign-in (`auth_time`), with a passkey that's still registered at the engine
  and approved here; anything else gets `step-up-required` or `passkey-not-approved`.
- **Approving a passkey** (`passkey.adopt`), in one popup: the organiser makes a new engine passkey
  on the engine's page, or picks one they have, and its `organiser` grant goes to `passkey.adopt`,
  which approves it and opens the organiser tools. Allowed with a super admin's enrolment window
  open and a sign-in in the last 10 minutes (as for a first passkey before), or for a new passkey
  whose adding a passkey already approved here agreed to (the engine's own record of the grant,
  `approvedBy`; `not-approved-by-organiser-passkey` otherwise). Removing one
  (`passkey.remove`) withdraws its approval; the engine keeps it for signing in, and one removed at
  the engine counts for nothing here.
- **Where:** the website on any address but localhost. There the game's own passkey operations are
  refused (`identity-engine`), so there is no second list. Localhost
  keeps the game's own organiser passkeys for development, and can't take engine grants.

**Turning it on for a project:** `IDENTITY_ENGINE_ISSUER` in `functions/.env.<project>` (only the
development project has it; without it there's no `ie_v1`, and `/idp` on that site goes nowhere),
the setup script, and the project in `IDENTITY_ENGINE_PROJECTS` in `apps/web/src/firebase-config.js`.

**Not yet:** a game suspension doesn't suspend the engine account (Firebase refuses a disabled
player's sign-in anyway, and the rules refuse a suspended one); the phone apps don't offer it;
the ledger isn't a chain; "Download my data" doesn't include the engine's records (its own export
needs the person's passkey on the engine's site).

## Alerts

`packages/platform/src/alerts-server.js` keeps a list of things organisers should look at, on the
admin page's Alerts tab. Any engine can call `alerts.raise({ key, type, severity, title, detail,
subject })`.
- **Severity** is info, warning or critical.
- **Same key, same alert:** raising an alert with an existing key counts it again instead of adding
  a new one, and reopens it if it was resolved.
- **Raised today:**
  - questionable names;
  - audit events: organiser rights granted or removed, passkeys added or removed, failed passkey
    checks, personal data viewed, refused nickname attempts.

  The `FROM_AUDIT` table maps audit events to alerts.
- **Working an alert:** organisers acknowledge or resolve it with a note through `alerts_v1`. Every
  change is audited.

## Personal data and the audit log

**What counts as personal data:** email, real name, IP address, device (user agent), GPS routes in
the audit log, and GPX file names. Public nicknames, territories and scores stay visible, because
the game needs them.

**Location privacy** (each player decides how much of where and when they play others see):
- Land never leads home: only the path from the first loop to the last is claimed (`TerritoryLib.coverRoute`).
- Privacy zones (`privacyZones`, server only): land claimed inside them is kept as `privateLand`,
  counted for the player and team (`players.privateLandKm2`, ledger `private_gain`) but readable only
  by the player. Rivals' claims take it like land on the map (`ConflictResolver.takePrivate`,
  ledger `private_loss`), and the part of a claim inside the player's own zone takes rival land
  there, on the map and private (`ClaimEngine.takeInsideZone`). Each zone has a hidden edge (`edge`, identity `privacy.js`
  `zoneEdge`): an irregular outline 50-150 m outside the circle, drawn once by the server when the
  zone is saved (or first read, for older zones) and never sent to the app. Claims are cut along it
  (`ClaimEngine.splitPrivate`), so the map shows neither the circle nor where routes cross it.
- Public records hold IDs and scores: territories (owner, team, shape, area, when), activities
  (distance, top speed and finish time, which quests need). Start times, durations, devices and
  sessions are in `claimRecords` (server only: disputes and the organisers' player review).
  Nicknames come from `players`.
- "Questing now": `presence/{uid}` only for players who chose their team or everyone (the
  database rules check who may read each one); everyone else counts in `stats/questing` under an
  anonymous key per activity.
- Existing data was converted by the `privacy-1` migration (`functions/src/migrations.js`).

**At rest it is only ciphertext.**
- The PII vault (`packages/platform/src/vault.js`) seals each value with a fresh AES-256-GCM key.
  That key is wrapped with the RSA-OAEP public key of a Cloud KMS key (`questconquer/pii`).
- Every envelope is bound to its record, so copying ciphertext onto another record doesn't work.
- Every function can encrypt. Only the `pii-reveal` service account can decrypt, and only the
  `pii_v1` function runs as it. Project Owner and Editor roles can't use the key either.
- Where personal data lives:
  - **The account's email and real name:** sealed into `identityPrivate/{uid}` on each sign-in
    (`profile.checkIn`). A real name is never used as a nickname.
  - **Audit events:** sealed into one `pii` envelope per event, with `piiFields` listing what's
    inside.

**Revealing it takes a passkey challenge on top of the organiser's login.**
1. The organiser gives a reason.
2. `identity.stepUp('pii')` gets a one-time challenge (`stepUp.options`).
3. The organiser's device signs it with their passkey (WebAuthn, user verification required).
4. `stepUp.verify` checks the signature and issues a 5-minute grant.
5. `pii_v1.reveal` checks they're an organiser, the grant and the reason, decrypts with KMS, and
   logs a `pii_reveal` event with the reason and the fields shown.

**Every organiser tool needs an organiser session.** That's a passkey check in the last 30 minutes,
from the same sign-in.
- **What it covers:**
  - alerts;
  - the audit log;
  - creating and dissolving teams;
  - revealing personal data;
  - quest and settings edits. The database rules check these against `organiserSessions/{uid}`.
- **How it starts:** `identity.organiser.start()` runs `stepUp('organiser')`, which writes
  `organiserSessions/{uid}` (server-only) with the expiry and the sign-in time (`auth_time`).
- **Signing in again elsewhere doesn't share it.** Someone else who signs in with the password has a
  different sign-in time.
- **The admin page** asks for the passkey on opening and again when the session ends
  (`identity.organiser.status()`).

Passkey rules:
- **The first passkey** can only be added while enrolment is open for that organiser:
  - A super admin adds the organiser, or reopens enrolment, on the admin page's Organisers tab. That sets
    `admins/{uid}.passkeyEnrolUntil`, for 30 minutes. Organiser levels are `admins/{uid}.roles`
    (`packages/identity/src/organiser-roles.js`).
  - For the first super admin of a new project (added by hand in the Firebase console, with no `roles`), or if
    every super admin loses access: run `node scripts/open-passkey-enrolment.mjs <project> <email>`.
  - The organiser also needs a sign-in in the last 10 minutes.
  - Adding the passkey closes enrolment.
  - Opening enrolment is audited and raises an alert.
- **Adding or removing a passkey** needs an existing one. So a stolen password, or a stolen session,
  can't add its own.
- **Passkeys are recorded as high-severity events.** Register a spare (for example on your phone)
  so that losing one device doesn't lock you out.

**The audit log is the server's, and tamper-evident.**
- **Only the server writes events.** Players' devices report through `audit_v1.client.report`, and
  the server stamps each report with the account, time, IP address and device.
  - Devices may only report a short list of event types (`CLIENT_TYPES`).
  - Who did it (`actor`) and where it came from (`source`) are set by the server code calling
    `audit.log`, never taken from the event's data.
  - Only the server's own events raise alerts.
- **Database edits are recorded with who made them** (`functions/src/change-audit.js`, using
  Firestore triggers with auth context):
  - quest and settings edits;
  - nickname changes;
  - organiser rights granted or removed in the console (the editor's email is sealed).
- **The browser can't read or write `events` directly.** Organisers read pages through
  `audit_v1.log.page`, and each read is logged.
- **`sealAuditLog` (every 5 minutes) chains new events.** Each gets a sequence number and
  `hash = SHA-256(prevHash, seq, canonical content)`, which covers the encrypted envelope too. The
  admin page re-checks the chain for everything it loads (`verifyChain`) and flags gaps or
  changes.
- **Each sealed batch is copied as NDJSON** to `gs://<project>-audit-log`. Its retention policy
  (365 days) stops anyone deleting or changing a copy before it expires. Locking the policy makes
  that permanent and can't be undone:
  `node scripts/setup-security.mjs <project> --lock`.

**Setting up a project:** `node scripts/setup-security.mjs <project-id>`. It enables the APIs and
creates the KMS key, the `pii-reveal` account and its permissions, and the audit bucket.

**What this doesn't stop:** a Google Cloud project Owner can grant themselves the key, or deploy
code that runs as `pii-reveal`. Google's own Cloud Audit Logs record both, outside this app.
Protect Owner accounts with strong two-step verification and keep their number small.

## Player profiles

A player's profile has three tiers (`packages/identity/src/profile-fields.js`):

| Tier | Fields | Who can read it | How it's kept |
|---|---|---|---|
| **Public** | About me, pronouns | Anyone signed in | `players/{uid}`, set by `profile.setPublic` (wording checked) |
| **Account** (needed for the game) | Email, verified, real name, sign-in method, zip code | The player, and organisers with a passkey check and a reason (audited) | Encrypted with the KMS key (`identityPrivate`, the audit log) |
| **Private** (`PRIVATE_FIELDS`) | Date of birth, age, gender identity, address, phone, and future personal fields | The player only, unless they share a field | Encrypted **on the player's device** with their passphrase (`private-vault.js`) |

**Private details:**
- **Keys:**
  - A random AES-256-GCM data key encrypts the details.
  - The data key is wrapped by a key from the passphrase (PBKDF2-SHA256, 600,000 rounds) and by
    one from a one-time recovery code.
  - It can also be wrapped once for each of up to 5 passkeys (`vault-passkey.js`), by a key from
    the passkey's WebAuthn PRF secret (HKDF-SHA256). The secret comes from the passkey, on the
    player's device, after their fingerprint, face or PIN, and is never stored or sent. The vault
    keeps only each passkey's ID, salt and wrapped copy, so the server can't open these either.
    - Adding one needs the passphrase (or recovery code). A passkey unlocks the details and can set
      a new passphrase.
    - They're separate from organiser passkeys: user ID `vault:<uid>`, and the server never sees
      or checks them.
    - A passkey works on one website address: dev, QA and the launch domain each need their own.
      In the iPhone app (production builds, iOS 18 and later) they're native passkeys on
      patchquest.site (`VaultPasskeyPlugin.swift`, `apps/web/src/native-passkeys.js`), the same ones
      as on the website. Android still needs its own.
  - Each player has an ECDH P-256 key pair: the public key in `playerKeys/{uid}`, the private key
    wrapped by the data key.
  - The unlocked keys can be remembered on the device (IndexedDB, as non-exportable keys) and are
    forgotten on sign-out.
- **Storage:** `privateProfiles/{uid}` holds the wrapped keys, the encrypted details, and which
  details exist and how each is shared. Only the player can read or write it (database rules).
- **Who can read them:** neither the server nor organisers can decrypt the details. Organisers'
  player record shows which details exist and their sharing level, never values.
- **If the passphrase, the recovery code and every passkey are lost,** the details can't be
  recovered; the player clears them and starts again.
- **Sharing, per field:**
  - **Only me.**
  - **My teammates:** the values are encrypted for each current teammate (ECDH between the two
    players' keys, bound to both IDs) in `teamShares/{uid}`. Teammates can read them while they're
    in the same team (rules). Leaving, being removed or the team dissolving deletes them both ways
    (`teamShareLeft`). New teammates receive them when the owner's app next syncs. Teammates
    without private details set up have no key yet, and wait.
  - **All players:** the value goes to `players/{uid}.shared` through `profile.share`, which checks
    it, and is public. The audit log records which field, never the value.
- **Adding a private field later:** add it to `PRIVATE_FIELDS`. Storage, sharing, the Profile tab
  and the organisers' view follow from that list.

## Devices: which device recorded each activity

The goal is evidence for disputes: for any claim or quest result, organisers can check which device
recorded each activity behind it, and that nothing changed since. Nothing is blocked, and switching
devices is fine.

**The device key.** Each browser or app install has an ECDSA P-256 key pair, made on first use and
stored in IndexedDB (`packages/identity/src/device-key.js`).
- The private key can't be exported.
- The device ID is a fingerprint of the public key.
- On every sign-in, `identity_v1` `device.register` records the device for the player, with the
  device's signature of `register:<uid>:<deviceId>:<time>` as proof that it holds the key.
- A device used by several accounts is recorded for each, in `devices/{deviceId}`, which is
  server-only.

**Signing an activity.** Finishing an activity signs `routeText(...)`
(`packages/territory/src/route-signature.js`): every point and timestamp, the start and finish
times, the mode, the session and the player.
- This covers Stop, "Finish now" after reopening the app, and GPX uploads. For a GPX upload, the
  device that submitted the file signs it.
- `processSession` rebuilds the same text from the route it stored, and checks the signature with
  the device's registered key. The result is one of:
  - `verified`;
  - `unsigned`: no key, or finished automatically. It still claims;
  - `invalid`: the route changed after signing. Raises an alert;
  - `unknown_device`;
  - `strava`: fetched by the server.
- The device and result are recorded on the session (`signatureStatus`), the activity, the
  territory, the quest events and the audit log.

**Where it shows:**
- **The organisers' player record:** the player's devices, with every other account that used
  each; the device and result for each activity and territory; and the devices used during each
  quest result.
- **Players:** their devices are listed on the Profile tab, where they can rename or retire them.

**What it doesn't prove:** that the GPS readings are real. A spoofing app on the same phone is still
that phone. Apple App Attest, later, would add proof of a genuine app on a real iPhone.

## Reviewing a player

The admin page's **Players** tab (`apps/web/src/admin/players.js`) lists every player with what's
public about them. An organiser can open a player's full record.

**Opening a record** needs:
- a reason;
- a passkey check for **that player**. `stepUp` purpose `review`, with the player as `target`. A
  grant for one player doesn't open anyone else's.

`identity_v1` `player.review` builds the record:
- **Identity:** the account (sign-up, last sign-in, sign-in methods, suspension, never the email),
  the team and invitations.
- **Each engine's part,** through `identity.onPlayerFile` hooks wired in `functions/src/server.js`:

  | Source | Section |
  |---|---|
  | quest engine | Entries, with their **payment** record, lasting results and points |
  | territory | Land, activities and sessions (no routes) |
  | Strava | Whether the player is connected |
  | audit service | The player's audit trail: what they did and what was done to them (`targetUserId`), newest 200 |
  | alerts | Alerts about them |

Opening a record is audited (`player_review`, with the reason) and raises an info alert for the
reviewer, once a day.

**From the record:**
- **Personal data** (email, real name, IP addresses, devices, routes) stays encrypted. Revealing it
  goes through `pii_v1`, with its own passkey check, as in the audit log.
- **Suspend or unlock:** `player.suspend` / `player.unsuspend` need a passkey check for that player
  (purpose `account`) and a reason. Organisers can't be suspended: remove their rights in the console
  first.
  - **What the player sees:** suspending also needs a message for the player. The reason stays with
    organisers and the audit log.
  - **Appeals:** after signing in, a suspended player sees only the suspension screen, with the
    message, their appeals and the replies, and an appeal box (`account.status`, `account.appeal`,
    the only operations open to them). They can appeal up to 3 times per suspension, one at a time.
    Each appeal raises a warning alert.
  - **Answering an appeal:** organisers reply without unlocking (`player.appealReply`), or uphold
    the appeal by unlocking.

  A suspended player:
  - **Is signed out everywhere:** their sessions are revoked. They can sign in again, but only to
    see the suspension and appeal.
  - **Can't call any API:** every API is wrapped with `guardApi(api, identity.assertActive)`.
  - **Can't write to the database:** the rules' `member()` checks `suspensions/{uid}`.
  - **Can't claim land:** `processSession` rejects their activities.

  Both actions are audited at high severity and raise a warning alert.

**Payments:** paid entry isn't built yet. When it is, each entry's `payment` record (provider,
amount, currency, status, refunds) appears in the Quests and payments section with no change to the
page.

## Deleting an account

Players delete their own account from Help → Delete your account (`identity_v1` `profile.delete`).
Apple requires this in the iPhone app.
- **Checks:** it needs "DELETE" typed and a sign-in in the last 10 minutes. Captains hand over
  first, and organisers have their rights removed first.
- **How the engines take part:** each engine removes its part through `identity.onAccountDelete`
  hooks, wired in `functions/src/server.js`:
  - **Territory:** sessions and routes go. Land goes back on the map, and the team's land score
    drops by it, with a ledger entry. Nicknames are cleared from activity and ledger history.
  - **Quest engine:** active entries are withdrawn and lasting results deleted. Points and outcomes
    stay, by ID only.
  - **Strava:** access is revoked and the tokens deleted.
  - **Patches:** the player's patches are deleted.
  - **Audit service:** the player's phone logs (`appLogs`) are deleted.
- **Identity itself:** invitations are cancelled. Passkeys, the organiser session, the encrypted
  private profile and the public player record are deleted. The deletion is audited, and the
  Firebase sign-in account goes last.
- **Audit events:** existing events stay, with their personal data encrypted. They're part of the
  tamper-evident chain.

## Reusing an engine in another project

1. **Copy the package.** For example `packages/identity` and `packages/platform`. Later they can be
   published to a private npm registry.
2. **Server:** create the service with your Firestore, then expose its API:
   `toCallable(service.api, { onCall, HttpsError })`.
3. **App:** create the client with your Firebase app and an API caller:
   `createIdentityClient({ firebase, db, auth, api: createApiClient(firebaseCallable(app))('identity', 1) })`.
4. **Database rules:** copy the engine's rules from `firestore.rules`.

## The apps

`apps/web` is one Vite project with four pages:

| Page | Code | For |
|---|---|---|
| `index.html` | `app.js`, `profile-page.js`, `patches-view.js` | the game: the map, and the Play, Team, Ranks (phones), Quests, Tapestries, Profile and Help tabs |
| `admin.html` | `src/admin/*` (players, teams, quest builder, organisers, alerts, audit, feedback) | organisers |
| `tester-signup.html` | `tester-signup.js` | public: testers sign up |
| `feedback.html` | `feedback.js` | public: testers report on a run, from their emailed link |

- **`services.js`** builds the client SDKs (identity, quests with patches, territory, Strava,
  audit, alerts) over one Firebase app. Pages never name a collection.
- **Phone apps:** the iPhone and Android apps are the same web part inside Capacitor
  (`npm run build:app`, pointed at QA by default, into `dist-app`). `native.js` holds what differs
  there: background GPS that keeps recording with the screen off, the phone's own Google and Apple
  sign-in, and opening links. iPhone builds run on Codemagic and go to TestFlight
  ([ios-app.md](ios-app.md)); Android builds are made locally and sent through Firebase App
  Distribution ([android-app.md](android-app.md)).
- **Hosting:** built files under `/assets/` are named after their contents and cached for a year;
  pages, icons and the manifest are re-checked on every visit. The libraries are split into
  `firebase-core`, `firebase-data` and `libs`, so an app update doesn't make players download them
  again.
- **Projects:** dev (`questconquer-dev`, the `develop` branch) and QA (`territory-conquest-a668b`,
  the `qa` branch).

## Planned

What the plan (`plan`, section 3) would change in this architecture. None of it is built.

| Area | Planned | Where it would go |
|---|---|---|
| Server efficiency (batch 3, agreed) | Quest scoring loads only the records each metric needs, once per run; standings are written only when they change; the checks before each API call run side by side; game settings are read once per claim | quest service, `guardApi`, territory service |
| Scale (before a real launch) | Clients stop downloading every territory, ledger entry and activity; claims stop reading every territory, player and quest; recording stops starting a function every minute | client SDKs, territory service, sessions |
| Security (before a real launch) | Enforce App Check (needs reCAPTCHA Enterprise, Play Integrity and App Attest in both apps); GPS spoofing remains open; a Content-Security-Policy; lock the audit bucket's retention | `functions/src/index.js`, the apps, hosting |
| New quest types | Fox and hounds; spy quests (only the next marker shown; GPS, coded-message and QR-code versions, with the server handing out each marker); series of quests and tapestry quests | quest engine metrics, plus a game plugin |
| Rules | Relays, mass-start events, threads, and seeing the land each activity claimed | territory rules and service |
| Payments | Paid quest entry and captains' quests (each entry already has a `payment` record) | quest engine, a payment provider |
| Teams | Team chat, encrypted and sealed like personal data | likely a new engine or identity |
| Alerts | The "since your last visit" summary (team news, quest results) and push notifications | identity (`visits`), a push service |
| Imports | Apple Health, Health Connect and social connectors (routes only, no health data) | territory, like Strava |
| Audit | Choose which categories are audited; archive old events and recover them with the chain intact | audit service |
| REST | Serve the same APIs over HTTP (`toHttp`) | platform API kit |

## Working on it

```bash
npm install            # once, at the top of the repo (all packages and the app)
npm run dev            # the app with live reload on http://localhost:8000 (dev project)
npm test               # rules tests and server tests (in-memory database), ~3 seconds
npm run build          # the website (apps/web/dist) and the server bundle (functions/lib)
npm run deploy -- --only hosting            # build, then deploy to dev
npm run deploy -- --only functions --project qa
```

Tests (20 files in `tests/`, run by Vitest):
- `tests/rules.test.js`: the game and quest rules.
- `tests/server.test.js`: the whole server assembled as in production (`createGameServer`),
  against `tests/support/fake-firestore.js`.
- `tests/security.test.js`: the vault, the sealed and chained audit log, encrypted identity data,
  passkey step-up and reveals.
- One file per feature for the rest: accounts, admin, course loops, devices, feedback and tester
  runs, names, organiser levels, patches, player review, privacy, private details, profiles,
  runoffs, Strava, team features and verified accounts.

Phone apps: `npm run ios:sync -w apps/web` or `npm run android:sync -w apps/web` builds the web part
and copies it into the native project; see [ios-app.md](ios-app.md) and
[android-app.md](android-app.md).
