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
let draftFlags = [];        // [{ lat, lng }] for the quest being published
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
    map.invalidateSize();
    db.collection('quests').onSnapshot((snapshot) => {
        quests = [];
        snapshot.forEach(doc => quests.push({ id: doc.id, ...doc.data() }));
        renderQuestList();
        renderMap();
    }, error => console.error('Failed to load quests:', error));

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
        renderMap();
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
    if (name === 'quests') map.invalidateSize();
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
        .map(quest => ({ quest, status: QuestEngine.status(quest, now) }))
        .sort((a, b) => order[a.status] - order[b.status] ||
            (a.status === 'ended' ? b.quest.endsAt - a.quest.endsAt : a.quest.endsAt - b.quest.endsAt));

    $('adminQuestList').innerHTML = rows.length === 0 ? '<div class="empty">No quests yet</div>' : rows.map(({ quest, status }) => {
        const metric = QUEST_METRICS[QuestRules.normalize(quest).metric];
        const type = QUEST_TYPES[quest.type] || { label: metric ? metric.label : quest.type };
        const timing = status === 'active' ? `Live · ${QuestEngine.formatDuration(quest.endsAt - now)} left`
            : status === 'upcoming' ? `Starts in ${QuestEngine.formatDuration(quest.startsAt - now)}`
            : `Ended ${new Date(quest.endsAt).toLocaleString()}`;
        return `
            <div class="quest-card ${status}">
                <div class="quest-meta">${timing} · ${escapeHtml(type.label)}</div>
                <h4>${escapeHtml(quest.title)}</h4>
                ${quest.description ? `<p>${escapeHtml(quest.description)}</p>` : ''}
                <div class="quest-meta">
                    ${escapeHtml(new Date(quest.startsAt).toLocaleString())} → ${escapeHtml(new Date(quest.endsAt).toLocaleString())}
                    ${quest.flags && quest.flags.length ? ` · ${quest.flags.length} flag${quest.flags.length === 1 ? '' : 's'}` : ''}
                    · test mode ${quest.includeTestMode ? 'counts' : 'excluded'}
                </div>
                ${status !== 'ended' ? `<button class="small secondary" data-end="${quest.id}">End now</button>` : ''}
                <button class="small cancel" data-delete="${quest.id}">Delete</button>
            </div>`;
    }).join('');
}

$('adminQuestList').addEventListener('click', async (e) => {
    const target = e.target.closest('[data-end], [data-delete]');
    if (!target) return;
    const quest = quests.find(q => q.id === (target.dataset.end || target.dataset.delete));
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

// --- Quests: publish (with a map for placing flags) ---

const map = L.map('adminMap').setView([41.0926, -73.9182], 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(map);
const territoryLayer = L.layerGroup().addTo(map);
const liveFlagLayer = L.layerGroup().addTo(map);
const draftFlagLayer = L.layerGroup().addTo(map);
const flagIcon = (draft) => L.divIcon({ className: `flag-marker${draft ? ' draft' : ''}`, html: '🚩', iconSize: [28, 28], iconAnchor: [8, 26] });

function renderMap() {
    territoryLayer.clearLayers();
    for (const t of territories) {
        const colour = colourFor(t.teamId || t.userId);
        L.geoJSON(t.feature, { interactive: false, style: { color: colour, fillColor: colour, fillOpacity: 0.2, weight: 1 } }).addTo(territoryLayer);
    }
    liveFlagLayer.clearLayers();
    for (const quest of quests) {
        const q = QuestRules.normalize(quest);
        if (QuestRules.status(q) !== 'ended') {
            (q.map.flags || []).forEach(flag => L.marker([flag.lat, flag.lng], { icon: flagIcon(false), interactive: false }).addTo(liveFlagLayer));
        }
    }
}

const questType = $('questType');
const questTitle = $('questTitle');
const questStart = $('questStart');
const questEnd = $('questEnd');
const questFormMessage = $('questFormMessage');

questType.innerHTML = Object.entries(QUEST_TYPES)
    .map(([value, type]) => `<option value="${value}">${escapeHtml(type.label)}</option>`)
    .join('');

function isFlagQuest() {
    return QUEST_TYPES[questType.value].metric === 'flag';
}

// datetime-local wants local time "YYYY-MM-DDTHH:MM"
function toLocalInput(ms) {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
}

function resetQuestForm() {
    const start = Math.ceil(Date.now() / 900000) * 900000; // next quarter hour
    questStart.value = toLocalInput(start);
    questEnd.value = toLocalInput(start + 7 * DAY);
    questTitle.value = '';
    $('questDescription').value = '';
    draftFlags = [];
    renderDraftFlags();
    onQuestTypeChange();
}

function onQuestTypeChange() {
    $('flagControls').hidden = !isFlagQuest();
    $('adminMap').classList.toggle('placing-flags', isFlagQuest());
    if (!questTitle.value || questTitle.dataset.auto === 'true') {
        questTitle.value = QUEST_TYPES[questType.value].label;
        questTitle.dataset.auto = 'true';
    }
}

questType.addEventListener('change', onQuestTypeChange);
questTitle.addEventListener('input', () => questTitle.dataset.auto = 'false');

map.on('click', (e) => {
    if (!isFlagQuest()) return;
    draftFlags.push({ lat: e.latlng.lat, lng: e.latlng.lng });
    renderDraftFlags();
});

$('clearFlagsBtn').addEventListener('click', () => {
    draftFlags = [];
    renderDraftFlags();
});

function renderDraftFlags() {
    draftFlagLayer.clearLayers();
    draftFlags.forEach((flag, index) => {
        L.marker([flag.lat, flag.lng], { icon: flagIcon(true) })
            .on('click', () => {
                draftFlags.splice(index, 1);
                renderDraftFlags();
            })
            .addTo(draftFlagLayer);
    });
    $('flagCount').textContent = `${draftFlags.length} flag${draftFlags.length === 1 ? '' : 's'} placed`;
}

$('questForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = questType.value;
    const title = questTitle.value.trim();
    const startsAt = new Date(questStart.value).getTime();
    const endsAt = new Date(questEnd.value).getTime();

    if (!title) return showFormMessage(questFormMessage, 'Give the quest a title', 'error');
    if (!(endsAt > startsAt)) return showFormMessage(questFormMessage, 'The end must be after the start', 'error');
    if (endsAt <= Date.now()) return showFormMessage(questFormMessage, 'The end must be in the future', 'error');
    if (isFlagQuest() && draftFlags.length === 0) return showFormMessage(questFormMessage, 'Place at least one flag on the map', 'error');

    try {
        const ref = await db.collection('quests').add({
            type,
            title,
            description: $('questDescription').value.trim(),
            startsAt,
            endsAt,
            includeTestMode: $('questTestMode').checked,
            // Whoever holds each flag now holds it when the quest starts (unless it changes hands before then)
            flags: isFlagQuest()
                ? draftFlags.map((flag) => {
                    const holder = QuestEngine.flagHolder(flag, territories);
                    return { ...flag, initialHolder: holder ? holder.key : null };
                })
                : [],
            createdBy: adminUser.uid,
            createdAt: Date.now()
        });
        logAdminEvent('quest_publish', { questId: ref.id, questType: type, title, startsAt, endsAt, flags: draftFlags.length });
        resetQuestForm();
        showFormMessage(questFormMessage, `Published "${title}". Players will see it on their Quests tab.`, 'success');
    } catch (error) {
        showFormMessage(questFormMessage, 'Publish failed: ' + error.message, 'error');
    }
});

resetQuestForm();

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
