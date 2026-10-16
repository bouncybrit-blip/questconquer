/**
 * Territory Conquest admin page (organisers only): quests, game settings and
 * the audit log (audit.js). Nothing is shown unless the signed-in player is in
 * the admins collection, and Firestore rules only let admins publish quests,
 * change settings or read the audit log, whoever loads this page.
 */

// Map tiles and Firebase sign-in both refuse pages opened as file://
if (location.protocol === 'file:') {
    document.body.innerHTML = '<p style="padding: 20px">Open this page through a local server (python3 -m http.server 8000), not from a folder.</p>';
    throw new Error('Page opened from file://');
}

firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();
const auth = firebase.auth();

const $ = id => document.getElementById(id);
const DAY = 24 * 3600 * 1000;
const DEFAULT_MIN_PERIMETER_KM = RULES.MIN_PERIMETER_KM;

let adminUser = null;
let quests = [];
let territories = [];       // [{ id, userId, teamId, feature }]
let players = {};           // userId -> { name, teamId } (names for the dry run)
let teams = {};             // teamId -> { name }
let auditStarted = false;

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
}

// Colour by team (or player), as in the game
function colourFor(id) {
    const colors = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16'];
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = id.charCodeAt(i) + ((hash << 5) - hash);
    return colors[Math.abs(hash) % colors.length];
}

function showFormMessage(el, text, type) {
    el.textContent = text;
    el.className = `message ${type}`;
}

// Organiser actions go in the audit log too (rules require userId to be the signed-in user)
function logAdminEvent(type, details) {
    db.collection('events').add({
        type,
        userId: adminUser.uid,
        userName: adminUser.displayName || adminUser.email || null,
        teamId: null,
        timestamp: Date.now(),
        device: navigator.userAgent.slice(0, 200),
        ...details
    }).catch(error => console.error(`Failed to log ${type}:`, error));
}

// --- Access ---

function gate(message) {
    $('gate').hidden = false;
    $('gateMessage').textContent = message;
    $('admin').hidden = true;
}

auth.onAuthStateChanged(async (user) => {
    if (!user || user.isAnonymous) {
        gate('Sign in to the game first, then open this page again.');
        return;
    }
    try {
        const admin = await db.collection('admins').doc(user.uid).get();
        if (!admin.exists) {
            gate('This page is for organisers only.');
            return;
        }
    } catch (error) {
        gate('This page is for organisers only.');
        return;
    }
    adminUser = user;
    $('gate').hidden = true;
    $('admin').hidden = false;
    startAdmin();
});

function startAdmin() {
    db.collection('quests').onSnapshot((snapshot) => {
        quests = [];
        snapshot.forEach(doc => quests.push({ id: doc.id, ...doc.data() }));
        renderQuestList();
        builderDataChanged();
    }, error => console.error('Failed to load quests:', error));

    db.collection('players').onSnapshot((snapshot) => {
        players = {};
        snapshot.forEach(doc => { players[doc.id] = doc.data(); });
    }, error => console.error('Failed to load players:', error));
    db.collection('teams').onSnapshot((snapshot) => {
        teams = {};
        snapshot.forEach(doc => { teams[doc.id] = doc.data(); });
    }, error => console.error('Failed to load teams:', error));

    db.collection('territories').onSnapshot((snapshot) => {
        territories = [];
        snapshot.forEach((doc) => {
            const data = doc.data();
            let feature = null;
            try {
                feature = TerritoryLib.deserializeTerritory(data);
            } catch (error) {
                console.warn('Skipping territory with invalid geometry:', doc.id);
            }
            if (feature) territories.push({ id: doc.id, userId: data.userId, teamId: data.teamId || null, feature });
        });
        builderDataChanged();
    }, error => console.error('Failed to load territories:', error));

    db.collection('settings').doc('game').onSnapshot((doc) => {
        const km = Number(doc.exists && doc.data().minPerimeterKm);
        if (document.activeElement !== $('minPerimeterInput')) {
            $('minPerimeterInput').value = km > 0 ? km : DEFAULT_MIN_PERIMETER_KM;
        }
    }, error => console.error('Failed to load settings:', error));

    showSection(location.hash.slice(1) || 'quests');
}

// --- Tabs ---

document.querySelectorAll('.admin-tabs button').forEach(button => {
    button.addEventListener('click', () => showSection(button.dataset.section));
});

function showSection(name) {
    if (!$(`section-${name}`)) name = 'quests';
    document.querySelectorAll('.admin-tabs button').forEach(b => b.classList.toggle('active', b.dataset.section === name));
    document.querySelectorAll('.admin-section').forEach(s => s.classList.toggle('active', s.id === `section-${name}`));
    history.replaceState(null, '', `#${name}`);
    if (name === 'builder') builderShown();
    if (name === 'audit' && !auditStarted) {
        auditStarted = true;
        startAudit();
    }
}

// --- Quests: list, end, delete ---

function renderQuestList() {
    const now = Date.now();
    const order = { active: 0, upcoming: 1, ended: 2 };
    const rows = quests
        .map(quest => ({ quest, status: QuestRules.status(quest, now) }))
        .sort((a, b) => order[a.status] - order[b.status] ||
            (a.status === 'ended' ? b.quest.endsAt - a.quest.endsAt : a.quest.endsAt - b.quest.endsAt));

    $('adminQuestList').innerHTML = rows.length === 0 ? '<div class="empty">No quests yet. Create one with + New quest.</div>' : rows.map(({ quest: raw, status }) => {
        const quest = QuestRules.normalize(raw);
        const metric = QUEST_METRICS[quest.metric];
        const timing = status === 'active' ? `Live · ${QuestRules.formatDuration(quest.endsAt - now)} left`
            : status === 'upcoming' ? `Starts in ${QuestRules.formatDuration(quest.startsAt - now)}`
            : `Ended ${new Date(quest.endsAt).toLocaleString()}${raw.finalized ? ' · final' : ''}`;
        const leader = (raw.final || raw.live || {}).standings || [];
        return `
            <div class="quest-card ${status}">
                <div class="quest-meta">${timing} · ${escapeHtml(metric ? metric.label : quest.metric)}</div>
                <h4>${escapeHtml(quest.title)}</h4>
                <div class="quest-goal">${escapeHtml(metric ? QuestRules.describeGoal(quest) : '')}</div>
                <div class="quest-chips">${metric ? QuestRules.ruleChips(quest).map(c => `<span class="chip-rule">${escapeHtml(c)}</span>`).join('') : ''}</div>
                <div class="quest-meta">
                    ${escapeHtml(new Date(quest.startsAt).toLocaleString())} → ${escapeHtml(new Date(quest.endsAt).toLocaleString())}
                    · ${leader.length} taking part
                </div>
                ${!raw.finalized ? `<button class="small finish" data-edit="${raw.id}">Edit</button>` : ''}
                <button class="small secondary" data-duplicate="${raw.id}">Duplicate</button>
                ${status !== 'ended' ? `<button class="small secondary" data-end="${raw.id}">End now</button>` : ''}
                <button class="small cancel" data-delete="${raw.id}">Delete</button>
            </div>`;
    }).join('');
}

$('newQuestBtn').addEventListener('click', () => {
    builderNew();
    showSection('builder');
});

$('adminQuestList').addEventListener('click', async (e) => {
    const target = e.target.closest('[data-edit], [data-duplicate], [data-end], [data-delete]');
    if (!target) return;
    const id = target.dataset.edit || target.dataset.duplicate || target.dataset.end || target.dataset.delete;
    const quest = quests.find(q => q.id === id);
    if (target.dataset.edit || target.dataset.duplicate) {
        builderLoad(quest, { asCopy: Boolean(target.dataset.duplicate) });
        showSection('builder');
        return;
    }
    try {
        if (target.dataset.end && confirm(`End "${quest.title}" now? Its standings become final.`)) {
            await db.collection('quests').doc(quest.id).update({ endsAt: Date.now() });
            logAdminEvent('quest_end', { questId: quest.id, title: quest.title });
        } else if (target.dataset.delete && confirm(`Delete "${quest.title}"? Its standings will disappear.`)) {
            await db.collection('quests').doc(quest.id).delete();
            logAdminEvent('quest_delete', { questId: quest.id, title: quest.title });
        }
    } catch (error) {
        alert('Quest update failed: ' + error.message);
    }
});

// Refresh countdowns
setInterval(() => {
    if (adminUser) renderQuestList();
}, 30000);

// --- Settings ---

$('defaultPerimeter').textContent = DEFAULT_MIN_PERIMETER_KM;

$('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('settingsMessage');
    const km = parseFloat($('minPerimeterInput').value);
    if (!(km >= 0.5 && km <= 50)) return showFormMessage(message, 'Enter a distance between 0.5 and 50 km', 'error');

    try {
        const doc = await db.collection('settings').doc('game').get();
        const from = (doc.exists && doc.data().minPerimeterKm) || DEFAULT_MIN_PERIMETER_KM;
        await db.collection('settings').doc('game').set({ minPerimeterKm: km, updatedBy: adminUser.uid, updatedAt: Date.now() }, { merge: true });
        logAdminEvent('settings_change', { setting: 'minPerimeterKm', from, to: km });
        showFormMessage(message, `Saved: loops must now measure ${km} km around, for every player`, 'success');
    } catch (error) {
        showFormMessage(message, 'Save failed: ' + error.message, 'error');
    }
});
