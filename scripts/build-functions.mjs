// Bundles functions/src (and the engine packages it uses) into functions/lib/index.js, so Cloud
// Functions only needs firebase-admin, firebase-functions, KMS and nodemailer installed from functions/package.json.
// The Identity Engine (its own project, beside this one) is linked in first and bundled with the rest.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { linkIdentityEngine } from './link-identity-engine.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

linkIdentityEngine();

await build({
  entryPoints: [`${root}functions/src/index.js`],
  outfile: `${root}functions/lib/index.js`,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['firebase-admin', 'firebase-admin/*', 'firebase-functions', 'firebase-functions/*', '@google-cloud/kms', 'nodemailer'],
  // Some bundled CommonJS code calls require(); give ESM output a require that works
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'info'
});
