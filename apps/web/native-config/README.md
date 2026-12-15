# Each project's phone sign-in config

The iPhone and Android apps share one bundle ID (`net.thekellysite.questconquer`) across QA and the
live game, so these files are what tell the native Google sign-in which Firebase project it belongs to.
`npm run build:app` (scripts/native-env.mjs) copies the folder for `APP_ENV` (QA by default) into place:

- `GoogleService-Info.plist` → `ios/App/App/GoogleService-Info.plist`, and its `REVERSED_CLIENT_ID`
  into `ios/App/App/Info.plist` (Google sign-in's return address)
- `google-services.json` → `android/app/google-services.json`

A project without its own folder (dev) uses QA's, as before. These are public configuration, like the
web config in src/firebase-config.js. Get them from the Firebase console → Project settings → Your apps.

- `qa/` territory-conquest-a668b (TestFlight and App Distribution testers)
- `prod/` patchquest-97bb2 (the live game). Still needs `google-services.json`: register the Android
  app in that project first
