# Security assessment: QuestConquer dev

**Date:** 17 October 2026
**Scope:** the `develop` branch at `ccc59a3`, as deployed to `questconquer-dev`.
- **Code:** `firestore.rules`, `functions/src/`, `packages/*/src/`, `apps/web/src/`, `firebase.json` and
  `scripts/setup-security.mjs`.
- **Not in scope:** QA (`territory-conquest-a668b`), which runs an older build without the security work.

**Method:**
- a code review of every entry point;
- proof-of-concept tests against the server running on the in-memory database (no live data was touched);
- a check of the name filter against look-alike characters;
- `npm audit`.

## Summary

The PII design holds up:
- encryption with KMS;
- a separate service account that can decrypt;
- a passkey step-up before any reveal;
- reveals that need a reason and are audited.

Nothing found lets an ordinary player read anyone's email, real name, IP address or routes.

The weak points sit around that core:

1. **The audit log can be forged by any player** (F1, F2, both confirmed). Both tools you rely on
   if an admin account is compromised, the log and the alerts, can be filled with convincing fake
   entries, or used to frame a real admin.
2. **The game trusts timing and mode fields that the player's device sets** (F3). That's enough to
   claim land from old or reused routes, outside the 48-hour and duplicate rules.
3. **An admin account is protected by a password alone** until it has a passkey (F4), and every
   admin action except revealing personal data needs nothing more than the login.

| # | Finding | Severity | Status |
|---|---|---|---|
| F1 | Session `diagnostics` overwrite audit event fields: forged "server" events and alerts | **High** | **Fixed** (17 Oct) |
| F2 | `audit_v1.client.report` can use alert-raising event types | Medium | **Fixed** (17 Oct); rate limits still open |
| F3 | Claim rules rely on device-set `mode`, `startedAt`/`finishedAt` and `gpx.trackId` | **High** (game integrity) | **Mostly fixed** (1 Nov): times come from the route, age and replay checks apply to every activity. Spoofed GPS and fabricated tracks remain |
| F4 | Admin login has no second factor; the first passkey is trust-on-first-use | **High** | **Mostly fixed** (17 Oct); out-of-app alert emails still open |
| F5 | A compromised admin can cover their tracks: resolve alerts, change unaudited quest fields | Medium | From code |
| F6 | The audit chain has no secret and the bucket retention isn't locked | Medium | From code |
| F7 | No Content-Security-Policy, and the admin page shares the game's origin | Medium | From code |
| F8 | Strava import doesn't check that the activity belongs to the player; the same run can count twice | Medium | Needs a live check |
| F9 | Look-alike letters (e.g. Cyrillic і, с) get rude names past the filter | Medium | **Fixed** (29 Nov) |
| F10 | No App Check, rate limits or email verification: free sock-puppet accounts and cost abuse | Medium | **Partly fixed** (1 Nov): verified accounts, rate limits and upload caps. Anonymous sign-in switched off (checked 1 Dec). App Check not switched on; budget alerts are a console step |
| F11 | Location privacy: territories, presence and activities are readable by every account | Low–Medium | **Mostly fixed** (24 Oct); anonymous sign-in off (1 Dec) |
| F12 | Players can write extra fields to their own player and session records | Low | From code |
| F13 | A step-up grant allows any number of reveals for 5 minutes | Low | From code |
| F14 | `localhost` is an allowed origin in the deployed functions | Low | **Fixed** (3 Dec): only on the dev project and in the emulator |
| F15 | Server-only scratch collections never expire; internal error text reaches players | Low | From code |
| F16 | Strava token key is derived from the client secret | Low | From code |
| F17 | Web dependencies: `firebase` 10.14.1 flagged by `npm audit` | Low | `npm audit` |

## Trust boundaries

**Untrusted:** everything that runs in the browser:
- the player app and the admin page;
- every field a device writes to Firestore;
- the `Origin` and `User-Agent` headers;
- GPS fixes, GPX files and their timestamps.

**Trusted:**
- Cloud Functions code;
- Firestore security rules;
- Cloud KMS;
- Secret Manager;
- Google Cloud IAM.

**Attackers considered:**
1. A player, or anyone who signs up: email and password sign-up is open.
2. Someone holding an organiser's password or session.
3. Someone with Google Cloud project rights (Owner, Editor or deployer): accepted as out of
   scope, and covered in `docs/architecture.md`.

**Entry points:**

| Entry point | Who can reach it | Guarded by |
|---|---|---|
| Hosting (`questconquer-dev.web.app`) | Anyone | Static files only |
| Firebase Auth (Google, Apple in the iPhone app, email and password; anonymous switched off) | Anyone | Firebase |
| Firestore direct reads and writes | Any signed-in account | `firestore.rules` |
| Callable functions: `identity_v1`, `quests_v1`, `audit_v1`, `alerts_v1`, `strava_v1`, `pii_v1` | Anyone on the internet (callable functions are public); operations require a non-anonymous sign-in | `defineApi` sign-in gate; `isAdmin`; step-up grant |
| Strava OAuth return (`/?strava=connected`) | Strava, via the player's browser | `state` nonce tied to the player, 10 minutes |
| Firestore triggers (`processSession`, `audit*Changes`) | Indirectly, by anyone who can write the watched documents | Whatever the trigger trusts in the document |
| Schedules (`finishStaleSessions`, `evaluateQuests`, `sealAuditLog`) | Nobody outside; they work on data players influenced | |
| Firebase console, CLI and Cloud IAM | Project members | Google account security, IAM |

---

## Findings

### F1. Players can forge server audit events and alerts through session `diagnostics` (High, confirmed)

> **Fixed on 17 October 2026.**
> - The claim engine keeps only the known GPS diagnostic keys, type-checked, and places them
>   before every server field (`ClaimEngine.cleanDiagnostics`).
> - `audit.log` never takes `actor`, `source`, `recordedAt`, `pii` or chain fields from event
>   data; callers pass `actor` and `source` as options.
> - The rules cap `diagnostics` at a map of 20 keys.
> - The error path uses the server's own copy of the name and team.
> - A regression test in `tests/security.test.js` covers this.

**Where:** `packages/territory/src/claim-engine.js:124`.
- The audit event for a finished activity spreads `...(activity.diagnostics || {})` after the
  server's own fields (`type`, `userId`, `source`, and so on).
- `diagnostics` comes from the session document.
- The rules let the owner set it (`firestore.rules`, sessions update: `diagnostics` is in the
  allowed keys).
- `audit.log` then keeps any `actor`, `source` or `timestamp` the event already has.

**Exploit:** a player records any activity (two points are enough) and finishes it with:
```js
diagnostics: { type: 'admin_granted', targetUserId: '<anyone>', userId: '<a real admin uid>',
               actor: { uid: null, provider: 'server' } }
```
In the proof-of-concept test this produced:
- an audit event `admin_granted`, `source: 'server'`, attributed to the chosen admin;
- a **critical "Organiser rights granted" alert**.

Any event type works the same way, so it can also fake:
- `pii_reveal` with a chosen reason, to frame an organiser;
- `passkey_added` or `step_up_failed`;
- a backdated `timestamp`.

The real `activity_finish` event is replaced, so the player's own record of the activity
disappears from the log.

**Impact:**
- **The log can't be trusted after an incident.** It is supposed to be the trustworthy record if
  an admin is compromised, but any player can plant convincing fakes. Sealing happens after the
  forgery, so the hash chain protects the fake.
- **Alert fatigue:** a stream of fake critical alerts trains organisers to ignore them.

**Fix:**
- Put `diagnostics` under its own key: `diagnostics: activity.diagnostics`, not spread into the event.
- Allow only known keys with size limits, both in the rules and on the server.
- In `audit.log`, never take `type`, `actor`, `source`, `userId`, `recordedAt` or `timestamp` from
  payload data. The server should set them from its arguments only.
- Add a test that a session with hostile `diagnostics` produces an `activity_finish` event with
  the server's values.

### F2. `client.report` can raise security alerts (Medium, confirmed)

> **Fixed on 17 October 2026.**
> - Devices may report only `activity_start`, `activity_resume`, `activity_cancel` and `gpx_check`
>   (`CLIENT_TYPES`).
> - Only events with `source: 'server'` raise alerts.
> - A regression test covers this.
> - **Still open:** rate limits on `client.report` and `profile.checkIn`, and letting the export
>   catch up (see F10).

**Where:** `packages/platform/src/audit-server.js` (`client.report`) and `alerts-server.js`
(`FROM_AUDIT`).
- Any signed-in player can report an event with any `type` that matches `[a-z_]{2,40}`.
- The event keeps `source: 'client'`, but `alerts.fromAuditEvent` doesn't look at the source.
- So `type: 'pii_reveal'` or `'admin_granted'` raises the same alert as the real thing. The proof
  of concept raised "Personal data viewed".

**Also:**
- **No rate limit.** Each report is up to 20 KB and is sealed and exported.
- **Export can fall behind.** `exportSealed` copies at most 1,000 events every 5 minutes (about 3
  per second), so a script can outpace the locked copy and leave events unexported indefinitely.
- **Sign-in floods the log too.** `profile.checkIn` writes an audit event on every call.

**Fix:**
- Keep a list of event types clients may report (for example `gpx_check`, `activity_cancel`), and
  refuse the rest.
- Raise alerts only for `source: 'server'` events.
- Rate-limit `client.report` and `profile.checkIn` per user (a counter document per user per minute).
- Let `exportSealed` loop until it has caught up.

### F3. Claim rules rely on fields the device sets (High for game integrity)

**Where:** `packages/territory/src/server.js` (`processSession`) and `claim-engine.js:55-65`.
- The duration limit and the GPX 48-hour age check use the session's `startedAt` and `finishedAt`.
  The device writes both.
- The duplicate-GPX check uses the device-supplied `gpx.trackId`.
- The age and duplicate checks only run when `mode === 'gpx'`, and the device chooses the mode.

**Exploits:**
- **Replay an old route as live:** write any old route as `mode: 'gps'`. The age and duplicate
  checks don't run.
- **Upload an old GPX as new:** use `mode: 'gpx'` with `finishedAt: Date.now()`. The age check is
  measured from that, so it passes.
- **Upload the same GPX many times:** change `trackId` each time.
- **Fake a route outright:** GPS can be spoofed with a mock-location app, or a GPX file
  fabricated. The only physical check is the 15 mph speed limit, which a realistic fake passes.

**Impact:** players can take land and win distance and land quests without running. That's the
main cheating risk once there are prizes or paid entry.

**Fix:**
1. **Derive times on the server.**
   - Take `startedAt` and `finishedAt` from the first and last point timestamps.
   - For live GPS, check that chunks arrived while recording. The server can stamp each chunk
     with `request.time` through a rule (`request.resource.data.receivedAt == request.time`).
   - Reject a "live" activity whose points are much older than the time they arrived.
2. **Compute the duplicate key on the server** from the route: a hash of the rounded points plus
   the start time, for every mode. Don't use a client ID.
3. **Restrict `mode` in the rules** to `['gps', 'gpx']`, plus `'click'` for admins. Make `startedAt`
   a number close to `request.time` for GPS.
4. **Before prizes or payments, add plausibility checks:**
   - GPS accuracy and noise statistics (real tracks jitter; fakes are smooth);
   - cadence and acceleration limits;
   - an organiser review queue for large claims.

### F4. Admin accounts rely on one factor; the first passkey is trust-on-first-use (High)

> **Mostly fixed on 17 October 2026.**
> - **Every organiser tool needs an organiser session:** a passkey check in the last 30 minutes,
>   tied to the same sign-in. Enforced by the server for alerts, the audit log, team creation and
>   dissolution, and reveals. Enforced by the database rules for quest and settings edits and alert
>   reads.
> - **The first passkey needs enrolment opened by a project owner**
>   (`scripts/open-passkey-enrolment.mjs`). Opening it is audited and raises an alert, and the
>   first passkey closes it.
> - **Firebase Auth MFA wasn't turned on.** With the passkey session in place, a password alone no
>   longer opens any organiser tool. Use Google sign-in with 2-step verification for organiser
>   accounts.
> - **Still open:** sending critical alerts outside the app (by email or push). This needs an email
>   provider.

**Where:** `packages/identity/src/server.js` (`passkey.registerOptions`), and Firebase Auth
settings.
- **Only reveals need the passkey.** Every organiser power except revealing personal data needs
  only the Firebase login (password or Google). That covers the audit log, alerts, quests,
  settings and team dissolution. Firebase Auth multi-factor isn't enabled.
- **The first passkey goes to whoever registers it.** An organiser with no passkey can register
  one with only a sign-in from the last 10 minutes. Someone who has the password can sign in,
  register their own passkey, and reveal personal data. A "Passkey added" warning alert is the
  only signal, and it lands on the page the attacker is logged into (see F5).

**Fix:**
- Register passkeys for every organiser now, so there's no unclaimed slot.
- Require a passkey step-up for every admin write, not just reveals. At minimum: alert changes,
  team dissolution, and quest and settings edits. The latter would mean moving those edits behind
  an API (see F5).
- Turn on Firebase Auth MFA (TOTP) for organiser accounts, or require Google sign-in with your
  Google account's 2-step verification.
- Send critical and warning security alerts outside the app, by email or push, so an attacker
  logged in as the organiser can't quietly dismiss them.

### F5. A compromised admin can cover their tracks (Medium)

**Hiding alerts:** organisers can resolve any alert through `alerts_v1.alert.update`, including
the alert their own break-in raised. Each change is audited, but nobody watches the audit log by
default.

**Changing quest fields without an audit event:**
- Organisers write `quests/*` directly.
- `functions/src/change-audit.js` treats `live`, `final`, `finalized` and `resultsWrittenAt` as
  server fields, and records nothing when only those change.
- So an organiser account can rewrite a quest's **published standings** (`live.standings`,
  `final.standings`), or freeze a quest with `finalized: true`, and no audit event is written.

**Bypassing the quest builder's checks:** direct quest and settings writes bypass
`QuestRules.validate`. Only an after-the-fact wording alert catches bad text.

**Fix:**
- In the rules, forbid client writes to `live`, `final`, `finalized` and `resultsWrittenAt`. Then
  the trigger's skip list only ever matches the server's own writes.
- Better: move quest and settings edits behind `quests_v1` operations that validate, audit with
  the caller's context, and can require step-up.
- Don't let an organiser resolve a critical alert about their own account. Or require a second
  organiser, or a step-up, for critical alerts.

### F6. The audit chain only proves something once the bucket copy is locked (Medium)

**Where:** `packages/platform/src/audit-chain.js` and `audit-server.js`.
- **The hash has no secret.** It is plain SHA-256, and the chain head lives in Firestore. Anyone
  with database write access (a project member, or code running as the functions' service
  account) can edit events and recompute every hash. The admin page's check would still pass.
- **The bucket copy is the only real anchor, and it can still be removed.** Its retention policy
  is **not locked**, so a project Owner can delete the policy and then the objects.
- **Unsealed events can change silently.** Events written in the last 5 minutes (before
  `sealAuditLog` runs) can be changed or deleted without any trace.
- **The check trusts the server it is checking.** The admin page verifies the chain on data served
  by the server being checked.

**Fix:**
- Lock the retention policy: `node scripts/setup-security.mjs questconquer-dev --lock`.
  - Locking is permanent.
  - Only do it once the 365-day period is right for you.
- Make the admin check compare the Firestore chain with the bucket copy: the head hash at the
  last exported `seq`.
- Optionally sign the chain head with a KMS signing key that only `sealAuditLog` can use, so
  database write access alone can't recompute it.
- Turn on Cloud Audit Logs Data Access logging for Firestore and KMS. Google's own record then
  shows direct database edits and decrypt calls.

### F7. No Content-Security-Policy; the admin page shares the game's origin (Medium)

**Where:** `firebase.json` sets no security headers, and the admin page is
`questconquer-dev.web.app/admin.html`.
- The spot-check found every interpolated value in the app and admin page escaped with
  `escapeHtml`. That includes Strava activity names, which players control.
- But one future slip, or a compromised npm dependency, would run script on the same origin as
  the admin page.
- That script can use the organiser's Firebase session (stored in IndexedDB on this origin) and
  any live step-up `grantId`.
- Without `frame-ancestors`, the admin page can also be framed, which enables clickjacking of its
  buttons.

**Fix:**
- Add headers in `firebase.json`:
  - a strict `Content-Security-Policy` (`default-src 'self'`; scripts from self; `connect-src` for
    Firebase, Google APIs and tile servers; `frame-ancestors 'none'`);
  - `X-Content-Type-Options: nosniff`;
  - `Referrer-Policy: strict-origin-when-cross-origin`;
  - `Permissions-Policy`, allowing only geolocation.
- Longer term, host the admin page on its own site (a second Hosting site, e.g.
  `questconquer-dev-admin.web.app`), so the player app's origin never holds organiser sessions.

### F8. Strava import: ownership and double counting (Medium, needs a live check)

**Where:** `packages/territory/src/strava-server.js` (`loadRoute` and `activities.import`).

**Ownership is never checked.** `activities.import { id }` fetches any activity ID with the
player's token, and nothing checks that `activity.athlete.id` is the linked athlete. Strava
returns some activities owned by other athletes that the player can see. If the streams endpoint
returns their route too, a player could claim land with someone else's run. This needs a live
check.

**The same run can be claimed twice.**
- An import's duplicate key is `strava-<id>`; a GPX upload's is client-chosen.
- So a run claimed from Strava can be uploaded again as a GPX file, and vice versa.
- The territory engine mostly absorbs overlap with your own land.
- Distance and activity quests count both.

**Strava data can be fake too.** Strava data is not better evidence than a GPX file: Strava
accepts manual uploads of fabricated files.

**Fix:**
- Refuse imports where `activity.athlete.id !== tokens.athleteId`.
- Use the route-based duplicate key from F3 across all sources.
- Consider refusing Strava activities with `manual: true` or `upload_id` from file uploads, if
  you want imports to be at least as trustworthy as live GPS.

### F9. Look-alike letters bypass the name filter (Medium, confirmed)

**Where:** `packages/identity/src/names.js` and `packages/platform/src/content-rules.js`.

Nicknames allow any Unicode letter (`\p{L}`). With Cyrillic `і` or `с` in place of the Latin
letters:
- "Big Dіck 69" is **accepted**;
- "Bіg Dісk 69" is **accepted**.

Full-width letters and zero-width spaces are already caught.

Team names allow ASCII only, so they're not affected.

**Fix:**
- Before checking, map confusable characters to their Latin skeleton (Unicode TR39 confusables; a
  small table covering Cyrillic and Greek look-alikes is enough).
- Or refuse names that mix scripts within a word.
- Add these examples to `tests/names.test.js`.

**Fixed (29 Nov), both ways:**
- The content rules read look-alike letters as the Latin ones they imitate before checking
  (`LETTER_LOOKALIKES` in `content-rules.js`: Cyrillic, Greek, Armenian, and Latin's own dotless
  letters, IPA letters and small capitals). A name spelled all in Cyrillic is caught too, which a
  mixed-script rule alone wouldn't do. This applies to nicknames, team names and quest wording.
- Nicknames use one alphabet (`scriptsOf` in `names.js`), so look-alikes can't make one player's
  name pass as another's ("Jаson" with a Cyrillic а). Japanese and Korean count as one writing
  system each. A nickname that breaks the rule is cleared at the player's next sign-in.
- Tests in `tests/names.test.js`: mixed and single-alphabet look-alikes, capitals, small capitals,
  the dotless ı, impersonation, and real names in one alphabet that must still work.

### F10. No App Check, rate limits or email verification (Medium)

**What's missing:**
- **Open sign-up:** email and password sign-up is open, and emails aren't verified.
- **No App Check:** Firebase App Check isn't enforced on Firestore or the callable functions.
- **No rate limits:** no operation is rate-limited.

**What a script can do:**
- **Run sock-puppet accounts.** It can make many accounts to:
  - stuff teams;
  - enter quests;
  - claim land in relays;
  - set many cheeky-but-allowed names, each raising alerts.
- **Run up costs.** Every expensive path is player-triggered:
  - each processed session reads **every territory** in a transaction;
  - `team.create` reads **every team**;
  - quest evaluation reads every activity since the quest started;
  - chunks per session are unlimited.
- **Flood the audit log and alerts** (F2).

**Fix:**
- Enable App Check (reCAPTCHA Enterprise or Play Integrity) and enforce it for Firestore and every
  callable function.
- Require a verified email for anything that affects others:
  - teams;
  - quest entry;
  - claims.
- Rate-limit claims, team operations and reports per user.
- Cap chunks and points per session in the rules: `seq < 400` and an array size limit.
- Query territories by bounding box rather than reading them all.
- Set Google Cloud budget alerts.

### F11. Location privacy (Low–Medium)

**What every signed-in account can read:**
- `territories`: loop polygons with the owner's nickname;
- `players`: "who is out now" (`activeSince`, `activeMode`);
- `activities`: start and finish times and distances.

Anonymous sign-in is switched off (checked on dev and QA, 1 Dec), so only real accounts can read
these. Exact routes stay private, but repeated loops starting at the same spot, plus a live "out
now" flag, can reveal where someone lives and when they're out. With open sign-up (F10), anyone
can watch.

**Fix:**
- ~~Disable anonymous sign-in~~ **Done (1 Dec):** off on dev and QA. The app no longer links an
  anonymous account left on a device to a new sign-in; it signs it out instead.
- ~~Privacy zones~~ **Done (24 Oct):** land claimed inside a player's zones is counted but kept
  as private land only they can read; the way to the first loop and back from the last is never
  claimed, so land doesn't lead home.
- ~~Presence only to teammates~~ **Done (24 Oct):** "questing now" is opt-in (team or everyone);
  others see only an anonymous count.
- **Done (24 Oct):** territories, activities and quest events no longer carry nicknames, start
  times, durations, devices or sessions (moved to server-only claim records). Finish times stay on
  activities, because quests count them by time window; rounding them would need quest standings
  worked out on the server.

### F12. Players can write extra fields to their own records (Low)

**What players can write:**
- **Own `players` document:** any field except the server's totals. That allows presence spoofing
  (`activeSince`, `activeMode`) and bloat up to 1 MB.
- **New `sessions`:** any fields. For example, `importSource: 'strava'`, `device` or `userName`
  can make an upload look like a Strava import. The server error path also copies
  `session.userName` into the audit log.

**Fix:**
- List the allowed keys in the rules with `keys().hasOnly([...])`, and type-check them.
- Have the server use only its own copies of the name and team.

### F13. Step-up grants are reusable for 5 minutes (Low)

One passkey touch lets that organiser reveal any number of records for 5 minutes. Each reveal is
logged with a reason, but a hijacked session (F7) could bulk-export in that window.

**Fix:**
- Bind each grant to one target, or to a small number of reveals.
- Alert when one grant is used more than a few times.

### F14. `localhost` is an allowed origin in production (Low)

`SITE_ORIGINS` in `functions/src/index.js` always includes `http://localhost:8000` and `:4173`.
- **Passkeys:** they can be registered with relying-party ID `localhost`.
- **Strava:** the connect flow accepts a localhost return address.

Neither is exploitable on its own, but both widen what a stolen session can do from an attacker's
own machine.

**Fix:** include the localhost origins only when the functions run in the emulator.

**Fixed (3 Dec):** `functions/src/site-origins.js` adds the localhost origins only on the
development project (`questconquer-dev`, where `npm run dev` talks to the real functions) and in
the emulator. QA and the live game accept only their own Hosting addresses
(`tests/site-origins.test.js`).

### F15. Scratch collections never expire; error text reaches players (Low)

**Collections that grow forever:** `webauthnChallenges`, `stravaStates` and `stepUpGrants`.
`connect.start` writes a state document per call, so anyone can grow `stravaStates`.

**Internal error text leaks:** processing failures copy `error.message` into the player-readable
session `result`.

**Fix:**
- Add Firestore TTL policies on `expiresAt` for those collections.
- Show players a generic message, and log the detail on the server only.

### F16. Strava token key is derived from the client secret (Low)

**Rotating the secret locks out every player.** If you rotate the Strava client secret (for
example after a leak), every stored token becomes unreadable and every player must reconnect.

**Other functions can read the secret.** It is readable by the default compute service account
that all the functions share. That's a Firebase default, so any function, not only `strava_v1`,
could read it.

**Fix:**
- Wrap Strava tokens with the same KMS vault pattern, using a separate symmetric key that only the
  functions can use.
- Or keep the derivation but store a key version, so you can rotate.
- Optionally run `strava_v1` under its own service account.

### F17. Dependencies (Low)

`npm audit --omit=dev` reports 5 high and 6 moderate findings, all through `firebase@10.14.1` in
`apps/web`:
- `undici` and `@grpc/grpc-js` are Node-only code paths, which the browser build doesn't use.
- The Firestore and Auth web packages are flagged by range.

Practical risk is low, but upgrade to the current `firebase` major version and re-run the tests.

The server's `firebase-admin@13` and `firebase-functions@7` aren't flagged.

---

## What's working well

- **Personal data is sealed at rest** with per-record keys bound to their location. The only
  identity that can decrypt is `pii-reveal`.
- **Reveals need a fresh passkey step-up** (user verification required, single-use challenges),
  plus a reason, and each one is audited.
- **Adding or removing a passkey needs the existing passkey.**
- **Organiser rights can't be granted from the app.** Grants come only from the console, and a
  trigger audits them with who made them.
- **The browser can't read or write the audit log.**
- **Every write that needs trust goes through a server API**, which checks captaincy, admin role
  and quest state. The rules keep scores, teams, claims and names server-only.
- **The Strava sign-in is solid:**
  - the `state` nonce is tied to the player and expires;
  - tokens are encrypted;
  - one athlete can link to one player;
  - the secret is in Secret Manager.
- **Escaping:** HTML escaping is applied consistently in the app and admin page.
- **No secrets in the repository:** the Strava client ID is public by design.

## Suggested order of work

1. **F1 and F2 (small changes).** Stop the forgeries. Keep diagnostics under their own key, set
   protected event fields on the server only, allow a short list of client event types, and raise
   alerts only from server events.
2. **F4.** Register passkeys for all organisers; turn on MFA for organiser accounts; send critical
   alerts by email.
3. **F3 and F8 (before any prizes or payments).** Derive timestamps and duplicate keys on the
   server, check Strava activity ownership, and restrict `mode`.
4. **F5 and F6.** Lock down quest server fields in the rules; lock the audit bucket retention when
   you're ready; turn on Cloud Audit Logs Data Access for Firestore and KMS.
5. **F7, F9 and F10.** Add security headers, a confusables map and App Check. Plan for the separate
   admin site.
6. **The rest:** fold them in as you touch the code.

QA should get the same review before testers rely on it: it doesn't have the encryption, passkey or
audit work yet.
