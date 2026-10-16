// Firebase projects. These web configs are public by design; security comes from firestore.rules.
// The live site uses production. Everything else (the dev site, localhost) uses the dev project,
// so testing never touches live players' data.
const FIREBASE_PROJECTS = {
  prod: {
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

const PROD_HOSTS = ['territory-conquest-a668b.web.app', 'territory-conquest-a668b.firebaseapp.com'];

// On your own computer, add ?env=prod to the address to look at production (careful: it's live data)
const FIREBASE_ENV = (() => {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  const requested = new URLSearchParams(location.search).get('env');
  if (local && FIREBASE_PROJECTS[requested]) return requested;
  return PROD_HOSTS.includes(location.hostname) ? 'prod' : 'dev';
})();

const firebaseConfig = FIREBASE_PROJECTS[FIREBASE_ENV];

// Make it obvious when a page isn't talking to production
if (FIREBASE_ENV !== 'prod') {
  document.title = `[DEV] ${document.title}`;
  const badge = document.createElement('div');
  badge.textContent = 'DEV';
  badge.title = `Test project: ${firebaseConfig.projectId}`;
  badge.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:3000;background:#f59e0b;color:#111;' +
    'font:700 12px sans-serif;padding:3px 8px;border-radius:4px;pointer-events:none;opacity:0.9';
  document.body.appendChild(badge);
}
