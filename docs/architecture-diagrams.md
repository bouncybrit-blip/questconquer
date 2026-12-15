# Architecture diagrams

What is built today (19 Nov 2026), drawn from the code. The words, and what is planned, are in
[architecture.md](architecture.md); these are the pictures. [architecture.html](../apps/web/public/architecture.html) (served at https://patchquest.site/architecture.html)
shows the same diagrams as a page to open in a browser, with the API list and the planned changes.

1. [The whole system](#1-the-whole-system)
2. [How an API call travels](#2-how-an-api-call-travels)
3. [Each engine: its API, client, service and data](#3-each-engine-its-api-client-service-and-data)
4. [How the server wires the engines together](#4-how-the-server-wires-the-engines-together)
5. [From a finished activity to land, patches and quest points](#5-from-a-finished-activity-to-land-patches-and-quest-points)

## 1. The whole system

```mermaid
flowchart TB
    subgraph Devices["Devices"]
        direction LR
        Web["Website<br/>game · admin · tester sign-up · feedback"]
        IOS["iPhone app<br/>Capacitor"]
        Android["Android app<br/>Capacitor"]
    end

    subgraph App["apps/web: one web part"]
        direction LR
        Pages["Pages<br/>app.js · admin/* · profile-page.js<br/>patches-view.js · tester-signup.js · feedback.js"]
        Services["services.js<br/>builds the client SDKs"]
        Native["native.js<br/>background GPS, native sign-in"]
    end

    subgraph SDKs["Client SDKs"]
        direction LR
        CI["identity client"]
        CQ["quest client"]
        CT["territory + Strava client"]
        CP["audit + alerts client"]
    end

    subgraph Cloud["Cloud Functions"]
        direction LR
        APIs["8 callable APIs<br/>identity · quests · patches · strava<br/>audit · pii · alerts · feedback"]
        Triggers["Triggers and schedules<br/>processSession · finishStaleSessions<br/>evaluateQuests · sealAuditLog · audit watchers"]
        Server["createGameServer<br/>the engines' services, wired together"]
    end

    subgraph Firebase["Firebase on Google Cloud (US): dev, QA and production (patchquest.site)"]
        direction LR
        Hosting["Hosting"]
        Auth["Auth"]
        DB[("Firestore")]
        KMS["Cloud KMS<br/>PII key"]
        Bucket[("Audit bucket<br/>locked copy")]
    end

    Strava(["Strava<br/>dev only"])
    Maps(["OpenFreeMap<br/>map tiles"])
    Mail(["SMTP mail<br/>tester feedback emails"])

    Devices --> App
    App -.->|"map images only"| Maps
    IOS -.-> Native
    Android -.-> Native
    Pages --> Services --> SDKs
    SDKs -->|"live listeners and a few direct writes<br/>(route uploads, own private details, organiser edits)"| DB
    SDKs -->|"API calls"| APIs
    SDKs --> Auth
    Hosting -.->|"serves"| App
    APIs --> Server
    Triggers --> Server
    Server --> DB
    Server --> KMS
    Server --> Bucket
    Server <--> Strava
    Server --> Mail
    DB -->|"sessions/{id} written"| Triggers
```

## 2. How an API call travels

Every API goes through the same steps, whichever engine it belongs to.

```mermaid
sequenceDiagram
    autonumber
    participant Page as Page (app.js, admin…)
    participant SDK as Client SDK
    participant Kit as createApiClient (platform)
    participant Fn as Callable function, e.g. identity_v1
    participant Guard as guardApi (platform)
    participant Op as Engine operation, e.g. team.join
    participant DB as Firestore
    participant Audit as Audit service

    Page->>SDK: identity.joinTeam(teamId)
    SDK->>Kit: api('identity', 1).call('team.join', payload)
    Kit->>Fn: Firebase callable, with the sign-in token (and App Check once enforced)
    Fn->>Guard: payload, { uid }
    Guard->>Guard: assertActive (suspended players are refused)<br/>assertWithinLimits (rate limits)
    Guard->>Op: run the operation
    Op->>DB: read and write in a transaction
    Op->>Audit: log the event (sealed, hash-chained every 5 min)
    Op-->>Page: result, or an ApiError code (not-found, failed-precondition…)
```

## 3. Each engine: its API, client, service and data

Each engine has three faces: pure rules (`index.js`), a client SDK (`client.js`) and a server
service (`server.js`). Arrows between engines show who calls whom.

```mermaid
flowchart LR
    subgraph IDENTITY["packages/identity"]
        direction TB
        I_API["<b>identity_v1</b><br/>profile.* checkIn, setZip, setNickname, setPublic, share, delete<br/>area.* save, remove (zip code areas)<br/>team.* create, join, leave, invite, cancelInvite, respond,<br/>remove, makeCaptain, setPolicy, dissolve, admin*<br/>passkey.* · stepUp.* · device.* · privacy.* · presence.*<br/>player.* review, suspend, setVerified… · account.* · organiser.*"]
        I_SVC["createIdentityService<br/>getPlayer · addTotals · requireOrganiser<br/>isSuspended · privacyZones · verifyActivitySignature<br/>hooks: onAccountDelete · onPlayerFile · onTeamJoined"]
        I_RULES["rules: names.js (wording) · teams.js<br/>organiser-roles.js · private-vault.js (device encryption)"]
        I_DB[("players · identityPrivate · teams · invites<br/>admins · passkeys · stepUpGrants · privacyZones<br/>presence · suspensions · verifiedAccounts<br/>signupHolds · areas · visits")]
        I_API --> I_SVC --> I_DB
        I_RULES -.-> I_SVC
    end

    subgraph QUEST["packages/quest-engine"]
        direction TB
        Q_API["<b>quests_v1</b><br/>entry.enter · entry.withdraw<br/>quest.save · quest.end · quest.remove<br/>teamQuest.create · teamQuest.cancel<br/>steps.* define, take, assign, release,<br/>answer, checkIn, secrets"]
        P_API["<b>patches_v1</b><br/>patch.award · patch.remove<br/>(organisers, by hand)"]
        Q_SVC["createQuestService<br/>evaluateAll (every 5 min) · recordEvents<br/>allQuests"]
        P_SVC["createPatchService<br/>award · forget"]
        Q_RULES["rules: quest-rules.js (metrics, goals, validate,<br/>registerMetrics)<br/>team-quests.js · patches.js · steps.js"]
        Q_DB[("quests · entries · questEvents · questSteps<br/>points · questOutcomes · questResults · patches")]
        Q_API --> Q_SVC --> Q_DB
        P_API --> P_SVC --> Q_DB
        Q_RULES -.-> Q_SVC
    end

    subgraph TERRITORY["packages/territory"]
        direction TB
        S_API["<b>strava_v1</b> (dev only)<br/>connect.start · connect.finish · status · disconnect<br/>activities.list · activities.route · activities.import"]
        T_SVC["createTerritoryService<br/>processSession · finishStaleSessions<br/>resolveRunoffs · questRecordSources<br/>forgetPlayer · playerFile"]
        S_SVC["createStravaService"]
        T_RULES["rules: claim-engine.js · conflict-resolver.js<br/>territory-lib.js (Turf) · runoffs.js · gpx.js<br/>route-signature.js · leaderboard.js · patches.js"]
        PLUGIN["quest-plugin.js<br/>metrics: land gained, land held,<br/>flag captures, flag hold time, markers"]
        T_DB[("territories · ledger · activities · conflicts<br/>sessions + chunks · runoffs · privateLand<br/>claimRecords · settings · stravaLinks")]
        S_API --> S_SVC --> T_DB
        T_SVC --> T_DB
        T_RULES -.-> T_SVC
    end

    subgraph PLATFORM["packages/platform"]
        direction TB
        A_API["<b>audit_v1</b><br/>log.page · client.report<br/>client.key"]
        PII_API["<b>pii_v1</b> (runs as pii-reveal)<br/>reveal · appLog.open<br/>myData.download · formerPlayer.open"]
        AL_API["<b>alerts_v1</b><br/>alert.update"]
        F_API["<b>feedback_v1</b> (public)<br/>tester.signUp · run.get<br/>response.submit"]
        KIT["api.js: defineApi · toCallable · guardApi<br/>rate-limit.js · change-intents.js<br/>content-rules.js · sealed-log.js"]
        A_SVC["createAuditService<br/>log · sealPending · eventsFor"]
        AL_SVC["createAlertService<br/>raise · aboutPlayer"]
        F_SVC["createFeedbackService<br/>testers, runs, emails"]
        VAULT["vault.js<br/>KMS-sealed personal data"]
        P_DB[("events · auditChain · auditKeys · appLogs · alerts<br/>testers · testerRuns · testerFeedback<br/>+ audit bucket")]
        A_API --> A_SVC
        PII_API --> A_SVC
        AL_API --> AL_SVC
        F_API --> F_SVC
        A_SVC --> VAULT
        F_SVC --> VAULT
        A_SVC --> P_DB
        AL_SVC --> P_DB
        F_SVC --> P_DB
    end

    T_SVC -->|"players, teams, team land score,<br/>privacy zones, signatures"| I_SVC
    T_SVC -->|"flag captures, markers,<br/>activity quest events"| Q_SVC
    T_SVC -->|"claim and team patches"| P_SVC
    Q_SVC -->|"player's team, add quest points"| I_SVC
    Q_SVC -->|"quest patches"| P_SVC
    PLUGIN -->|"registerMetrics"| Q_RULES
    Q_SVC -->|"reads activities, ledger,<br/>territories (questRecordSources)"| T_SVC
    I_SVC -->|"log events"| A_SVC
    Q_SVC -->|"log events"| A_SVC
    T_SVC -->|"log events"| A_SVC
    A_SVC -->|"events that need a look"| AL_SVC
    I_SVC -->|"questionable names"| AL_SVC
```

## 4. How the server wires the engines together

`functions/src/server.js` (`createGameServer`) builds every service, then connects them. Engines
never import each other's services; they are handed in here.

```mermaid
flowchart TB
    START(["createGameServer({ db, vault, bucket, authAdmin, mailer, strava })"])

    START --> PLUG["installTerritoryQuests()<br/>game metrics into the quest engine"]
    PLUG --> AUD["audit = createAuditService"]
    AUD --> ALR["alerts = createAlertService"]
    ALR --> CHG["changeIntents = createChangeIntents"]
    CHG --> IDN["identity = createIdentityService"]
    IDN --> LINK["audit.useIdentity · audit.useAlerts · alerts.useAudit"]
    LINK --> PAT["patches = createPatchService"]
    PAT --> QST["quests = createQuestService({ identity, patches, sources })"]
    QST --> RL["rateLimits = createRateLimiter"]
    RL --> TER["territory = createTerritoryService({ identity, quests, patches, rateLimits })"]
    TER --> SRC["sources ← territory.questRecordSources"]
    SRC --> MISC["changes = createChangeAuditor<br/>feedback = createFeedbackService<br/>strava = createStravaService (if configured)"]
    MISC --> HOOKS

    subgraph HOOKS["Identity hooks"]
        direction LR
        H1["onAccountDelete →<br/>territory.forgetPlayer · quests.forgetPlayer<br/>patches.forget · audit.forgetAppLogs<br/>strava.forgetPlayer"]
        H2["onPlayerFile (organiser review) →<br/>quests · territory · strava<br/>audit trail · alerts"]
        H3["onTeamJoined →<br/>patches.award first-team"]
    end

    HOOKS --> GUARD["guardApi on every API:<br/>identity.assertActive + rateLimits.assertWithinLimits"]
    GUARD --> EXPORT(["functions/src/index.js exports them:<br/>identity_v1 · quests_v1 · patches_v1 · strava_v1<br/>audit_v1 · pii_v1 · alerts_v1 · feedback_v1<br/>processSession · finishStaleSessions · evaluateQuests<br/>sealAuditLog · audit*Changes"])
```

## 5. From a finished activity to land, patches and quest points

```mermaid
sequenceDiagram
    autonumber
    actor Player
    participant Phone as App (app.js / native.js)
    participant DB as Firestore
    participant PS as processSession (territory)
    participant ID as identity service
    participant CE as ClaimEngine + ConflictResolver
    participant PA as patches service
    participant QS as quest service
    participant AU as audit service
    participant EQ as evaluateQuests (every 5 min)

    Player->>Phone: start, walk or run a loop, finish
    Phone->>DB: sessions/{id} + route chunks (works offline)
    Phone->>DB: status → finished
    DB->>PS: sessions/{id} written
    PS->>ID: suspended? verified? signature, players, privacy zones
    PS->>PS: rate limit, wait the runoff window for anyone finishing together
    PS->>CE: route + current land + quests
    CE-->>PS: claim: teammates' land cut out, rivals' land taken,<br/>drift kept by the holder, contested ground
    PS->>DB: one transaction: territories, ledger, activities,<br/>conflicts, claimRecords, runoffs, team totals
    PS->>AU: activity_finish (and runoff_started)
    PS->>QS: flag captures, markers reached, activity events
    PS->>PA: claim and team patches
    Note over DB,Phone: the map and scores update live through the listeners
    EQ->>QS: evaluateAll
    QS->>PS: questRecordSources: activities, ledger, territories since each start
    QS->>DB: standings, points, outcomes, quest patches
    QS->>ID: addTotals (quest points)
```
