# Patch Quest (v0.1 proof of concept)

A GPS territory game: move under your own power in a loop and the land you enclose is yours.
Teams compete for ground, and organisers publish time-limited quests such as capture the flag
or most distance in a week. The full ruleset, decisions and open questions are in [`plan`](plan).

This version is a playable proof of concept. Phones record GPS and upload the route as they go;
claims are processed on the server (Cloud Functions), which is the only thing allowed to write
territories and scores.

The code is split into reusable engines with their own APIs: **identity** (players, teams),
**quest-engine** (generic quests) and **territory** (the game), with the app as a front end over
them. See [`docs/architecture.md`](docs/architecture.md).

**Privacy and security.** The game is live at [patchquest.site](https://patchquest.site). How it
protects players' data is summarised in its [privacy policy](https://patchquest.site/privacy.html)
and drawn in the [architecture diagrams](https://patchquest.site/architecture.html); the details are
in [`docs/architecture.md`](docs/architecture.md) and the open findings in
[`docs/security-assessment.md`](docs/security-assessment.md).

## How an activity is processed

1. **Start** creates a *session* (`sessions/{id}`). While recording, the phone uploads the route in
   batches (`sessions/{id}/chunks`) every 50 points or minute. Firestore's offline storage keeps
   unsent batches on the device across reloads and sends them in order when there's a connection.
2. **Stop** marks the session `finished`. The phone's job is done; it waits for the verdict.
3. **`processSession`** (server) loads the whole route and applies every rule (loops, perimeter,
   speed, 8 hours, GPX age/duplicates, teams, flags). It then writes the claim and everything it
   affects in one transaction: territory, clipped/merged territories, conflict log, ledger, team
   scores, flag captures, activity record and audit event. The session gets `status: 'done'` and a
   `result`, which the phone shows.
4. **`finishStaleSessions`** (server, every 15 minutes) finishes any session that has sent nothing for
   an hour (phone died, app closed), claiming the route received so far; sessions with no route are
   cancelled. It also processes any finished session the server never picked up (for example one
   finished before the functions were deployed) and retries runs that were interrupted.
5. **After a reload** mid-activity, the app offers **Resume** (carry on recording into the same
   session), **Finish now** or **Discard**.

GPX uploads and Click (test) routes go through the same path. The rules code is shared: the app
uses the territory package (`packages/territory`) for previews, and the server bundle is built
from the same package.

## Running it

```bash
cd path/to/v0.1
npm install        # once
npm run dev        # open http://localhost:8000 (uses the dev project)
npm test           # rules and server tests
```

**Phones:** GPS only works on `https://` pages, so play outdoors from the hosted version (below).

## Server setup (one time)

0. **Security setup** (KMS key for personal data, the `pii-reveal` account, the audit bucket):
   `node scripts/setup-security.mjs <project-id>`. See [`docs/architecture.md`](docs/architecture.md#personal-data-and-the-audit-log).

1. **Blaze plan:** Cloud Functions need Firebase's pay-as-you-go plan. Firebase Console → ⚙ →
   Usage and billing → Modify plan. The free monthly allowance covers a project this size; set a
   budget alert while you're there.
2. **Node.js 22:** needed on your computer to deploy functions (the server runs Node.js 22;
   Google retires Node.js 20 on 30 October 2026), e.g. with nvm:
   ```bash
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
   # open a new terminal, then:
   nvm install 22
   ```
3. **Install the packages:**
   ```bash
   cd path/to/v0.1 && npm install
   cd functions && npm install     # what Cloud Functions installs (firebase-admin, firebase-functions)
   ```

## Environments: dev, QA and production

There are three Firebase projects:

| | Project | Website | Used by |
|---|---|---|---|
| **prod** | `patchquest-97bb2` | https://patchquest.site | Players (no badge) |
| **qa** | `territory-conquest-a668b` | https://territory-conquest-a668b.web.app | Invited testers (blue **QA** badge) |
| **dev** | `questconquer-dev` | https://questconquer-dev.web.app | Development; also `http://localhost` (orange **DEV** badge) |

`firebase-config.js` picks the project from the page's address: patchquest.site (and the production
project's own addresses) use production, the QA site's own addresses use QA, and everything else uses
dev. The phone apps are built for one project with `APP_ENV` (QA by default). On localhost you can add `?env=qa` to look at QA (careful:
testers' data).

The Firebase tool also defaults to **dev** (`.firebaserc`), so a plain `firebase deploy` never
touches testers or players. QA and production deploys must say so: `--project qa`, `--project prod`. (The QA project kept its original
Firebase ID, which can't be changed; its display name can be changed in the Firebase console under
Project settings.)

## Branches

```
main                      → production (patchquest-97bb2, patchquest.site): the live game
qa                        → QA (invited testers)
└── develop               → dev (questconquer-dev): the shared test environment
    └── feature/…, fix/…  one short-lived branch per piece of work
```

- Work happens on a feature branch; finished pieces merge into `develop`, which is what runs on
  the dev site. When `develop` is ready for testers it merges into `qa` and is deployed to QA.
- **A release** is `develop` (once it's been tried on QA) merged into `main`. Deploy production
  from `main` only: `git switch main && git merge --no-ff develop`, then
  `npm run deploy -- --project prod`. The iPhone app for the App Store is built from `main` by
  Codemagic's `ios-appstore` workflow (`APP_ENV=prod`); it refuses any other branch.
- Only `develop` deploys **server functions and rules** to dev (there is one copy of each per
  project). Feature branches test server changes locally first.
- Feature branches can test **website** changes on their own preview link without replacing the
  dev site: `firebase hosting:channel:deploy <name>` (dev project by default). Google sign-in on a
  preview link may need its address added under Authentication → Settings → Authorized domains in
  the dev project.
- The phone apps' code is on `develop` with everything else. Their guides: [docs/ios-app.md](docs/ios-app.md)
  and [docs/android-app.md](docs/android-app.md).

## Deploying

Workflow: work on a git branch → deploy to **dev** and test → merge into `qa` → deploy `qa`
to **QA** for testers.

Deploy in this order. The database rules stop browsers writing territories, so the server must be
live first:

```bash
cd path/to/v0.1
npm run deploy -- --only functions          # builds, then deploys the server
firebase deploy --only firestore:indexes    # index used to find abandoned activities
npm run deploy -- --only hosting            # builds, then deploys the app
firebase deploy --only firestore:rules      # lock territories, scores and records to the server
```

`npm run deploy` builds the website (`apps/web/dist`) and the server bundle (`functions/lib`)
first; a plain `firebase deploy` refuses to deploy without them.

Those go to **dev**. For **QA**, run the same commands from the `qa` branch with `--project qa`,
e.g. `npm run deploy -- --only hosting --project qa`. Removing a function (e.g. after an API
version change) needs `--force` when deploying functions.

The functions run in `us-central1`, matching both projects' Firestore location (`nam5`, US).

## Hosting (Firebase Hosting)

`firebase.json` and `.firebaserc` are already set up for project `territory-conquest-a668b`.
The site is the built app in `apps/web/dist`.

One-time setup (Linux, no Node.js needed):

```bash
mkdir -p ~/.local/bin
curl -Lo ~/.local/bin/firebase https://firebase.tools/bin/linux/latest
chmod +x ~/.local/bin/firebase
firebase login          # opens a browser to sign in with the Google account that owns the project
```

(If `firebase` isn't found, open a new terminal or run `export PATH="$HOME/.local/bin:$PATH"`.)

Publish:

```bash
cd path/to/v0.1
firebase deploy --only hosting            # the app → https://territory-conquest-a668b.web.app
firebase deploy --only firestore:rules    # database rules from firestore.rules
```

Try changes on a temporary URL first (expires after 7 days) without touching the live site:

```bash
firebase hosting:channel:deploy preview
```

The `web.app` and `firebaseapp.com` domains are allowed for sign-in automatically. A preview
channel URL may need adding under Firebase Console → Authentication → Settings → Authorized domains.

## Firebase setup

1. **Authentication → Sign-in method:** enable **Google** and **Email/Password**.
2. **Firestore rules:** kept in [`firestore.rules`](firestore.rules). Deploy them with
   `firebase deploy --only firestore:rules` (or paste the file into Firestore → Rules).
3. **Organisers:** in Firestore, create a collection `admins` and add a document whose ID is the
   organiser's player ID (shown on the app's Help tab). That player gets an **Admin** link next
   to "Sign out", which opens the admin page.

## Playing

- **Team tab:** join a team, accept invitations, or create a team (you become its **captain**).
  Captains invite and remove members, hand over the captaincy, choose open or invite-only, and
  dissolve the team. The tab shows the team's stats, members (land, quest points, who's out
  questing) and team quests with which members are taking part. Entering a team quest without a
  team sends you here, and you're entered automatically once you've joined.
- **Play tab:** set your name, choose **GPS** (real activity) or, for organisers on desktop, **Click (test)** (draw a
  route by clicking the map), then Start → Finish & Submit.
- **Stats banner (top of screen):** total questors, how many are questing right now, top player, top team and your rank. **Ranks ▾** opens the full player and team rankings and who is out questing.
- **Quests tab:** live, upcoming and finished quests with standings. Organisers publish quests here.
- **Upload a GPX file** (Play tab): record with Strava, Garmin or another tracker and upload the
  GPX. It's checked first: the route and the territory it would make are drawn on the map, with
  distance, duration, largest recording gap, top speed, loops found and the exact reasons it
  would fail. **Claim territory** then applies the same rules as live GPS (within 48 hours of
  finishing, once per file, timestamps required).
- **Help tab:** the rules in short.
- **On phones** (screens up to 700 px wide) the banner has one big **Start / Stop** button (with a timer) and a **☰** menu holding Play, Ranks, Quests and Help. Click (test) mode is for organisers on desktop only, and messages appear as pop-up notices.

## Admin page (organisers)

`admin.html` holds every organiser function, and shows nothing unless the signed-in player is in
the `admins` collection (the database rules also only let admins publish quests, change settings
and read the audit log):

- **Quests:** all quests (live, upcoming, ended) with **End now** and **Delete**, and **Publish a
  quest**, with a map of current territories for placing capture-the-flag flags (click to place,
  click a flag to remove it).
- **Settings:** the minimum loop perimeter (default 3 km), applied to every player immediately.
- **Audit log:** below.

Organiser actions (publishing, ending and deleting quests, changing settings) are logged in the
audit log too.

### Audit log

The **Audit log** tab lists every recorded event, newest first, filterable by player, event type and outcome
(e.g. *Failures only*). Selecting an event shows everything recorded about it: the reason a claim
failed (the exact message the player saw, plus Firebase's error code and a plain-language hint for
save errors), distance, duration, top speed, what land was taken or merged, the device, and a map of
the route. The page shows nothing unless the signed-in player is an admin, and the database rules
only let admins read events.

While recording, the app keeps the screen awake (Screen Wake Lock), restarts GPS if no reading
arrives for 30 seconds, and accepts a rougher reading (up to 100 m accuracy) if nothing better has
arrived for 20 seconds, so poor signal leaves fewer gaps. Phones still pause web pages when the
screen is turned off or another app is opened; the player is told how long recording was paused.

Live GPS activities also record diagnostics: GPS readings received and discarded (inaccurate or
standing still), the largest gap between readings, GPS errors, and how often and how long the page
was in the background (phones often pause web pages when the screen is off). GPX checks are
logged too, with the verdict and reasons.

Events are kept on the player's device until Firebase confirms them, so activities recorded offline
or just before the app closed are sent the next time the player opens the game.

## Passkey sign-in (Identity Engine, development only)

The dev site has a third way to sign in: **Sign in with a passkey**, through
[Identity Engine](docs/architecture.md#passkey-sign-in-through-identity-engine-development-only),
a separate open-source identity service, on a site of its own (https://questconquer-dev-id.web.app).
Set a passkey up in the Profile tab while signed in the usual way (within 10 minutes of signing in):
the engine's page opens in a window of its own for it. Then use it from the sign-in screen.

The engine is its own project, checked out beside this one (`../IdentityEngine`, or set
`IDENTITY_ENGINE_DIR`): the server build links it in (`scripts/link-identity-engine.mjs`) and puts
it in a file of its own that only projects running it load. It isn't an npm dependency, so the phone
app builds don't need it, and QA and production deploys work without the checkout (a deploy to dev
without it stops with a message before anything changes). One-time setup for a project (its KMS
signing key, and the `identity-engine` service account its functions run as):

```bash
cd ../IdentityEngine && npm install && cd -     # once
node scripts/setup-identity-engine.mjs questconquer-dev
firebase hosting:sites:create questconquer-dev-id --project dev     # once: the engine's own site
npm run deploy -- --only functions:ie_v1,functions:ie_erase,hosting
firebase deploy --config firebase.identity-engine.json --only hosting --project dev   # the engine's site
```

**Organisers' passkeys on the dev site are the engine's too.** There is one passkey list per person,
and it's at the engine: the organiser tools ask for it there, and the game keeps only which of your
engine passkeys a super admin's enrolment approved. Passkeys you set up in the game before this don't
count on the dev site. To move an organiser over, open their enrolment window as usual:

```bash
node scripts/open-passkey-enrolment.mjs questconquer-dev <email or uid> [minutes]
```

Then, within that window and 10 minutes of signing in, they choose **Add a passkey** in the admin
page on https://questconquer-dev.web.app. The engine's page opens in a popup (allow pop-ups for the
site): they make a new passkey there, or pick one they have, and it's approved for organiser tools,
which open straight away. Later passkeys need one already approved to agree, on that same page.
Localhost keeps the game's own organiser passkeys for development.

## Testers: sign-up and per-run feedback

- **Sign-up:** testers fill in `tester-signup.html` with their name, email, iPhone or Android, system
  version, phone brand and (optionally) model. Signing up again with the same email updates the
  details. They must use **the email they sign in to the app with**: that's how a run is matched to them.
- **A link for each run:** when a signed-up tester starts a GPS recording, `processSession` creates a
  run (`testerRuns/{sessionId}`) and emails them a link to `feedback.html?run=<token>`. The form opens
  with their details filled in, and the response is saved with the run's session ID. The organisers'
  Feedback tab and CSV show which run each response is about, so a report can be matched with that
  activity in the audit log. GPX uploads and Click drawings get no email.
- `feedback.html` without a link still works as before, and links to the sign-up page.
- Organisers see signed-up testers at the bottom of the Feedback tab.

**Email setup (per project, one time).** Without it, runs are still recorded but no email is sent:

```bash
echo "MAIL_FROM=QuestConquer testing <testing@your-domain>" >> functions/.env.questconquer-dev
firebase functions:secrets:set SMTP_URL    # e.g. smtps://user:app-password@smtp.gmail.com:465
cd functions && npm install && cd ..       # installs nodemailer
npm run deploy -- --only functions
```

Any SMTP service works (Gmail with an app password, SendGrid, Mailgun, Amazon SES and others). For
QA, add `MAIL_FROM` to `functions/.env.territory-conquest-a668b` and set the secret with `--project qa`.
Testers who sign in with Apple's "Hide my email" get a relay address, which only forwards mail from
senders registered with Apple. They should sign up with that relay address, and the sender domain
must be added in Apple's developer settings (Certificates, Identifiers & Profiles → Services → Sign in
with Apple for Email Communication).

## Data and files

The engines, the Firestore collections each one owns, and how the server is put together are
described in [`docs/architecture.md`](docs/architecture.md). The ruleset, decisions and open
questions are in [`plan`](plan); the other guides are in [`docs/`](docs/).
