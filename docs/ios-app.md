# The iPhone app

The iPhone app is the web app (`apps/web`) inside [Capacitor](https://capacitorjs.com). The Xcode
project is `apps/web/ios/`.

| | |
|---|---|
| **Name on the Home Screen** | QuestConquer |
| **Bundle ID** | `net.thekellysite.questconquer` (permanent once on the App Store) |
| **Project it uses** | QA (`territory-conquest-a668b`); set `APP_ENV=dev` to build for dev, `APP_ENV=prod` for the live game (`patchquest-97bb2`). The build also puts that project's sign-in config in place (`apps/web/native-config/`) |
| **Built on** | Codemagic's Macs (`codemagic.yaml`): development happens on Linux |

## What's different in the app

Everything that differs lives in `apps/web/src/native.js`. The rest of the app asks `isNative()`.

- **Sign-in:**
  - Google and Apple sign-in use the phone's own account screens
    (`@capacitor-firebase/authentication`, with `skipNativeAuth`). The web SDK then signs in to
    Firebase with that credential, exactly as on the website.
  - Google refuses sign-in inside an app's web view, so the website's popup can't be used.
  - Apple's rule 4.8 requires Sign in with Apple wherever Google sign-in is offered, so it appears
    only in the app.
- **Recording:** GPS keeps recording with the screen off or the phone in a pocket
  (`@capacitor-community/background-geolocation`). iOS shows the blue location pill.
  - It only needs "While Using" permission, because recording always starts in the foreground.
  - The website's screen wake lock, its restart-the-GPS watchdog and its "keep this page open"
    warnings are skipped in the app.
- **Which project:** the app's address is always `localhost`, so the build sets the Firebase project
  (`VITE_FIREBASE_ENV`, from `npm run build:app`, QA by default).
- **Website-only, for now:**
  - Strava import (its sign-in returns to the website): hidden in the app.
  - The admin page (passkeys need the real site): its link opens Safari.
  - The privacy policy: opens on the website.
- **Layout:** the page fills the screen; the banner, menu and map controls stay clear of the notch
  and home bar (`env(safe-area-inset-*)` in `styles.css`).
- **Map tiles:** OpenFreeMap's vector map, drawn by MapLibre (`apps/web/src/base-map.js`). It
  needs no key and allows app use. `VITE_MAP_STYLE` picks another OpenFreeMap style (`bright`,
  `positron`) at build time. `VITE_TILE_URL` and `VITE_TILE_ATTRIBUTION` switch to an image-tile
  provider instead. Devices without WebGL fall back to OpenStreetMap's image tiles.

## Working on it

```bash
npm run build:app -w apps/web          # the app's web part, for QA (APP_ENV=dev for dev) → apps/web/dist-app
cd apps/web && npx cap sync ios        # copy it and the plugins into the Xcode project
npm run ios:assets -w apps/web         # app icon and launch screen, from apps/web/assets/
```

- **On a Mac:** open `apps/web/ios/App/App.xcodeproj` in Xcode and run it on the simulator or a
  phone.
- **Without a Mac:** run `ios-check` on Codemagic (below).
- **Plugins** come in through Swift Package Manager (`ios/App/CapApp-SPM`); `npx cap sync` keeps it
  up to date. There's no CocoaPods.

## One-time setup

### 1. Apple Developer Program

Enrol at developer.apple.com/programs ($99 a year).
- **Individual:** usually ready in a day or two. The App Store shows your own name as the seller.
- **Organisation:** shows a company name, but needs a D-U-N-S number, which can take a week or more.

Then, in App Store Connect (appstoreconnect.apple.com):
1. **Create the app:** Apps → + → New App, iOS, name "QuestConquer" (or a longer listing name),
   bundle ID `net.thekellysite.questconquer`. Register the bundle ID first under Certificates, IDs &
   Profiles → Identifiers, with the **Sign in with Apple** capability ticked.
2. **Note the app's Apple ID** (App Information) and put it in `codemagic.yaml`
   (`APP_STORE_APPLE_ID`).
3. **Create an API key:** Users and Access → Integrations → App Store Connect API, role "App
   Manager". Download the `.p8` file; it's only offered once.

### 2. Firebase (QA project)

- **iPhone app registration:** already done. It's registered as "QuestConquer iPhone", and its
  config is `apps/web/ios/App/App/GoogleService-Info.plist`. That file is public configuration, like
  the web config.
- **Apple sign-in provider:** in the Firebase console → Authentication → Sign-in method → Add
  provider → **Apple** → enable. For sign-in from the app, nothing else is needed (the Services ID
  and key fields are only for Apple sign-in on the website).
- **Google sign-in:** already enabled. The app's Google client is in `GoogleService-Info.plist`,
  and its return address is in `Info.plist` (`CFBundleURLTypes`).

### 3. Codemagic

1. **Put the code on GitHub (private repository):** Codemagic builds from GitHub, GitLab or
   Bitbucket. This repository has no remote yet.
2. **Sign up at codemagic.io** with that account and add the repository. It finds
   `codemagic.yaml`.
3. **Run `ios-check` now:** it needs no Apple account, and shows whether the iOS project compiles.
4. **When the Apple membership is active:**
   - Team settings → Integrations → Developer Portal: add the API key from step 1, named
     **QuestConquer App Store Connect** (the name in `codemagic.yaml`).
   - Codemagic then creates the signing certificate and profile itself.
   - Run `ios-testflight`: it builds, signs and uploads to TestFlight (on QA, for testers).
5. **For the live game:** run `ios-appstore` on the `main` branch. It builds for production
   (`APP_ENV=prod`, patchquest-97bb2, passkeys on patchquest.site) and uploads to TestFlight too,
   since QA and live builds share the app; try it there, then submit that build for review in App
   Store Connect. Any other branch stops at the first step.

### 4. TestFlight

- **Internal testers** (up to 100 people on your App Store Connect team) can install a build as
  soon as it's processed.
- **External testers** (up to 10,000, invited by email or a public link) need a short beta review
  of the first build.

## Before the App Store

App Store review checks these. The ones marked done are built.

- [x] **Sign in with Apple** alongside Google (rule 4.8).
- [x] **Account deletion in the app** (rule 5.1.1(v)): Help → Delete your account.
  - The server operation is `identity_v1` `profile.delete`.
  - It removes the profile, the encrypted personal data, routes, land, quest results, invitations,
    any Strava link and the sign-in account.
  - It keeps anonymous score history.
- [x] **Privacy policy page:** `apps/web/public/privacy.html`.
  - Rewritten 15 Dec as a short summary of the privacy technologies, linking to the architecture page
    and GitHub; contact bouncybrit@gmail.com. Apple and Google may want more (what is collected, how
    it is used, kept and deleted), and it still needs a review, ideally with legal advice.
  - Its URL goes in App Store Connect: https://patchquest.site/privacy.html.
- [x] **Location purpose strings** and the background location mode (`Info.plist`), describing
  exactly when location is used.
- [x] **Privacy manifest** (`App/PrivacyInfo.xcprivacy`): no tracking, and the file timestamp use
  that the Filesystem plugin (Download my data) asks the app to declare (reason C617.1).
- [x] **A map tile provider** that allows app use: OpenFreeMap (no key needed).
- [ ] **Privacy "nutrition label"** in App Store Connect. Collected, linked to the player, not used
  for tracking:
  - contact info (email, name);
  - precise location;
  - user ID;
  - gameplay content;
  - diagnostics (device type).
- [ ] **A retention period for the audit log** (the privacy policy says one will be set).
- [ ] **Review notes:**
  - A demo account for the reviewer, with a nickname set.
  - An explanation that recording continues in the background so runners can keep their phone in a
    pocket. Background location gets close review.
- [ ] **Screenshots:** 6.9" iPhone (1320 × 2868). TARGETED_DEVICE_FAMILY is iPhone-only, so no iPad
  screenshots are needed.
- [ ] **Paid quest entry stays off** in the app. Apple requires in-app purchase for paid digital
  entry, and a contest with prizes needs legal advice (docs/quest-engine.md).
- [ ] **Push notifications** for new quests: optional, later.
- [x] **Passkeys for private details in the app** (built 15 Dec; to be tried on an iPhone). The
  browser version has them (identity `vault-passkey.js`); in the app the game isn't on a website
  address, so iOS is asked directly, for passkeys on patchquest.site:
  - `apps/web/public/.well-known/apple-app-site-association` lists the app under `webcredentials`
    (Team ID `4R83VKXPPV`; Apple's CDN has it), and `App.entitlements` has Associated Domains
    (`webcredentials:patchquest.site`), turned on for the App ID at developer.apple.com.
  - `VaultPasskeyPlugin.swift` (registered in `MainViewController.swift`) makes and uses the passkeys
    with iOS 18's PRF extension. `apps/web/src/native-passkeys.js` makes it look like
    `navigator.credentials`, so `vault-passkey.js` runs unchanged (tests/native-passkeys.test.js).
  - Only production builds (`APP_ENV=prod`) switch them on (`APP_PASSKEY_SITE` in
    `firebase-config.js`); QA and dev builds keep private-details passkeys to the browser. Before
    iOS 18 the app says so and the passphrase still works.
  - They're the same passkeys as on patchquest.site, shared through iCloud Keychain.
  - Still to do: the same on Android (Credential Manager, with the domain's `assetlinks.json`).
