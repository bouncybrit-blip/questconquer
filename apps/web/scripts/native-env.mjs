/**
 * Puts the phone apps' sign-in config for APP_ENV (qa by default) in place before a build:
 *
 *   APP_ENV=prod node scripts/native-env.mjs
 *
 * See native-config/README.md. Run by npm run build:app, so every app build picks its project's files
 * and a QA build always puts QA's back.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const env = process.env.APP_ENV || 'qa';
const folder = fs.existsSync(`${root}native-config/${env}`) ? env : 'qa';
if (folder !== env) console.log(`native-env: no native-config/${env}, using QA's sign-in config`);

function place(name, target) {
  const source = `${root}native-config/${folder}/${name}`;
  if (!fs.existsSync(source)) {
    console.warn(`native-env: WARNING no ${name} for ${folder}: ${target} keeps what it has, which may be another project's`);
    return null;
  }
  fs.copyFileSync(source, `${root}${target}`);
  return fs.readFileSync(source, 'utf8');
}

const plist = place('GoogleService-Info.plist', 'ios/App/App/GoogleService-Info.plist');
if (plist) {
  const reversed = plist.match(/<key>REVERSED_CLIENT_ID<\/key>\s*<string>([^<]+)<\/string>/)[1];
  const infoPath = `${root}ios/App/App/Info.plist`;
  const info = fs.readFileSync(infoPath, 'utf8');
  const updated = info.replace(/<string>com\.googleusercontent\.apps\.[^<]+<\/string>/, `<string>${reversed}</string>`);
  if (!updated.includes(reversed)) throw new Error('native-env: Google sign-in return address not found in Info.plist');
  fs.writeFileSync(infoPath, updated);
}
place('google-services.json', 'android/app/google-services.json');
console.log(`native-env: phone sign-in config for ${folder}`);
