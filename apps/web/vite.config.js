import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// The libraries go in files of their own, apart from the app's code. Built files are named after
// their contents and cached for a year (firebase.json), so a release that only changes the app's
// code leaves the libraries in each player's browser cache.
function libraryChunk(id) {
  const at = id.lastIndexOf('node_modules/');
  if (at < 0) return undefined;                          // the app's own code: Vite decides
  const path = id.slice(at + 'node_modules/'.length);
  // Styles stay with the app's own, so the map's styles still come before the app's on every page
  if (/\.css($|\?)/.test(path)) return undefined;
  // Loaded only when needed (the web versions of phone features): leave them that way
  if (/^(@capacitor\/browser|@capacitor-firebase)\//.test(path)) return undefined;
  if (/^(@firebase|firebase|idb)\//.test(path)) {
    // Sign-in and the database are only needed by the game and the admin page;
    // the feedback and tester sign-up pages load the core alone
    return /^(@firebase|firebase)\/(compat\/)?(auth|firestore|app-check|webchannel)/.test(path)
      ? 'firebase-data' : 'firebase-core';
  }
  if (/^re2js\//.test(path)) return 'firebase-data';     // used by the database library
  // The vector map (base-map.js) loads when the first map is shown, not with the page
  if (/^(maplibre-gl|@maplibre)\//.test(path)) return 'maplibre';
  return 'libs';                                         // Turf, Leaflet and the rest
}

// The player app and the admin page are separate pages sharing the engine packages
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        admin: fileURLToPath(new URL('./admin.html', import.meta.url)),
        feedback: fileURLToPath(new URL('./feedback.html', import.meta.url)),
        testerSignup: fileURLToPath(new URL('./tester-signup.html', import.meta.url))
      },
      output: {
        manualChunks: libraryChunk,
        // MapLibre's worker ships as a file of its own: named .js, which every server and the phone
        // apps serve as JavaScript (a worker won't start otherwise)
        assetFileNames: asset => (/\.mjs$/.test(asset.names?.[0] || asset.name || '') ? 'assets/[name]-[hash].js' : 'assets/[name]-[hash][extname]')
      }
    }
  },
  server: { port: 8000 }
});
