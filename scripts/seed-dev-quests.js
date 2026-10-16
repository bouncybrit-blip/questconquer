/**
 * Adds sample quests to the DEV project (questconquer-dev), one for each quest attribute,
 * around Nyack. Re-running resets them (fixed IDs, dates relative to now).
 *
 *   node scripts/seed-dev-quests.js
 *
 * Uses your Firebase CLI login (run `firebase login` first). Refuses any project except dev.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
// The Google Cloud Firestore client (installed with the server's packages) accepts a user login
const { Firestore } = require(path.join(__dirname, '../functions/node_modules/@google-cloud/firestore'));

const PROJECT = 'questconquer-dev';

// Sign in as the Firebase CLI's logged-in user (its public OAuth client)
const store = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8'));
if (!store.tokens || !store.tokens.refresh_token) throw new Error('Not logged in: run `firebase login` first');
const db = new Firestore({
  projectId: PROJECT,   // dev only: this script never touches production
  credentials: {
    type: 'authorized_user',
    client_id: '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com',
    client_secret: 'j9iVZfS8kkCEFUPaAeJV0sAi',
    refresh_token: store.tokens.refresh_token
  }
});

const H = 3600e3;
const D = 24 * H;
const now = Date.now();
const allModes = ['gps', 'gpx', 'click'];   // test mode counts, so quests can be tried by clicking routes

// Around Nyack, NY (the map's starting view)
const NYACK = { lat: 41.0907, lng: -73.9179 };
const KM_LAT = 1 / 110.574;
const KM_LNG = 1 / (111.32 * Math.cos(NYACK.lat * Math.PI / 180));
const at = (xKm, yKm) => ({ lat: NYACK.lat + yKm * KM_LAT, lng: NYACK.lng + xKm * KM_LNG });
const box = (x, y, w, h) => {
  const ring = [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]].map(([a, b]) => {
    const p = at(a, b);
    return [p.lng, p.lat];
  });
  return JSON.stringify({ type: 'Polygon', coordinates: [ring] });
};

const quests = {
  'sample-distance-week': {
    title: 'Weekly distance: players', description: 'Most distance by a single player this week.',
    metric: 'distance', participants: 'players', goal: { kind: 'leaderboard' },
    rules: { modes: allModes }, rewards: { places: [100, 60, 30] },
    startsAt: now - H, endsAt: now + 7 * D
  },
  'sample-team-target-entry': {
    title: 'Team 15 km challenge', description: 'Enter, then walk 15 km together as a team. Every team that makes it earns 50 points.',
    metric: 'distance', participants: 'teams', goal: { kind: 'target', target: 15 },
    rules: { modes: allModes }, rewards: { places: [], completion: 50 },
    entry: { required: true, fee: { amount: 5, currency: 'USD' } },   // free while payments are off
    startsAt: now - H, endsAt: now + 7 * D
  },
  'sample-checkpoints': {
    title: 'Nyack checkpoint course', description: 'Visit the four checkpoints in order. Fastest time wins, timed from your first activity.',
    metric: 'markers', participants: 'players', goal: { kind: 'race', target: 'all', clock: 'personal' },
    rules: { modes: allModes, markerOrder: 'sequential' }, rewards: { places: [100, 60, 30], completion: 20 },
    map: { markers: [
      { ...at(-0.6, 0.4), radiusM: 40, name: 'Checkpoint 1' },
      { ...at(0.3, 0.7), radiusM: 40, name: 'Checkpoint 2' },
      { ...at(0.6, -0.2), radiusM: 40, name: 'Checkpoint 3' },
      { ...at(-0.3, -0.6), radiusM: 40, name: 'Checkpoint 4' }
    ] },
    startsAt: now - H, endsAt: now + 7 * D
  },
  'sample-ctf-race': {
    title: 'Capture the flag: first to 3', description: 'First team to take the flags three times. Enclose a flag in your territory to take it.',
    metric: 'flagCaptures', participants: 'teams', goal: { kind: 'race', target: 3 },
    rewards: { places: [150, 75] },
    map: { flags: [{ ...at(0.8, 0.5) }, { ...at(-0.9, -0.4) }] },
    startsAt: now - H, endsAt: now + 3 * D
  },
  'sample-flag-hold': {
    title: 'King of the hill', description: 'Hold the flag for the longest total time.',
    metric: 'flagHold', participants: 'teams', goal: { kind: 'leaderboard' },
    rewards: { places: [100, 50] },
    map: { flags: [{ ...at(0.1, 1.2) }] },
    startsAt: now - H, endsAt: now + 3 * D
  },
  'sample-hold-area': {
    title: 'Hold the riverfront', description: 'Hold the most land inside the marked area when the quest ends.',
    metric: 'areaHeld', participants: 'teams', goal: { kind: 'leaderboard' },
    rewards: { places: [120, 60] },
    map: { area: box(-1, -1, 2, 2) },
    startsAt: now - H, endsAt: now + 3 * D
  },
  'sample-land-grab': {
    title: 'Weekend land grab', description: 'Most territory gained by a player (land won minus land lost).',
    metric: 'areaGained', participants: 'players', goal: { kind: 'leaderboard' },
    rules: { modes: allModes }, rewards: { places: [100, 60, 30] },
    startsAt: now - H, endsAt: now + 2 * D
  },
  'sample-time-trial': {
    title: '5 km time trial', description: 'Fastest 5 km, timed from your first activity. Starts tomorrow. Max 12 mph.',
    metric: 'distance', participants: 'players', goal: { kind: 'race', target: 5, clock: 'personal' },
    rules: { maxSpeedMph: 12 }, rewards: { places: [100, 60, 30], completion: 10 },
    startsAt: now + D, endsAt: now + 4 * D
  },
  'sample-short-sprint': {
    title: 'Quick sprint: 2 activities', description: 'Finish two activities in the next 45 minutes. Results are final 15 minutes after it ends.',
    metric: 'activities', participants: 'players', goal: { kind: 'target', target: 2 },
    rules: { modes: allModes }, rewards: { places: [], completion: 25 },
    startsAt: now - 5 * 60e3, endsAt: now + 45 * 60e3
  }
};

(async () => {
  const batch = db.batch();
  for (const [id, quest] of Object.entries(quests)) {
    batch.set(db.collection('quests').doc(id), { ...quest, createdBy: 'seed-dev-quests', createdAt: now });
  }
  batch.set(db.collection('settings').doc('game'), { paymentsEnabled: false }, { merge: true });
  await batch.commit();
  console.log(`Seeded ${Object.keys(quests).length} quests in ${PROJECT}:`);
  for (const [id, q] of Object.entries(quests)) console.log(`  ${id.padEnd(26)} ${q.title}`);
})().catch((error) => {
  console.error('Seeding failed:', error.message);
  process.exit(1);
});
