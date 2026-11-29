// Firebase projects. These web configs are public by design; security comes from firestore.rules.
// The QA site (for invited testers) uses the QA project. Everything else (the dev site, localhost)
// uses the dev project, so development never touches testers' data. There is no production yet.
const FIREBASE_PROJECTS = {
  qa: {
    apiKey: "AIzaSyDMq8Vk3P3k7cDpk4RaZDYh4wMV1Vf7IGQ",
    authDomain: "territory-conquest-a668b.firebaseapp.com",
    projectId: "territory-conquest-a668b",
    storageBucket: "territory-conquest-a668b.firebasestorage.app",
    messagingSenderId: "1007173872433",
    appId: "1:1007173872433:web:764b245c3991716d6d5e10"
  },
  dev: {
    apiKey: "AIzaSyA01fI06AZyIJ5GOs2ZINLS6YgIIYwmAJo",
    authDomain: "questconquer-dev.firebaseapp.com",
    projectId: "questconquer-dev",
    storageBucket: "questconquer-dev.firebasestorage.app",
    messagingSenderId: "557288030891",
    appId: "1:557288030891:web:10cf870a7402afd99eadee"
  }
};

const QA_HOSTS = ['territory-conquest-a668b.web.app', 'territory-conquest-a668b.firebaseapp.com'];

// On your own computer, add ?env=qa to the address to look at QA (careful: it's testers' data).
// The iPhone app's address is always localhost, so its build says which project it uses
// (VITE_FIREBASE_ENV, set by npm run build:app).
export const FIREBASE_ENV = (() => {
  const built = import.meta.env.VITE_FIREBASE_ENV;
  if (FIREBASE_PROJECTS[built]) return built;
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  const requested = new URLSearchParams(location.search).get('env');
  if (local && FIREBASE_PROJECTS[requested]) return requested;
  return QA_HOSTS.includes(location.hostname) ? 'qa' : 'dev';
})();

export const firebaseConfig = FIREBASE_PROJECTS[FIREBASE_ENV];

// Projects whose server has Strava import (a Strava client ID in functions/.env.<project>): the
// others have no strava_v1 function, so the app doesn't call it (the browser reports a missing
// function as a CORS error)
const STRAVA_PROJECTS = ['questconquer-dev'];
export const STRAVA_ENABLED = STRAVA_PROJECTS.includes(firebaseConfig.projectId);

// The project's website (the iPhone app opens it for things only the website does, e.g. the admin page)
export const SITE_URL = `https://${firebaseConfig.projectId}.web.app`;

// Every environment is a test version for now: say which one
export function showEnvironmentBadge() {
  const qa = FIREBASE_ENV === 'qa';
  if (!qa) document.title = `[DEV] ${document.title}`;
  const badge = document.createElement('div');
  badge.textContent = qa ? 'QA · test version' : 'DEV';
  badge.title = qa ? 'Test version for invited testers: things may change or be reset' : `Development project: ${firebaseConfig.projectId}`;
  badge.style.cssText = `position:fixed;left:8px;bottom:8px;z-index:3000;background:${qa ? '#3b82f6' : '#f59e0b'};color:${qa ? '#fff' : '#111'};` +
    'font:700 12px sans-serif;padding:3px 8px;border-radius:4px;pointer-events:none;opacity:0.9';
  document.body.appendChild(badge);
}
