# The Android app

The Android app is the same web app as the iPhone app (`apps/web`), inside Capacitor. The Android
project is `apps/web/android`.

| | |
|---|---|
| **Package name** | `net.thekellysite.questconquer` (same as the iPhone app's bundle ID) |
| **Project it uses** | QA (`territory-conquest-a668b`), like the iPhone app |
| **Testers** | Firebase App Distribution (QA project, app "QuestConquer Android") |
| **Built on** | This Linux machine: Java 21 and the Android SDK are in your home folder |

## What's different on Android

- **Recording with the screen off.** `RouteRecorderPlugin.java` and `RouteRecorderService.java`
  have the same interface as the iPhone's recorder, so the game code is shared (`native.js`).
  - **Foreground service:** Android only allows background GPS from a foreground service, which
    shows a "Recording your route" notification while it runs.
  - **Wake lock:** a partial wake lock keeps GPS going with the screen off.
  - **Saved to a file:** the route is saved to a file (`RouteStore.java`). If the phone kills the
    service, Android restarts it and it carries on.
- **Samsung and other phones that stop background apps.** The first time a player records, if the
  phone may stop the app to save battery, the game explains this and offers to let QuestConquer run
  in the background (`offerBatteryException` in `app.js`). Players can change it later in Settings →
  Apps → QuestConquer → Battery → **Unrestricted**.
- **Sign-in:** Google (native, through Credential Manager) and email. Sign in with Apple is
  iPhone-only.
- **Devices** register as "Android app".
- **App data backups are off** (`allowBackup="false"`). This stops a device's signing key being
  restored onto another phone.

## Building

Set up the tools first:
```bash
export JAVA_HOME=~/.local/share/jdk/jdk-21.0.13+9 ANDROID_HOME=~/Android/Sdk
export PATH=$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH
```

Build and send the app:
```bash
npm run android:apk -w apps/web          # web part for QA, sync, signed release APK
# → apps/web/android/app/build/outputs/apk/release/app-release.apk
```

**Each release sent to testers needs a higher version code.** Build with
`cd apps/web/android && ./gradlew assembleRelease -PversionCode=N`.

**The app icon and splash screen:** `npm run android:assets -w apps/web`, from `apps/web/assets/`.
The animated Patch Quest intro after the launch screen is part of the web app (`apps/web/src/splash.js`,
the same in the iPhone app and on the website). Every splash image is made from
`apps/web/assets/patch-quest-intro.gif` by `npm run splash:assets -w apps/web` (which `android:assets`
and `ios:assets` run after `capacitor-assets`), so the launch screens match the intro:
- **Android 12+:** the app icon on the intro's dark brown (`res/values/splash.xml`); older Android: the
  same picture. The window stays that colour until the page draws.
- **iPhone:** the intro's first frame, placed exactly where the web splash then draws it.

## The signing key: keep it safe

The release key is `~/.questconquer/android-release.jks`, and its password is in
`~/.questconquer/keystore.properties`. Neither is in git.

**Back up both somewhere safe**, such as a password manager or an encrypted drive.
- **Every update must be signed with this key.** If it's lost, testers have to uninstall and
  reinstall, and a Play Store listing can't be updated.
- **Google sign-in depends on it.** Its fingerprints are registered with the QA Firebase project:
  SHA-1 `00:86:7F:78:D3:4E:E4:E4:54:8E:09:EC:44:A9:36:A7:6E:0E:8D:86`.

## Sending to testers (Firebase App Distribution)

```bash
firebase appdistribution:distribute apps/web/android/app/build/outputs/apk/release/app-release.apk \
  --app 1:1007173872433:android:48c2199e9acb45056d5e10 --project qa \
  --testers "someone@example.com" --release-notes "What changed"
```

**What testers do:**
1. Accept the email invite.
2. Install the "App Tester" app or open the link in their phone's browser.
3. Allow installing from that source once.
4. Install QuestConquer.

Updates arrive the same way.

## Testing without a phone

An Android 15 emulator (`qc35`) is installed:
```bash
emulator -avd qc35 -no-window
```

In debug builds the app's web view can be driven from this machine (Chrome DevTools), for example
to test recording with the screen off, using simulated GPS (`adb emu geo fix <lng> <lat>`).
