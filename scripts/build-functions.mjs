// Bundles functions/src (and the engine packages it uses) into functions/lib, so Cloud Functions only
// needs firebase-admin, firebase-functions, KMS and nodemailer installed from functions/package.json.
//
// The Identity Engine (its own project, beside this one) runs only in projects that set
// IDENTITY_ENGINE_ISSUER. index.js loads functions/src/identity-engine.js only there, and the build
// puts it in a file of its own (code splitting), so the other projects' functions never load it.
// Without the engine's checkout the build still works: identity-engine.js is replaced by a stand-in
// that throws as it loads, which stops a deploy to a project that needs the engine (the Firebase
// tool loads index.js to find the functions) before anything is changed, and no other.
import fs from 'node:fs';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { linkIdentityEngine, ENGINE_DIR } from './link-identity-engine.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const outdir = `${root}functions/lib`;

const withEngine = linkIdentityEngine({ optional: true });

const engineStandIn = {
  name: 'identity-engine-stand-in',
  setup(b) {
    b.onResolve({ filter: /^\.\/identity-engine\.js$/ }, () => ({ path: 'identity-engine', namespace: 'stand-in' }));
    b.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({
      contents: `throw new Error(${JSON.stringify(`This project runs Identity Engine (IDENTITY_ENGINE_ISSUER), but the server was built without it: check it out at ${ENGINE_DIR}, run npm install there, and deploy again`)});`
    }));
  }
};

// Earlier builds' files (the split files' names change with their contents)
fs.rmSync(outdir, { recursive: true, force: true });

await build({
  entryPoints: [`${root}functions/src/index.js`],
  outdir,
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['firebase-admin', 'firebase-admin/*', 'firebase-functions', 'firebase-functions/*', '@google-cloud/kms', 'nodemailer'],
  plugins: withEngine ? [] : [engineStandIn],
  // Some bundled CommonJS code calls require(); give ESM output a require that works
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'info'
});

if (!withEngine) console.warn('Built without Identity Engine: fine for projects that don\'t run it (QA, production)');
