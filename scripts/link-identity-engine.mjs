// Links the Identity Engine packages (a separate project, checked out beside this one) into
// node_modules/@identity-engine, so the server build and the tests can import them. They aren't
// npm dependencies: the phone app builds (Codemagic) run `npm ci` and must not need the engine's
// checkout. npm install removes these links; the server build and `npm test` put them back.
//
//   node scripts/link-identity-engine.mjs [--optional]
//
// The engine's checkout: IDENTITY_ENGINE_DIR, or ../../IdentityEngine from this project.
// --optional: say so and carry on when there's no checkout (tests that need it are then skipped).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const ENGINE_DIR = path.resolve(process.env.IDENTITY_ENGINE_DIR || path.join(root, '..', '..', 'IdentityEngine'));
// The packages the game's server uses (they bring the engine's other packages with them)
const PACKAGES = ['core', 'crypto', 'server', 'tokens', 'store-firestore'];

export function linkIdentityEngine({ optional = false } = {}) {
  const missing = PACKAGES.filter(p => !fs.existsSync(path.join(ENGINE_DIR, 'packages', p, 'package.json')));
  if (missing.length) {
    const message = `Identity Engine not found at ${ENGINE_DIR} (set IDENTITY_ENGINE_DIR): missing ${missing.join(', ')}`;
    if (optional) { console.warn(`${message}. Its tests will be skipped.`); return false; }
    throw new Error(message);
  }
  if (!fs.existsSync(path.join(ENGINE_DIR, 'node_modules', 'jose'))) {
    throw new Error(`Identity Engine at ${ENGINE_DIR} has no node_modules: run npm install there first`);
  }
  const scope = path.join(root, 'node_modules', '@identity-engine');
  fs.mkdirSync(scope, { recursive: true });
  for (const name of PACKAGES) {
    const link = path.join(scope, name);
    const target = path.join(ENGINE_DIR, 'packages', name);
    let current = null;
    try { current = fs.readlinkSync(link); } catch { /* not a link yet */ }
    if (current === target) continue;
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(target, link, 'dir');
  }
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  linkIdentityEngine({ optional: process.argv.includes('--optional') });
}
