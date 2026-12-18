/**
 * Patch Quest app: login, recording, claims, teams, ranks and quests.
 * The app is a front end over three engines (see services.js): identity (players, teams), quests
 * and territory (the game). It never reads or writes the database except through them.
 */

import * as appLog from './app-log.js';   // first, so the log covers startup
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import * as turf from '@turf/turf';
import './styles.css';

import { QUEST_METRICS, QUEST_SETTLE_GRACE_MS, QuestRules, StepRules, CAPTAIN_QUEST_METRICS, captainQuestsAllowed, captainQuestsMode } from '@questconquer/quest-engine';
import { RULES, TerritoryLib, ConflictResolver, MIN_LEFTOVER_KM2, GPX, flagHolder, landLeaderboard, routeText,
    DEFAULT_CATEGORIES, activityCategories, categoryOf, minLoopKmOf, categoryFromStrava, categoryFromGpxType, RUNOFF_KINDS } from '@questconquer/territory';
import { captainOf, validateTeamName, displayName, maxTeamSize, DEFAULT_MAX_TEAM_SIZE, PRESENCE_TIMEOUT_MS, ZONE_RADIUS_M } from '@questconquer/identity';
import { createServices } from './services.js';
import { addBaseMap } from './base-map.js';
import { isNative, watchLocation, openExternal, recorderStatus, recordedReadings, clearRecorder, devicePlatform, batteryStatus, openBatterySettings, saveFile } from './native.js';
import { SITE_URL, STRAVA_ENABLED } from './firebase-config.js';
import { startProfile } from './profile-page.js';
import { startEngineUi } from './identity-engine.js';
import { tapestryHtml } from './patches-view.js';
import { hatchPattern, assignHatches, hatchSwatch } from './hatching.js';

const { db, identity, quests: questClient, territory: territoryClient, audit, strava, identityEngine } = createServices({ offline: true });

// The Profile tab and players' profile cards (profile-page.js)
const profile = startProfile({
    identity,
    isNative,
    userId: () => userId,
    players: () => players,
    teamOf: id => teamOf(id),
    patchesOf: (ownerType, id) => allPatches.filter(p => p.ownerType === ownerType && p.ownerId === id),
    drawZone: () => drawZone(),
    zonesChanged: (zones) => {
        myZones = zones;
        invalidate('map');
    }
});

// Initialize map
const map = L.map('map').setView([41.0926, -73.9182], 13); // Default to Nyack, NY
// The background map: OpenFreeMap's vector map (base-map.js)
addBaseMap(map);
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
let gpsWatch = null;       // the GPS watch (native.js watchLocation): { poll, stop }
let deviceId = null;       // this device, registered to the player (identity device-key.js)
let sessionInfo = null;    // { startedAt, mode } as stored on the current session: what its signature covers
let categories = DEFAULT_CATEGORIES;   // activity categories and their speed limits (organisers' settings)
let category = null;       // the category chosen for the current or next activity (remembered on this device)
let startTime = null;
let clockInterval = null;
let heartbeatInterval = null;
let userId = null;
let allTerritories = [];         // [{ id, userId, teamId, area, type, timestamp, feature }]
let myPrivateLand = [];          // [{ id, area, feature }] this player's land in their privacy zones (only they see it)
let myZones = [];                // [{ lat, lng, radiusM, label }] this player's privacy zones
let allPatches = [];             // every player's and team's patches (they're public)
let patchesLoaded = false;
let summarySince;                // the player's previous visit (from check-in), for "since your last visit"
let ledgerLoaded = false;
let summaryShown = false;
let stepsLoaded = false;          // the player's steps progress is in (for "Since your last visit")
let runoffs = [];                // runoffs this player is in (only they and their rivals can read them)
let presence = {};               // userId -> { activeSince, activeMode, lastActiveAt }: players out now who chose to be shown to this player
let questingCount = 0;           // how many players are out now, shown by name or not
let presenceTeam;                // the team the presence subscription was made for
let stopPresence = null;
let players = {};                // userId -> { name, teamId }
let teams = [];                  // [{ id, name, founder, score }]
let quests = [];                 // [{ id, title, description, type, startsAt, endsAt, includeTestMode, flags }]
let ledger = [];                 // [{ teamId, userId, delta, reason, timestamp }]
let activities = [];             // [{ userId, teamId, mode, distanceKm, counted, timestamp }]
let questEvents = [];
let highlightMine = false;        // Profile → Highlight my claims (this device): own land and routes stand out
let myRoutes = null;              // the routes that claimed the player's land, loaded when highlighting
let myRoutesLoading = false;
let mySteps = [];                // steps quests: the player's and their team's progress (what's open, revealed)
let stepsWatch = { team: undefined, stop: () => {} };
let entries = [];
let invites = [];                // team invitations (written by the server's teamAction)
let pendingQuestEntry = null;     // team quest to enter once the player has a team                // quest entries (written by the server's enterQuest / withdrawQuest)
let teamLimit = DEFAULT_MAX_TEAM_SIZE;   // game setting: players per team
let gameSettings = {};                   // settings/game (e.g. whether captains build team quests)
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

// --- Recording trace: what the app did during an activity, step by step ---
// Part of the app's sealed log on the device (app-log.js), sent only when the player sends their
// logs from Help
const trace = appLog.trace;
const endTrace = appLog.endActivity;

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
const bannerStartLabel = $('bannerStartLabel');
const bannerStartTime = $('bannerStartTime');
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

// iPhones move the page up to keep a text box above the keyboard and don't always move it back,
// leaving the app shifted on the screen. The page itself never scrolls (everything on it is fixed
// in place), so put it back once typing ends.
document.addEventListener('focusout', () => {
    setTimeout(() => {
        const typing = document.activeElement && document.activeElement.matches('input, select, textarea');
        if (!typing && (window.scrollX || window.scrollY)) window.scrollTo(0, 0);
    }, 100);
});

// Keep the menu, toast, dropdown and zoom buttons just below the banner, whatever its height
new ResizeObserver(() => {
    document.documentElement.style.setProperty('--banner-bottom', `${$('statsBanner').getBoundingClientRect().bottom}px`);
}).observe($('statsBanner'));

function playerName(id) {
    if (players[id] && players[id].name) return players[id].name;
    // Players who haven't set a name yet get a short tag, so two of them can be told apart
    return displayName(null, id);
}

function teamName(id) {
    return (teams.find(t => t.id === id) || {}).name || 'Unknown team';
}

// Quest competitor keys are 'team:<id>' or 'player:<id>'
function competitorName(key) {
    if (key === 'former') return 'Former player';   // someone who deleted their account
    const [kind, id] = key.split(':');
    return kind === 'team' ? teamName(id) : playerName(id);
}

function isMine(key) {
    return key === `player:${userId}` || (myTeamId() !== '' && key === `team:${myTeamId()}`);
}

// --- Rendering is batched: data listeners mark what changed ---

const dirty = new Set();
let renderQueued = false;

// --- Startup timings: how long after the page opened each step happened (once each, in the console) ---

let territoriesFrom = null;      // where the land last came from: 'phone copy' or 'server'
const startupLogged = new Set();
function startupLog(step) {
    if (startupLogged.has(step)) return;
    startupLogged.add(step);
    console.log(`[startup] ${step}: ${Math.round(performance.now())} ms`);
}

function invalidate(...parts) {
    parts.forEach(part => dirty.add(part));
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        const parts = new Set(dirty);
        dirty.clear();
        if (parts.has('map')) {
            renderTerritories();
            if (territoriesFrom) startupLog(`map drawn from ${territoriesFrom}`);
        }
        if (parts.has('flags')) renderFlags();
        if (parts.has('panel')) {
            renderRunoffs();
            renderTapestries();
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
    if (name === 'profile') profile.refresh();
}

// --- Login: Google, Apple or email/password ---
const authPanel = $('authPanel');
const authEmail = $('authEmail');
const authPassword = $('authPassword');
const authMessage = $('authMessage');
let dataLoaded = false;
let sessionsChecked = false;   // unfinished activities and the audit queue, once per visit, after the account check
let engineUi = null;   // passkey sign-in through Identity Engine (development only), set up below

// The sign-in listener starts the game, once per player
identity.onSignIn(enterGame, () => authPanel.classList.add('open'));

async function enterGame(user) {
    startupLog('signed in');
    authPanel.classList.remove('open');
    userId = user.uid;
    // The map loads straight away, from the phone's stored copy first, while the server checks the
    // account (that call can take seconds when the server has been idle). The database rules decide
    // what can be read, so a suspended player only sees the suspended panel over it.
    if (!dataLoaded) {
        dataLoaded = true;
        loadData();
    }
    // A suspended account sees why and can appeal; nothing else starts
    const account = await identity.account.status().catch(() => null);
    startupLog('account checked');
    if (account && account.suspended) {
        await stopGame();
        showSuspended(account);
        watchWhileSuspended();
        return;
    }
    $('suspendedPanel').classList.remove('open');
    watchAccount(user.uid);
    // A new account gives its zip code first (sign-ups may be open only in some areas)
    if (account && account.signingUp) {
        showSignup(user);
        return;
    }
    $('signupPanel').classList.remove('open');
    // The server's answer counts (an organiser can verify a testing account); without one, this
    // device's own view of the account, so the way to verify is never hidden by a failed check
    $('verifyBanner').hidden = account ? account.verified !== false : verifiedHere(user);
    $('verifyMessage').textContent = '';
    // This device signs every activity it records, so disputes can check which device it was
    identity.device.register(devicePlatform())
        .then((id) => { deviceId = id; })
        .catch(error => console.warn('Device not registered: activities will be unsigned', error));
    if (engineUi) engineUi.refresh();
    $('accountName').textContent = user.email || user.displayName || 'player';
    $('myUid').textContent = user.uid;
    console.log('Signed in with user ID:', userId);
    // Check in with the server: it records the sign-in (and keeps the account's email and real name
    // encrypted). Nicknames are public, so a real name is never used as one: new players, and anyone
    // whose nickname was their real name, are asked to choose one.
    userNameInput.value = '';
    summarySince = undefined;
    summaryShown = false;
    identity.checkIn().then(async ({ nicknameNeeded, previousVisitAt, zipNeeded }) => {
        summarySince = previousVisitAt || null;
        showChangesSince();
        const profile = await identity.profile.load(userId);
        if (profile && profile.name && !userNameInput.value) userNameInput.value = profile.name;
        if (nicknameNeeded) askForNickname();
        // Players from before zip codes are asked once per sign-in (one question at a time)
        else if (zipNeeded) askForZip(false);
    }).catch(error => console.error('Failed to check in:', error));
    loadStravaStatus().then(finishStravaConnect);
    audit.logKey().then(appLog.useLogKey).catch(error => console.warn('App logs stay in memory only (no key):', error));
    if (!sessionsChecked) {
        sessionsChecked = true;
        audit.flush(userId);
        checkUnfinishedSessions();
    }
}

// --- Zip codes: a new account gives one to sign up; anyone can change theirs (Profile) ---

let signupUser = null;

function showSignup(user) {
    signupUser = user;
    $('signupClosed').hidden = true;
    setMessage($('signupMessage'), '', '');
    $('signupPanel').classList.add('open');
    // The first check-in starts the sign-up on the server
    identity.checkIn().catch(error => console.error('Failed to check in:', error));
}

$('signupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button[type="submit"]');
    button.disabled = true;
    setMessage($('signupMessage'), '', '');
    try {
        await identity.setZip($('signupZip').value);
        $('signupPanel').classList.remove('open');
        enterGame(signupUser);
    } catch (error) {
        const closed = error.details && error.details.reason === 'area-not-open';
        $('signupClosed').hidden = !closed;
        if (!closed) setMessage($('signupMessage'), error.message, 'error');
    } finally {
        button.disabled = false;
    }
});

$('signupDeleteBtn').addEventListener('click', async () => {
    if (!confirm('Delete this account? You can sign up again later.')) return;
    try {
        await identity.deleteAccount();
        location.reload();
    } catch (error) {
        setMessage($('signupMessage'), error.message, 'error');
    }
});

$('signupSignOut').addEventListener('click', async (e) => {
    e.preventDefault();
    await identity.signOut();
    location.reload();
});

function askForZip(changing) {
    $('zipInput').value = '';
    setMessage($('zipMessage'), '', '');
    $('zipDialogText').textContent = changing
        ? 'Your new home zip code. You keep playing wherever you go, whatever it is.'
        : 'What\'s your home zip code? It\'s kept private, encrypted with your personal data, and you keep playing wherever you go, whatever it is.';
    $('zipLaterBtn').textContent = changing ? 'Cancel' : 'Not now';
    $('zipDialog').showModal();
}

$('zipChangeBtn').addEventListener('click', () => askForZip(true));
$('zipLaterBtn').addEventListener('click', () => $('zipDialog').close());
$('zipForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        await identity.setZip($('zipInput').value);
        $('zipDialog').close();
        showToast('Zip code saved', 'profile');
    } catch (error) {
        setMessage($('zipMessage'), error.message, 'error');
    }
});

// --- An account that isn't verified yet: the emailed link, and noticing it was used ---
// Google and Apple sign-ins count as verified; email accounts once their link has been used
function verifiedHere(user) {
    return user.emailVerified || user.providerData.some(p => p.providerId === 'google.com' || p.providerId === 'apple.com');
}
$('verifySendBtn').addEventListener('click', async () => {
    try {
        await identity.signIn.sendVerification();
        $('verifyMessage').textContent = 'Sent: check your email, including spam.';
    } catch (error) {
        $('verifyMessage').textContent = error.code === 'auth/too-many-requests' ? 'Sent recently: please wait a few minutes.' : error.message;
    }
});
$('verifyCheckBtn').addEventListener('click', async () => {
    try {
        await identity.signIn.refreshVerification();
        const account = await identity.account.status();
        $('verifyBanner').hidden = account.verified !== false;
        $('verifyMessage').textContent = account.verified === false ? 'Not verified yet: use the link in the email first.' : '';
    } catch (error) {
        $('verifyMessage').textContent = error.message;
    }
});

// --- Suspended or deleted while the game is open, on this device or another ---
// The server and the database rules refuse the account from that moment; this makes every open copy
// of the game stop at once too (as soon as it's online), instead of failing until its sign-in runs out

let accountWatch = null;
let gameStopped = false;

function watchAccount(uid) {
    if (accountWatch) return;
    accountWatch = identity.watchAccount(uid, {
        onSuspended: async () => {
            await stopGame();
            const account = await identity.account.status().catch(() => null);
            if (account && !account.suspended) return location.reload();
            // The details couldn't be fetched just now: the screen fills them in shortly
            showSuspended(account || { since: null, message: 'Your account has been suspended by the organisers.', appeals: [], appealsLeft: null });
            watchWhileSuspended(!account);
        },
        // Deleted on another device: nothing left to show
        onDeleted: async () => {
            await stopGame();
            await identity.signOut().catch(() => {});
            alert('This account has been deleted.');
            location.reload();
        }
    });
}

// Stop recording (the readings would be refused), close every live connection to the database and
// clear this device's copy of the game's data. Server calls (seeing why, appealing) still work
async function stopGame() {
    if (gameStopped) return;
    gameStopped = true;
    if (accountWatch) accountWatch();
    if (active || session) {
        await stopActivity();
        session = null;
        await clearRecorder();
        resetActivity();
    }
    try {
        await db.terminate();
        await db.clearPersistence();
    } catch (error) {
        // Another tab still has the copy open; it clears it when it stops too
        console.warn('The device copy stays until the other tabs close:', error.message);
    }
}

// The suspended screen checks again when it's back on screen and every couple of minutes: an
// organiser's reply shows, and when the suspension is lifted the game starts again
let suspendedWatch = null;
function watchWhileSuspended(soon = false) {
    if (suspendedWatch) return;
    const check = async () => {
        if (document.hidden) return;
        const account = await identity.account.status().catch(() => null);
        if (!account) return;
        if (!account.suspended) location.reload();
        else if (!$('appealForm').contains(document.activeElement)) showSuspended(account);
    };
    suspendedWatch = setInterval(check, 2 * 60e3);
    document.addEventListener('visibilitychange', check);
    if (soon) setTimeout(check, 5000);
}

// --- A suspended account: the organisers' message, the appeals so far, and an appeal box ---

const APPEAL_STATUS = { pending: 'Waiting for a reply', rejected: 'Not upheld', accepted: 'Upheld' };

function showSuspended(account) {
    $('suspendedSince').textContent = account.since ? `Since ${new Date(account.since).toLocaleString()}` : '';
    $('suspendedMessage').textContent = account.message;
    $('appealHistory').innerHTML = account.appeals.map((a, i) => `
        <div class="appeal-entry">
            <div class="quest-meta">Appeal ${i + 1} · ${escapeHtml(new Date(a.submittedAt).toLocaleString())} · ${escapeHtml(APPEAL_STATUS[a.status] || a.status)}</div>
            <div class="appeal-text">${escapeHtml(a.text)}</div>
            ${a.response ? `<div class="appeal-reply"><b>The organisers replied:</b> ${escapeHtml(a.response)}</div>` : ''}
        </div>`).join('');
    const pending = account.appeals.some(a => a.status === 'pending');
    $('appealForm').hidden = pending || !account.appealsLeft;
    setMessage($('appealMessage'), pending
        ? 'Your appeal has been sent. You\'ll see the reply here.'
        : account.appealsLeft == null ? ''
        : account.appealsLeft === 0 ? 'You\'ve used all your appeals for this suspension.'
            : `You can appeal ${account.appealsLeft} more time${account.appealsLeft === 1 ? '' : 's'}.`, '');
    $('suspendedPanel').classList.add('open');
}

$('appealForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button');
    button.disabled = true;
    try {
        await identity.account.appeal($('appealText').value);
        $('appealText').value = '';
        showSuspended(await identity.account.status());
    } catch (error) {
        setMessage($('appealMessage'), error.message, 'error');
    } finally {
        button.disabled = false;
    }
});

$('suspendedSignOut').addEventListener('click', async (e) => {
    e.preventDefault();
    await identity.signOut();
    location.reload();
});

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

// Run a sign-in step: the sign-in listener (identity.onSignIn) then starts the game
async function authAction(action) {
    showAuthMessage('', '');
    try {
        await action();
    } catch (error) {
        console.error('Sign-in error:', error);
        showAuthMessage(authErrorText(error), 'error');
    }
}

$('googleBtn').addEventListener('click', () => authAction(() => identity.signIn.google()));
// Sign in with Apple: in the iPhone app (Apple requires it alongside Google sign-in there)
$('appleBtn').hidden = !identity.signIn.appleAvailable;
$('appleBtn').addEventListener('click', () => authAction(() => identity.signIn.apple()));
// Sign in with a passkey through Identity Engine (development only): its button, its answer when
// the engine sends the player back here, and setting one up in the Profile tab
engineUi = startEngineUi({ engine: identityEngine, $, onError: (text) => {
    authPanel.classList.add('open');
    showAuthMessage(text, 'error');
} });

$('authForm').addEventListener('submit', (e) => {
    e.preventDefault();
    authAction(() => identity.signIn.email(authEmail.value.trim(), authPassword.value));
});

$('emailSignUpBtn').addEventListener('click', () => authAction(() => identity.signIn.createAccount(authEmail.value.trim(), authPassword.value)));

$('resetLink').addEventListener('click', async (e) => {
    e.preventDefault();
    const email = authEmail.value.trim();
    if (!email) {
        showAuthMessage('Enter your email above first.', 'error');
        return;
    }
    try {
        await identity.signIn.resetPassword(email);
        showAuthMessage('Password reset email sent.', 'success');
    } catch (error) {
        showAuthMessage(authErrorText(error), 'error');
    }
});

$('signOutLink').addEventListener('click', async (e) => {
    e.preventDefault();
    if (active) stopActivity();
    await identity.signOut();
    location.reload();
});

function setMessage(el, text, type) {
    el.textContent = text;
    el.className = `message ${type}`;
}

// Help → the app's logs (app-log.js): sent sealed for the organisers (admin page → Audit log), or deleted
$('sendLogsBtn').addEventListener('click', async () => {
    const message = $('sendLogsMessage');
    if (!userId) {
        setMessage(message, 'Sign in first, then send the logs.', 'error');
        return;
    }
    $('sendLogsBtn').disabled = true;
    setMessage(message, 'Sending…', '');
    try {
        const segments = await appLog.sealedLogs();
        await audit.send(eventFor('app_log', {
            note: $('sendLogsNote').value.trim().slice(0, 500) || null,
            recorder: isNative() ? 'native' : 'browser',
            segments
        }));
        await appLog.forgetSent(segments.map(s => s.id));
        $('sendLogsNote').value = '';
        setMessage(message, 'Sent to the organisers, and removed from this phone. Thank you!', 'success');
    } catch (error) {
        console.error('Failed to send app logs:', error);
        setMessage(message, 'Couldn\'t send them right now. They\'re still on this phone: try again later.', 'error');
    }
    $('sendLogsBtn').disabled = false;
});

$('clearLogsBtn').addEventListener('click', async () => {
    try {
        await appLog.clearLogs();
        setMessage($('sendLogsMessage'), 'The logs on this phone have been deleted.', 'success');
    } catch (error) {
        setMessage($('sendLogsMessage'), error.message, 'error');
    }
});

// Download my data: a readable copy of everything, with the key file that unlocks the player's
// audit records (the only copy once the account is deleted)
async function downloadMyData(message) {
    setMessage(message, 'Gathering your data…', '');
    try {
        const { data } = await audit.downloadMyData();
        await saveFile(`patch-quest-my-data-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2));
        setMessage(message, 'Your data has been saved. Keep it safe: it includes your key file.', 'success');
    } catch (error) {
        const reason = error.details && error.details.reason;
        setMessage(message, reason === 'recent-sign-in-required'
            ? 'For your safety, sign out, sign in again, then download your data within 10 minutes.'
            : error.message, 'error');
    }
}

$('downloadDataBtn').addEventListener('click', () => downloadMyData($('downloadDataMessage')));
$('deleteDownloadBtn').addEventListener('click', () => downloadMyData($('deleteDownloadMessage')));

// Deleting the account (also required in the iPhone app by the App Store): a warning of what
// goes, then "Are you sure?", then it's gone
function showDeleteStep(confirming) {
    $('deleteWarning').hidden = confirming;
    $('deleteConfirm').hidden = !confirming;
}

$('deleteAccountBtn').addEventListener('click', () => {
    setMessage($('deleteAccountMessage'), '', '');
    setMessage($('deleteDownloadMessage'), '', '');
    showDeleteStep(false);
    $('deleteDialog').showModal();
});
$('deleteCancelBtn').addEventListener('click', () => $('deleteDialog').close());
$('deleteBackBtn').addEventListener('click', () => $('deleteDialog').close());
$('deleteContinueBtn').addEventListener('click', () => showDeleteStep(true));

$('deleteYesBtn').addEventListener('click', async () => {
    const message = $('deleteAccountMessage');
    $('deleteDialog').close();
    if (active) stopActivity();
    $('deleteAccountBtn').disabled = true;
    setMessage(message, 'Deleting your account…', '');
    try {
        await identity.deleteAccount();
        alert('Your account has been deleted.');
        location.reload();
    } catch (error) {
        const reason = error.details && error.details.reason;
        setMessage(message, reason === 'recent-sign-in-required'
            ? 'For your safety, sign out, sign in again, then delete your account within 10 minutes.'
            : error.message, 'error');
        $('deleteAccountBtn').disabled = false;
    }
});

// The privacy policy: in the iPhone app, on the website
$('privacyLink').addEventListener('click', (e) => {
    if (!isNative()) return;
    e.preventDefault();
    openExternal(`${SITE_URL}/privacy.html`);
});

// --- Data: live from the engines ---

// Who's out now by name: the database only returns players who chose to be shown to this one,
// and teammates depend on the team, so subscribe again when it changes
function watchPresence(teamId) {
    if (presenceTeam === teamId) return;
    presenceTeam = teamId;
    if (stopPresence) stopPresence();
    stopPresence = identity.subscribePresence(teamId, (shown) => {
        presence = shown;
        invalidate('panel');
    });
}

function loadData() {
    setHighlightMine(storageGet(`tc.highlightMine.${userId}`) === '1');   // as the player left it on this device
    territoryClient.subscribeTerritories((list, { fromCache }) => {
        allTerritories = list;
        territoriesFrom = fromCache ? 'phone copy' : 'server';
        startupLog(`${list.length} land records from ${territoriesFrom}`);
        invalidate('map', 'flags', 'panel');
    });

    // Teams: membership lives on the player record (kept by the identity server), so a player is in at most one team
    identity.subscribePlayers((all) => {
        players = all;
        const me = players[userId];
        if (me && me.name && !userNameInput.value) userNameInput.value = me.name;
        watchPresence((me && me.teamId) || null);
        invalidate('map', 'panel');
        profile.teamChanged();   // re-encrypt what's shared with teammates if the team changed
    });

    identity.subscribeTeams((list) => {
        teams = list;
        invalidate('map', 'flags', 'panel');
    });

    questClient.subscribeQuests((list) => {
        quests = list;
        announceNewQuests();
        invalidate('flags', 'panel');
    });

    questClient.subscribePatches((list) => {
        const before = patchesLoaded ? new Set(myPatches(allPatches).map(p => p.id)) : null;
        allPatches = list;
        patchesLoaded = true;
        invalidate('panel');
        // Earned while the game is open: a quick note (the rest show in "Since your last visit")
        const fresh = before ? myPatches(list).filter(p => !before.has(p.id)) : [];
        if (fresh.length) {
            showToast(`🎉 New patch${fresh.length > 1 ? 'es' : ''}: ${fresh.map(p => p.label).join(', ')}`, 'tapestries');
            markPatchesSeen();
        }
        showChangesSince();
    });
    territoryClient.subscribeRunoffs(userId, (list) => {
        runoffs = list;
        invalidate('map', 'panel');
        announceRunoffs();
    });
    territoryClient.subscribePrivateLand(userId, (list) => {
        myPrivateLand = list;
        invalidate('map');
    });
    identity.subscribeQuestingCount((count) => {
        questingCount = count;
        invalidate('panel');
    });
    identity.privacy.zones().then((zones) => {
        myZones = zones;
        invalidate('map');
    }).catch(error => console.warn('Failed to load privacy zones:', error));

    territoryClient.subscribeLedger((list) => {
        ledger = list;
        ledgerLoaded = true;
        invalidate('panel');
        showChangesSince();
    });

    territoryClient.subscribeActivities((list) => {
        activities = list;
        invalidate('panel');
    });

    territoryClient.subscribeSettings(applySettings);

    identity.subscribeInvites((list) => {
        invites = list;
        announceInvites();
        invalidate('panel');
    });

    questClient.subscribeEntries((list) => {
        entries = list;
        invalidate('panel');
    });

    questClient.subscribeEvents((list) => {
        questEvents = list;
        invalidate('flags', 'panel');
    });

    watchMySteps();

    questClient.subscribeMyResults(userId, (list) => {
        myResults = list;
        invalidate('panel');
    });

    // Organisers get a link to the admin page (admin.html checks again before showing anything).
    // In the iPhone app it opens the website in Safari, where passkeys work.
    identity.isAdmin(userId).then((admin) => {
        isAdmin = admin;
        $('adminLink').hidden = !isAdmin;
        applyModeAccess();
    });
}

// Steps quests: follow the player's own progress and their team's (again when they change team)
function watchMySteps() {
    const team = myTeamId() || null;
    if (stepsWatch.team === team) return;
    stepsWatch.stop();
    let seen = null;   // the progress last time, to tell what changed (none at first: nothing is news)
    stepsWatch = {
        team,
        stop: questClient.subscribeMySteps({ userId, teamId: team }, (list) => {
            const before = seen;
            mySteps = list;
            seen = new Map(list.map(p => [p.id, p]));
            if (before) announceStepNews(list, before);
            // Ready for "Since your last visit" once it's the player's whole progress (their team's too)
            if (!stepsLoaded && players[userId] && stepsWatch.team === (myTeamId() || null)) {
                stepsLoaded = true;
                showChangesSince();
            }
            invalidate('flags', 'panel');
        })
    };
}

// --- Step alerts: what changed in the player's or team's steps quests (StepRules.news) ---

// As HTML (html: false for plain text, in a toast)
function stepNewsText(quest, n, html = true) {
    const esc = html ? escapeHtml : t => t;
    const who = id => (id === userId ? 'you' : esc(playerName(id)));
    const title = html ? `<b>${escapeHtml(n.title)}</b>` : n.title;
    const reveal = ((myStepsProgress(quest) || {}).revealed || {})[n.stepId] || {};
    const onMap = ((reveal.open || {}).markers || []).length ? ': it\'s on your map' : '';
    if (n.kind === 'opened') return `🔓 ${title} is open${onMap}`;
    if (n.kind === 'shown') return `📍 ${n.by ? `${who(n.by)} checked in, so ` : ''}${title} shows early${onMap}`;
    if (n.kind === 'completed') return `✓ ${title} done${n.by ? ` by ${who(n.by)}` : ''}`;
    if (n.kind === 'assigned') return `👉 ${n.by ? who(n.by) : 'The captain'} gave you ${title}`;
    if (n.kind === 'released') return `↩️ ${n.by ? who(n.by) : 'The captain'} took back ${title}`;
    return title;
}

// The news in each quest's progress, as [{ quest, items }]
function stepNews(list, options) {
    const out = [];
    for (const progress of list) {
        const raw = quests.find(q => q.id === progress.questId);
        if (!raw || progress.key !== myStepsKey(raw)) continue;
        const items = StepRules.news(raw, progress, { ...options(progress), userId });
        if (items.length) out.push({ quest: raw, items });
    }
    return out;
}

// Live, while the game is open: a toast (a long list ends with "and N more")
function announceStepNews(list, before) {
    // Progress that's new (just entered, or the quest just started) is compared with nothing done
    const news = stepNews(list, p => ({ before: before.get(p.id) || { steps: {}, revealed: {} } }));
    if (!news.length) return;
    // One line each (on a phone), under its quest's name
    const lines = news.flatMap(({ quest, items }) => [{ text: quest.title }, ...items.map(n => ({ text: stepNewsText(quest, n, false), item: true }))]);
    const more = lines.slice(4).filter(l => l.item).length;
    showToast(lines.slice(0, 4).map(l => l.text).join('\n') + (more ? `\n…and ${more} more` : ''), 'quests');
}

// Pop up newly published quests once per device
function announceNewQuests() {
    const seen = Number(storageGet('tc.questsSeen')) || 0;
    const fresh = quests
        .filter(q => (q.createdAt || 0) > seen && QuestRules.status(q) !== 'ended' && forMyTeam(q))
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

// A captain's quest inside a team is only for that team's members
const forMyTeam = quest => !quest.teamId || quest.teamId === myTeamId();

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

function askForNickname() {
    userNameInput.placeholder = 'Choose a nickname (not your real name)';
    showToast('Choose a nickname: other players see it, so don\'t use your real name.', 'play');
    if (isMobile()) openMenu('play');
    else showTab('play');
    userNameInput.focus();
}

// The nickname is saved as soon as it's entered. The server checks it against the name rules
// (no swearing, slurs or sexual names); the same check here gives instant feedback.
// Resolves true once the box holds the saved nickname.
async function saveName() {
    const name = userNameInput.value.trim().replace(/\s+/g, ' ');
    if (!userId || !name) return false;
    if (players[userId] && players[userId].name === name) return true;
    const check = identity.validateNickname(name);
    if (!check.valid) {
        showMessage(check.error, 'error');
        return false;
    }
    try {
        await identity.setNickname(name);
        showMessage('', '');
        return true;
    } catch (error) {
        showMessage(error.message, 'error');
        return false;
    }
}

userNameInput.addEventListener('change', saveName);

const hasNickname = () => Boolean(players[userId] && players[userId].name);

// --- Audit event log (admin page → Audit log); kept on the device until the server has it ---

function eventFor(type, details) {
    return {
        type,
        userId,
        userName: userNameInput.value.trim() || (players[userId] && players[userId].name) || null,
        teamId: teamOf(userId),
        timestamp: Date.now(),
        device: navigator.userAgent.slice(0, 200),
        ...details
    };
}

function logEvent(type, details = {}) {
    if (!userId) return;
    audit.log(eventFor(type, details));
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

startBtn.addEventListener('click', async () => {
    if (!userNameInput.value.trim() || !(await saveName())) {
        if (!userNameInput.value.trim()) showMessage('Choose a nickname first', 'error');
        if (isMobile()) openMenu('play');
        return;
    }
    if (mode === 'gps' && !navigator.geolocation) {
        showMessage('Geolocation not supported', 'error');
        return;
    }
    // Each kind of activity has its own speed limit, so ask before the first one
    if (mode === 'gps' && !category) {
        showMessage('Choose what you\'re doing (walk, run, cycle…) first', 'error');
        if (isMobile()) openMenu('play');
        $('categorySelect').focus();
        return;
    }
    clearGpx();
    hideResumeCard();
    showMessage('', '');
    if (mode === 'gps') await offerBatteryException();
    const startedAt = Date.now();
    session = territoryClient.startSession({
        userId, userName: userNameInput.value.trim(), teamId: teamOf(userId), mode, startedAt,
        category: mode === 'gps' ? category : 'run',
        device: navigator.userAgent.slice(0, 200),
        // The iPhone app may upload nothing while the phone is locked: the server waits longer for it
        recorder: isNative() ? 'native' : 'browser',
        deviceId
    });
    sessionInfo = { startedAt, mode };
    logEvent('activity_start', { mode, sessionId: session.id });
    appLog.startActivity(session.id);
    trace(`started: ${mode === 'gps' ? (isNative() ? 'GPS, recorded by the app' : 'GPS, recorded by the browser') : 'click mode'}`);
    beginRecording(startedAt, [], []);
});

// Android: Samsung (and some other) phones stop background apps to save battery, which can cut a
// recording short. The first time, explain and offer to let Patch Quest run in the background.
async function offerBatteryException() {
    if (storageGet('tc.batteryAsked')) return;
    const battery = await batteryStatus();
    if (!battery || !battery.batteryOptimized) return;
    storageSet('tc.batteryAsked', '1');
    const brand = /samsung/i.test(battery.manufacturer || '') ? 'Samsung phones' : 'Some phones';
    if (confirm(`${brand} stop apps in the background to save battery, which can cut your recording short when the screen is off.\n\nLet Patch Quest keep running in the background while you record? (You can change this later in Settings → Apps → Patch Quest → Battery.)`)) {
        await openBatterySettings();
    }
}

/**
 * Start (or resume) recording: GPS tracking or click drawing, live stats and presence.
 * The session (where the route is uploaded) must already be set.
 */
function beginRecording(startedAt, points, times, { resumed = false } = {}) {
    if (isMobile()) closeMenu();
    // Mark this player as questing now, and keep refreshing it while the activity runs
    const now = Date.now();
    const showOut = () => identity.presence.update({ active: true, mode, startedAt })
        .catch(error => console.error('Failed to refresh presence:', error));
    if (userId) showOut();
    clearInterval(heartbeatInterval);
    heartbeatInterval = setInterval(showOut, PRESENCE_HEARTBEAT_MS);
    active = true;
    routePoints = [];
    routeTimes = [];
    speedWarned = false;
    lastAreaPreview = 0;
    gpsStats = { fixes: 0, inaccurate: 0, still: 0, lowAccuracyUsed: 0, errors: 0, lastError: null, worstAccuracyM: 0,
        backgroundCount: 0, backgroundMs: 0, hiddenSince: document.hidden ? Date.now() : null,
        watchRestarts: 0, lastReadingAt: Date.now(), lastAcceptedAt: Date.now(), wakeLock: null,
        // The app's native recorder, and how the batches went (see native.js)
        recorder: isNative() ? 'native' : 'browser', nativeFixes: 0, nativeBackgroundFixes: 0, appBackgrounds: 0,
        memoryWarnings: 0, nativeErrors: 0, maxBacklog: 0, slowestBatchMs: 0, appRestarts: resumed ? 1 : 0 };
    startTime = startedAt;
    setControlsActive(true);
    // A resumed route is already on the server, so redraw it (once) without uploading it again
    points.forEach((point, i) => addPoint(point, false, times[i], false, false));
    if (points.length) {
        renderRoute(false);
        map.setView(points[points.length - 1], Math.max(map.getZoom(), 15));
    }

    if (mode === 'gps') {
        statusEl.textContent = 'Recording...';
        timeRemainingEl.style.display = 'block';
        startGpsWatch({ resume: resumed });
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
        sessionId: session ? session.id : null,
        points: routePoints.length,
        distanceKm: routeDistanceKm(routePoints),
        durationS: Math.round((Date.now() - startTime) / 1000)
    });
    if (session) {
        session.cancel();
        session = null;
    }
    trace('discarded');
    endTrace('discarded');
    stopActivity().then(() => clearRecorder());
    resetActivity();
});

map.on('click', (e) => {
    if (active && mode === 'click') addPoint(snapClick(e.latlng), false);
});

// --- GPS recording ---
// In a browser, phones pause web pages when the screen is off or another app is open, which stops
// GPS. So: keep the screen awake while recording, restart GPS if readings stop, and tell the
// player when recording was interrupted. The iPhone app records in the background instead
// (native.js), so none of that is needed there.

function startGpsWatch({ resume = false } = {}) {
    if (gpsWatch) gpsWatch.stop();
    gpsStats.lastReadingAt = Date.now();
    gpsWatch = watchLocation({
        onReadings: onGpsReadings,
        onError: (error) => {
            gpsStats.errors++;
            gpsStats.lastError = error.message;
            trace(`GPS error: ${error.message}`);
            if (gpsStats.errors === 1) {
                showMessage(error.code === 1 && isNative()
                    ? 'Patch Quest can\'t use your location: allow it for Patch Quest in your phone\'s Settings.'
                    : 'GPS error: ' + error.message, 'error');
            }
        },
        onStats: onRecorderStats,
        timeoutMs: GPS_TIMEOUT_MS,
        sessionId: session ? session.id : null,
        resume,
        // Readings already on the server (a resumed activity) aren't added again
        after: routeTimes.length ? routeTimes[routeTimes.length - 1] : 0
    });
}

/**
 * GPS readings, one at a time from a browser or in batches from the app's recorder (a whole
 * backlog after the screen was locked). Each is checked and added; the route, stats and map are
 * redrawn once per batch, so a long backlog doesn't freeze the screen.
 */
function onGpsReadings(positions) {
    if (!gpsStats) return;
    const began = performance.now();
    let added = 0;
    for (const position of positions) if (acceptReading(position)) added++;
    if (added) renderRoute(active);
    const ms = Math.round(performance.now() - began);
    gpsStats.maxBacklog = Math.max(gpsStats.maxBacklog, positions.length);
    gpsStats.slowestBatchMs = Math.max(gpsStats.slowestBatchMs, ms);
    if (positions.length >= 30) trace(`caught up ${positions.length} readings from the phone (${added} added) in ${ms} ms`);
}

// Is this reading good enough for the route? Times are the reading's own, so a backlog is judged as it happened
function acceptReading(position) {
    const time = position.timestamp || Date.now();
    const point = [position.coords.latitude, position.coords.longitude];
    const accuracy = position.coords.accuracy;
    const last = routePoints[routePoints.length - 1];
    gpsStats.fixes++;
    gpsStats.lastReadingAt = Date.now();
    gpsStats.worstAccuracyM = Math.max(gpsStats.worstAccuracyM, accuracy);

    // Prefer accurate readings, but take a rougher one rather than leave a long gap
    const starved = time - gpsStats.lastAcceptedAt > GPS_FALLBACK_AFTER_MS;
    if (accuracy > GPS_MAX_ACCURACY_M && !(starved && accuracy <= GPS_FALLBACK_ACCURACY_M)) {
        gpsStats.inaccurate++;
        return false;
    }
    if (last && TerritoryLib.distanceMeters(last, point) < GPS_MIN_STEP_M) {
        gpsStats.still++;
        gpsStats.lastAcceptedAt = time;   // standing still is not a gap
        return false;
    }
    if (accuracy > GPS_MAX_ACCURACY_M) gpsStats.lowAccuracyUsed++;
    gpsStats.lastAcceptedAt = time;
    addPoint(point, false, time, true, false);
    return true;
}

// The app's native recorder reports its counters with each batch
function onRecorderStats(stats) {
    if (!gpsStats) return;
    const before = { backgrounds: gpsStats.appBackgrounds, memoryWarnings: gpsStats.memoryWarnings, errors: gpsStats.nativeErrors };
    gpsStats.nativeFixes = stats.fixes || 0;
    gpsStats.nativeBackgroundFixes = stats.backgroundFixes || 0;
    gpsStats.appBackgrounds = stats.backgrounds || 0;
    gpsStats.memoryWarnings = stats.memoryWarnings || 0;
    gpsStats.nativeErrors = stats.errors || 0;
    if (gpsStats.appBackgrounds > before.backgrounds) {
        trace(`app was in the background (${gpsStats.appBackgrounds}×); the phone has ${gpsStats.nativeFixes} readings, ${gpsStats.nativeBackgroundFixes} of them in the background`);
    }
    if (gpsStats.memoryWarnings > before.memoryWarnings) trace('iOS warned the app it was low on memory');
    if (gpsStats.nativeErrors > before.errors) trace(`GPS error on the phone: ${stats.lastError || 'unknown'}`);
}

// Some phones quietly stop delivering GPS to web pages: restart tracking if readings stop
function gpsWatchdog() {
    if (!active || mode !== 'gps' || document.hidden || isNative()) return;
    if (Date.now() - gpsStats.lastReadingAt > GPS_WATCHDOG_MS) {
        gpsStats.watchRestarts++;
        startGpsWatch();
    }
}

// Keep the screen on while recording, so the phone doesn't pause the page
let wakeLock = null;

async function requestWakeLock() {
    if (isNative()) {
        gpsStats.wakeLock = 'not needed: the app records in the background';
        return;
    }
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
    if (isNative() || storageGet('tc.gpsTipShown')) return;
    storageSet('tc.gpsTipShown', '1');
    showToast('Keep this page open while you move: phones pause web pages in the background. For long activities, recording with Strava or Garmin and uploading the GPX is the most reliable.', 'help');
}

document.addEventListener('visibilitychange', () => {
    if (!active || mode !== 'gps' || !gpsStats) return;
    if (document.hidden) {
        gpsStats.backgroundCount++;
        gpsStats.hiddenSince = Date.now();
        trace('screen off or app in the background');
        return;
    }
    // Back on the page: the screen wake lock was released while hidden, and GPS may have stalled
    const pausedMs = gpsStats.hiddenSince ? Date.now() - gpsStats.hiddenSince : 0;
    gpsStats.backgroundMs += pausedMs;
    gpsStats.hiddenSince = null;
    trace(`back on screen after ${Math.round(pausedMs / 1000)} s`);
    if (isNative()) return;   // the app kept recording in the background
    requestWakeLock();
    startGpsWatch();
    if (pausedMs > 30000) {
        showMessage(`Recording was paused for ${QuestRules.formatDuration(pausedMs)} while this page was in the background. Keep it open on screen while you move.`, 'error');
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
        wakeLock: gpsStats.wakeLock,
        recorder: gpsStats.recorder,
        nativeFixes: gpsStats.nativeFixes,
        nativeBackgroundFixes: gpsStats.nativeBackgroundFixes,
        appBackgrounds: gpsStats.appBackgrounds,
        memoryWarnings: gpsStats.memoryWarnings,
        maxBacklog: gpsStats.maxBacklog,
        slowestBatchMs: gpsStats.slowestBatchMs,
        chunksUploaded: session ? session.chunksSent : null,
        appRestarts: gpsStats.appRestarts
    };
}

// Snap a click onto the start point (to close a loop), a quest marker, or your/teammates' boundary (to expand)
function snapClick(latlng) {
    const clicked = map.latLngToContainerPoint(latlng);
    const candidates = [];
    if (routePoints.length >= 3) candidates.push(routePoints[0]);
    for (const quest of quests) {
        if (QuestRules.status(quest) === 'ended') continue;
        for (const m of QuestRules.normalize(quest).map.markers || []) candidates.push([m.lat, m.lng]);
    }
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

function addPoint(point, follow, time = Date.now(), upload = true, render = true) {
    routePoints.push(point);
    routeTimes.push(time);
    if (upload && session) session.add(point, time);
    if (render) renderRoute(follow);
}

// Redraw the route, stats and map (once per batch of readings, not per reading)
function renderRoute(follow) {
    pointCount.textContent = routePoints.length;
    drawRoute();
    updateStats();
    if (follow && routePoints.length) map.setView(routePoints[routePoints.length - 1], map.getZoom());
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
            : `${territory.area.toFixed(3)} km² · ${territory.loopPerimeterKm.toFixed(2)}/${minLoopKmOf(categoryOf(mode === 'gps' ? category : 'run', categories))} km around`;
    }

    // Live speed (GPS only): once over the limit for a minute the activity can't count
    if (mode === 'gps') {
        const mph = TerritoryLib.recentSpeedMph(routePoints, routeTimes);
        const limit = categoryOf(category, categories);
        speedEl.textContent = `${mph.toFixed(1)} mph`;
        speedEl.style.color = mph > limit.maxSpeedMph ? '#ef4444' : '';
        const fullWindow = routeTimes[routeTimes.length - 1] - routeTimes[0] >= RULES.SPEED_WINDOW_S * 1000;
        if (mph > limit.maxSpeedMph && fullWindow && !speedWarned) {
            speedWarned = true;
            speedWarningEl.textContent = `🚫 ${mph.toFixed(1)} mph is over the ${limit.maxSpeedMph} mph limit for ${limit.label.toLowerCase()}. This activity won't claim land or count for quests.`;
            speedWarningEl.style.display = 'block';
            if (isMobile()) showToast(speedWarningEl.textContent, 'play');
        }
    }
}

function updateClock() {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const pad = n => n.toString().padStart(2, '0');
    durationEl.textContent = `${pad(Math.floor(elapsed / 3600))}:${pad(Math.floor((elapsed % 3600) / 60))}:${pad(elapsed % 60)}`;
    // Only the text changes (never the button's elements), so a tap during a tick still lands
    if (active) bannerStartTime.textContent = durationEl.textContent;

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
    $('categorySelect').disabled = isActive;
    finishBtn.disabled = !isActive;
    cancelBtn.disabled = !isActive;
    userNameInput.disabled = isActive;
    modeInputs.forEach(input => input.disabled = isActive);
    statusEl.classList.toggle('active', isActive);
    map.getContainer().classList.toggle('drawing', isActive && mode === 'click');
    bannerStartBtn.disabled = false;
    bannerStartBtn.classList.toggle('active', isActive);
    bannerStartLabel.textContent = isActive ? '■ Stop' : '▶ Start';
    bannerStartTime.textContent = isActive ? durationEl.textContent : '';
    bannerStartTime.hidden = !isActive;
}

/**
 * Stop recording. Returns once the last GPS readings are in (in the app, the recorder's final
 * batch), or after 5 seconds at most.
 */
function stopActivity() {
    if (active && userId) {
        identity.presence.update({ active: false }).catch(error => console.error('Failed to clear presence:', error));
    }
    clearInterval(heartbeatInterval);
    active = false;
    const watch = gpsWatch;
    gpsWatch = null;
    releaseWakeLock();
    clearInterval(clockInterval);
    timeRemainingEl.style.display = 'none';
    mapEl.classList.remove('drawing');
    if (!watch) return Promise.resolve();
    const timeout = new Promise(resolve => setTimeout(resolve, 5000));
    return Promise.race([watch.stop().catch(error => trace(`stopping GPS failed: ${error.message}`)), timeout]);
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

async function finishActivity() {
    // Guard against a double tap submitting the same activity twice
    if (finishBtn.disabled && !active) return;
    finishBtn.disabled = true;
    cancelBtn.disabled = true;
    statusEl.textContent = 'Finishing…';
    trace('stop pressed');
    await stopActivity();   // the last readings from the phone go into the route first
    const finished = session;
    if (finished) {
        const diagnostics = mode === 'gps' ? gpsDiagnostics() : null;
        const finishedAt = Date.now();
        const signature = await signRoute(finished.id, { ...sessionInfo, finishedAt, points: routePoints, times: routeTimes });
        trace(`finished: ${routePoints.length} points, ${finished.chunksSent} uploads, ${signature ? 'signed by this device' : 'unsigned'}`);
        finished.finish({ diagnostics, finishedAt, ...(signature ? { signature } : {}) });
        watchSessionResult(finished.id);
    }
    session = null;
    endTrace('finished');
    clearRecorder();
    resetActivity();
}

// This device's signature of a finished route (the server checks it against the route it stored), or null
async function signRoute(sessionId, { startedAt, mode: signedMode, finishedAt, points, times }) {
    if (!deviceId) return null;
    try {
        return await identity.device.sign(routeText({ sessionId, userId, mode: signedMode, startedAt, finishedAt, points, times }));
    } catch (error) {
        console.warn('Could not sign the route:', error);
        return null;
    }
}

// --- Sessions: the route is uploaded to the server while recording; the server makes the claim ---

// Upload on a timer too, so a slow or stationary activity still reaches the server
// The diagnostics go with each upload, so the audit log has them even if the app is closed mid-activity
setInterval(() => {
    if (!session || !active) return;
    if (mode === 'gps') session.diagnostics = gpsDiagnostics();
    session.flushIfDue();
}, 5000);

// Show the server's verdict when it arrives (also after a reload, for activities still being processed)
function watchSessionResult(sessionId) {
    let lastShown = '';
    const show = (text, type) => {
        if (text !== lastShown) showMessage(text, type);
        lastShown = text;
    };
    territoryClient.watchSession(sessionId, ({ state, result }) => {
        if (state === 'done') {
            show(...sessionResultMessage(result));
            if (highlightMine && ['claimed', 'runoff'].includes(result.result)) loadMyRoutes();
        }
        else if (state === 'saved-offline') show('Saved on this device. It will be submitted when you have a connection.', '');
        else show('Submitted. The server is checking your route (and, for a minute, whether anyone else finished the same ground with you)…', '');
    });
}

/**
 * What to say about a processed activity: the claim's result, and what it did for quests. A route
 * that claims no land (no loop) can still reach quest markers, so that isn't shown as a failure.
 * @returns {Array} [text, message type]
 */
function sessionResultMessage(result) {
    const reason = result.reason || 'Activity processed';
    const markers = result.markersReached || 0;
    const loops = result.loopsCompleted || 0;
    const questPart = [markers && `${markers} quest marker${markers === 1 ? '' : 's'} reached`,
        loops && `${loops} course loop${loops === 1 ? '' : 's'} completed`].filter(Boolean).join(', ');
    if (result.result === 'claimed') return [questPart ? `${reason} · 📍 ${questPart}` : reason, 'success'];
    if (result.result === 'runoff') return [questPart ? `${reason} · 📍 ${questPart}` : reason, ''];
    if (questPart && result.result === 'rejected') return [`📍 ${questPart}. No land claimed: ${reason}`, ''];
    return [reason, 'error'];
}

// After a reload: offer to resume an activity that was still recording, and pick up
// results for finished ones the server is still processing
async function checkUnfinishedSessions() {
    try {
        const recording = [];
        for (const found of await territoryClient.findUnfinished(userId)) {
            if (found.data.status === 'recording') recording.push(found);
            else watchSessionResult(found.id);
        }
        recording.sort((a, b) => b.data.startedAt - a.data.startedAt);
        // In the app: the native recorder may hold a route the server hasn't got (the app was closed
        // mid-activity). A route for an activity that's no longer recording is forgotten.
        const device = await recorderStatus();
        if (device && device.sessionId && !recording.some(r => r.id === device.sessionId)) clearRecorder();
        if (recording.length && !active) {
            const onPhone = device && device.sessionId === recording[0].id ? device.total : 0;
            showResumeCard(recording[0], onPhone);
        }
    } catch (error) {
        console.error('Failed to check unfinished activities:', error);
    }
}

const resumeCard = $('resumeCard');

function showResumeCard(doc, onPhone = 0) {
    const { data } = doc;
    resumeCard.innerHTML = `
        <h4>⏸ Unfinished activity</h4>
        <p>${data.mode === 'click' ? 'Test-mode route' : 'GPS activity'} started ${escapeHtml(new Date(data.startedAt).toLocaleString())},
        ${data.pointCount || 0} points saved${onPhone ? `, ${onPhone} GPS readings kept on this phone` : ''}. Resume recording, finish it now, or discard it.</p>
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
    const sessionId = resumeCard.dataset.sessionId;
    hideResumeCard();
    try {
        const data = await territoryClient.loadSession(sessionId);
        appLog.resumeActivity(sessionId);
        trace(`app reopened: unfinished activity, ${data.pointCount || 0} points on the server; chose ${action}`);
        if (action === 'discard') {
            await territoryClient.cancelSession(sessionId);
            logEvent('activity_cancel', { mode: data.mode, sessionId, discardedAfterReload: true });
            endTrace('discarded');
            clearRecorder();
            showMessage('Activity discarded', '');
        } else if (action === 'finish') {
            // In the app, readings the phone recorded after the last upload go in first
            const resumed = await territoryClient.resumeSession(sessionId);
            const last = resumed.times.length ? resumed.times[resumed.times.length - 1] : 0;
            const extra = await recordedReadings(sessionId, last);
            if (extra.length) {
                extra.forEach(p => resumed.recorder.add([p.coords.latitude, p.coords.longitude], p.timestamp));
                trace(`added ${extra.length} readings kept on the phone`);
                const finishedAt = extra[extra.length - 1].timestamp;
                const signature = await signRoute(sessionId, {
                    startedAt: data.startedAt, mode: data.mode, finishedAt,
                    points: [...resumed.points, ...extra.map(p => [p.coords.latitude, p.coords.longitude])],
                    times: [...resumed.times, ...extra.map(p => p.timestamp)]
                });
                await resumed.recorder.finish({ finishedAt, ...(signature ? { signature } : {}) });
            } else {
                await territoryClient.finishSession(sessionId, { finishedAt: data.lastActivityAt || Date.now() });
            }
            endTrace('finished after reopening');
            clearRecorder();
            watchSessionResult(sessionId);
        } else {
            // Rebuild the route from the chunks already uploaded, then carry on recording
            const resumed = await territoryClient.resumeSession(sessionId);
            const { points, times } = resumed;
            mode = data.mode === 'click' && isAdmin && !isMobile() ? 'click' : 'gps';
            modeInputs.forEach(input => input.checked = input.value === mode);
            session = resumed.recorder;
            sessionInfo = { startedAt: data.startedAt, mode: data.mode };
            if (data.category) setCategory(data.category);
            logEvent('activity_resume', { mode, sessionId, points: points.length });
            // The app's recorder carries on with what it kept; its readings after the last upload are added
            beginRecording(data.startedAt, points, times, { resumed: true });
        }
    } catch (error) {
        showMessage('Could not update the activity: ' + error.message, 'error');
    }
});

// --- GPX upload: check a route recorded elsewhere, then optionally claim it ---

const gpxLayer = L.layerGroup().addTo(map);
const gpxResult = $('gpxResult');
let gpxUpload = null;   // { name, fileName, trackId, points, times, check, stravaId? }

$('gpxInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';   // so the same file can be chosen again
    if (!file) return;
    clearGpx();
    try {
        const parsed = GPX.parse(await file.text());
        gpxUpload = { ...parsed, fileName: file.name, trackId: GPX.trackId(parsed.points, parsed.times),
            // The kind of activity the file says; otherwise the one chosen on Play (it can be changed below)
            category: categoryFromGpxType(parsed.type) || category || 'run' };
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
    const limit = categoryOf(upload.category, categories);
    const stats = TerritoryLib.routeStats(points, times);
    const speed = times ? TerritoryLib.checkSpeed(points, times, limit.maxSpeedMph) : null;
    const territory = TerritoryLib.buildTerritory(points);
    const rulesIssues = [];
    const blockers = [];
    let preview = null;

    if (times && stats.durationS > RULES.TIME_LIMIT_HOURS * 3600) {
        rulesIssues.push(`Longer than ${RULES.TIME_LIMIT_HOURS} hours (${QuestRules.formatDuration(stats.durationS * 1000)})`);
    }
    const plan = ConflictResolver.planClaim(points, allTerritories, userId, teammateIds(), times,
        { maxSpeedMph: limit.maxSpeedMph, category: limit.label.toLowerCase(), minLoopKm: minLoopKmOf(limit) });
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
            blockers.push(`It finished ${QuestRules.formatDuration(ageMs)} ago; only activities from the last ${RULES.GPX_MAX_AGE_HOURS} hours can be claimed`);
        }
        if (finished > Date.now() + 5 * 60e3) blockers.push('Its timestamps are in the future');
    }
    if (activities.some(a => a.userId === userId && a.gpxTrackId === upload.trackId)) {
        blockers.push('You have already uploaded this activity');
    }
    if (active) blockers.push('Finish your current activity first');
    if (!hasNickname()) blockers.push('Choose your nickname first (Play tab)');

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
        <h4>${upload.stravaId ? '<span class="strava-mark">Strava</span>' : '📄'} ${escapeHtml(upload.name || upload.fileName)}</h4>
        <dl class="detail-fields">
            <dt>Recorded</dt><dd>${upload.times ? escapeHtml(new Date(upload.times[0]).toLocaleString()) : 'unknown (no timestamps)'}</dd>
            <dt>Distance</dt><dd>${st.distanceKm.toFixed(2)} km</dd>
            <dt>Duration</dt><dd>${st.durationS != null ? QuestRules.formatDuration(st.durationS * 1000) : '-'}</dd>
            <dt>GPS points</dt><dd>${st.points}</dd>
            <dt>Largest gap</dt><dd>${st.largestGapS != null ? `${st.largestGapS}s${st.gapsOver60s ? ` (${st.gapsOver60s} gap${st.gapsOver60s === 1 ? '' : 's'} over 1 min)` : ''}` : '-'}</dd>
            <dt>Activity</dt><dd>${upload.stravaId
                ? escapeHtml(categoryOf(upload.category, categories).label)
                : `<select data-gpx-category aria-label="Kind of activity">${categories.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === upload.category ? 'selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}</select>`}
                <small>(limit ${categoryOf(upload.category, categories).maxSpeedMph} mph)</small></dd>
            <dt>Top speed</dt><dd>${check.maxSpeedMph != null ? `${check.maxSpeedMph.toFixed(1)} mph (1-min average)` : '-'}</dd>
            <dt>Loops found</dt><dd>${check.loops}${check.loops ? ` (${check.loopPerimeterKm.toFixed(2)} km around, minimum ${minLoopKmOf(categoryOf(upload.category, categories))} km; ${check.enclosedKm2.toFixed(2)} km² covered)` : ''}</dd>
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

gpxResult.addEventListener('change', (e) => {
    if (!e.target.matches('[data-gpx-category]') || !gpxUpload) return;
    gpxUpload.category = e.target.value;
    gpxUpload.check = checkGpx(gpxUpload);
    renderGpxResult();
    drawGpx();
});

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
    const userName = players[userId].name;

    // From Strava: the server fetches the route from Strava itself and makes the claim
    if (upload.stravaId) {
        strava.claim(upload.stravaId)
            .then(({ sessionId }) => { watchSessionResult(sessionId); stravaActivities = null; renderStrava(); })
            .catch(error => { showMessage('Strava import failed: ' + error.message, 'error'); button.disabled = false; button.textContent = 'Claim territory'; });
        clearGpx();
        return;
    }

    // The whole route at once; the server makes the claim
    const submitted = territoryClient.submitRoute({
        userId, userName, teamId: teamOf(userId), mode: 'gpx', startedAt: upload.times[0], category: upload.category,
        gpx: { name: upload.name, fileName: upload.fileName, trackId: upload.trackId },
        device: navigator.userAgent.slice(0, 200),
        deviceId
    }, upload.points, upload.times, {
        // The device that uploaded the file signs it (it didn't record it, but it's who submitted it)
        sign: (sessionId, finishedAt) => signRoute(sessionId, { startedAt: upload.times[0], mode: 'gpx', finishedAt, points: upload.points, times: upload.times })
    });
    submitted.committed.catch(error => showMessage('GPX upload failed: ' + error.message, 'error'));
    watchSessionResult(submitted.id);
    clearGpx();
}

// --- Strava: connect, list recent activities, check and claim (same rules as GPX uploads) ---

const stravaPanel = $('stravaPanel');
let stravaStatus = null;        // { connected, connectedAt } once known
let stravaActivities = null;    // recent activities, loaded on request
let stravaBusy = false;

function renderStrava() {
    if (!stravaStatus) {
        stravaPanel.innerHTML = '';
        return;
    }
    if (!stravaStatus.connected) {
        stravaPanel.innerHTML = `
            <button class="strava-connect" data-strava="connect" ${active ? 'disabled' : ''}>Connect with Strava</button>
            <div class="quest-meta">Claim territory from runs you record in Strava. Read-only: we never post to Strava.</div>`;
        return;
    }
    const list = stravaActivities === null ? ''
        : stravaActivities.length === 0 ? '<div class="empty">No recent Strava activities</div>'
        : `<div class="strava-list">${stravaActivities.map(a => `
            <div class="strava-item ${a.claimable ? '' : 'unavailable'}">
                <span><b>${escapeHtml(a.name)}</b><br><small>${escapeHtml(a.sportType || '')} · ${escapeHtml(new Date(a.startDate).toLocaleString())} · ${a.distanceKm.toFixed(2)} km</small>
                ${a.claimable ? '' : `<br><small class="strava-reason">${escapeHtml(a.reason)}</small>`}</span>
                ${a.claimable ? `<button class="small finish" data-strava="check" data-id="${escapeHtml(a.id)}">Check</button>` : ''}
            </div>`).join('')}</div>`;
    stravaPanel.innerHTML = `
        <div class="strava-head">
            <span class="strava-mark">Strava</span> connected
            <a href="#" data-strava="disconnect">Disconnect</a>
        </div>
        <button class="small secondary" data-strava="list" ${stravaBusy ? 'disabled' : ''}>${stravaActivities ? 'Refresh' : 'Show my recent activities'}</button>
        ${list}`;
}

async function loadStravaStatus() {
    // Strava import is website-only for now (its sign-in returns to the website), and only on
    // projects whose server has it (dev for now)
    if (isNative() || !STRAVA_ENABLED) {
        document.querySelector('.strava-import').style.display = 'none';
        stravaStatus = null;
        renderStrava();
        return;
    }
    try {
        stravaStatus = await strava.status();
    } catch (error) {
        stravaStatus = null;   // not set up on this server yet: hide the panel
    }
    renderStrava();
}

// Back from Strava's approval page: ?strava=connected&state=…&code=…&scope=… (or &error=access_denied)
async function finishStravaConnect() {
    const params = new URLSearchParams(location.search);
    if (params.get('strava') !== 'connected') return;
    history.replaceState(null, '', location.pathname + location.hash);
    if (params.get('error')) {
        showToast('Strava connection cancelled.', 'play');
        return;
    }
    try {
        await strava.finish({ code: params.get('code'), state: params.get('state'), scope: params.get('scope') });
        showToast('Strava connected. Show your recent activities to claim one.', 'play');
        stravaActivities = null;
    } catch (error) {
        showToast('Could not connect Strava: ' + error.message, 'play');
    }
    await loadStravaStatus();
    if (isMobile()) openMenu('play');
}

stravaPanel.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-strava]');
    if (!button) return;
    e.preventDefault();
    const action = button.dataset.strava;
    try {
        if (action === 'connect') {
            button.disabled = true;
            await strava.connect();
        } else if (action === 'disconnect') {
            if (!confirm('Disconnect Strava? Territory you already claimed stays yours.')) return;
            await strava.disconnect();
            stravaActivities = null;
            await loadStravaStatus();
        } else if (action === 'list') {
            stravaBusy = true;
            renderStrava();
            stravaActivities = await strava.list();
        } else if (action === 'check') {
            button.disabled = true;
            button.textContent = 'Checking…';
            const route = await strava.route(button.dataset.id);
            clearGpx();
            gpxUpload = { name: route.name, fileName: null, trackId: `strava-${button.dataset.id}`, points: route.points, times: route.times, stravaId: button.dataset.id,
                category: categoryFromStrava(route.sportType) || 'run' };
            gpxUpload.check = checkGpx(gpxUpload);
            renderGpxResult();
            drawGpx();
        }
    } catch (error) {
        showMessage(error.message, 'error');
        if (error.details && error.details.reason === 'not-connected') await loadStravaStatus();
    } finally {
        stravaBusy = false;
        if (action !== 'check' && action !== 'connect') renderStrava();
        else if (action === 'check') { button.disabled = false; button.textContent = 'Check'; }
    }
});

// --- Map rendering ---

function renderTerritories() {
    territoryLayer.clearLayers();
    const hatchOf = assignHatches(allTerritories);
    // Highlighting: the player's own land is drawn last (on top), solid and outlined; the rest fades
    const ordered = highlightMine ? [...allTerritories.filter(t => t.userId !== userId), ...allTerritories.filter(t => t.userId === userId)] : allTerritories;
    for (const t of ordered) {
        // Colour by the team the land was won for, so team territory reads as one block; within it,
        // each member's land has its own hatching (hatching.js)
        const color = getUserColor(t.teamId || t.userId);
        let style = t.teamId
            ? { color, fillColor: `url(#${hatchPattern(color, hatchOf(t.teamId, t.userId))})`, fillOpacity: 1, weight: 2 }
            : { color, fillColor: color, fillOpacity: 0.3, weight: 2 };
        if (highlightMine) {
            style = t.userId === userId
                ? { color, fillColor: color, fillOpacity: 0.55, weight: 4, opacity: 1 }
                : { ...style, fillOpacity: t.teamId ? 0.3 : 0.1, weight: 1, opacity: 0.35 };
        }
        L.geoJSON(t.feature, { style }).bindPopup(`
            <span class="territory-type-badge ${t.type}">${t.type.charAt(0).toUpperCase() + t.type.slice(1)}</span>
            <b>${escapeHtml(playerName(t.userId))}</b><br>
            Area: ${t.area.toFixed(2)} km²<br>
            ${t.teamId ? `Won for: ${escapeHtml(teamName(t.teamId))}<br>` : ''}
            ${t.credit ? `Credit shared with ${ConflictResolver.creditSplit(t).slice(1).map(c => `${escapeHtml(playerName(c.userId))} (${c.area.toFixed(2)} km²)`).join(', ')}<br>` : ''}
            ${t.timestamp ? `Claimed: ${new Date(t.timestamp).toLocaleDateString()}` : ''}
        `).addTo(territoryLayer);
    }
    // Ground in this player's open runoffs (only the players in it see this)
    for (const r of runoffs.filter(x => x.status === 'open')) {
        const feature = TerritoryLib.deserializeTerritory(r);
        if (!feature) continue;
        L.geoJSON(feature, { style: { color: '#f59e0b', fillColor: '#f59e0b', fillOpacity: 0.2, weight: 2, dashArray: '2 6' } })
            .bindPopup(`<b>⚔️ Runoff ground</b><br>${r.area.toFixed(2)} km², decided ${escapeHtml(new Date(r.endsAt).toLocaleString())}`)
            .addTo(territoryLayer);
    }
    // Only this player sees their privacy zones and the land they hold inside them
    const mine = getUserColor((players[userId] && players[userId].teamId) || userId);
    for (const zone of myZones) {
        L.circle([zone.lat, zone.lng], { radius: zone.radiusM, interactive: false, color: '#475569', weight: 1, dashArray: '4 4', fill: false }).addTo(territoryLayer);
    }
    for (const t of myPrivateLand) {
        const style = highlightMine ? { color: mine, fillColor: mine, fillOpacity: 0.4, weight: 3, dashArray: '4 4' }
            : { color: mine, fillColor: mine, fillOpacity: 0.15, weight: 1, dashArray: '4 4' };
        L.geoJSON(t.feature, { style })
            .bindPopup(`<b>Your private land</b><br>Area: ${t.area.toFixed(2)} km²<br>In your privacy zone: it counts for you, but only you see it`)
            .addTo(territoryLayer);
    }
    // Highlighting: the routes that claimed the player's land, over everything (only they see them),
    // so ground they went round, such as a teammate's they couldn't take, still shows as theirs to see
    if (highlightMine && myRoutes) {
        for (const r of myRoutes.filter(x => x.points.length >= 2)) {
            L.polyline(r.points, { color: 'white', weight: 6, opacity: 0.9, interactive: false }).addTo(territoryLayer);
            L.polyline(r.points, { color: '#111827', weight: 3, opacity: 0.9 })
                .bindPopup(`<b>Your route</b>${r.finishedAt ? `<br>Claimed ${escapeHtml(new Date(r.finishedAt).toLocaleDateString())}` : ''}`)
                .addTo(territoryLayer);
        }
    }
}

// --- Profile → Highlight my claims: a view only (this device); scores don't change ---

function setHighlightMine(on) {
    highlightMine = Boolean(on);
    storageSet(`tc.highlightMine.${userId}`, highlightMine ? '1' : '');
    $('highlightMine').checked = highlightMine;
    if (highlightMine && !myRoutes) loadMyRoutes();
    invalidate('map');
}

async function loadMyRoutes() {
    if (myRoutesLoading) return;
    myRoutesLoading = true;
    try {
        myRoutes = await territoryClient.myClaimRoutes(userId);
        if (highlightMine) invalidate('map');
    } catch (error) {
        console.error('Failed to load your routes:', error);
    } finally {
        myRoutesLoading = false;
    }
}

$('highlightMine').addEventListener('change', (e) => {
    setHighlightMine(e.target.checked);
    if (e.target.checked) showToast('Your land and routes are highlighted on the map. Turn it off in Profile.', 'profile');
});

/**
 * Draw a privacy zone on the map: press at its middle and drag outwards (100 to 500 m, in 10 m steps),
 * then save or draw again. The map doesn't pan while drawing; pan and zoom first.
 * @returns {Promise<{ lat, lng, radiusM } | null>} null if cancelled
 */
function drawZone() {
    const { min, max } = ZONE_RADIUS_M;
    const wasCollapsed = panel.classList.contains('collapsed');
    panel.classList.add('collapsed');
    const bar = document.createElement('div');
    bar.className = 'zone-draw-bar';
    bar.innerHTML = `<span id="zoneDrawText">Move the map to the place, then press its middle and drag outwards (${min} to ${max} m).</span>
        <span><button type="button" class="small finish" id="zoneDrawSave" hidden>Save zone</button>
        <button type="button" class="small secondary" id="zoneDrawCancel">Cancel</button></span>`;
    document.body.appendChild(bar);
    const el = map.getContainer();
    el.classList.add('drawing-zone');
    let centre = null;
    let circle = null;
    let pointer = null;
    const radiusTo = (latlng) => Math.min(max, Math.max(min, Math.round(centre.distanceTo(latlng) / 10) * 10));
    const show = (radiusM) => {
        if (circle) circle.setRadius(radiusM);
        else circle = L.circle(centre, { radius: radiusM, interactive: false, color: '#475569', weight: 2, dashArray: '4 4', fillOpacity: 0.12 }).addTo(map);
        $('zoneDrawText').textContent = `${radiusM} m around. Save it, or press again to redraw.`;
        $('zoneDrawSave').hidden = false;
    };
    const down = (e) => {
        if (e.button > 0 || pointer !== null) return;
        pointer = e.pointerId;
        el.setPointerCapture(e.pointerId);
        centre = map.mouseEventToLatLng(e);
        if (circle) { circle.remove(); circle = null; }
        show(min);
        e.preventDefault();
        e.stopPropagation();
    };
    const move = (e) => {
        if (e.pointerId !== pointer) return;
        show(radiusTo(map.mouseEventToLatLng(e)));
        e.preventDefault();
        e.stopPropagation();
    };
    const up = (e) => {
        if (e.pointerId === pointer) pointer = null;
    };
    // Captured before Leaflet sees them, so the map doesn't pan under the finger
    el.addEventListener('pointerdown', down, true);
    el.addEventListener('pointermove', move, true);
    el.addEventListener('pointerup', up, true);
    el.addEventListener('pointercancel', up, true);
    map.dragging.disable();
    return new Promise((resolve) => {
        const finish = (zone) => {
            el.removeEventListener('pointerdown', down, true);
            el.removeEventListener('pointermove', move, true);
            el.removeEventListener('pointerup', up, true);
            el.removeEventListener('pointercancel', up, true);
            el.classList.remove('drawing-zone');
            map.dragging.enable();
            if (circle) circle.remove();
            bar.remove();
            if (!wasCollapsed) panel.classList.remove('collapsed');
            resolve(zone);
        };
        $('zoneDrawSave').addEventListener('click', () => finish({ lat: centre.lat, lng: centre.lng, radiusM: Math.round(circle.getRadius()) }));
        $('zoneDrawCancel').addEventListener('click', () => finish(null));
    });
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
            const holder = flagHolder(flag, allTerritories);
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
        // Steps quests: the places revealed to this player or team so far
        const progress = myStepsProgress(quest);
        if (progress) {
            for (const step of quest.steps || []) {
                const reveal = (progress.revealed || {})[step.id] || {};
                const done = ((progress.steps || {})[step.id] || {}).completedAt != null;
                ((reveal.open || {}).markers || []).forEach((m, index) => {
                    L.circle([m.lat, m.lng], { radius: m.radiusM || 30, interactive: false, color: '#b45309', weight: 2, fillOpacity: 0.12 }).addTo(flagLayer);
                    const marker = L.marker([m.lat, m.lng], {
                        icon: L.divIcon({ className: `quest-marker spy${done ? ' reached' : ''}`, html: done ? '✓' : '🕵️', iconSize: [24, 24], iconAnchor: [12, 12] })
                    }).bindPopup(`
                        <b>${escapeHtml(quest.title)}</b><br>
                        ${escapeHtml(step.title)}${reveal.open.text ? `<br>${escapeHtml(reveal.open.text)}` : ''}<br>
                        ${done ? '✓ Reached' : `Pass within ${m.radiusM || 30} m. Check in there to see what's next at once.`}
                    `).addTo(flagLayer);
                    flagMarkers.set(`${quest.id}:s:${step.id}:${index}`, marker);
                });
            }
        }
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
                ${quest.rules.markerOrder === 'sequential' || quest.metric === 'courseLoops' ? `<br><small>Markers count in order${quest.rules.allowReverse ? ', either way round' : ''}.</small>` : ''}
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

// --- Since your last visit: land won and lost by the player and their team, and who took it ---

function changesSince(since) {
    const team = teamOf(userId);
    const recent = ledger.filter(e => e.timestamp > since && e.delta);
    // Where a taker's claim is: their gain from the same claim
    const takenTo = e => (recent.find(g => g.delta > 0 && g.userId === e.claimedBy && g.timestamp === e.timestamp) || {}).territoryId || null;
    const sum = list => list.reduce((s, e) => s + Math.abs(e.delta), 0);
    const takers = (losses) => {
        const by = {};
        for (const e of losses.filter(x => x.claimedBy && x.reason === 'loss')) {
            const row = by[e.claimedBy] || (by[e.claimedBy] = { userId: e.claimedBy, area: 0, territoryId: null });
            row.area += -e.delta;
            row.territoryId = row.territoryId || takenTo(e);
        }
        return Object.values(by).sort((a, b) => b.area - a.area);
    };
    const mine = recent.filter(e => e.userId === userId);
    const teammates = team ? recent.filter(e => e.teamId === team && e.userId !== userId) : [];
    const part = list => ({ won: sum(list.filter(e => e.delta > 0)), lost: sum(list.filter(e => e.delta < 0)), takers: takers(list.filter(e => e.delta < 0)) });
    return { team, mine: part(mine), teamPart: part(teammates) };
}

// Tapestries: this player's, and their team's
function renderTapestries() {
    $('playerTapestry').innerHTML = tapestryHtml(allPatches.filter(p => p.ownerType === 'player' && p.ownerId === userId),
        'No patches yet: claim your first loop to earn one.');
    const team = myTeam();
    $('teamTapestry').innerHTML = team
        ? `<h3>${escapeHtml(team.name)} tapestry</h3>
            <p class="quest-meta">Sewn from the team's patches: its first land, land milestones and team quests.</p>
            ${tapestryHtml(allPatches.filter(p => p.ownerType === 'team' && p.ownerId === team.id), 'No team patches yet: the team\'s first land earns one.')}`
        : '<h3>Team tapestry</h3><p class="quest-meta">Join or start a team (the Team tab) to begin a team tapestry.</p>';
}

// This player's and their team's patches
const myPatches = list => list.filter(p => (p.ownerType === 'player' && p.ownerId === userId)
    || (p.ownerType === 'team' && p.ownerId === teamOf(userId)));

// Which patches this device has shown already (patches show the month earned, not the time)
function markPatchesSeen() {
    storageSet(`tc.patchesSeen.${userId}`, JSON.stringify(myPatches(allPatches).map(p => p.id + ':' + (p.level || '') + ':' + (p.value ?? ''))));
}

function unseenPatches() {
    let seen = null;
    try { seen = JSON.parse(storageGet(`tc.patchesSeen.${userId}`) || 'null'); } catch (error) { seen = null; }
    if (!seen) return [];   // first time on this device: nothing is "new"
    const known = new Set(seen);
    return myPatches(allPatches).filter(p => !known.has(p.id + ':' + (p.level || '') + ':' + (p.value ?? '')));
}

// Once per visit, when the check-in, the ledger and the patches are all in
function showChangesSince() {
    if (summaryShown || !ledgerLoaded || !patchesLoaded || !stepsLoaded || summarySince === undefined) return;
    summaryShown = true;
    const newPatches = unseenPatches();
    markPatchesSeen();
    if (!summarySince) return;   // first visit
    const { team, mine, teamPart } = changesSince(summarySince);
    const km2 = n => `${n.toFixed(2)} km²`;
    const takerRows = list => list.map(t => `<li>${escapeHtml(playerName(t.userId))}${players[t.userId] && players[t.userId].teamId ? ` (${escapeHtml(teamName(players[t.userId].teamId))})` : ''} took ${km2(t.area)}${t.territoryId ? ` · <a href="#" data-show-territory="${escapeHtml(t.territoryId)}">show</a>` : ''}</li>`).join('');
    const section = (title, p) => (p.won || p.lost ? `
        <h4>${title}</h4>
        <p>${p.won ? `🟢 Won ${km2(p.won)}` : ''}${p.won && p.lost ? ' · ' : ''}${p.lost ? `🔴 Lost ${km2(p.lost)}` : ''}</p>
        ${p.takers.length ? `<ul>${takerRows(p.takers)}</ul>` : ''}` : '');
    const steps = stepNews(mySteps, () => ({ since: summarySince }))
        .map(({ quest, items }) => `<h4>${escapeHtml(quest.title)}</h4><ul>${items.map(n => `<li>${stepNewsText(quest, n)}</li>`).join('')}</ul>`).join('');
    const body = section('You', mine) + (team ? section(`Your team, ${escapeHtml(teamName(team))} (your teammates)`, teamPart) : '')
        + steps
        + (newPatches.length ? `<h4>New patches</h4>${tapestryHtml(newPatches, '', allPatches)}` : '');
    if (!body) return;
    $('sinceTitle').textContent = `Since your last visit (${new Date(summarySince).toLocaleString()})`;
    $('sinceBody').innerHTML = body;
    $('sinceDialog').showModal();
}

$('sinceClose').addEventListener('click', () => $('sinceDialog').close());
$('sinceBody').addEventListener('click', (e) => {
    const link = e.target.closest('[data-show-territory]');
    if (!link) return;
    e.preventDefault();
    const t = allTerritories.find(x => x.id === link.dataset.showTerritory);
    $('sinceDialog').close();
    if (!t) return showToast('That land has changed hands again since', 'play');
    if (isMobile()) closeMenu();
    const bannerBottom = $('statsBanner').getBoundingClientRect().bottom;
    map.fitBounds(L.geoJSON(t.feature).getBounds(), {
        paddingTopLeft: [30, bannerBottom + 20],
        paddingBottomRight: [isMobile() ? 30 : panel.offsetWidth + 46, 30]
    });
});

// --- Runoffs: ground claimed by two teams at the same time, decided by an event (runoffs.js) ---

const RUNOFF_SHOW_DECIDED_MS = 7 * 24 * 3600e3;

function runoffText(r) {
    const kind = RUNOFF_KINDS[r.kind];
    const rivals = r.playerIds.filter(id => id !== userId)
        .map(id => `${playerName(id)}${r.teams && r.teams[id] ? ` (${teamName(r.teams[id])})` : ''}`).join(', ');
    const result = id => (r.results && typeof r.results[id] === 'number' ? kind.format(r.results[id]) : 'nothing yet');
    if (r.status === 'decided') {
        const how = r.decidedBy === 'tie' ? ' A tie: it went to the first claim.' : r.decidedBy === 'no-result' ? ' Nobody completed the event, so it went to the first claim.' : '';
        const won = r.winnerId === userId;
        return { title: won ? '🏆 You won a runoff' : `Runoff lost to ${escapeHtml(playerName(r.winnerId))}`,
            body: `${escapeHtml(r.label)}: ${r.playerIds.map(id => `${escapeHtml(id === userId ? 'you' : playerName(id))} ${escapeHtml(result(id))}`).join(', ')}.${how} ${won ? `${(r.awardedArea || 0).toFixed(2)} km² is yours.` : ''}` };
    }
    return { title: `⚔️ Runoff with ${escapeHtml(rivals)}`,
        body: `You both claimed ${r.area.toFixed(2)} km² (outlined in orange) at the same time. It goes to ${escapeHtml(kind.describe(r.hours))}: ends ${escapeHtml(new Date(r.endsAt).toLocaleString())}. Until then it stays as it was. Best so far: you ${escapeHtml(result(userId))}; ${r.playerIds.filter(id => id !== userId).map(id => `${escapeHtml(playerName(id))} ${escapeHtml(result(id))}`).join(', ')}. A tie, or nobody completing it, gives it to the first claim.` };
}

const visibleRunoffs = () => runoffs.filter(r => r.status === 'open' || (r.status === 'decided' && Date.now() - (r.decidedAt || 0) < RUNOFF_SHOW_DECIDED_MS))
    .sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || b.startsAt - a.startsAt);

function renderRunoffs() {
    $('runoffList').innerHTML = visibleRunoffs().map((r) => {
        const { title, body } = runoffText(r);
        return `<div class="runoff-card"><h4>${title}</h4><div>${body}</div></div>`;
    }).join('');
}

// At sign-in (and when one starts or is decided): a prompt with runoffs this player hasn't seen yet
function announceRunoffs() {
    let seen = {};
    try { seen = JSON.parse(storageGet('tc.runoffsSeen') || '{}'); } catch (error) { seen = {}; }
    const fresh = visibleRunoffs().filter(r => seen[r.id] !== r.status);
    if (!fresh.length) return;
    $('runoffDialogBody').innerHTML = fresh.map((r) => {
        const { title, body } = runoffText(r);
        return `<div class="runoff-card"><h4>${title}</h4><div>${body}</div></div>`;
    }).join('');
    for (const r of fresh) seen[r.id] = r.status;
    storageSet('tc.runoffsSeen', JSON.stringify(seen));
    if (!$('runoffDialog').open) $('runoffDialog').showModal();
}
$('runoffDialogClose').addEventListener('click', () => $('runoffDialog').close());

// Out now, for players who chose to be shown to this player (presence.update; database rules)
function isQuesting(id, now = Date.now()) {
    const p = presence[id];
    return Boolean(p && p.activeSince) && now - (p.lastActiveAt || 0) < PRESENCE_TIMEOUT_MS;
}

const privateTotals = () => Object.fromEntries(Object.entries(players).map(([id, p]) => [id, p.privateLandKm2 || 0]));

// Live stats banner: questors, questing now, leaders and your rank, plus the full ranks dropdown
function renderBanner() {
    const now = Date.now();
    const shown = { ...presence };
    // This player always sees themselves, whoever else they're shown to
    if (active && userId && !shown[userId]) shown[userId] = { activeSince: startTime || now, activeMode: mode, lastActiveAt: now };
    const questing = Object.entries(shown)
        .filter(([id, p]) => p.activeSince && now - (p.lastActiveAt || 0) < PRESENCE_TIMEOUT_MS)
        .sort((a, b) => a[1].activeSince - b[1].activeSince);
    const unnamed = Math.max(0, questingCount - questing.length);
    $('statQuestors').textContent = Object.keys(players).length;
    $('statQuesting').textContent = Math.max(questingCount, questing.length);
    $('questingList').innerHTML = (questing.length === 0 && !unnamed ? '<div class="empty">Nobody is out right now</div>' : questing.map(([id, p]) => `
        <div class="leaderboard-item ${id === userId ? 'me' : ''}">
            <span>${escapeHtml(playerName(id))}${players[id] && players[id].teamId ? ` · ${escapeHtml(teamName(players[id].teamId))}` : ''}</span>
            <span>${p.activeMode === 'click' ? 'test · ' : ''}${QuestRules.formatDuration(now - p.activeSince)}</span>
        </div>
    `).join('')) + (unnamed ? `<div class="empty">${questing.length ? '+ ' : ''}${unnamed} player${unnamed > 1 ? 's' : ''} out who ${unnamed > 1 ? "aren't" : "isn't"} shown by name</div>` : '');

    const leaders = landLeaderboard(allTerritories, Infinity, privateTotals());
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
    if (active && userId) identity.presence.update({ active: false }).catch(() => {});
});

function renderMyStats() {
    const mine = allTerritories.filter(t => t.userId === userId);
    $('myLand').textContent = landHeld(userId).toFixed(2);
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

// --- Quests tab: Participating (default), Available, Past results ---

let questView = 'participating';
let myResults = [];   // lasting results kept by the server, even for deleted quests

const RESULT_LABELS = {
    won: { text: '🏆 Won', css: 'won' },
    completed: { text: '✓ Completed', css: 'completed' },
    failed: { text: '✗ Not completed', css: 'failed' },
    cancelled: { text: 'Cancelled by the organisers', css: 'cancelled' },
    took_part: { text: 'Took part', css: 'completed' }
};

// The server's standings are authoritative (and final once the quest is settled);
// until its first run, work them out here from the same records
function questStandings(raw, status, now) {
    if (status === 'upcoming') return [];
    const saved = raw.final || raw.live;
    return saved && saved.standings ? saved.standings : QuestRules.standings(raw, questRecords(), now, { paymentsEnabled });
}

// Taking part: entered (or joined) a quest, or scored in one that's open to everyone
function isTakingPart(quest, standings) {
    const entered = entries.some(e => e.questId === quest.id && e.userId === userId && e.status === 'active');
    if (quest.entry.required) return entered;
    return entered || standings.some(row => isMine(row.key));
}

function sortQuests(questsToSort) {
    return questsToSort.map(q => q).sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) || a.quest.endsAt - b.quest.endsAt);
}

function renderQuests() {
    watchMySteps();
    // Answers being typed survive the list being drawn again
    const typing = [...questList.querySelectorAll('[data-step-answer-input]')].map(i => [i.dataset.stepAnswerInput, i.value, i === document.activeElement]);
    renderQuestList();
    for (const [ref, value, focused] of typing) {
        const input = questList.querySelector(`[data-step-answer-input="${ref}"]`);
        if (!input) continue;
        input.value = value;
        if (focused) input.focus();
    }
}

function renderQuestList() {
    const now = Date.now();
    const participating = [];
    const available = [];
    const finishing = [];   // ended, results not final yet
    for (const raw of quests) {
        const quest = QuestRules.normalize(raw);
        if (!QUEST_METRICS[quest.metric] || !forMyTeam(raw)) continue;
        const status = QuestRules.status(raw, now);
        const standings = questStandings(raw, status, now);
        const mine = isTakingPart(quest, standings);
        const item = { quest: raw, status, standings };
        if (status === 'ended') {
            if (mine && !myResults.some(r => r.questId === raw.id)) finishing.push(item);
        } else if (mine) {
            participating.push(item);
        } else {
            available.push(item);
        }
    }
    const hiddenCount = myResults.filter(r => r.hidden).length;
    const showHidden = $('showHiddenResults').checked;
    const past = myResults.filter(r => showHidden || !r.hidden);

    $('questBadge').textContent = participating.concat(available).filter(i => i.status === 'active').length || '';
    $('countParticipating').textContent = participating.length || '';
    $('countAvailable').textContent = available.length || '';
    $('countPast').textContent = myResults.length - hiddenCount || '';
    document.querySelectorAll('#questViews button').forEach(b => b.classList.toggle('active', b.dataset.view === questView));
    $('showHiddenRow').hidden = questView !== 'past' || hiddenCount === 0;
    $('hiddenCount').textContent = `(${hiddenCount})`;

    if (questView === 'participating') {
        questList.innerHTML = participating.length
            ? sortQuests(participating).map(({ quest, status, standings }) => questCard(quest, status, now, standings)).join('')
            : `<div class="empty">You're not taking part in any quests right now.${available.length ? ` <a href="#" data-view-link="available">See ${available.length} available quest${available.length === 1 ? '' : 's'}</a>` : ''}</div>`;
    } else if (questView === 'available') {
        questList.innerHTML = available.length
            ? sortQuests(available).map(({ quest, status, standings }) => questCard(quest, status, now, standings, { available: true })).join('')
            : '<div class="empty">No other quests open right now. Check back soon.</div>';
    } else {
        const cards = [
            ...finishing.map(({ quest, standings }) => questCard(quest, 'ended', now, standings, { finishing: true })),
            ...past.map(resultCard)
        ];
        questList.innerHTML = cards.length ? cards.join('') : '<div class="empty">No past quests yet. Your results appear here when a quest ends.</div>';
    }
}

// A finished quest, from the lasting result (works even if the quest was deleted)
function resultCard(r) {
    const label = RESULT_LABELS[r.outcome] || RESULT_LABELS.took_part;
    const gone = !quests.some(q => q.id === r.questId);
    const place = r.rank ? `${ordinal(r.rank)} of ${r.of}` : '';
    const facts = [place, r.score, r.timeMs != null && r.completed ? QuestRules.formatDuration(r.timeMs) : '', r.points ? `+${r.points} pts` : ''].filter(Boolean).join(' · ');
    return `
        <div class="quest-card ended result ${r.hidden ? 'hidden-result' : ''}">
            <div class="quest-meta">${escapeHtml(new Date(r.startsAt).toLocaleDateString())} – ${escapeHtml(new Date(r.endsAt).toLocaleDateString())} · ${escapeHtml(r.metricLabel || '')}${gone ? ' · quest since removed' : ''}</div>
            <h4>${escapeHtml(r.title)}</h4>
            ${r.description ? `<p>${escapeHtml(r.description)}</p>` : ''}
            ${r.goal ? `<div class="quest-goal">${escapeHtml(r.goal)}</div>` : ''}
            <div class="result-line ${label.css}"><b>${label.text}</b>${facts ? ` · ${escapeHtml(facts)}` : ''}</div>
            ${r.teamName ? `<div class="quest-meta">For ${escapeHtml(r.teamName)}${r.yourPart ? ` · your part ${escapeHtml(r.yourPart)}` : ''}</div>` : ''}
            ${r.winner ? `<div class="quest-meta">Winner: ${escapeHtml(r.winner)}</div>` : ''}
            <button class="small secondary" data-hide-result="${escapeHtml(r.id)}" data-hidden="${r.hidden ? '1' : ''}">${r.hidden ? 'Show in my results' : 'Hide'}</button>
        </div>`;
}

function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// What it costs to take part
function entryText(quest) {
    if (!quest.entry.required) {
        return quest.participants === 'teams' && !myTeamId()
            ? 'No entry needed: join a team and its activities count'
            : 'No entry needed: your activities count automatically';
    }
    const fee = quest.entry.fee && quest.entry.fee.amount > 0 ? quest.entry.fee : null;
    if (!fee) return 'Entry: free';
    return paymentsEnabled ? `Entry: ${fee.amount} ${fee.currency}` : `Entry: ${fee.amount} ${fee.currency}, free while we're testing`;
}

document.getElementById('questViews').addEventListener('click', (e) => {
    const button = e.target.closest('[data-view]');
    if (!button) return;
    questView = button.dataset.view;
    renderQuests();
});
$('showHiddenResults').addEventListener('change', renderQuests);

function questRecords() {
    return { activities, ledger, questEvents, entries, territories: allTerritories, questSteps: mySteps };
}

// Quest wording comes from the engine, so the admin quest builder's preview matches these cards
const formatQuestValue = (quest, value) => QuestRules.formatValue(quest, value);

const categoryLabels = () => Object.fromEntries(categories.map(c => [c.id, c.label]));

function questChips(quest) {
    return QuestRules.ruleChips(quest, { paymentsEnabled, categoryLabels: categoryLabels() })
        .map(chip => `<span class="chip-rule">${escapeHtml(chip)}</span>`).join('');
}

// Every rule of the quest in plain words: open on quests the player hasn't joined, so they read it first
function questRules(quest, open) {
    const lines = QuestRules.ruleText(quest, { paymentsEnabled, categoryLabels: categoryLabels() });
    return `<details class="quest-rules" ${open ? 'open' : ''}><summary>How this quest works</summary>
        <ul>${lines.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul></details>`;
}

function questCard(raw, status, now, standingsIn = null, { available = false, finishing = false } = {}) {
    const quest = QuestRules.normalize(raw);
    const metric = QUEST_METRICS[quest.metric];
    const target = QuestRules.target(quest);
    const timing = status === 'active' ? `Live · ${QuestRules.formatDuration(quest.endsAt - now)} left`
        : status === 'upcoming' ? `Starts in ${QuestRules.formatDuration(quest.startsAt - now)}`
        : `Ended ${new Date(quest.endsAt).toLocaleDateString()}`;

    const standings = standingsIn || questStandings(raw, status, now);

    const doneMark = (row) => quest.goal.kind !== 'leaderboard' && row.completed
        ? ` ✓${row.timeMs != null ? ` ${QuestRules.formatDuration(row.timeMs)}` : ''}` : '';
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
            <div class="quest-you">${mine.completed ? `✓ Completed${mine.timeMs != null ? ` in ${QuestRules.formatDuration(mine.timeMs)}` : ''}` : `You: ${QuestRules.progressText(quest, mine.value, target)}`}</div>`;
    } else if (mine && mine.rank > 5) {
        you = `<div class="quest-you">You: #${mine.rank} · ${formatQuestValue(quest, mine.value)}</div>`;
    }

    // Outcome once it's over
    let result = '';
    if (finishing) result = '<div class="quest-meta">The quest has ended: your result will be final within 15 minutes.</div>';
    if (status === 'ended' && standings.length) {
        result += `<div class="quest-winner">🏆 ${escapeHtml(competitorName(standings[0].key))} leads</div>`;
        const outcome = QuestRules.outcomes(quest, standings, quest.endsAt + QUEST_SETTLE_GRACE_MS + 1).find(o => isMine(o.key));
        if (outcome) result += `<div class="quest-you">Your result: ${{ won: '🏆 Won', completed: '✓ Completed', failed: '✗ Failed' }[outcome.outcome]}</div>`;
    }

    // Entering
    const myEntry = entries.find(e => e.questId === quest.id && e.userId === userId && e.status === 'active');
    // Entered with another team: what they do counts for no one until they enter again
    const otherTeam = myEntry && (myEntry.teamId || '') !== myTeamId();
    let entry = '';
    if (quest.entry.required && status !== 'ended') {
        entry = otherTeam
            ? `<div class="quest-meta">You entered with another team: enter again to count for ${myTeamId() ? 'your team now' : 'yourself'}</div>
               <button class="small start" data-enter="${quest.id}">Enter again</button>`
            : myEntry
            ? `<div class="quest-meta">✓ You entered ${escapeHtml(new Date(myEntry.enteredAt).toLocaleString())}</div>
               <button class="small secondary" data-withdraw="${quest.id}">Withdraw</button>`
            : `<button class="small start" data-enter="${quest.id}">Enter quest</button>`;
    } else if (status !== 'ended') {
        // Open to everyone: activities count anyway; joining puts it on the player's list
        const scored = standings.some(row => isMine(row.key));
        entry = myEntry || scored
            ? `<div class="quest-meta">✓ You're taking part: your activities count automatically</div>
               ${myEntry && !scored ? `<button class="small secondary" data-withdraw="${quest.id}">Leave</button>` : ''}`
            : `<button class="small start" data-enter="${quest.id}">Join quest</button>`;
    }

    // Flags and markers, with links to show them on the map
    const flags = (quest.map.flags || []).map((flag, index) => {
        const holder = flagHolder(flag, allTerritories);
        const link = status === 'ended' ? '' : ` · <a href="#" data-show="${quest.id}:f${index}">show</a>`;
        return `<div class="quest-meta">🚩 Flag ${index + 1}: ${holder ? escapeHtml(competitorName(holder.key)) : 'unclaimed'}${link}</div>`;
    }).join('');
    const teamless = quest.participants === 'teams' && !myTeamId() && status !== 'ended'
        ? '<div class="quest-meta team-needed">👥 Team quest: <a href="#" data-goto-team>join or create a team</a> to take part</div>' : '';
    const markerCount = (quest.map.markers || []).length;
    const markers = markerCount && status !== 'ended'
        ? `<div class="quest-meta">${quest.metric === 'courseLoops' ? `🔁 A course of ${markerCount} markers, in order${quest.rules.allowReverse ? ', either way round' : ''}` : `📍 ${myMarkerIndexes(quest).size} of ${markerCount} markers reached`} · <a href="#" data-show="${quest.id}:m0">show</a></div>`
        : '';

    const steps = quest.metric === 'steps' ? stepsSection(quest, status, Boolean(myEntry && !otherTeam)) : '';

    return `
        <div class="quest-card ${status}">
            <div class="quest-meta">${timing} · ${escapeHtml(metric.label)}</div>
            <h4>${escapeHtml(quest.title)}</h4>
            ${quest.description ? `<p>${escapeHtml(quest.description)}</p>` : ''}
            <div class="quest-goal">${escapeHtml(QuestRules.describeGoal(quest))}</div>
            ${quest.teamId ? `<div class="quest-meta">👥 Just for ${escapeHtml(teamName(quest.teamId))}, set by the captain: ranked against your teammates. Taking part earns you a patch (upgraded for completing or winning); no quest points.</div>` : ''}
            <div class="quest-chips">${questChips(quest)}</div>
            ${questRules(quest, available)}
            ${available ? `<div class="quest-entry-cost">${escapeHtml(entryText(quest))}</div>` : ''}
            ${available && standings.length ? `<div class="quest-meta">${standings.length} ${quest.participants === 'teams' ? 'team' : 'player'}${standings.length === 1 ? '' : 's'} taking part</div>` : ''}
            ${teamless}
            ${flags}${markers}
            ${steps}
            ${you}
            ${top ? `<ol>${top}</ol>` : status !== 'upcoming' ? '<div class="quest-meta">No scores yet</div>' : ''}
            ${result}
            ${entry}
        </div>`;
}


// --- Steps quests (spy hunts and, later, story quests): each step, what it revealed, and what you can do ---

function myStepsKey(quest) {
    if (quest.participants === 'teams') return myTeamId() ? `team:${myTeamId()}` : null;
    return `player:${userId}`;
}

function myStepsProgress(quest) {
    if (quest.metric !== 'steps') return null;
    const key = myStepsKey(quest);
    return mySteps.find(p => p.questId === quest.id && p.key === key) || null;
}

function stepsSection(quest, status, entered) {
    if (status === 'upcoming') return '<div class="quest-meta">🕵️ Its steps show once it starts</div>';
    const progress = myStepsProgress(quest);
    if (!progress) return entered ? '<div class="quest-meta">🕵️ Opening your first steps…</div>' : '';
    const canAct = entered && status === 'active';
    const captain = quest.participants === 'teams' && myTeam() && captainOf(myTeam()) === userId;
    const teammates = entries.filter(e => e.questId === quest.id && e.status === 'active' && e.teamId === myTeamId()).map(e => e.userId);
    const rows = (quest.steps || []).map((step) => {
        const mine = (progress.steps || {})[step.id] || {};
        const reveal = (progress.revealed || {})[step.id] || {};
        const done = mine.completedAt != null;
        const open = mine.openedAt != null && !done;
        const ref = `${quest.id}|${step.id}`;
        const byTeam = quest.participants !== 'teams' || step.by === 'team';
        const doer = quest.participants !== 'teams' ? userId : byTeam ? '*' : (mine.assignee || null);
        const mineToDo = doer === '*' || doer === userId;
        let state;
        if (done) state = `✓ Done${mine.completedBy ? ` by ${escapeHtml(playerName(mine.completedBy))}` : ''}`;
        else if (open) state = byTeam ? (quest.participants === 'teams' ? 'Open · anyone on the team' : 'Open')
            : `Open · ${mine.assignee ? escapeHtml(playerName(mine.assignee)) : 'nobody has taken it'}`;
        else if (reveal.early) state = '👀 Shown early: it opens once your route confirms the step before';
        else state = `🔒 Waits for ${escapeHtml((step.needs || []).map(id => ((quest.steps || []).find(s => s.id === id) || {}).title || id).join(' and '))}`;
        const texts = [reveal.open && reveal.open.text, reveal.done && reveal.done.text].filter(Boolean)
            .map(t => `<div class="step-reveal">${escapeHtml(t)}</div>`).join('');
        const places = ((reveal.open || {}).markers || []).length && !done
            ? `<a href="#" data-show="${quest.id}:s:${step.id}:0">show on map</a>` : '';
        const actions = [];
        if (canAct && open) {
            if (!byTeam && !mine.assignee) actions.push(`<button class="small start" data-step-take="${ref}">Take it</button>`);
            if (!byTeam && mine.assignee && (mine.assignee === userId || captain)) actions.push(`<button class="small secondary" data-step-release="${ref}">${mine.assignee === userId ? 'Give it up' : 'Take it back'}</button>`);
            if (!byTeam && captain && teammates.length) {
                actions.push(`<select data-step-assignee="${ref}">${teammates.map(id => `<option value="${escapeHtml(id)}" ${id === mine.assignee ? 'selected' : ''}>${escapeHtml(playerName(id))}</option>`).join('')}</select>
                    <button class="small secondary" data-step-assign="${ref}">Assign</button>`);
            }
            if (mineToDo && step.kind === 'answer') {
                actions.push(`<input type="text" data-step-answer-input="${ref}" placeholder="Your answer" maxlength="200" />
                    <button class="small start" data-step-answer="${ref}">Check</button>`);
            }
        }
        // Checking in also works on a step shown early, so a team can go marker to marker in one activity
        if (canAct && (open || (reveal.early && !done)) && mineToDo && step.kind === 'activity' && ((reveal.open || {}).markers || []).length) {
            actions.push(`<button class="small start" data-step-checkin="${ref}">📍 Check in here</button>`);
        }
        return `<li class="step ${done ? 'done' : open ? 'open' : 'closed'}">
            <b>${escapeHtml(step.title)}</b> <span class="quest-meta">${state}${places ? ` · ${places}` : ''}</span>
            ${texts}
            ${actions.length ? `<div class="step-actions">${actions.join(' ')}</div>` : ''}
        </li>`;
    }).join('');
    return `<ol class="steps">${rows}</ol>`;
}

// Where the player is now: the activity being recorded, or one reading from the phone
function currentPosition() {
    const last = routePoints[routePoints.length - 1];
    const lastAt = routeTimes[routeTimes.length - 1];
    if (session && last && Date.now() - lastAt < 30e3) return Promise.resolve({ lat: last[0], lng: last[1] });
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) { reject(new Error('This device can\'t share its location')); return; }
        navigator.geolocation.getCurrentPosition(
            p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
            error => reject(new Error(error.code === 1 ? 'Allow location to check in' : 'Could not find where you are')),
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 });
    });
}

async function stepAction(target) {
    const [kind] = Object.keys(target.dataset).filter(k => k.startsWith('step')).map(k => k.replace(/^step/, '').toLowerCase());
    const [questId, stepId] = Object.values(target.dataset)[0].split('|');
    const label = target.textContent;
    target.disabled = true;
    try {
        if (kind === 'take') await questClient.steps.take(questId, stepId);
        if (kind === 'release') await questClient.steps.release(questId, stepId);
        if (kind === 'assign') {
            const select = questList.querySelector(`[data-step-assignee="${questId}|${stepId}"]`);
            await questClient.steps.assign(questId, stepId, select.value);
            showToast(`Assigned to ${playerName(select.value)}.`, 'quests');
        }
        if (kind === 'answer') {
            const input = questList.querySelector(`[data-step-answer-input="${questId}|${stepId}"]`);
            if (!input.value.trim()) { target.disabled = false; return; }
            const { correct, opened } = await questClient.steps.answer(questId, stepId, input.value);
            showToast(correct ? `✓ That's it!${opened && opened.length ? ' Something new has opened.' : ''}` : 'Not that: try again.', 'quests');
            if (correct) input.value = '';
        }
        if (kind === 'checkin') {
            target.textContent = 'Finding you…';
            const { here, revealed } = await questClient.steps.checkIn(questId, stepId, await currentPosition());
            showToast(here ? `📍 Checked in.${revealed && revealed.length ? ' The next one is on your map.' : ''} It counts once your activity is saved.`
                : 'Not there yet: get within the circle and try again.', 'quests');
        }
    } catch (error) {
        showToast(error.message, 'quests');
    } finally {
        target.disabled = false;
        target.textContent = label;
    }
}

questList.addEventListener('click', async (e) => {
    const stepButton = e.target.closest('[data-step-take], [data-step-release], [data-step-assign], [data-step-answer], [data-step-checkin]');
    if (stepButton) {
        e.preventDefault();
        await stepAction(stepButton);
        return;
    }
    if (e.target.closest('[data-goto-team]')) {
        e.preventDefault();
        goToTeamPage();
        return;
    }
    const viewLink = e.target.closest('[data-view-link]');
    if (viewLink) {
        e.preventDefault();
        questView = viewLink.dataset.viewLink;
        renderQuests();
        return;
    }
    const hide = e.target.closest('[data-hide-result]');
    if (hide) {
        hide.disabled = true;
        questClient.setResultHidden(hide.dataset.hideResult, !hide.dataset.hidden)
            .catch(error => { showToast('Could not update: ' + error.message, 'quests'); hide.disabled = false; });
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
        await (entering ? questClient.enter(questId) : questClient.withdraw(questId));
        const open = !QuestRules.normalize(quests.find(q => q.id === questId) || {}).entry.required;
        showToast(entering
            ? (open ? "You've joined: it's on your Participating list, and your activities count." : "You're in! Activities from now on count for this quest.")
            : (open ? 'Removed from your list.' : 'You have withdrawn from the quest.'), 'quests');
    } catch (error) {
        if (error.details && error.details.reason === 'needs-team') {
            // Team quest without a team: pick one, then they're entered automatically
            pendingQuestEntry = questId;
            invalidate('panel');   // show the "join or create a team" notice now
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

// Land on the map (with shares of teammates' land) plus land in the player's privacy zones (counted, not shown)
function landHeld(id) {
    const shown = allTerritories.reduce((sum, t) => sum + ConflictResolver.creditSplit(t)
        .filter(share => share.userId === id).reduce((s, share) => s + share.area, 0), 0);
    return shown + ((players[id] && players[id].privateLandKm2) || 0);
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
                <span><b>${escapeHtml(t.name)}</b><br><small>${t.members} of ${teamLimit} member${teamLimit === 1 ? '' : 's'} · captain ${escapeHtml(playerName(captainOf(t)))} · ${(t.score || 0).toFixed(1)} km² won</small></span>
                <span>${t.members >= teamLimit ? '<small>Full</small>' : t.joinPolicy === 'invite' ? '<small>Invite only</small>' : `<button class="small start" data-team-action="join" data-team="${t.id}">Join</button>`}</span>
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

    // Each member's hatching on the team's land, as a key
    const hatchOf = assignHatches(allTerritories);
    const teamColour = getUserColor(team.id);
    const memberRows = members.map(([id, p]) => `
        <div class="team-row ${id === userId ? 'me' : ''}">
            <span>${hatchSwatch(teamColour, hatchOf(team.id, id))} ${isQuesting(id, now) ? '<span class="live-dot" title="Questing now"></span>' : ''}<a href="#" data-profile="${escapeHtml(id)}"><b>${escapeHtml(playerName(id))}</b></a>${id === captainId ? ' 👑' : ''}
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
        // Members entered with this team (one who entered with another team has to enter again)
        const entered = entries.filter(e => e.questId === quest.id && e.status === 'active' && e.teamId === team.id
            && players[e.userId] && players[e.userId].teamId === team.id);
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

    // Quests the captain set inside the team: members ranked against each other
    const insideQuests = quests.filter(q => q.teamId === team.id && QUEST_METRICS[q.metric] && (q.endsAt > now || now - q.endsAt < 7 * DAY))
        .sort((a, b) => a.endsAt - b.endsAt);
    const insideRows = insideQuests.map((raw) => {
        const quest = QuestRules.normalize(raw);
        const status = QuestRules.status(raw, now);
        const standings = status === 'upcoming' ? [] : QuestRules.standings(quest, questRecords(), now, { paymentsEnabled });
        const timing = status === 'active' ? `${QuestRules.formatDuration(quest.endsAt - now)} left`
            : status === 'upcoming' ? `starts in ${QuestRules.formatDuration(quest.startsAt - now)}` : 'ended';
        return `
            <div class="quest-card ${status}">
                <div class="quest-meta">${timing} · ${escapeHtml(QUEST_METRICS[quest.metric].label)}</div>
                <h4>${escapeHtml(quest.title)}</h4>
                ${quest.description ? `<p>${escapeHtml(quest.description)}</p>` : ''}
                <div class="quest-goal">${escapeHtml(QuestRules.describeGoal(quest))}</div>
                ${standings.length ? `<ol class="contributors">${standings.map(r => `<li class="${isMine(r.key) ? 'me' : ''}">${escapeHtml(competitorName(r.key))}<span>${formatQuestValue(quest, r.value)}${r.completed && quest.goal.kind !== 'leaderboard' ? ' ✓' : ''}</span></li>`).join('')}</ol>`
                    : `<div class="quest-meta">${status === 'upcoming' ? 'Not started yet' : 'No one has scored yet: every member\'s activities count'}</div>`}
                ${amCaptain && status !== 'ended' ? `<button class="small secondary" data-cancel-team-quest="${quest.id}">Cancel quest</button>` : ''}
            </div>`;
    }).join('');
    const canBuild = captainQuestsAllowed(team, gameSettings);
    const unitWord = { distance: 'km', activities: 'activities', areaGained: 'km²' };
    const questForm = amCaptain && canBuild.ok ? `
        <details class="team-quest-form"><summary>Set a quest for the team</summary>
        <form id="teamQuestForm">
            <input type="text" id="tqTitle" maxlength="60" placeholder="Title, e.g. Most km this week" required />
            <input type="text" id="tqDescription" maxlength="300" placeholder="A note for the team (optional)" />
            <label class="field">What counts
                <select id="tqMetric">${CAPTAIN_QUEST_METRICS.filter(m => QUEST_METRICS[m]).map(m => `<option value="${m}">${escapeHtml(QUEST_METRICS[m].label)} (${unitWord[m] || QUEST_METRICS[m].unit})</option>`).join('')}</select>
            </label>
            <label class="field">Goal
                <select id="tqGoal"><option value="leaderboard">Most when it ends</option><option value="target">Everyone who reaches a target</option></select>
            </label>
            <label class="field" id="tqTargetRow" hidden>Target <input type="number" id="tqTarget" min="0.1" step="0.1" /></label>
            <label class="field">How long
                <select id="tqLength"><option value="1">1 day</option><option value="3">3 days</option><option value="7" selected>1 week</option><option value="14">2 weeks</option><option value="28">4 weeks</option></select>
            </label>
            <p class="quest-meta">Starts now. Everyone who takes part earns their own patch (upgraded for completing or winning); no quest points, and no team patch.</p>
            <button type="submit" class="small finish">Start the quest</button>
        </form></details>` : '';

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
        <div class="quest-meta">Captain ${escapeHtml(playerName(captainId))} · ${team.joinPolicy === 'invite' ? 'invite only' : 'open team'} · ${members.length} of ${teamLimit} members${members.length >= teamLimit ? ' (full)' : ''}</div>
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
        ${insideRows || questForm ? `<h3>Inside the team</h3>
        ${insideRows || '<div class="quest-meta">No quests inside the team yet.</div>'}
        ${questForm}` : ''}
        ${amCaptain && !canBuild.ok && captainQuestsMode(gameSettings) === 'paid' ? `<p class="quest-meta">${escapeHtml(canBuild.why)}.</p>` : ''}
        ${captainTools}`;
}

// Team actions go through the identity API, then the page updates from the database
const TEAM_ACTIONS = {
    create: p => identity.teams.create(p.name, p.joinPolicy),
    join: p => identity.teams.join(p.teamId),
    leave: () => identity.teams.leave(),
    invite: p => identity.teams.invite(p.toUserId),
    cancelInvite: p => identity.teams.cancelInvite(p.inviteId),
    respond: p => identity.teams.respond(p.inviteId, p.accept),
    remove: p => identity.teams.remove(p.userId),
    makeCaptain: p => identity.teams.makeCaptain(p.userId),
    setPolicy: p => identity.teams.setPolicy(p.joinPolicy),
    dissolve: () => identity.teams.dissolve()
};

async function teamAction(payload, confirmText) {
    if (confirmText && !confirm(confirmText)) return false;
    try {
        await TEAM_ACTIONS[payload.action](payload);
        const team = myTeam();
        const joined = payload.action === 'create' || payload.action === 'join' || (payload.action === 'respond' && payload.accept);
        if (joined && pendingQuestEntry) {
            const questId = pendingQuestEntry;
            pendingQuestEntry = null;
            try {
                await questClient.enter(questId);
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
    const link = e.target.closest('[data-profile]');
    if (link) {
        e.preventDefault();
        profile.showPlayerCard(link.dataset.profile);
        return;
    }
    const cancelQuest = e.target.closest('[data-cancel-team-quest]');
    if (cancelQuest) {
        if (!confirm('Cancel this team quest? It disappears for everyone in the team.')) return;
        cancelQuest.disabled = true;
        questClient.cancelTeamQuest(cancelQuest.dataset.cancelTeamQuest)
            .then(() => showToast('Team quest cancelled', 'team'))
            .catch((error) => { showToast('Could not cancel it: ' + error.message, 'team'); cancelQuest.disabled = false; });
        return;
    }
    if (e.target.closest('[data-enter]')) {
        // Entering from the Team page works like the Quests tab
        e.preventDefault();
        const button = e.target.closest('[data-enter]');
        button.disabled = true;
        questClient.enter(button.dataset.enter)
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
        const check = validateTeamName(name);
        if (!check.valid) return showToast(check.error, 'team');
        teamAction({ action: 'create', name, joinPolicy: $('newTeamPolicy').value });
        $('newTeamName').blur();
    }
    if (e.target.id === 'teamQuestForm') {
        const button = e.target.querySelector('button[type="submit"]');
        const goal = $('tqGoal').value;
        const days = Number($('tqLength').value);
        const now = Date.now();
        button.disabled = true;
        questClient.createTeamQuest({
            title: $('tqTitle').value, description: $('tqDescription').value, metric: $('tqMetric').value,
            goal: { kind: goal, target: goal === 'target' ? Number($('tqTarget').value) : null },
            startsAt: now, endsAt: now + days * DAY
        }).then(() => {
            showToast('Team quest started: your teammates see it on their Quests tab', 'team');
            document.activeElement.blur();
            invalidate('panel');
        }).catch(error => showToast('Could not start it: ' + error.message, 'team'))
            .finally(() => { button.disabled = false; });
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
    if (e.target.id === 'tqGoal') $('tqTargetRow').hidden = e.target.value !== 'target';
    if (e.target.id === 'teamPolicy') {
        teamAction({ action: 'setPolicy', joinPolicy: e.target.value });
        e.target.blur();
    }
});

// In the iPhone app, the admin page opens on the website (passkeys need the real site)
$('adminLink').addEventListener('click', (e) => {
    if (!isNative()) return;
    e.preventDefault();
    openExternal(`${SITE_URL}/admin.html`);
});

// --- Game settings: organisers change them on admin.html, every player gets them live ---

const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;

function applySettings(settings) {
    const km = Number(settings && settings.minPerimeterKm);
    RULES.MIN_PERIMETER_KM = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
    paymentsEnabled = Boolean(settings && settings.paymentsEnabled);
    teamLimit = maxTeamSize(settings);
    gameSettings = settings || {};
    document.querySelectorAll('.rule-min-perimeter').forEach(el => el.textContent = RULES.MIN_PERIMETER_KM);
    document.querySelectorAll('.rule-team-size').forEach(el => el.textContent = teamLimit);
    categories = activityCategories(settings);
    if (category && !categories.some(c => c.id === category)) category = null;
    renderCategories();
    invalidate('panel');
}

// --- Activity categories: each has its own speed limit; the choice is remembered on this device ---

function setCategory(id) {
    category = categories.some(c => c.id === id) ? id : null;
    if (category) storageSet('tc.category', category);
    renderCategories();
}

function renderCategories() {
    const select = $('categorySelect');
    const chosen = categories.find(c => c.id === category);
    select.innerHTML = (chosen ? '' : '<option value="">Choose…</option>')
        + categories.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === category ? 'selected' : ''}>${escapeHtml(c.label)}</option>`).join('');
    select.disabled = active;
    $('categoryHint').textContent = chosen ? `Top speed ${chosen.maxSpeedMph} mph: faster than that for a minute and the activity doesn't count` : '';
    document.querySelectorAll('.rule-categories').forEach((el) => {
        el.textContent = categories.map(c => `${c.label} ${c.maxSpeedMph} mph`).join(', ');
    });
}

$('categorySelect').addEventListener('change', e => setCategory(e.target.value));
category = storageGet('tc.category');

applySettings(null);

applyLayout();
