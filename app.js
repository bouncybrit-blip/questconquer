/**
 * Territory Conquest app: login, recording, claims, teams, ranks and quests.
 * Game rules live in territory-lib.js, conflict-resolver.js and quests.js.
 */

// Map tiles and Firebase sign-in both refuse pages opened as file://
if (location.protocol === 'file:') {
    document.body.innerHTML = `
        <div style="max-width: 560px; margin: 60px auto; padding: 0 16px; line-height: 1.5; background: white;">
            <h2>Open this page through a local server</h2>
            <p>Map tiles and sign-in don't work when the page is opened straight from a folder. In a terminal, run:</p>
            <pre style="background: #f0f0f0; padding: 10px; border-radius: 4px; margin: 10px 0;">cd "${decodeURIComponent(location.pathname.replace(/\/[^/]*$/, ''))}"
python3 -m http.server 8000</pre>
            <p>Then open <a href="http://localhost:8000/">http://localhost:8000/</a></p>
        </div>`;
    throw new Error('Page opened from file:// - serve it over http://localhost instead');
}

// Initialize Firebase
firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();
// Keep unsent writes (route uploads, finishes) on the device across reloads and send them when online
db.enablePersistence({ synchronizeTabs: true }).catch(error => console.warn('Offline storage unavailable:', error.code));
const auth = firebase.auth();

// Initialize map
const map = L.map('map').setView([41.0926, -73.9182], 13); // Default to Nyack, NY
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© OpenStreetMap contributors'
}).addTo(map);
const territoryLayer = L.layerGroup().addTo(map);
const flagLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);

const SNAP_PX = 15;              // Click mode: snap to start point or boundary within this many pixels
const GPS_MAX_ACCURACY_M = 50;   // Ignore GPS fixes less accurate than this…
const GPS_FALLBACK_ACCURACY_M = 100; // …unless nothing usable has arrived for GPS_FALLBACK_AFTER_MS; then accept up to this
const GPS_FALLBACK_AFTER_MS = 20000;
const GPS_MIN_STEP_M = 5;        // Ignore GPS fixes closer than this to the last point (standing-still jitter)
const GPS_WATCHDOG_MS = 30000;   // No GPS reading for this long while the page is open: restart GPS tracking
const GPS_TIMEOUT_MS = 20000;    // How long the phone may take to produce a reading before reporting an error
const DAY = 24 * 3600 * 1000;
const PRESENCE_HEARTBEAT_MS = 60000;      // While recording, refresh "questing now" this often
const PRESENCE_TIMEOUT_MS = 3 * 60000;    // No refresh for this long = no longer questing (app closed, phone asleep)

// State
let mode = 'gps';                // 'gps' records a real activity, 'click' draws on the map for testing
let active = false;
let routePoints = [];
let routeTimes = [];              // Timestamp (ms) of each route point, for the speed limit
let speedWarned = false;
let lastAreaPreview = 0;
let isAdmin = false;               // organisers get the admin link and Click (test) mode
let session = null;                // Server session the current activity's route is uploaded to
let gpsStats = null;               // Diagnostics for the audit log: what the GPS and browser did during a live activity
let watchId = null;
let startTime = null;
let clockInterval = null;
let heartbeatInterval = null;
let userId = null;
let allTerritories = [];         // [{ id, userId, userName, teamId, area, type, createdAt, feature }]
let players = {};                // userId -> { name, teamId }
let teams = [];                  // [{ id, name, founder, score }]
let quests = [];                 // [{ id, title, description, type, startsAt, endsAt, includeTestMode, flags }]
let ledger = [];                 // [{ teamId, userId, delta, reason, timestamp }]
let activities = [];             // [{ userId, teamId, mode, distanceKm, counted, timestamp }]
let questEvents = [];
let entries = [];
let invites = [];                // team invitations (written by the server's teamAction)
let pendingQuestEntry = null;     // team quest to enter once the player has a team                // quest entries (written by the server's enterQuest / withdrawQuest)
let paymentsEnabled = false;      // game setting; paid quest entry stays off during testing            // [{ questId, flagIndex, holderKey, timestamp }]
const flagMarkers = new Map();   // '<questId>:<index>' -> marker

// DOM elements
const $ = id => document.getElementById(id);
const panel = $('panel');
const startBtn = $('startBtn');
const finishBtn = $('finishBtn');
const cancelBtn = $('cancelBtn');
const statusEl = $('status');
const pointCount = $('pointCount');
const distanceEl = $('distance');
const areaEl = $('area');
const closureEl = $('closure');
const durationEl = $('duration');
const messageEl = $('message');
const userNameInput = $('userName');
const timeRemainingEl = $('timeRemaining');
const speedEl = $('speed');
const speedWarningEl = $('speedWarning');
const modeInputs = document.querySelectorAll('input[name="mode"]');
const mapEl = $('map');
const questList = $('questList');
const toastEl = $('toast');

// --- Helpers ---

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
}

// Colour generator for players and teams
function getUserColor(id) {
    const colors = [
        '#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6',
        '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16'
    ];
    let hash = 0;
    for (let i = 0; i < id.length; i++) {
        hash = id.charCodeAt(i) + ((hash << 5) - hash);
    }
    return colors[Math.abs(hash) % colors.length];
}

function storageGet(key) {
    try { return localStorage.getItem(key); } catch (error) { return null; }
}

function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (error) { /* per-device convenience only */ }
}

function showMessage(message, type) {
    messageEl.textContent = message;
    messageEl.className = `message ${type}`;
    // On phones the menu is usually closed, so surface messages as a toast
    if (message && isMobile() && !document.body.classList.contains('menu-open')) showToast(message, 'play');
}

// Tapping the toast opens the tab it relates to
function showToast(message, tab = 'quests') {
    toastEl.textContent = message;
    toastEl.dataset.tab = tab;
    toastEl.classList.add('show');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toastEl.classList.remove('show'), 8000);
}

toastEl.addEventListener('click', () => {
    toastEl.classList.remove('show');
    if (isMobile()) openMenu(toastEl.dataset.tab);
    else showTab(toastEl.dataset.tab);
});

// --- Phone layout: Start/Stop and ☰ menu in the banner, no Click (test) mode ---

const mobileQuery = window.matchMedia('(max-width: 700px)');
const menuBtn = $('menuBtn');
const bannerStartBtn = $('bannerStartBtn');
const ranksDrop = $('ranksDrop');

function isMobile() {
    return mobileQuery.matches;
}

function openMenu(tab) {
    document.body.classList.add('menu-open');
    menuBtn.textContent = '✕';
    menuBtn.setAttribute('aria-expanded', 'true');
    if (tab) showTab(tab);
}

function closeMenu() {
    document.body.classList.remove('menu-open');
    menuBtn.textContent = '☰';
    menuBtn.setAttribute('aria-expanded', 'false');
}

menuBtn.addEventListener('click', () => {
    if (document.body.classList.contains('menu-open')) closeMenu();
    else openMenu();
});

bannerStartBtn.addEventListener('click', () => (active ? finishBtn : startBtn).click());

// Ranks live in the banner dropdown on desktop and in the menu's Ranks tab on phones
// Click (test) mode is for organisers only (on desktop); the database rules enforce it too
function applyModeAccess() {
    const allowed = isAdmin && !isMobile();
    $('modeToggle').hidden = !allowed;
    $('helpTesting').hidden = !isAdmin;
    if (!allowed && mode === 'click' && !active) {
        mode = 'gps';
        modeInputs.forEach(input => input.checked = input.value === 'gps');
    }
}

function applyLayout() {
    panel.classList.remove('collapsed');
    if (isMobile()) {
        $('tab-ranks').appendChild(ranksDrop);
        ranksDrop.hidden = false;
        if (mode === 'click' && !active) {
            mode = 'gps';
            modeInputs.forEach(input => input.checked = input.value === 'gps');
        }
    } else {
        document.body.insertBefore(ranksDrop, toastEl);
        ranksDrop.hidden = $('ranksToggle').getAttribute('aria-expanded') !== 'true';
        closeMenu();
        if (document.querySelector('.tabs button.active').dataset.tab === 'ranks') showTab('play');
    }
    applyModeAccess();
}

mobileQuery.addEventListener('change', applyLayout);

// Keep the menu, toast, dropdown and zoom buttons just below the banner, whatever its height
new ResizeObserver(() => {
    document.documentElement.style.setProperty('--banner-bottom', `${$('statsBanner').getBoundingClientRect().bottom}px`);
}).observe($('statsBanner'));

function playerName(id) {
    if (players[id] && players[id].name) return players[id].name;
    const territory = allTerritories.find(t => t.userId === id);
    // Players who haven't set a name yet get a short tag, so two of them can be told apart
    return (territory && territory.userName) || `Player ${String(id || '').slice(0, 4)}`;
}

function teamName(id) {
    return (teams.find(t => t.id === id) || {}).name || 'Unknown team';
}

// Quest competitor keys are 'team:<id>' or 'player:<id>'
function competitorName(key) {
    const [kind, id] = key.split(':');
    return kind === 'team' ? teamName(id) : playerName(id);
}

function isMine(key) {
    return key === `player:${userId}` || (myTeamId() !== '' && key === `team:${myTeamId()}`);
}

// --- Rendering is batched: data listeners mark what changed ---

const dirty = new Set();
let renderQueued = false;

function invalidate(...parts) {
    parts.forEach(part => dirty.add(part));
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        const parts = new Set(dirty);
        dirty.clear();
        if (parts.has('map')) renderTerritories();
        if (parts.has('flags')) renderFlags();
        if (parts.has('panel')) {
            renderBanner();
            renderMyStats();
            renderQuests();
            renderTeamLine();
            renderTeamPage();
        }
    });
}

// Quest countdowns and standings
setInterval(() => invalidate('panel'), 30000);

// --- Tabs ---

document.querySelectorAll('.tabs button').forEach(button => {
    button.addEventListener('click', () => showTab(button.dataset.tab, !isMobile()));
});

// Tapping the open tab again collapses the panel to show more map
function showTab(name, toggle = false) {
    const current = document.querySelector('.tabs button.active');
    if (toggle && current && current.dataset.tab === name) {
        panel.classList.toggle('collapsed');
        return;
    }
    panel.classList.remove('collapsed');
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === `tab-${name}`));
}

// --- Login: Google or email/password ---
// Players from before logins existed are anonymous; signing in links their
// account so the same user ID (and their territory) carries over.
const authPanel = $('authPanel');
const authNote = $('authNote');
const authEmail = $('authEmail');
const authPassword = $('authPassword');
const authMessage = $('authMessage');
let dataLoaded = false;

auth.onAuthStateChanged((user) => {
    if (user && !user.isAnonymous) {
        enterGame(user);
    } else {
        authNote.textContent = user ? 'Sign in to keep the territory you claimed on this device.' : '';
        authPanel.classList.add('open');
    }
});

function enterGame(user) {
    userId = user.uid;
    authPanel.classList.remove('open');
    $('accountName').textContent = user.email || user.displayName || 'player';
    $('myUid').textContent = user.uid;
    console.log('Signed in with user ID:', userId);
    // Every signed-in player counts as a questor. The name box shows this account's saved name
    // (never one left over from another account), and a new player's sign-in name is saved straight
    // away, so other players see a name rather than "Unknown player" before their first activity.
    userNameInput.value = '';
    db.collection('players').doc(userId).get().then((doc) => {
        const saved = doc.exists && doc.data().name;
        if (saved) {
            if (!userNameInput.value) userNameInput.value = saved;
        } else if (user.displayName) {
            if (!userNameInput.value) userNameInput.value = user.displayName;
            saveName();
        }
    }).catch(error => console.error('Failed to load player:', error));
    savePlayer({ lastSeenAt: Date.now() }).catch(error => console.error('Failed to save player:', error));
    if (!dataLoaded) {
        flushPendingEvents();
        logEvent('sign_in', { provider: (user.providerData[0] || {}).providerId || null });
    }
    if (!dataLoaded) {
        dataLoaded = true;
        loadData();
        checkUnfinishedSessions();
    }
}

function showAuthMessage(message, type) {
    authMessage.textContent = message;
    authMessage.className = `message ${type}`;
}

function authErrorText(error) {
    const messages = {
        'auth/operation-not-allowed': 'This sign-in method is not enabled. Turn it on in Firebase Console → Authentication → Sign-in method.',
        'auth/invalid-credential': 'Wrong email or password.',
        'auth/wrong-password': 'Wrong email or password.',
        'auth/user-not-found': 'No account with that email - use Create account.',
        'auth/email-already-in-use': 'That email already has an account - use Sign in.',
        'auth/weak-password': 'Password must be at least 6 characters.',
        'auth/invalid-email': 'That email address is not valid.',
        'auth/popup-closed-by-user': 'Google sign-in was cancelled.'
    };
    return messages[error.code] || error.message;
}

// Run a sign-in step; anonymous players are linked instead of replaced
async function authAction(action) {
    showAuthMessage('', '');
    try {
        await action(auth.currentUser && auth.currentUser.isAnonymous ? auth.currentUser : null);
        // Linking keeps the same user, so onAuthStateChanged doesn't fire again
        if (auth.currentUser && !auth.currentUser.isAnonymous) enterGame(auth.currentUser);
    } catch (error) {
        console.error('Sign-in error:', error);
        showAuthMessage(authErrorText(error), 'error');
    }
}

$('googleBtn').addEventListener('click', () => authAction(async (anonymous) => {
    const provider = new firebase.auth.GoogleAuthProvider();
    if (!anonymous) return auth.signInWithPopup(provider);
    try {
        await anonymous.linkWithPopup(provider);
    } catch (error) {
        // Google account already used elsewhere: sign in to that account instead
        if (error.code !== 'auth/credential-already-in-use' || !error.credential) throw error;
        await auth.signInWithCredential(error.credential);
    }
}));

$('authForm').addEventListener('submit', (e) => {
    e.preventDefault();
    authAction(() => auth.signInWithEmailAndPassword(authEmail.value.trim(), authPassword.value));
});

$('emailSignUpBtn').addEventListener('click', () => authAction((anonymous) => {
    const email = authEmail.value.trim();
    if (!anonymous) return auth.createUserWithEmailAndPassword(email, authPassword.value);
    return anonymous.linkWithCredential(firebase.auth.EmailAuthProvider.credential(email, authPassword.value));
}));

$('resetLink').addEventListener('click', async (e) => {
    e.preventDefault();
    const email = authEmail.value.trim();
    if (!email) {
        showAuthMessage('Enter your email above first.', 'error');
        return;
    }
    try {
        await auth.sendPasswordResetEmail(email);
        showAuthMessage('Password reset email sent.', 'success');
    } catch (error) {
        showAuthMessage(authErrorText(error), 'error');
    }
});

$('signOutLink').addEventListener('click', async (e) => {
    e.preventDefault();
    if (active) stopActivity();
    await auth.signOut();
    location.reload();
});

// --- Data ---

function listen(collection, onDocs) {
    db.collection(collection).onSnapshot((snapshot) => {
        const docs = [];
        snapshot.forEach(doc => docs.push({ id: doc.id, ...doc.data() }));
        onDocs(docs);
    }, (error) => {
        console.error(`Failed to load ${collection}:`, error);
        if (collection === 'territories') showMessage('Failed to load territories: ' + error.message, 'error');
    });
}

function loadData() {
    listen('territories', (docs) => {
        allTerritories = [];
        for (const data of docs) {
            let feature = null;
            try {
                feature = TerritoryLib.deserializeTerritory(data);
            } catch (error) {
                console.warn('Skipping territory with invalid geometry:', data.id, error);
            }
            if (!feature) continue;
            allTerritories.push({
                id: data.id,
                userId: data.userId,
                userName: data.userName,
                teamId: data.teamId || null,
                type: data.type || 'isolated',
                createdAt: data.createdAt,
                area: TerritoryLib.areaKm2(feature),
                feature
            });
        }
        invalidate('map', 'flags', 'panel');
    });

    // Teams: membership lives on players/{userId}.teamId so a player is in at most one team
    listen('players', (docs) => {
        players = {};
        docs.forEach(({ id, ...data }) => players[id] = data);
        const me = players[userId];
        if (me && me.name && !userNameInput.value) userNameInput.value = me.name;
        invalidate('map', 'panel');
    });

    listen('teams', (docs) => {
        teams = docs.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        invalidate('map', 'flags', 'panel');
    });

    listen('quests', (docs) => {
        quests = docs;
        announceNewQuests();
        invalidate('flags', 'panel');
    });

    listen('ledger', (docs) => {
        ledger = docs;
        invalidate('panel');
    });

    listen('activities', (docs) => {
        activities = docs;
        invalidate('panel');
    });

    db.collection('settings').doc('game').onSnapshot(
        (doc) => applySettings(doc.exists ? doc.data() : null),
        (error) => console.error('Failed to load settings:', error)
    );

    listen('invites', (docs) => {
        invites = docs;
        announceInvites();
        invalidate('panel');
    });

    listen('entries', (docs) => {
        entries = docs;
        invalidate('panel');
    });

    listen('questEvents', (docs) => {
        questEvents = docs;
        invalidate('flags', 'panel');
    });

    // Organisers get a link to the admin page (admin.html checks again before showing anything)
    db.collection('admins').doc(userId).get().then((doc) => {
        isAdmin = doc.exists;
        $('adminLink').hidden = !isAdmin;
        applyModeAccess();
    }).catch(() => {});
}

// Pop up newly published quests once per device
function announceNewQuests() {
    const seen = Number(storageGet('tc.questsSeen')) || 0;
    const fresh = quests
        .filter(q => (q.createdAt || 0) > seen && QuestEngine.status(q) !== 'ended')
        .sort((a, b) => b.createdAt - a.createdAt);
    if (fresh.length > 0) {
        showToast(`📣 New quest: ${fresh[0].title}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''}`);
    }
    const newest = Math.max(seen, ...quests.map(q => q.createdAt || 0));
    storageSet('tc.questsSeen', String(newest));
}

// --- Teams ---

function teamOf(id) {
    return (players[id] && players[id].teamId) || null;
}

function myTeamId() {
    return teamOf(userId) || '';
}

// Players whose land a claim owned by ownerId can't take: the owner's current teammates
function protectedIdsFor(ownerId) {
    const team = teamOf(ownerId);
    return team ? Object.keys(players).filter(id => id !== ownerId && players[id].teamId === team) : [];
}

function teammateIds() {
    const teamId = myTeamId();
    if (!teamId) return [];
    return Object.keys(players).filter(id => id !== userId && players[id].teamId === teamId);
}

function savePlayer(fields) {
    return db.collection('players').doc(userId).set({ ...fields, updatedAt: Date.now() }, { merge: true });
}

// The player name is saved as soon as it's entered, not only when an activity starts
function saveName() {
    const name = userNameInput.value.trim();
    if (!userId || !name || (players[userId] && players[userId].name === name)) return;
    savePlayer({ name }).catch(error => console.error('Failed to save player name:', error));
}

userNameInput.addEventListener('change', saveName);

// --- Audit event log (read by admins on audit.html) ---
// Each event is kept in localStorage until the server confirms it, so events
// recorded offline or just before the app closes are sent on the next visit.
// Events have their ID chosen up front, so a resend never creates a duplicate.
const PENDING_EVENTS_KEY = 'tc.pendingEvents';

function pendingEvents() {
    try {
        return JSON.parse(storageGet(PENDING_EVENTS_KEY) || '{}');
    } catch (error) {
        return {};
    }
}

function sendEvent(id, event) {
    return db.collection('events').doc(id).set(event).then(() => {
        const pending = pendingEvents();
        delete pending[id];
        storageSet(PENDING_EVENTS_KEY, JSON.stringify(pending));
    });
}

function logEvent(type, details = {}) {
    if (!userId) return;
    const id = db.collection('events').doc().id;
    // JSON round trip drops undefined values, which Firestore rejects
    const event = JSON.parse(JSON.stringify({
        type,
        userId,
        userName: userNameInput.value.trim() || (players[userId] && players[userId].name) || null,
        teamId: teamOf(userId),
        timestamp: Date.now(),
        device: navigator.userAgent.slice(0, 200),
        ...details
    }));
    const pending = pendingEvents();
    pending[id] = event;
    storageSet(PENDING_EVENTS_KEY, JSON.stringify(pending));
    sendEvent(id, event).catch(error => console.error(`Failed to log ${type} (will retry next visit):`, error));
}

function flushPendingEvents() {
    for (const [id, event] of Object.entries(pendingEvents())) {
        if (event.userId !== userId) continue;
        sendEvent(id, event).catch((error) => {
            // Events can only be created, so a refused resend means it already reached the server
            if (error.code === 'permission-denied') {
                const pending = pendingEvents();
                delete pending[id];
                storageSet(PENDING_EVENTS_KEY, JSON.stringify(pending));
            } else {
                console.error('Failed to resend event:', error);
            }
        });
    }
}

// Simplified route for the audit map: [lng, lat] at ~10cm precision
function routeForLog(points) {
    return JSON.stringify(TerritoryLib.simplifyRoute(points).map(([lat, lng]) => [+lng.toFixed(6), +lat.toFixed(6)]));
}

// --- Recording an activity ---

modeInputs.forEach(input => input.addEventListener('change', () => {
    mode = input.value;
    statusEl.textContent = 'Ready to start';
}));

startBtn.addEventListener('click', () => {
    if (!userNameInput.value.trim()) {
        showMessage('Please enter your player name', 'error');
        if (isMobile()) openMenu('play');
        return;
    }
    if (mode === 'gps' && !navigator.geolocation) {
        showMessage('Geolocation not supported', 'error');
        return;
    }
    clearGpx();
    hideResumeCard();
    showMessage('', '');
    const startedAt = Date.now();
    session = createSession({ mode, startedAt });
    logEvent('activity_start', { mode, sessionId: session.ref.id });
    beginRecording(startedAt, [], []);
});

/**
 * Start (or resume) recording: GPS tracking or click drawing, live stats and presence.
 * The session (where the route is uploaded) must already be set.
 */
function beginRecording(startedAt, points, times) {
    if (isMobile()) closeMenu();
    // Mark this player as questing now, and keep refreshing it while the activity runs
    const now = Date.now();
    if (userId) savePlayer({ name: userNameInput.value.trim(), activeSince: startedAt, activeMode: mode, lastActiveAt: now }).catch(error => console.error('Failed to save player:', error));
    clearInterval(heartbeatInterval);
    heartbeatInterval = setInterval(() => {
        savePlayer({ lastActiveAt: Date.now() }).catch(error => console.error('Failed to refresh presence:', error));
    }, PRESENCE_HEARTBEAT_MS);
    active = true;
    routePoints = [];
    routeTimes = [];
    speedWarned = false;
    lastAreaPreview = 0;
    gpsStats = { fixes: 0, inaccurate: 0, still: 0, lowAccuracyUsed: 0, errors: 0, lastError: null, worstAccuracyM: 0,
        backgroundCount: 0, backgroundMs: 0, hiddenSince: document.hidden ? Date.now() : null,
        watchRestarts: 0, lastReadingAt: Date.now(), lastAcceptedAt: Date.now(), wakeLock: null };
    startTime = startedAt;
    setControlsActive(true);
    // A resumed route is already on the server, so redraw it without uploading it again
    points.forEach((point, i) => addPoint(point, false, times[i], false));
    if (points.length) map.setView(points[points.length - 1], Math.max(map.getZoom(), 15));

    if (mode === 'gps') {
        statusEl.textContent = 'Recording...';
        timeRemainingEl.style.display = 'block';
        startGpsWatch();
        requestWakeLock();
        showGpsTip();
    } else {
        statusEl.textContent = 'Click the map to draw your route';
        mapEl.classList.add('drawing');
        map.closePopup();
    }
    updateClock();
    clockInterval = setInterval(updateClock, 1000);
}

finishBtn.addEventListener('click', () => finishActivity());
cancelBtn.addEventListener('click', () => {
    logEvent('activity_cancel', {
        mode,
        sessionId: session ? session.ref.id : null,
        points: routePoints.length,
        distanceKm: routeDistanceKm(routePoints),
        durationS: Math.round((Date.now() - startTime) / 1000)
    });
    if (session) {
        session.ref.update({ status: 'cancelled' }).catch(error => console.error('Failed to cancel session:', error));
        session = null;
    }
    stopActivity();
    resetActivity();
});

map.on('click', (e) => {
    if (active && mode === 'click') addPoint(snapClick(e.latlng), false);
});

// --- GPS recording ---
// Phones pause web pages when the screen is off or another app is open, which stops GPS.
// So: keep the screen awake while recording, restart GPS if readings stop, and tell the
// player when recording was interrupted.

function startGpsWatch() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    gpsStats.lastReadingAt = Date.now();
    watchId = navigator.geolocation.watchPosition(onGpsReading, (error) => {
        gpsStats.errors++;
        gpsStats.lastError = error.message;
        if (gpsStats.errors === 1) showMessage('GPS error: ' + error.message, 'error');
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: GPS_TIMEOUT_MS });
}

function onGpsReading(position) {
    const now = Date.now();
    const point = [position.coords.latitude, position.coords.longitude];
    const accuracy = position.coords.accuracy;
    const last = routePoints[routePoints.length - 1];
    gpsStats.fixes++;
    gpsStats.lastReadingAt = now;
    gpsStats.worstAccuracyM = Math.max(gpsStats.worstAccuracyM, accuracy);

    // Prefer accurate readings, but take a rougher one rather than leave a long gap
    const starved = now - gpsStats.lastAcceptedAt > GPS_FALLBACK_AFTER_MS;
    if (accuracy > GPS_MAX_ACCURACY_M && !(starved && accuracy <= GPS_FALLBACK_ACCURACY_M)) {
        gpsStats.inaccurate++;
        return;
    }
    if (last && TerritoryLib.distanceMeters(last, point) < GPS_MIN_STEP_M) {
        gpsStats.still++;
        gpsStats.lastAcceptedAt = now;   // standing still is not a gap
        return;
    }
    if (accuracy > GPS_MAX_ACCURACY_M) gpsStats.lowAccuracyUsed++;
    gpsStats.lastAcceptedAt = now;
    addPoint(point, true, position.timestamp);
}

// Some phones quietly stop delivering GPS to web pages: restart tracking if readings stop
function gpsWatchdog() {
    if (!active || mode !== 'gps' || document.hidden) return;
    if (Date.now() - gpsStats.lastReadingAt > GPS_WATCHDOG_MS) {
        gpsStats.watchRestarts++;
        startGpsWatch();
    }
}

// Keep the screen on while recording, so the phone doesn't pause the page
let wakeLock = null;

async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
        gpsStats.wakeLock = 'not supported by this browser';
        return;
    }
    try {
        wakeLock = await navigator.wakeLock.request('screen');
        gpsStats.wakeLock = 'on';
        wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (error) {
        gpsStats.wakeLock = 'refused: ' + error.message;
    }
}

function releaseWakeLock() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
}

// One-time tip the first time someone records with GPS on this device
function showGpsTip() {
    if (storageGet('tc.gpsTipShown')) return;
    storageSet('tc.gpsTipShown', '1');
    showToast('Keep this page open while you move: phones pause web pages in the background. For long activities, recording with Strava or Garmin and uploading the GPX is the most reliable.', 'help');
}

document.addEventListener('visibilitychange', () => {
    if (!active || mode !== 'gps' || !gpsStats) return;
    if (document.hidden) {
        gpsStats.backgroundCount++;
        gpsStats.hiddenSince = Date.now();
        return;
    }
    // Back on the page: the screen wake lock was released while hidden, and GPS may have stalled
    const pausedMs = gpsStats.hiddenSince ? Date.now() - gpsStats.hiddenSince : 0;
    gpsStats.backgroundMs += pausedMs;
    gpsStats.hiddenSince = null;
    requestWakeLock();
    startGpsWatch();
    if (pausedMs > 30000) {
        showMessage(`Recording was paused for ${QuestEngine.formatDuration(pausedMs)} while this page was in the background. Keep it open on screen while you move.`, 'error');
    }
});

function gpsDiagnostics() {
    if (!gpsStats) return null;
    const backgroundMs = gpsStats.backgroundMs + (gpsStats.hiddenSince ? Date.now() - gpsStats.hiddenSince : 0);
    return {
        gpsFixes: gpsStats.fixes,
        gpsDiscardedInaccurate: gpsStats.inaccurate,
        gpsDiscardedStill: gpsStats.still,
        gpsWorstAccuracyM: Math.round(gpsStats.worstAccuracyM),
        gpsErrors: gpsStats.errors,
        gpsLastError: gpsStats.lastError,
        backgroundCount: gpsStats.backgroundCount,
        backgroundS: Math.round(backgroundMs / 1000),
        gpsLowAccuracyUsed: gpsStats.lowAccuracyUsed,
        gpsWatchRestarts: gpsStats.watchRestarts,
        wakeLock: gpsStats.wakeLock
    };
}

// Snap a click onto the start point (to close a loop) or onto your/teammates' boundary (to expand)
function snapClick(latlng) {
    const clicked = map.latLngToContainerPoint(latlng);
    const candidates = [];
    if (routePoints.length >= 3) candidates.push(routePoints[0]);
    const anchors = allTerritories
        .filter(t => t.userId === userId || teammateIds().includes(t.userId))
        .map(t => t.feature);
    if (anchors.length > 0) {
        const near = TerritoryLib.nearestBoundary([latlng.lat, latlng.lng], anchors);
        if (near.snap) candidates.push([near.snap[1], near.snap[0]]);
    }
    for (const candidate of candidates) {
        if (map.latLngToContainerPoint(candidate).distanceTo(clicked) <= SNAP_PX) return candidate;
    }
    return [latlng.lat, latlng.lng];
}

function addPoint(point, follow, time = Date.now(), upload = true) {
    routePoints.push(point);
    routeTimes.push(time);
    if (upload && session) uploadPoint(session, point, time);
    pointCount.textContent = routePoints.length;
    drawRoute();
    updateStats();
    if (follow) map.setView(point, map.getZoom());
}

function drawRoute() {
    routeLayer.clearLayers();
    L.polyline(routePoints, { color: '#3b82f6', weight: 3, opacity: 0.7 }).addTo(routeLayer);
    if (mode === 'click') {
        routePoints.forEach((p, i) => L.marker(p, {
            icon: L.divIcon({ className: i === 0 ? 'marker-start' : 'marker-point', iconSize: i === 0 ? [12, 12] : [8, 8] })
        }).addTo(routeLayer));
    }
}

function routeDistanceKm(points) {
    if (points.length < 2) return 0;
    return turf.length(turf.lineString(points.map(p => [p[1], p[0]])), { units: 'kilometers' });
}

function updateStats() {
    if (routePoints.length < 2) return;
    distanceEl.textContent = routeDistanceKm(routePoints).toFixed(2);

    const closure = TerritoryLib.checkClosure(routePoints[0], routePoints[routePoints.length - 1]);
    closureEl.textContent = `${closure.distance.toFixed(1)}m${closure.closed ? ' ✓' : ''}`;
    closureEl.style.color = closure.closed ? '#22c55e' : '#ef4444';
    // Area enclosed so far by every loop in the session (throttled for long GPS routes)
    const now = Date.now();
    if (routePoints.length >= 4 && (mode === 'click' || now - lastAreaPreview > 15000)) {
        lastAreaPreview = now;
        const territory = TerritoryLib.buildTerritory(routePoints);
        areaEl.textContent = !territory || territory.loops === 0
            ? 'no loop yet'
            : `${territory.area.toFixed(3)} km² · ${territory.loopPerimeterKm.toFixed(2)}/${RULES.MIN_PERIMETER_KM} km around`;
    }

    // Live speed (GPS only): once over the limit for a minute the activity can't count
    if (mode === 'gps') {
        const mph = TerritoryLib.recentSpeedMph(routePoints, routeTimes);
        speedEl.textContent = `${mph.toFixed(1)} mph`;
        speedEl.style.color = mph > RULES.MAX_SPEED_MPH ? '#ef4444' : '';
        const fullWindow = routeTimes[routeTimes.length - 1] - routeTimes[0] >= RULES.SPEED_WINDOW_S * 1000;
        if (mph > RULES.MAX_SPEED_MPH && fullWindow && !speedWarned) {
            speedWarned = true;
            speedWarningEl.textContent = `🚫 ${mph.toFixed(1)} mph is over the ${RULES.MAX_SPEED_MPH} mph limit for human-powered movement. This activity won't claim land or count for quests.`;
            speedWarningEl.style.display = 'block';
            if (isMobile()) showToast(speedWarningEl.textContent, 'play');
        }
    }
}

function updateClock() {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const pad = n => n.toString().padStart(2, '0');
    durationEl.textContent = `${pad(Math.floor(elapsed / 3600))}:${pad(Math.floor((elapsed % 3600) / 60))}:${pad(elapsed % 60)}`;
    if (active) bannerStartBtn.innerHTML = `■ Stop<small>${durationEl.textContent}</small>`;

    if (mode !== 'gps') return;
    gpsWatchdog();
    const timeCheck = TerritoryLib.checkTimeLimit(startTime);
    if (timeCheck.exceeded) {
        finishActivity();
        return;
    }
    timeRemainingEl.textContent = `⏰ Time remaining: ${TerritoryLib.formatTimeRemaining(timeCheck.remaining)}`;
    timeRemainingEl.classList.toggle('warning', timeCheck.remaining < 0.5);
}

function setControlsActive(isActive) {
    startBtn.disabled = isActive;
    finishBtn.disabled = !isActive;
    cancelBtn.disabled = !isActive;
    userNameInput.disabled = isActive;
    modeInputs.forEach(input => input.disabled = isActive);
    statusEl.classList.toggle('active', isActive);
    bannerStartBtn.disabled = false;
    bannerStartBtn.classList.toggle('active', isActive);
    bannerStartBtn.innerHTML = isActive ? `■ Stop<small>${durationEl.textContent}</small>` : '▶ Start';
}

function stopActivity() {
    if (active && userId) {
        savePlayer({ activeSince: null, lastActiveAt: Date.now() }).catch(error => console.error('Failed to clear presence:', error));
    }
    clearInterval(heartbeatInterval);
    active = false;
    if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }
    releaseWakeLock();
    clearInterval(clockInterval);
    timeRemainingEl.style.display = 'none';
    mapEl.classList.remove('drawing');
}

function resetActivity() {
    routePoints = [];
    routeTimes = [];
    speedEl.textContent = '-';
    speedEl.style.color = '';
    speedWarningEl.style.display = 'none';
    routeLayer.clearLayers();
    setControlsActive(false);
    statusEl.textContent = 'Ready to start';
    pointCount.textContent = '0';
    distanceEl.textContent = '0';
    areaEl.textContent = '-';
    closureEl.textContent = '-';
    closureEl.style.color = '';
    durationEl.textContent = '00:00:00';
}

function finishActivity() {
    // Guard against a double tap submitting the same activity twice
    if (finishBtn.disabled && !active) return;
    finishBtn.disabled = true;
    cancelBtn.disabled = true;
    stopActivity();
    const finished = session;
    session = null;
    if (finished) {
        flushChunk(finished);
        const finishedAt = Date.now();
        finished.ref.update({
            status: 'finished',
            finishedAt,
            lastActivityAt: finishedAt,
            pointCount: finished.pointCount,
            diagnostics: mode === 'gps' ? gpsDiagnostics() : null
        }).catch(error => console.error('Failed to finish session:', error));
        watchSessionResult(finished.ref);
    }
    resetActivity();
}

// --- Sessions: the route is uploaded to the server while recording; the server makes the claim ---

const CHUNK_MAX_POINTS = 50;      // Upload a batch of route points at least this often…
const CHUNK_MAX_MS = 60000;       // …or this often, whichever comes first

function emptyChunk() {
    return { lat: [], lng: [], t: [] };
}

function createSession(fields) {
    const ref = db.collection('sessions').doc();
    ref.set({
        userId,
        userName: userNameInput.value.trim(),
        teamId: teamOf(userId),
        mode,
        status: 'recording',
        lastActivityAt: Date.now(),
        pointCount: 0,
        device: navigator.userAgent.slice(0, 200),
        ...fields
    }).catch(error => console.error('Failed to start session:', error));
    return { ref, seq: 0, pointCount: 0, buffer: emptyChunk(), lastFlush: Date.now() };
}

function uploadPoint(target, point, time) {
    target.buffer.lat.push(point[0]);
    target.buffer.lng.push(point[1]);
    target.buffer.t.push(time);
    target.pointCount++;
    if (target.buffer.lat.length >= CHUNK_MAX_POINTS || Date.now() - target.lastFlush >= CHUNK_MAX_MS) flushChunk(target);
}

// Write buffered points as the next chunk. Writes go to the device's offline store first,
// so they survive a reload and are sent, in order, when there's a connection
function flushChunk(target) {
    const now = Date.now();
    target.lastFlush = now;
    if (target.buffer.lat.length === 0) {
        // Nothing new (e.g. standing still): just show the server the app is still recording
        target.ref.update({ lastActivityAt: now }).catch(error => console.error('Failed to update session:', error));
        return;
    }
    const chunk = { seq: target.seq, ...target.buffer };
    target.ref.collection('chunks').doc(String(target.seq).padStart(6, '0')).set(chunk)
        .catch(error => console.error('Failed to upload route chunk:', error));
    target.ref.update({ lastActivityAt: now, pointCount: target.pointCount })
        .catch(error => console.error('Failed to update session:', error));
    target.seq++;
    target.buffer = emptyChunk();
}

// Upload on a timer too, so a slow or stationary activity still reaches the server
setInterval(() => {
    if (session && active && Date.now() - session.lastFlush >= CHUNK_MAX_MS) flushChunk(session);
}, 5000);

// Show the server's verdict when it arrives (also after a reload, for activities still being processed)
function watchSessionResult(ref) {
    let lastShown = '';
    const show = (text, type) => {
        if (text !== lastShown) showMessage(text, type);
        lastShown = text;
    };
    const unsubscribe = ref.onSnapshot({ includeMetadataChanges: true }, (doc) => {
        const data = doc.data();
        if (!data) return;
        if (data.status === 'done' || data.status === 'error') {
            unsubscribe();
            const result = data.result || {};
            show(result.reason || 'Activity processed', result.result === 'claimed' ? 'success' : 'error');
        } else if (doc.metadata.hasPendingWrites) {
            show('Saved on this device. It will be submitted when you have a connection.', '');
        } else {
            show('Submitted. The server is checking your route…', '');
        }
    }, error => console.error('Failed to watch session:', error));
}

// After a reload: offer to resume an activity that was still recording, and pick up
// results for finished ones the server is still processing
async function checkUnfinishedSessions() {
    try {
        const snapshot = await db.collection('sessions')
            .where('userId', '==', userId)
            .where('status', 'in', ['recording', 'finished', 'processing'])
            .get();
        const recording = [];
        snapshot.forEach((doc) => {
            if (doc.data().status === 'recording') recording.push(doc);
            else watchSessionResult(doc.ref);
        });
        recording.sort((a, b) => b.data().startedAt - a.data().startedAt);
        if (recording.length && !active) showResumeCard(recording[0]);
    } catch (error) {
        console.error('Failed to check unfinished activities:', error);
    }
}

const resumeCard = $('resumeCard');

function showResumeCard(doc) {
    const data = doc.data();
    resumeCard.innerHTML = `
        <h4>⏸ Unfinished activity</h4>
        <p>${data.mode === 'click' ? 'Test-mode route' : 'GPS activity'} started ${escapeHtml(new Date(data.startedAt).toLocaleString())},
        ${data.pointCount || 0} points saved. Resume recording, finish it now, or discard it.</p>
        <button data-resume="resume" class="start">Resume</button>
        <button data-resume="finish" class="finish">Finish now</button>
        <button data-resume="discard" class="small secondary">Discard</button>`;
    resumeCard.dataset.sessionId = doc.id;
    resumeCard.hidden = false;
    showToast('You have an unfinished activity. Open Play to resume it.', 'play');
}

function hideResumeCard() {
    resumeCard.hidden = true;
    resumeCard.innerHTML = '';
}

resumeCard.addEventListener('click', async (e) => {
    const action = e.target.dataset.resume;
    if (!action) return;
    const ref = db.collection('sessions').doc(resumeCard.dataset.sessionId);
    hideResumeCard();
    try {
        const data = (await ref.get()).data();
        if (action === 'discard') {
            await ref.update({ status: 'cancelled' });
            logEvent('activity_cancel', { mode: data.mode, sessionId: ref.id, discardedAfterReload: true });
            showMessage('Activity discarded', '');
        } else if (action === 'finish') {
            await ref.update({ status: 'finished', finishedAt: data.lastActivityAt || Date.now() });
            watchSessionResult(ref);
        } else {
            // Rebuild the route from the chunks already uploaded, then carry on recording
            const chunks = await ref.collection('chunks').orderBy('seq').get();
            const points = [];
            const times = [];
            chunks.forEach((chunk) => {
                const { lat, lng, t } = chunk.data();
                lat.forEach((value, i) => {
                    points.push([value, lng[i]]);
                    times.push(t[i]);
                });
            });
            mode = data.mode === 'click' && isAdmin && !isMobile() ? 'click' : 'gps';
            modeInputs.forEach(input => input.checked = input.value === mode);
            session = { ref, seq: chunks.size, pointCount: points.length, buffer: emptyChunk(), lastFlush: Date.now() };
            logEvent('activity_resume', { mode, sessionId: ref.id, points: points.length });
            beginRecording(data.startedAt, points, times);
        }
    } catch (error) {
        showMessage('Could not update the activity: ' + error.message, 'error');
    }
});

// --- GPX upload: check a route recorded elsewhere, then optionally claim it ---

const gpxLayer = L.layerGroup().addTo(map);
const gpxResult = $('gpxResult');
let gpxUpload = null;   // { name, fileName, trackId, points, times, check }

$('gpxInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';   // so the same file can be chosen again
    if (!file) return;
    clearGpx();
    try {
        const parsed = GPX.parse(await file.text());
        gpxUpload = { ...parsed, fileName: file.name, trackId: GPX.trackId(parsed.points, parsed.times) };
        gpxUpload.check = checkGpx(gpxUpload);
        renderGpxResult();
        drawGpx();
        const { check } = gpxUpload;
        logEvent('gpx_check', {
            fileName: file.name,
            gpxName: parsed.name,
            trackId: gpxUpload.trackId,
            verdict: check.rulesIssues.length ? 'fails_rules' : check.blockers.length ? 'cannot_claim' : 'ok',
            rulesIssues: check.rulesIssues,
            blockers: check.blockers,
            ...check.stats,
            maxSpeedMph: check.maxSpeedMph,
            loops: check.loops,
            recordedAt: parsed.times ? parsed.times[0] : null,
            route: routeForLog(parsed.points)
        });
    } catch (error) {
        gpxResult.hidden = false;
        gpxResult.innerHTML = `<div class="verdict fail">${escapeHtml(error.message)}</div>`;
        logEvent('gpx_check', { fileName: file.name, verdict: 'unreadable', rulesIssues: [error.message] });
    }
});

/**
 * Check an uploaded route against the rules without claiming anything
 * @returns {Object} { stats, maxSpeedMph, loops, enclosedKm2, rulesIssues, blockers, preview }
 *   rulesIssues: why the route itself would not claim land
 *   blockers: why it can't be claimed right now (age, duplicate, no timestamps…)
 */
function checkGpx(upload) {
    const { points, times } = upload;
    const stats = TerritoryLib.routeStats(points, times);
    const speed = times ? TerritoryLib.checkSpeed(points, times) : null;
    const territory = TerritoryLib.buildTerritory(points);
    const rulesIssues = [];
    const blockers = [];
    let preview = null;

    if (times && stats.durationS > RULES.TIME_LIMIT_HOURS * 3600) {
        rulesIssues.push(`Longer than ${RULES.TIME_LIMIT_HOURS} hours (${QuestEngine.formatDuration(stats.durationS * 1000)})`);
    }
    const plan = ConflictResolver.planClaim(points, allTerritories, userId, teammateIds(), times);
    if (!plan.valid) {
        rulesIssues.push(...plan.errors);
    } else {
        const result = ConflictResolver.resolveClaim(plan.feature, allTerritories, plan.ownerId, protectedIdsFor(plan.ownerId), teamOf(plan.ownerId));
        if (result.claimArea < MIN_LEFTOVER_KM2) {
            rulesIssues.push('Nothing left to claim after excluding teammates\' land');
        } else {
            preview = { plan, result };
        }
    }

    if (!times) {
        blockers.push('The file has no timestamps, so the speed and time limits can\'t be checked');
    } else {
        const finished = times[times.length - 1];
        const ageMs = Date.now() - finished;
        if (ageMs > RULES.GPX_MAX_AGE_HOURS * 3600e3) {
            blockers.push(`It finished ${QuestEngine.formatDuration(ageMs)} ago; only activities from the last ${RULES.GPX_MAX_AGE_HOURS} hours can be claimed`);
        }
        if (finished > Date.now() + 5 * 60e3) blockers.push('Its timestamps are in the future');
    }
    if (activities.some(a => a.userId === userId && a.gpxTrackId === upload.trackId)) {
        blockers.push('You have already uploaded this activity');
    }
    if (active) blockers.push('Finish your current activity first');
    if (!userNameInput.value.trim()) blockers.push('Enter your player name first');

    return {
        stats,
        maxSpeedMph: speed ? speed.maxSpeedMph : null,
        loops: territory ? territory.loops : 0,
        enclosedKm2: territory && territory.loops ? territory.area : 0,
        loopPerimeterKm: territory ? territory.loopPerimeterKm : 0,
        rulesIssues,
        blockers,
        preview
    };
}

function renderGpxResult() {
    const upload = gpxUpload;
    const check = upload.check;
    const st = check.stats;
    const list = items => `<ul>${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
    const preview = check.preview;
    const credited = preview && preview.plan.ownerId !== userId ? `, credited to ${escapeHtml(playerName(preview.plan.ownerId))}` : '';
    const rules = check.rulesIssues.length
        ? `<div class="verdict fail"><b>Would not claim land:</b>${list(check.rulesIssues)}</div>`
        : `<div class="verdict ok">✅ Passes the rules: would claim ${preview.result.claimArea.toFixed(2)} km² (${escapeHtml(preview.result.type)}${credited})</div>`;
    const blockers = check.blockers.length ? `<div class="verdict warn"><b>Can't be claimed:</b>${list(check.blockers)}</div>` : '';
    const canClaim = check.rulesIssues.length === 0 && check.blockers.length === 0;

    gpxResult.innerHTML = `
        <h4>📄 ${escapeHtml(upload.name || upload.fileName)}</h4>
        <dl class="detail-fields">
            <dt>Recorded</dt><dd>${upload.times ? escapeHtml(new Date(upload.times[0]).toLocaleString()) : 'unknown (no timestamps)'}</dd>
            <dt>Distance</dt><dd>${st.distanceKm.toFixed(2)} km</dd>
            <dt>Duration</dt><dd>${st.durationS != null ? QuestEngine.formatDuration(st.durationS * 1000) : '-'}</dd>
            <dt>GPS points</dt><dd>${st.points}</dd>
            <dt>Largest gap</dt><dd>${st.largestGapS != null ? `${st.largestGapS}s${st.gapsOver60s ? ` (${st.gapsOver60s} gap${st.gapsOver60s === 1 ? '' : 's'} over 1 min)` : ''}` : '-'}</dd>
            <dt>Top speed</dt><dd>${check.maxSpeedMph != null ? `${check.maxSpeedMph.toFixed(1)} mph (1-min average)` : '-'}</dd>
            <dt>Loops found</dt><dd>${check.loops}${check.loops ? ` (${check.loopPerimeterKm.toFixed(2)} km around, minimum ${RULES.MIN_PERIMETER_KM} km; ${check.enclosedKm2.toFixed(2)} km² covered)` : ''}</dd>
            <dt>End to start</dt><dd>${st.endToStartM} m</dd>
        </dl>
        ${rules}
        ${blockers}
        <button data-gpx="claim" class="finish" ${canClaim ? '' : 'disabled'}>Claim territory</button>
        <button data-gpx="map" class="small secondary mobile-only">View on map</button>
        <button data-gpx="clear" class="small secondary">Clear</button>`;
    gpxResult.hidden = false;
}

// Route in orange, start green, finish dark; the territory it would make dashed
function drawGpx() {
    gpxLayer.clearLayers();
    const { points, check } = gpxUpload;
    const line = L.polyline(points, { color: '#f97316', weight: 4, opacity: 0.85 }).addTo(gpxLayer);
    L.circleMarker(points[0], { radius: 6, color: '#16a34a', fillOpacity: 1 }).bindTooltip('Start').addTo(gpxLayer);
    L.circleMarker(points[points.length - 1], { radius: 6, color: '#111827', fillOpacity: 1 }).bindTooltip('Finish').addTo(gpxLayer);
    if (check.preview) {
        L.geoJSON(check.preview.result.feature, { style: { color: '#f97316', dashArray: '6 4', weight: 2, fillOpacity: 0.15 } }).addTo(gpxLayer);
    }
    // Keep the route clear of the banner (top) and, on desktop, the side panel (right)
    const bannerBottom = $('statsBanner').getBoundingClientRect().bottom;
    map.fitBounds(line.getBounds(), {
        paddingTopLeft: [30, bannerBottom + 20],
        paddingBottomRight: [isMobile() ? 30 : panel.offsetWidth + 46, 30]
    });
}

function clearGpx() {
    gpxUpload = null;
    gpxLayer.clearLayers();
    gpxResult.hidden = true;
    gpxResult.innerHTML = '';
}

gpxResult.addEventListener('click', async (e) => {
    const action = e.target.dataset.gpx;
    if (action === 'clear') clearGpx();
    if (action === 'map') closeMenu();
    if (action === 'claim') await claimGpx(e.target);
});

function claimGpx(button) {
    const upload = gpxUpload;
    if (!upload) return;
    // Territories may have changed since the check
    upload.check = checkGpx(upload);
    if (upload.check.rulesIssues.length || upload.check.blockers.length) {
        renderGpxResult();
        return;
    }
    button.disabled = true;
    button.textContent = 'Submitting…';
    const userName = userNameInput.value.trim();
    savePlayer({ name: userName }).catch(error => console.error('Failed to save player:', error));

    // Session and route chunks in one batch, then mark it finished: the server makes the claim
    const ref = db.collection('sessions').doc();
    const batch = db.batch();
    const finishedAt = upload.times[upload.times.length - 1];
    batch.set(ref, {
        userId, userName, teamId: teamOf(userId), mode: 'gpx', status: 'recording',
        startedAt: upload.times[0], lastActivityAt: Date.now(), pointCount: upload.points.length,
        gpx: { name: upload.name, fileName: upload.fileName, trackId: upload.trackId },
        device: navigator.userAgent.slice(0, 200)
    });
    for (let start = 0, seq = 0; start < upload.points.length; start += 500, seq++) {
        const slice = upload.points.slice(start, start + 500);
        batch.set(ref.collection('chunks').doc(String(seq).padStart(6, '0')), {
            seq,
            lat: slice.map(p => p[0]),
            lng: slice.map(p => p[1]),
            t: upload.times.slice(start, start + 500)
        });
    }
    batch.commit().catch(error => showMessage('GPX upload failed: ' + error.message, 'error'));
    ref.update({ status: 'finished', finishedAt }).catch(error => console.error('Failed to finish GPX session:', error));
    watchSessionResult(ref);
    clearGpx();
}

// --- Map rendering ---

function renderTerritories() {
    territoryLayer.clearLayers();
    for (const t of allTerritories) {
        // Colour by the team the land was won for, so team territory reads as one block
        const color = getUserColor(t.teamId || t.userId);
        L.geoJSON(t.feature, {
            style: { color, fillColor: color, fillOpacity: 0.3, weight: 2 }
        }).bindPopup(`
            <span class="territory-type-badge ${t.type}">${t.type.charAt(0).toUpperCase() + t.type.slice(1)}</span>
            <b>${escapeHtml(playerName(t.userId))}</b><br>
            Area: ${t.area.toFixed(2)} km²<br>
            ${t.teamId ? `Won for: ${escapeHtml(teamName(t.teamId))}<br>` : ''}
            Claimed: ${new Date(t.createdAt).toLocaleString()}
        `).addTo(territoryLayer);
    }
}

// Quest elements on the map: flags, GPS markers (with their radius) and quest areas
function renderFlags() {
    flagLayer.clearLayers();
    flagMarkers.clear();
    const now = Date.now();
    for (const raw of quests) {
        const quest = QuestRules.normalize(raw);
        const status = QuestRules.status(quest, now);
        if (status === 'ended') continue;
        const when = status === 'active' ? 'live' : 'starts ' + new Date(quest.startsAt).toLocaleString();
        if (quest.map.area) {
            L.geoJSON(quest.map.area, { interactive: false, style: { color: '#1e40af', dashArray: '6 6', weight: 2, fillOpacity: 0.04 } }).addTo(flagLayer);
        }
        (quest.map.flags || []).forEach((flag, index) => {
            const holder = QuestEngine.flagHolder(flag, allTerritories);
            const marker = L.marker([flag.lat, flag.lng], {
                icon: L.divIcon({ className: 'flag-marker', html: '🚩', iconSize: [28, 28], iconAnchor: [8, 26] })
            }).bindPopup(`
                <b>${escapeHtml(quest.title)}</b><br>
                Flag ${index + 1} · ${when}<br>
                Held by: ${holder ? escapeHtml(competitorName(holder.key)) : 'nobody'}<br>
                <small>Enclose it in your territory to capture it.</small>
            `).addTo(flagLayer);
            flagMarkers.set(`${quest.id}:f${index}`, marker);
        });
        const reached = myMarkerIndexes(quest);
        (quest.map.markers || []).forEach((m, index) => {
            const radius = m.radiusM || 30;
            L.circle([m.lat, m.lng], { radius, interactive: false, color: '#7c3aed', weight: 2, fillOpacity: 0.12 }).addTo(flagLayer);
            const marker = L.marker([m.lat, m.lng], {
                icon: L.divIcon({ className: `quest-marker${reached.has(index) ? ' reached' : ''}`, html: reached.has(index) ? '✓' : String(index + 1), iconSize: [24, 24], iconAnchor: [12, 12] })
            }).bindPopup(`
                <b>${escapeHtml(quest.title)}</b><br>
                Marker ${index + 1}${m.name ? `: ${escapeHtml(m.name)}` : ''} · ${when}<br>
                ${reached.has(index) ? '✓ You have reached it' : `Pass within ${radius} m to reach it`}
                ${quest.rules.markerOrder === 'sequential' ? '<br><small>Markers count in order.</small>' : ''}
            `).addTo(flagLayer);
            flagMarkers.set(`${quest.id}:m${index}`, marker);
        });
    }
}

// Markers this player (or their team, in a team quest) has reached
function myMarkerIndexes(quest) {
    const mine = new Set();
    for (const e of questEvents) {
        if (e.questId !== quest.id || e.kind !== 'marker') continue;
        if (quest.participants === 'teams' ? (myTeamId() && e.teamId === myTeamId()) : e.userId === userId) mine.add(e.markerIndex);
    }
    return mine;
}

// --- Panel rendering ---

function isQuesting(player, now = Date.now()) {
    return Boolean(player.activeSince) && now - (player.lastActiveAt || 0) < PRESENCE_TIMEOUT_MS;
}

// Live stats banner: questors, questing now, leaders and your rank, plus the full ranks dropdown
function renderBanner() {
    const now = Date.now();
    const questing = Object.entries(players)
        .filter(([, p]) => isQuesting(p, now))
        .sort((a, b) => a[1].activeSince - b[1].activeSince);
    $('statQuestors').textContent = Object.keys(players).length;
    $('statQuesting').textContent = questing.length;
    $('questingList').innerHTML = questing.length === 0 ? '<div class="empty">Nobody is out right now</div>' : questing.map(([id, p]) => `
        <div class="leaderboard-item ${id === userId ? 'me' : ''}">
            <span>${escapeHtml(playerName(id))}${p.teamId ? ` · ${escapeHtml(teamName(p.teamId))}` : ''}</span>
            <span>${p.activeMode === 'click' ? 'test · ' : ''}${QuestEngine.formatDuration(now - p.activeSince)}</span>
        </div>
    `).join('');

    const leaders = TeamManager.getIndividualLeaderboard(allTerritories, Infinity);
    $('playerRanks').innerHTML = leaders.length === 0 ? '<div class="empty">No territories yet</div>' : leaders.slice(0, 20).map(entry => `
        <div class="leaderboard-item ${entry.playerId === userId ? 'me' : ''}">
            <span>${entry.rank}. ${escapeHtml(playerName(entry.playerId))}</span>
            <span>${entry.total.toFixed(2)} km²</span>
        </div>
    `).join('');
    $('statTopPlayer').textContent = leaders.length ? `${playerName(leaders[0].playerId)} · ${leaders[0].total.toFixed(1)} km²` : '-';
    const me = leaders.find(entry => entry.playerId === userId);
    const myPoints = Math.round((players[userId] && players[userId].questPoints) || 0);
    $('statYou').textContent = (me ? `#${me.rank} · ${me.total.toFixed(1)} km²` : 'no land yet') + (myPoints ? ` · ${myPoints} pts` : '');

    const board = teams
        .filter(t => t.name)
        .map(t => ({ ...t, score: t.score || 0, memberCount: Object.keys(players).filter(id => players[id].teamId === t.id).length }))
        .filter(t => t.memberCount > 0 || t.score !== 0)
        .sort((a, b) => b.score - a.score);
    $('teamRanks').innerHTML = board.length === 0 ? '<div class="empty">No team scores yet</div>' : board.slice(0, 20).map((t, i) => `
        <div class="leaderboard-item ${t.id === myTeamId() ? 'me' : ''}">
            <span>${i + 1}. ${escapeHtml(t.name)}${t.dissolved ? ' <small>dissolved</small>' : ` (${t.memberCount})`}</span>
            <span>${t.score.toFixed(2)} km²</span>
        </div>
    `).join('');
    $('statTopTeam').textContent = board.length ? `${board[0].name} · ${board[0].score.toFixed(1)} km²` : '-';

    // Quest points, with quests won / failed (kept by the server)
    const record = r => `${r.questsWon || 0}W · ${r.questsFailed || 0}F`;
    const questPlayers = Object.entries(players)
        .filter(([, p]) => p.questPoints || p.questsWon || p.questsFailed || p.questsCompleted)
        .sort((a, b) => (b[1].questPoints || 0) - (a[1].questPoints || 0)).slice(0, 20);
    $('questPlayerRanks').innerHTML = questPlayers.length === 0 ? '<div class="empty">No quest points yet</div>' : questPlayers.map(([id, p], i) => `
        <div class="leaderboard-item ${id === userId ? 'me' : ''}">
            <span>${i + 1}. ${escapeHtml(playerName(id))} <small>${record(p)}</small></span>
            <span>${Math.round(p.questPoints || 0)} pts</span>
        </div>
    `).join('');
    const questTeams = teams.filter(t => t.name && (t.questPoints || t.questsWon || t.questsFailed || t.questsCompleted))
        .sort((a, b) => (b.questPoints || 0) - (a.questPoints || 0)).slice(0, 20);
    $('questTeamRanks').innerHTML = questTeams.length === 0 ? '<div class="empty">No quest points yet</div>' : questTeams.map((t, i) => `
        <div class="leaderboard-item ${t.id === myTeamId() ? 'me' : ''}">
            <span>${i + 1}. ${escapeHtml(t.name)} <small>${record(t)}</small></span>
            <span>${Math.round(t.questPoints || 0)} pts</span>
        </div>
    `).join('');
}

const ranksToggle = $('ranksToggle');
ranksToggle.addEventListener('click', () => {
    const drop = $('ranksDrop');
    drop.hidden = !drop.hidden;
    ranksToggle.textContent = drop.hidden ? 'Ranks ▾' : 'Ranks ▴';
    ranksToggle.setAttribute('aria-expanded', String(!drop.hidden));
});

// Best effort: clear "questing now" if the page is closed mid-activity (the timeout covers the rest)
window.addEventListener('pagehide', () => {
    if (active && userId) savePlayer({ activeSince: null, lastActiveAt: Date.now() });
});

function renderMyStats() {
    const mine = allTerritories.filter(t => t.userId === userId);
    $('myLand').textContent = mine.reduce((sum, t) => sum + t.area, 0).toFixed(2);
    $('myTerritories').textContent = mine.length;
    $('myDistance').textContent = activities
        .filter(a => a.userId === userId && a.counted)
        .reduce((sum, a) => sum + (a.distanceKm || 0), 0)
        .toFixed(1);
    const team = teams.find(t => t.id === myTeamId());
    $('myTeamScore').textContent = team ? (team.score || 0).toFixed(2) : '-';
    const me = players[userId] || {};
    $('myQuestPoints').textContent = Math.round(me.questPoints || 0);
    $('myQuestRecord').textContent = `${me.questsWon || 0} / ${me.questsFailed || 0}`;
}

function renderQuests() {
    const now = Date.now();
    const order = { active: 0, upcoming: 1, ended: 2 };
    const visible = quests
        .filter(q => QUEST_METRICS[QuestRules.normalize(q).metric])
        .map(q => ({ quest: q, status: QuestRules.status(q, now) }))
        .filter(({ quest, status }) => status !== 'ended' || now - quest.endsAt < 30 * DAY)
        .sort((a, b) => order[a.status] - order[b.status] ||
            (a.status === 'ended' ? b.quest.endsAt - a.quest.endsAt : a.quest.endsAt - b.quest.endsAt));

    const activeCount = visible.filter(v => v.status === 'active').length;
    $('questBadge').textContent = activeCount || '';
    questList.innerHTML = visible.length === 0
        ? '<div class="empty">No quests right now. Check back soon.</div>'
        : visible.map(({ quest, status }) => questCard(quest, status, now)).join('');
}

function questRecords() {
    return { activities, ledger, questEvents, entries, territories: allTerritories };
}

// Quest wording comes from the engine, so the admin quest builder's preview matches these cards
const formatQuestValue = (quest, value) => QuestRules.formatValue(quest, value);

function questChips(quest) {
    return QuestRules.ruleChips(quest, { paymentsEnabled })
        .map(chip => `<span class="chip-rule">${escapeHtml(chip)}</span>`).join('');
}

function questCard(raw, status, now) {
    const quest = QuestRules.normalize(raw);
    const metric = QUEST_METRICS[quest.metric];
    const target = QuestRules.target(quest);
    const timing = status === 'active' ? `Live · ${QuestEngine.formatDuration(quest.endsAt - now)} left`
        : status === 'upcoming' ? `Starts in ${QuestEngine.formatDuration(quest.startsAt - now)}`
        : `Ended ${new Date(quest.endsAt).toLocaleDateString()}`;

    // The server's standings are authoritative (and final once the quest is settled);
    // until its first run, work them out here from the same records
    const saved = raw.final || raw.live;
    const standings = status === 'upcoming' ? []
        : saved && saved.standings ? saved.standings
        : QuestRules.standings(quest, questRecords(), now, { paymentsEnabled });

    const doneMark = (row) => quest.goal.kind !== 'leaderboard' && row.completed
        ? ` ✓${row.timeMs != null ? ` ${QuestEngine.formatDuration(row.timeMs)}` : ''}` : '';
    const top = standings.slice(0, 5).map(row => `
        <li class="${isMine(row.key) ? 'me' : ''}">${escapeHtml(competitorName(row.key))}<span>${formatQuestValue(quest, row.value)}${doneMark(row)}</span></li>
    `).join('');

    // Your progress
    const mine = standings.find(row => isMine(row.key));
    let you = '';
    if (mine && target) {
        const pct = Math.round(Math.min(1, mine.value / target) * 100);
        you = `
            <div class="progress"><div style="width: ${pct}%"></div></div>
            <div class="quest-you">${mine.completed ? `✓ Completed${mine.timeMs != null ? ` in ${QuestEngine.formatDuration(mine.timeMs)}` : ''}` : `You: ${QuestRules.progressText(quest, mine.value, target)}`}</div>`;
    } else if (mine && mine.rank > 5) {
        you = `<div class="quest-you">You: #${mine.rank} · ${formatQuestValue(quest, mine.value)}</div>`;
    }

    // Outcome once it's over
    let result = '';
    if (status === 'ended' && standings.length) {
        result = `<div class="quest-winner">🏆 ${escapeHtml(competitorName(standings[0].key))} wins</div>`;
        const outcome = QuestRules.outcomes(quest, standings, quest.endsAt + QUEST_SETTLE_GRACE_MS + 1).find(o => isMine(o.key));
        if (outcome) result += `<div class="quest-you">Your result: ${{ won: '🏆 Won', completed: '✓ Completed', failed: '✗ Failed' }[outcome.outcome]}</div>`;
    }

    // Entering
    const myEntry = entries.find(e => e.questId === quest.id && e.userId === userId && e.status === 'active');
    let entry = '';
    if (quest.entry.required && status !== 'ended') {
        entry = myEntry
            ? `<div class="quest-meta">✓ You entered ${escapeHtml(new Date(myEntry.enteredAt).toLocaleString())}</div>
               <button class="small secondary" data-withdraw="${quest.id}">Withdraw</button>`
            : `<button class="small start" data-enter="${quest.id}">Enter quest</button>`;
    }

    // Flags and markers, with links to show them on the map
    const flags = (quest.map.flags || []).map((flag, index) => {
        const holder = QuestEngine.flagHolder(flag, allTerritories);
        const link = status === 'ended' ? '' : ` · <a href="#" data-show="${quest.id}:f${index}">show</a>`;
        return `<div class="quest-meta">🚩 Flag ${index + 1}: ${holder ? escapeHtml(competitorName(holder.key)) : 'unclaimed'}${link}</div>`;
    }).join('');
    const teamless = quest.participants === 'teams' && !myTeamId() && status !== 'ended'
        ? '<div class="quest-meta team-needed">👥 Team quest: <a href="#" data-goto-team>join or create a team</a> to take part</div>' : '';
    const markerCount = (quest.map.markers || []).length;
    const markers = markerCount && status !== 'ended'
        ? `<div class="quest-meta">📍 ${myMarkerIndexes(quest).size} of ${markerCount} markers reached · <a href="#" data-show="${quest.id}:m0">show</a></div>`
        : '';

    return `
        <div class="quest-card ${status}">
            <div class="quest-meta">${timing} · ${escapeHtml(metric.label)}</div>
            <h4>${escapeHtml(quest.title)}</h4>
            ${quest.description ? `<p>${escapeHtml(quest.description)}</p>` : ''}
            <div class="quest-goal">${escapeHtml(QuestRules.describeGoal(quest))}</div>
            <div class="quest-chips">${questChips(quest)}</div>
            ${teamless}
            ${flags}${markers}
            ${you}
            ${top ? `<ol>${top}</ol>` : status !== 'upcoming' ? '<div class="quest-meta">No scores yet</div>' : ''}
            ${result}
            ${entry}
        </div>`;
}

// Quest entry goes through the server (it records the time and checks the rules)
function callServer(name, data) {
    return firebase.app().functions('us-central1').httpsCallable(name)(data);
}

questList.addEventListener('click', async (e) => {
    if (e.target.closest('[data-goto-team]')) {
        e.preventDefault();
        goToTeamPage();
        return;
    }
    const target = e.target.closest('[data-show], [data-enter], [data-withdraw]');
    if (!target) return;
    e.preventDefault();
    if (target.dataset.show) {
        const marker = flagMarkers.get(target.dataset.show);
        if (marker) {
            map.setView(marker.getLatLng(), Math.max(map.getZoom(), 15));
            marker.openPopup();
            if (isMobile()) closeMenu();
        }
        return;
    }
    const questId = target.dataset.enter || target.dataset.withdraw;
    const entering = Boolean(target.dataset.enter);
    target.disabled = true;
    target.textContent = entering ? 'Entering…' : 'Withdrawing…';
    try {
        await callServer(entering ? 'enterQuest' : 'withdrawQuest', { questId });
        showToast(entering ? "You're in! Activities from now on count for this quest." : 'You have withdrawn from the quest.', 'quests');
    } catch (error) {
        if (error.details && error.details.reason === 'needs-team') {
            // Team quest without a team: pick one, then they're entered automatically
            pendingQuestEntry = questId;
            goToTeamPage();
            showToast('This is a team quest: join or create a team and you\'ll be entered automatically.', 'team');
            target.disabled = false;
            target.textContent = 'Enter quest';
            return;
        }
        showToast((entering ? 'Could not enter: ' : 'Could not withdraw: ') + error.message, 'quests');
        target.disabled = false;
        target.textContent = entering ? 'Enter quest' : 'Withdraw';
    }
});

// --- Teams: team line on Play, and the Team page ---
// Membership changes go through the server (teamAction); whoever creates a team is its captain.

const teamPage = $('teamPage');

function captainOf(team) {
    return team ? (team.captainId || team.founder || null) : null;
}

function myTeam() {
    return teams.find(t => t.id === myTeamId() && !t.dissolved) || null;
}

function goToTeamPage() {
    if (isMobile()) openMenu('team');
    else showTab('team');
}

function renderTeamLine() {
    const team = myTeam();
    $('teamLine').innerHTML = team
        ? `Team: <b>${escapeHtml(team.name)}</b>${captainOf(team) === userId ? ' 👑 captain' : ''} · <a href="#" data-goto-team>Team page</a>`
        : `No team · <a href="#" data-goto-team>Join or create a team</a>`;
}

$('teamLine').addEventListener('click', (e) => {
    if (!e.target.closest('[data-goto-team]')) return;
    e.preventDefault();
    goToTeamPage();
});

// Pop up new invitations once per device
function announceInvites() {
    const seen = Number(storageGet('tc.invitesSeen')) || 0;
    const fresh = invites.filter(i => i.toUserId === userId && i.status === 'pending' && i.createdAt > seen)
        .sort((a, b) => b.createdAt - a.createdAt);
    if (fresh.length) showToast(`👥 ${fresh[0].fromName || 'A captain'} invited you to join ${fresh[0].teamName}. Open the Team tab to answer.`, 'team');
    storageSet('tc.invitesSeen', String(Math.max(seen, ...invites.map(i => i.createdAt || 0))));
}

function landHeld(id) {
    return allTerritories.filter(t => t.userId === id).reduce((sum, t) => sum + t.area, 0);
}

let lastTeamPageHtml = '';

function renderTeamPage() {
    if (!teamPage) return;
    // Don't redraw under someone who is typing in a team form
    if (teamPage.contains(document.activeElement) && ['INPUT', 'SELECT'].includes(document.activeElement.tagName)) return;
    const myInvites = invites.filter(i => i.toUserId === userId && i.status === 'pending');
    $('teamBadge').textContent = myInvites.length || '';
    const team = myTeam();
    const html = team ? teamView(team) : noTeamView(myInvites);
    if (html === lastTeamPageHtml) return;
    lastTeamPageHtml = html;
    // Keep what the player has chosen or typed in the forms (phones blur a select once it's picked)
    const kept = [...teamPage.querySelectorAll('input[id], select[id]')].map(el => [el.id, el.value]);
    teamPage.innerHTML = html;
    for (const [id, value] of kept) {
        const el = $(id);
        if (el && teamPage.contains(el) && [...(el.options || [{ value }])].some(o => o.value === value)) el.value = value;
    }
}

function noTeamView(myInvites) {
    const quest = pendingQuestEntry && quests.find(q => q.id === pendingQuestEntry);
    const open = teams.filter(t => t.name && !t.dissolved)
        .map(t => ({ ...t, members: Object.values(players).filter(p => p.teamId === t.id).length }))
        .sort((a, b) => b.members - a.members);
    return `
        ${quest ? `<div class="notice">Join or create a team to enter <b>${escapeHtml(quest.title)}</b>. You'll be entered automatically.</div>` : ''}
        ${myInvites.length ? `<h3>Invitations</h3>${myInvites.map(i => `
            <div class="team-row">
                <span><b>${escapeHtml(i.teamName)}</b><br><small>Invited by ${escapeHtml(i.fromName || 'the captain')}</small></span>
                <span><button class="small start" data-team-action="respond" data-invite="${i.id}" data-accept="1">Join</button>
                <button class="small secondary" data-team-action="respond" data-invite="${i.id}">Decline</button></span>
            </div>`).join('')}` : ''}
        <h3>You're not in a team</h3>
        <p class="quest-meta">Teams share territory credit, compete in team quests and protect each other's land.</p>
        <h3>Teams</h3>
        ${open.length ? open.map(t => `
            <div class="team-row">
                <span><b>${escapeHtml(t.name)}</b><br><small>${t.members} member${t.members === 1 ? '' : 's'} · captain ${escapeHtml(playerName(captainOf(t)))} · ${(t.score || 0).toFixed(1)} km² won</small></span>
                <span>${t.joinPolicy === 'invite' ? '<small>Invite only</small>' : `<button class="small start" data-team-action="join" data-team="${t.id}">Join</button>`}</span>
            </div>`).join('') : '<div class="empty">No teams yet. Start one!</div>'}
        <h3>Create a team</h3>
        <form id="createTeamForm">
            <input type="text" id="newTeamName" placeholder="Team name" maxlength="50" />
            <select id="newTeamPolicy">
                <option value="open">Open: anyone can join</option>
                <option value="invite">Invite only</option>
            </select>
            <button type="submit" class="small finish">Create team</button>
        </form>
        <p class="quest-meta">You'll be the captain: you can invite and remove members, hand over the captaincy and dissolve the team.</p>`;
}

function teamView(team) {
    const now = Date.now();
    const captainId = captainOf(team);
    const amCaptain = captainId === userId;
    const members = Object.entries(players).filter(([, p]) => p.teamId === team.id)
        .sort((a, b) => (b[0] === captainId) - (a[0] === captainId) || landHeld(b[0]) - landHeld(a[0]));
    const heldNow = members.reduce((sum, [id]) => sum + landHeld(id), 0);

    const memberRows = members.map(([id, p]) => `
        <div class="team-row ${id === userId ? 'me' : ''}">
            <span>${isQuesting(p, now) ? '<span class="live-dot" title="Questing now"></span>' : ''}<b>${escapeHtml(playerName(id))}</b>${id === captainId ? ' 👑' : ''}
                <br><small>${landHeld(id).toFixed(2)} km² held · ${Math.round(p.questPoints || 0)} quest pts · ${p.questsWon || 0}W ${p.questsFailed || 0}F</small></span>
            <span>${amCaptain && id !== userId ? `
                <button class="small secondary" data-team-action="makeCaptain" data-user="${id}">Make captain</button>
                <button class="small cancel" data-team-action="remove" data-user="${id}">Remove</button>` : ''}</span>
        </div>`).join('');

    // Team quests: our progress, and which members are taking part
    const teamQuests = quests.map(raw => ({ raw, quest: QuestRules.normalize(raw), status: QuestRules.status(raw, now) }))
        .filter(({ quest, status }) => quest.participants === 'teams' && QUEST_METRICS[quest.metric] && (status !== 'ended' || now - quest.endsAt < 7 * DAY))
        .sort((a, b) => a.quest.endsAt - b.quest.endsAt);
    const questRows = teamQuests.map(({ raw, quest, status }) => {
        const standings = status === 'upcoming' ? [] : QuestRules.standings(quest, questRecords(), now, { paymentsEnabled });
        const row = standings.find(r => r.key === `team:${team.id}`);
        const target = QuestRules.target(quest);
        const contributors = row ? Object.entries(row.contributors).sort((a, b) => b[1].value - a[1].value) : [];
        const entered = entries.filter(e => e.questId === quest.id && e.status === 'active' && players[e.userId] && players[e.userId].teamId === team.id);
        const myEntry = entered.find(e => e.userId === userId);
        const timing = status === 'active' ? `${QuestRules.formatDuration(quest.endsAt - now)} left`
            : status === 'upcoming' ? `starts in ${QuestRules.formatDuration(quest.startsAt - now)}` : 'ended';
        return `
            <div class="quest-card ${status}">
                <div class="quest-meta">${timing} · ${escapeHtml(QUEST_METRICS[quest.metric].label)}</div>
                <h4>${escapeHtml(quest.title)}</h4>
                <div class="quest-goal">${escapeHtml(QuestRules.describeGoal(quest))}</div>
                ${row && target ? `<div class="progress"><div style="width: ${Math.round(Math.min(1, row.value / target) * 100)}%"></div></div>` : ''}
                <div class="quest-you">${row ? `${row.completed ? '✓ Completed · ' : ''}Team: ${target ? QuestRules.progressText(quest, row.value, target) : QuestRules.formatValue(quest, row.value)} · #${row.rank}` : status === 'upcoming' ? 'Not started yet' : 'No score yet'}</div>
                ${contributors.length ? `<div class="quest-meta">Taking part:</div><ul class="contributors">${contributors.map(([pid, c]) => `<li>${escapeHtml(playerName(pid))}<span>${QuestRules.formatValue(quest, c.value)}</span></li>`).join('')}</ul>` : ''}
                ${quest.entry.required ? `<div class="quest-meta">${entered.length} of ${members.length} members entered</div>
                    ${status !== 'ended' && !myEntry ? `<button class="small start" data-enter="${quest.id}">Enter quest</button>` : ''}` : ''}
            </div>`;
    }).join('');

    // Captain tools
    const outsiders = Object.entries(players).filter(([id, p]) => p.teamId !== team.id)
        .map(([id, p]) => [id, { ...p, name: playerName(id) }]).sort((a, b) => a[1].name.localeCompare(b[1].name));
    const sentInvites = invites.filter(i => i.teamId === team.id && i.status === 'pending');
    const captainTools = amCaptain ? `
        <h3>Captain tools</h3>
        <form id="inviteForm" class="inline-row">
            <select id="inviteWho"><option value="">Invite a player…</option>${outsiders.map(([id, p]) => `<option value="${id}">${escapeHtml(p.name)}${p.teamId ? ` (in ${escapeHtml(teamName(p.teamId))})` : ''}</option>`).join('')}</select>
            <button type="submit" class="small finish">Invite</button>
        </form>
        ${sentInvites.length ? `<div class="quest-meta">Waiting for an answer:</div>${sentInvites.map(i => `
            <div class="team-row"><span>${escapeHtml(playerName(i.toUserId))}</span><span><button class="small secondary" data-team-action="cancelInvite" data-invite="${i.id}">Cancel</button></span></div>`).join('')}` : ''}
        <label class="field">Who can join
            <select id="teamPolicy">
                <option value="open" ${team.joinPolicy !== 'invite' ? 'selected' : ''}>Anyone (open team)</option>
                <option value="invite" ${team.joinPolicy === 'invite' ? 'selected' : ''}>Invited players only</option>
            </select>
        </label>
        <button class="small cancel" data-team-action="dissolve">Dissolve team</button>
        ${members.length > 1 ? '<p class="quest-meta">To leave, make another member captain first.</p>' : '<button class="small secondary" data-team-action="leave">Leave (dissolves the team)</button>'}`
        : '<button class="small secondary" data-team-action="leave">Leave team</button>';

    return `
        <h3>${escapeHtml(team.name)}</h3>
        <div class="quest-meta">Captain ${escapeHtml(playerName(captainId))} · ${team.joinPolicy === 'invite' ? 'invite only' : 'open team'} · ${members.length} member${members.length === 1 ? '' : 's'}</div>
        <div class="my-stats">
            <div class="stat"><div class="value">${(team.score || 0).toFixed(2)}</div><div class="label">Land won (km²)</div></div>
            <div class="stat"><div class="value">${heldNow.toFixed(2)}</div><div class="label">Members' land now (km²)</div></div>
            <div class="stat"><div class="value">${Math.round(team.questPoints || 0)}</div><div class="label">Quest points</div></div>
            <div class="stat"><div class="value">${team.questsWon || 0} / ${team.questsFailed || 0}</div><div class="label">Quests won / failed</div></div>
        </div>
        <h3>Members</h3>
        ${memberRows}
        <h3>Team quests</h3>
        ${questRows || '<div class="empty">No team quests right now</div>'}
        ${captainTools}`;
}

// Team actions go through the server, then the page updates from the database
async function teamAction(payload, confirmText) {
    if (confirmText && !confirm(confirmText)) return false;
    try {
        await callServer('teamAction', payload);
        const team = myTeam();
        const joined = payload.action === 'create' || payload.action === 'join' || (payload.action === 'respond' && payload.accept);
        if (joined && pendingQuestEntry) {
            const questId = pendingQuestEntry;
            pendingQuestEntry = null;
            try {
                await callServer('enterQuest', { questId });
                showToast("You're in a team and entered in the quest!", 'quests');
            } catch (error) {
                showToast('Joined the team, but could not enter the quest: ' + error.message, 'quests');
            }
        } else if (payload.action === 'create') {
            showToast(`Team created. You're the captain${team ? ` of ${team.name}` : ''}.`, 'team');
        }
        return true;
    } catch (error) {
        showToast(error.message, 'team');
        return false;
    }
}

teamPage.addEventListener('click', (e) => {
    if (e.target.closest('[data-enter]')) {
        // Entering from the Team page works like the Quests tab
        e.preventDefault();
        const button = e.target.closest('[data-enter]');
        button.disabled = true;
        callServer('enterQuest', { questId: button.dataset.enter })
            .then(() => showToast("You're in! Activities from now on count for this quest.", 'team'))
            .catch(error => { showToast('Could not enter: ' + error.message, 'team'); button.disabled = false; });
        return;
    }
    const button = e.target.closest('[data-team-action]');
    if (!button) return;
    const { teamAction: action, team, user, invite, accept } = button.dataset;
    const name = user ? playerName(user) : '';
    const confirms = {
        remove: `Remove ${name} from the team?`,
        makeCaptain: `Make ${name} captain? You'll stay in the team as a member.`,
        dissolve: 'Dissolve the team? Everyone will be removed. Its history (land won, points) is kept.',
        leave: myTeam() && captainOf(myTeam()) === userId ? 'Leave and dissolve the team?' : 'Leave the team?'
    };
    button.disabled = true;
    teamAction({ action, teamId: team, userId: user, inviteId: invite, accept: Boolean(accept) }, confirms[action])
        .finally(() => { button.disabled = false; });
});

teamPage.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.id === 'createTeamForm') {
        const name = $('newTeamName').value.trim();
        const check = TeamManager.validateTeamName(name);
        if (!check.valid) return showToast(check.error, 'team');
        teamAction({ action: 'create', name, joinPolicy: $('newTeamPolicy').value });
        $('newTeamName').blur();
    }
    if (e.target.id === 'inviteForm') {
        const who = $('inviteWho').value;
        if (!who) return showToast('Choose a player to invite first', 'team');
        const button = e.target.querySelector('button[type="submit"]');
        button.disabled = true;
        teamAction({ action: 'invite', toUserId: who })
            .then((ok) => { if (ok) showToast(`Invitation sent to ${playerName(who)}`, 'team'); })
            .finally(() => { button.disabled = false; });
        $('inviteWho').blur();
    }
});

teamPage.addEventListener('change', (e) => {
    if (e.target.id === 'teamPolicy') {
        teamAction({ action: 'setPolicy', joinPolicy: e.target.value });
        e.target.blur();
    }
});

// --- Game settings: organisers change them on admin.html, every player gets them live ---

const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;

function applySettings(settings) {
    const km = Number(settings && settings.minPerimeterKm);
    RULES.MIN_PERIMETER_KM = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
    paymentsEnabled = Boolean(settings && settings.paymentsEnabled);
    document.querySelectorAll('.rule-min-perimeter').forEach(el => el.textContent = RULES.MIN_PERIMETER_KM);
}

applySettings(null);

applyLayout();
