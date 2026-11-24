/**
 * Quest builder (admin page, Quest builder tab).
 *
 * Builds quest definitions from the quest engine's vocabulary (QUEST_METRICS, QUEST_GOALS):
 * the form only shows settings that apply to the chosen metric and goal, the map places flags,
 * GPS markers or a quest area, the preview is the card players will see (same wording as the
 * app), and the dry run evaluates the draft against the game's current data.
 *
 * Spy hunts (metric 'steps', built with spyHuntSteps): the markers are placed like a checkpoint
 * course, but never written into the quest, which every player can read. They go to the server
 * (steps.define, before the quest starts), which shows each to a team only once it's reached the one
 * before; editing one reads them back from the server (steps.secrets).
 *
 * Shared state and helpers come from context.js (kept up to date by admin.js).
 */

import L from 'leaflet';
import { QUEST_METRICS, QUEST_GOALS, QUEST_UNITS, QUEST_SETTLE_GRACE_MS, QuestRules, spyHuntSteps, spyHuntMarkers } from '@questconquer/quest-engine';
import { RULES, flagHolder, activityCategories } from '@questconquer/territory';
import { services, state, $, escapeHtml, colourFor, showFormMessage } from './context.js';

const { quests: questClient, territory: territoryClient } = services;

const BUILDER_DAY = 24 * 3600 * 1000;

// Starting points for common quests (organisers can change everything after picking one)
const BUILDER_TEMPLATES = {
  blank: { name: 'Blank quest', quest: { metric: 'distance', participants: 'players', goal: { kind: 'leaderboard' } } },
  distanceBoard: {
    name: 'Distance leaderboard (players)',
    quest: { title: 'Weekly distance', description: 'Most distance by a single player this week.', metric: 'distance', participants: 'players', goal: { kind: 'leaderboard' }, rewards: { places: [100, 60, 30] } }
  },
  teamDistance: {
    name: 'Team distance challenge',
    quest: { title: 'Team 50 km challenge', description: 'Walk 50 km together as a team. Every team that makes it earns points.', metric: 'distance', participants: 'teams', goal: { kind: 'target', target: 50 }, rewards: { places: [], completion: 40 }, entry: { required: true } }
  },
  landGrab: {
    name: 'Land grab (teams)',
    quest: { title: 'Weekend land grab', description: 'Most territory gained by a team.', metric: 'areaGained', participants: 'teams', goal: { kind: 'leaderboard' }, rules: { modes: ['gps'] }, rewards: { places: [100, 60, 30] } }
  },
  holdArea: {
    name: 'Hold an area',
    quest: { title: 'Hold the park', description: 'Hold the most land inside the marked area when the quest ends.', metric: 'areaHeld', participants: 'teams', goal: { kind: 'leaderboard' }, rewards: { places: [120, 60] } }
  },
  ctfRace: {
    name: 'Capture the flag (race)',
    quest: { title: 'Capture the flag', description: 'First team to capture the flags three times.', metric: 'flagCaptures', participants: 'teams', goal: { kind: 'race', target: 3 }, rewards: { places: [150, 75] } }
  },
  kingOfHill: {
    name: 'Capture the flag: holds longest',
    quest: { title: 'King of the hill', description: 'Hold the flag for the longest total time.', metric: 'flagHold', participants: 'teams', goal: { kind: 'leaderboard' }, rewards: { places: [100, 50] } }
  },
  lastHolder: {
    name: 'Capture the flag: holds last',
    quest: { title: 'Last one standing', description: 'Whoever holds the flag when the quest ends wins.', metric: 'flagHeldAtEnd', participants: 'teams', goal: { kind: 'leaderboard' }, rewards: { places: [100, 50] } }
  },
  checkpoints: {
    name: 'Checkpoint course',
    quest: { title: 'Checkpoint course', description: 'Visit the checkpoints in order. Fastest time wins, timed from your first activity.', metric: 'markers', participants: 'players', goal: { kind: 'race', target: 'all', clock: 'personal' }, rules: { markerOrder: 'sequential' }, rewards: { places: [100, 60, 30], completion: 20 } }
  },
  loopCount: {
    name: 'Loop count',
    quest: { title: 'Most loops', description: 'Go round the course as many times as you can. Pass the markers in order and come back to the first: every complete loop counts, in one activity or several.', metric: 'courseLoops', participants: 'players', goal: { kind: 'leaderboard' }, rewards: { places: [100, 60, 30] } }
  },
  spyHunt: {
    name: 'Spy hunt (teams)',
    quest: { title: 'Spy hunt', description: 'Find the markers one at a time: each shows only once your team reaches the one before it.', metric: 'steps', participants: 'teams', goal: { kind: 'race', target: 'all', clock: 'quest' }, entry: { required: true }, rewards: { places: [100, 60, 30], completion: 20 } }
  },
  timeTrial: {
    name: 'Time trial',
    quest: { title: '5 km time trial', description: 'Fastest 5 km, timed from your first activity.', metric: 'distance', participants: 'players', goal: { kind: 'race', target: 5, clock: 'personal' }, rules: { maxSpeedMph: 12 }, rewards: { places: [100, 60, 30], completion: 10 } }
  }
};

let editingId = null;       // quest being edited; null for a new quest
let editingQuest = null;
let draftFlags = [];        // [{ lat, lng, initialHolder? }]
let draftMarkers = [];      // [{ lat, lng, radiusM, name }]
let draftArea = [];         // quest area vertices [[lat, lng], ...]
let mapMode = null;         // what a map click adds: 'flags' | 'markers' | 'area' | null

// A spy hunt (metric 'steps') places markers like a course, but keeps them on the server
const isSpyHunt = key => key === 'steps';
const mapUses = key => (isSpyHunt(key) ? ['markers'] : ((QUEST_METRICS[key] || {}).mapElements || []));
const metricLabel = (key, m) => (isSpyHunt(key) ? 'Spy hunt (hidden markers, one at a time)' : m.label);

// --- Map ---

const bmap = L.map('adminMap').setView([41.0926, -73.9182], 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(bmap);
const backgroundLayer = L.layerGroup().addTo(bmap);
const draftLayer = L.layerGroup().addTo(bmap);

const flagIcon = draft => L.divIcon({ className: `flag-marker${draft ? '' : ' draft'}`, html: '🚩', iconSize: [28, 28], iconAnchor: [8, 26] });
const markerIcon = (n, draft) => L.divIcon({ className: `quest-marker${draft ? '' : ' other'}`, html: String(n), iconSize: [24, 24], iconAnchor: [12, 12] });

// Current territories and other live quests, for context
function renderBackground() {
  backgroundLayer.clearLayers();
  for (const t of state.territories) {
    const colour = colourFor(t.teamId || t.userId);
    L.geoJSON(t.feature, { interactive: false, style: { color: colour, fillColor: colour, fillOpacity: 0.18, weight: 1 } }).addTo(backgroundLayer);
  }
  for (const raw of state.quests) {
    if (raw.id === editingId || QuestRules.status(raw) === 'ended') continue;
    const q = QuestRules.normalize(raw);
    (q.map.flags || []).forEach(f => L.marker([f.lat, f.lng], { icon: flagIcon(false), interactive: false, opacity: 0.5 }).addTo(backgroundLayer));
    (q.map.markers || []).forEach((m, i) => L.marker([m.lat, m.lng], { icon: markerIcon(i + 1, false), interactive: false, opacity: 0.5 }).addTo(backgroundLayer));
  }
}

// The quest being built: draggable flags and markers, and its area
function renderDraftMap() {
  draftLayer.clearLayers();
  const uses = mapUses($('bMetric').value);
  if (uses.includes('flags')) {
    draftFlags.forEach((flag, index) => {
      L.marker([flag.lat, flag.lng], { icon: flagIcon(true), draggable: true })
        .on('dragend', (e) => { Object.assign(draftFlags[index], latLngOf(e.target)); delete draftFlags[index].initialHolder; refresh(); })
        .bindTooltip(`Flag ${index + 1}`).addTo(draftLayer);
    });
  }
  if (uses.includes('markers')) {
    draftMarkers.forEach((m, index) => {
      L.circle([m.lat, m.lng], { radius: m.radiusM || 30, interactive: false, color: '#7c3aed', weight: 2, fillOpacity: 0.12 }).addTo(draftLayer);
      L.marker([m.lat, m.lng], { icon: markerIcon(index + 1, true), draggable: true })
        .on('dragend', (e) => { Object.assign(draftMarkers[index], latLngOf(e.target)); refresh(); })
        .bindTooltip(m.name || `Marker ${index + 1}`).addTo(draftLayer);
    });
  }
  if (uses.includes('area') && draftArea.length) {
    const style = { color: '#1e40af', dashArray: '6 6', weight: 2, fillOpacity: 0.06 };
    (mapMode === 'area' ? L.polyline(draftArea, style) : L.polygon(draftArea, style)).addTo(draftLayer);
    draftArea.forEach(p => L.circleMarker(p, { radius: 3, color: '#1e40af', fillOpacity: 1, interactive: false }).addTo(draftLayer));
  }
}

function latLngOf(marker) {
  const { lat, lng } = marker.getLatLng();
  return { lat, lng };
}

bmap.on('click', (e) => {
  const point = { lat: e.latlng.lat, lng: e.latlng.lng };
  if (mapMode === 'flags') draftFlags.push(point);
  else if (mapMode === 'markers') draftMarkers.push({ ...point, radiusM: 40, name: '' });
  else if (mapMode === 'area') draftArea.push([point.lat, point.lng]);
  else return;
  refresh();
});

// Quest area as stored: GeoJSON Polygon text (closed ring of [lng, lat])
function areaText() {
  if (draftArea.length < 3) return null;
  const ring = draftArea.map(([lat, lng]) => [lng, lat]);
  ring.push([...ring[0]]);
  return JSON.stringify({ type: 'Polygon', coordinates: [ring] });
}

function areaFromText(text) {
  if (!text) return [];
  const geom = typeof text === 'string' ? JSON.parse(text) : (text.geometry || text);
  return geom.coordinates[0].slice(0, -1).map(([lng, lat]) => [lat, lng]);
}

// --- Form <-> quest definition ---

$('bTemplate').innerHTML = '<option value="">Choose…</option>' +
  Object.entries(BUILDER_TEMPLATES).map(([key, t]) => `<option value="${key}">${escapeHtml(t.name)}</option>`).join('');
$('bMetric').innerHTML = Object.entries(QUEST_METRICS).map(([key, m]) => `<option value="${key}">${escapeHtml(metricLabel(key, m))}</option>`).join('');
$('bGoal').innerHTML = Object.entries(QUEST_GOALS).map(([key, g]) => `<option value="${key}">${escapeHtml(g.label)}</option>`).join('');

const numberOrNull = value => (value === '' || value == null ? null : Number(value));

// --- Units: the form shows the quest's units, the quest stores km, km² and mph ---

const builderUnits = () => document.querySelector('input[name="bUnits"]:checked').value;
let shownUnits = 'km';          // the units the number fields currently hold
const shownValues = {};         // field id -> { kind, text, value }: the stored value behind what's shown, so
                                // an untouched field saves exactly what was loaded (no rounding drift)

// What each number field measures ('distance', 'area', 'speed'), or null if it has no units
function fieldKind(id) {
  if (id === 'bMaxSpeed') return 'speed';
  if (id === 'bMinKm') return 'distance';
  return QUEST_METRICS[$('bMetric').value].dimension || null;
}

// Show a stored value (km, km², mph) in a field, in the given units
function showStored(id, value, units = builderUnits()) {
  const kind = fieldKind(id);
  if (value == null || value === '' || !kind) {
    $(id).value = value ?? '';
    delete shownValues[id];
    return;
  }
  const text = String(+QuestRules.toUnits(units, kind, value).toFixed(2));
  $(id).value = text;
  shownValues[id] = { kind, text, value };
}

// A field's value as stored (km, km², mph)
function readStored(id) {
  const number = numberOrNull($(id).value);
  const kind = fieldKind(id);
  if (number == null || !kind) return number;
  const shown = shownValues[id];
  if (shown && shown.kind === kind && shown.text === $(id).value) return shown.value;
  return QuestRules.fromUnits(shownUnits, kind, number);
}

const UNIT_FIELDS = ['bTarget', 'bMaxSpeed', 'bMinKm'];

// Switching units converts what's in the fields, so they keep their meaning
document.querySelectorAll('input[name="bUnits"]').forEach(input => input.addEventListener('change', () => {
  const stored = UNIT_FIELDS.map(id => [id, readStored(id)]);
  shownUnits = builderUnits();
  stored.forEach(([id, value]) => showStored(id, value));
}));

function toLocalInput(ms) {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
}

function readDraft() {
  const metric = $('bMetric').value;
  const uses = isSpyHunt(metric) ? [] : mapUses(metric);   // a spy hunt's markers never go in the quest
  const goal = $('bGoal').value;
  const allMarkers = (metric === 'markers' && $('bAllMarkers').checked) || isSpyHunt(metric);
  const fee = numberOrNull($('bFee').value);
  const required = $('bEntryRequired').checked;
  return {
    id: editingId || 'draft',
    title: $('bTitle').value.trim(),
    description: $('bDescription').value.trim(),
    metric,
    participants: document.querySelector('input[name="bParticipants"]:checked').value,
    goal: {
      kind: goal,
      target: goal === 'leaderboard' ? null : allMarkers ? 'all' : readStored('bTarget'),
      clock: goal === 'leaderboard' ? 'quest' : $('bClock').value
    },
    rules: {
      modes: [...document.querySelectorAll('#bModes input:checked')].map(i => i.value),
      categories: [...document.querySelectorAll('#bCategories input:checked')].map(i => i.value),
      maxSpeedMph: readStored('bMaxSpeed'),
      minActivityKm: readStored('bMinKm'),
      markerOrder: $('bMarkerOrder').value,
      allowReverse: metric === 'courseLoops' && $('bAllowReverse').checked
    },
    map: {
      flags: uses.includes('flags') ? draftFlags.map(f => ({ ...f })) : [],
      markers: uses.includes('markers') ? draftMarkers.map(m => ({ ...m })) : [],
      area: uses.includes('area') ? areaText() : null
    },
    rewards: {
      places: goal === 'target' ? [] : $('bPlaces').value.split(',').map(t => t.trim()).filter(Boolean).map(Number),
      completion: goal === 'leaderboard' ? 0 : (numberOrNull($('bCompletion').value) || 0),
      split: $('bSplit').value
    },
    entry: { required, fee: required && fee > 0 ? { amount: fee, currency: ($('bCurrency').value || 'USD').toUpperCase() } : null },
    // The quest's own patch for everyone who takes part (patches.js); none = "Took part in <quest>"
    patch: $('bPatchLabel').value.trim() || $('bPatchIcon').value.trim()
      ? { label: $('bPatchLabel').value.trim() || null, icon: $('bPatchIcon').value.trim() || null, colour: $('bPatchColour').value }
      : null,
    units: builderUnits(),
    startsAt: new Date($('bStart').value).getTime(),
    endsAt: new Date($('bEnd').value).getTime()
  };
}

function fillForm(raw) {
  const q = QuestRules.normalize({ startsAt: 0, endsAt: 0, ...raw });
  $('bTitle').value = q.title || '';
  $('bDescription').value = q.description || '';
  $('bMetric').value = q.metric;
  document.querySelectorAll('input[name="bUnits"]').forEach(i => { i.checked = i.value === q.units; });
  shownUnits = q.units;
  document.querySelectorAll('input[name="bParticipants"]').forEach(i => { i.checked = i.value === q.participants; });
  $('bGoal').value = q.goal.kind;
  $('bAllMarkers').checked = q.goal.target === 'all';
  showStored('bTarget', q.goal.target === 'all' ? null : q.goal.target);
  $('bClock').value = q.goal.clock || 'quest';
  document.querySelectorAll('#bModes input').forEach(i => { i.checked = q.rules.modes.includes(i.value); });
  $('bPatchLabel').value = (q.patch && q.patch.label) || '';
  $('bPatchIcon').value = (q.patch && q.patch.icon) || '';
  $('bPatchColour').value = (q.patch && q.patch.colour) || '#7c3aed';
  renderCategoryChecks(q.rules.categories || []);
  showStored('bMaxSpeed', q.rules.maxSpeedMph);
  showStored('bMinKm', q.rules.minActivityKm);
  $('bMarkerOrder').value = q.rules.markerOrder || 'any';
  $('bAllowReverse').checked = Boolean(q.rules.allowReverse);
  $('bPlaces').value = (q.rewards.places || []).join(', ');
  $('bCompletion').value = q.rewards.completion || '';
  $('bSplit').value = q.rewards.split || 'contribution';
  $('bEntryRequired').checked = Boolean(q.entry.required);
  $('bFee').value = q.entry.fee ? q.entry.fee.amount : '';
  $('bCurrency').value = q.entry.fee ? q.entry.fee.currency : 'USD';
  $('bStart').value = toLocalInput(q.startsAt);
  $('bEnd').value = toLocalInput(q.endsAt);
  draftFlags = (q.map.flags || []).map(f => ({ ...f }));
  draftMarkers = (q.map.markers || []).map(m => ({ radiusM: 40, name: '', ...m }));
  draftArea = areaFromText(raw.map && raw.map.area);
  setMapMode(null);
}

// --- Showing only what applies, preview and problems ---

function refresh() {
  const metricKey = $('bMetric').value;
  const metric = QUEST_METRICS[metricKey];
  const goal = $('bGoal').value;
  const teamsQuest = document.querySelector('input[name="bParticipants"]:checked').value === 'teams';
  const show = (id, visible) => { $(id).hidden = !visible; };

  $('bMetricHelp').textContent = metric.description;
  $('bGoalHelp').textContent = QUEST_GOALS[goal].description;
  show('bTargetRow', goal !== 'leaderboard');
  show('bClockRow', goal !== 'leaderboard');
  show('bAllMarkersRow', metricKey === 'markers');
  $('bTarget').disabled = metricKey === 'markers' && $('bAllMarkers').checked;
  const units = QUEST_UNITS[builderUnits()];
  $('bTargetUnit').textContent = QuestRules.unitLabel({ metric: metricKey, units: builderUnits() });
  $('bSpeedUnit').textContent = units.speed;
  $('bMinUnit').textContent = units.distance;
  $('bMaxSpeed').placeholder = `game limit: ${+QuestRules.toUnits(builderUnits(), 'speed', RULES.MAX_SPEED_MPH).toFixed(1)}`;
  show('bRulesSet', metric.uses === 'activities' || isSpyHunt(metricKey));
  show('bOrderRow', metricKey === 'markers');
  show('bReverseRow', metricKey === 'courseLoops');
  show('bMapSet', mapUses(metricKey).length > 0);
  show('bPlacesRow', goal !== 'target');
  show('bCompletionRow', goal !== 'leaderboard');
  show('bSplitRow', teamsQuest);
  show('bFeeRow', $('bEntryRequired').checked);
  show('bFeeNote', $('bEntryRequired').checked);
  if (mapMode && !mapUses(metricKey).includes(mapMode)) setMapMode(null);

  renderMapTools(metricKey);
  renderDraftMap();
  renderPreview();
}

function renderMapTools(metricKey) {
  const uses = mapUses(metricKey);
  const spy = isSpyHunt(metricKey);
  const tools = [];
  const tool = (mode, label) => `<button type="button" class="small ${mapMode === mode ? 'finish' : 'secondary'}" data-mode="${mode}">${mapMode === mode ? 'Done' : label}</button>`;
  if (uses.includes('flags')) tools.push(tool('flags', '🚩 Add flags'));
  if (uses.includes('markers')) tools.push(tool('markers', '📍 Add markers'));
  if (uses.includes('area')) {
    tools.push(tool('area', draftArea.length ? '✏️ Add to area' : '✏️ Draw quest area'));
    if (draftArea.length) tools.push('<button type="button" class="small secondary" data-clear="area">Clear area</button>');
  }
  $('bMapTools').innerHTML = tools.join('');

  const rows = [];
  if (uses.includes('flags')) {
    rows.push(...draftFlags.map((f, i) => `<div class="map-item">🚩 Flag ${i + 1} <button type="button" class="link" data-remove="flags:${i}">remove</button></div>`));
    if (!draftFlags.length) rows.push('<div class="quest-meta">No flags yet: press Add flags, then click the map.</div>');
  }
  if (uses.includes('markers')) {
    rows.push(...draftMarkers.map((m, i) => `
      <div class="map-item">
        <span class="quest-marker inline">${i + 1}</span>
        <input type="text" data-marker-name="${i}" value="${escapeHtml(m.name || '')}" placeholder="Name (optional)" />
        ${spy ? `<input type="text" data-marker-clue="${i}" value="${escapeHtml(m.clue || '')}" placeholder="Clue shown with it (optional)" />` : ''}
        <label>radius <input type="number" data-marker-radius="${i}" value="${m.radiusM || 30}" min="5" max="500" step="5" /> m</label>
        <button type="button" class="link" data-remove="markers:${i}">remove</button>
      </div>`));
    if (!draftMarkers.length) rows.push('<div class="quest-meta">No markers yet: press Add markers, then click the map. Drag them to adjust.</div>');
    if (spy) rows.push('<div class="quest-meta">🕵️ Hidden: players see only the first marker, and each next one once their team reaches the one before. They\'re kept on the server, and can\'t change once the quest starts.</div>');
  }
  if (uses.includes('area')) {
    rows.push(draftArea.length >= 3
      ? `<div class="quest-meta">Quest area: ${draftArea.length} corners. Only land inside it counts.</div>`
      : '<div class="quest-meta">Optional: draw an area to count only land inside it (click its corners on the map).</div>');
  }
  $('bMapList').innerHTML = rows.join('');
}

function setMapMode(mode) {
  mapMode = mode;
  const hints = {
    flags: 'Click the map to place flags. Drag them to move.',
    markers: 'Click the map to place markers, in course order. Drag them to move. For a loop, place at least 3: players come back to the first by themselves, so don\'t add it again.',
    area: 'Click the map to add the corners of the quest area. Press Done when finished.'
  };
  $('bMapMode').textContent = hints[mode] || 'The map shows current territories and other live quests.';
  $('bMapMode').classList.toggle('active', Boolean(mode));
  $('adminMap').classList.toggle('placing-flags', Boolean(mode));
}

$('bMapTools').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  if (button.dataset.clear === 'area') draftArea = [];
  if (button.dataset.mode) setMapMode(mapMode === button.dataset.mode ? null : button.dataset.mode);
  refresh();
});

$('bMapList').addEventListener('click', (e) => {
  const remove = e.target.dataset.remove;
  if (!remove) return;
  const [kind, index] = remove.split(':');
  (kind === 'flags' ? draftFlags : draftMarkers).splice(Number(index), 1);
  refresh();
});

$('bMapList').addEventListener('input', (e) => {
  const nameIndex = e.target.dataset.markerName;
  const radiusIndex = e.target.dataset.markerRadius;
  const clueIndex = e.target.dataset.markerClue;
  if (nameIndex != null) draftMarkers[nameIndex].name = e.target.value;
  if (clueIndex != null) draftMarkers[clueIndex].clue = e.target.value;
  if (radiusIndex != null) draftMarkers[radiusIndex].radiusM = Number(e.target.value) || 30;
  renderDraftMap();
  renderPreview();
});

// What a spy hunt needs before publishing: markers, and a start still to come (they can't change after)
function spyProblems(draft) {
  if (!isSpyHunt(draft.metric)) return [];
  const problems = [];
  const started = editingQuest && QuestRules.status(editingQuest) !== 'upcoming';
  if (!draftMarkers.length && !started) problems.push('Place at least one marker on the map');
  if (!started && !(draft.startsAt > Date.now())) problems.push('A spy hunt\'s markers are set before it starts: choose a start still to come');
  return problems;
}

// The quest card as players will see it (same wording as the app)
function renderPreview() {
  const draft = readDraft();
  const quest = QuestRules.normalize({ ...draft, title: draft.title || 'Untitled quest' });
  const now = Date.now();
  const status = quest.startsAt > 0 ? QuestRules.status(quest, now) : 'upcoming';
  const timing = status === 'active' ? `Live · ${QuestRules.formatDuration(quest.endsAt - now)} left`
    : status === 'upcoming' ? `Starts in ${QuestRules.formatDuration(quest.startsAt - now)}`
    : `Ended ${new Date(quest.endsAt).toLocaleDateString()}`;
  const flags = (quest.map.flags || []).map((f, i) => `<div class="quest-meta">🚩 Flag ${i + 1}: unclaimed</div>`).join('');
  const markers = isSpyHunt(quest.metric)
    ? `<div class="quest-meta">🕵️ ${draftMarkers.length} hidden markers, shown one at a time</div>`
    : (quest.map.markers || []).length
    ? `<div class="quest-meta">${quest.metric === 'courseLoops' ? `🔁 A course of ${quest.map.markers.length} markers, in order${quest.rules.allowReverse ? ', either way round' : ''}` : `📍 0 of ${quest.map.markers.length} markers reached`}</div>` : '';
  const problems = [...QuestRules.validate(draft), ...spyProblems(draft)];

  $('bPreview').innerHTML = `
    <div class="quest-card ${status}">
      <div class="quest-meta">${timing} · ${escapeHtml(metricLabel(quest.metric, QUEST_METRICS[quest.metric]))}</div>
      <h4>${escapeHtml(quest.title)}</h4>
      ${quest.description ? `<p>${escapeHtml(quest.description)}</p>` : ''}
      <div class="quest-goal">${escapeHtml(QuestRules.describeGoal(quest))}</div>
      <div class="quest-chips">${QuestRules.ruleChips(quest).map(c => `<span class="chip-rule">${escapeHtml(c)}</span>`).join('')}</div>
      ${flags}${markers}
      ${quest.entry.required ? '<button type="button" class="small start" disabled>Enter quest</button>' : ''}
    </div>`;
  $('bProblems').innerHTML = problems.length ? `Before publishing:<ul>${problems.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : '';
  $('bPublish').disabled = problems.length > 0;
}

$('builderForm').addEventListener('input', (e) => {
  if (e.target.closest('#bMapList')) return;
  refresh();
});
$('builderForm').addEventListener('change', (e) => {
  if (e.target.id === 'bTemplate') return;
  refresh();
});

// Quick lengths: the end is set from the start
document.querySelector('.quick-dates').addEventListener('click', (e) => {
  const minutes = Number(e.target.dataset.length);
  if (!minutes) return;
  const start = new Date($('bStart').value).getTime() || Date.now();
  $('bEnd').value = toLocalInput(start + minutes * 60000);
  refresh();
});

$('bTemplate').addEventListener('change', () => {
  const template = BUILDER_TEMPLATES[$('bTemplate').value];
  if (!template) return;
  const keep = { startsAt: new Date($('bStart').value).getTime(), endsAt: new Date($('bEnd').value).getTime() };
  fillForm({ ...template.quest, ...keep });
  refresh();
  $('bTemplate').value = '';
});

// --- New, edit, duplicate ---

function defaultDates() {
  const start = Math.ceil(Date.now() / 900000) * 900000;   // next quarter hour
  return { startsAt: start, endsAt: start + 7 * BUILDER_DAY };
}

function builderNew() {
  editingId = null;
  editingQuest = null;
  $('builderTitle').textContent = 'New quest';
  $('bPublish').textContent = 'Publish quest';
  fillForm({ ...BUILDER_TEMPLATES.blank.quest, ...defaultDates() });
  $('bDryRunResult').innerHTML = '';
  $('bMessage').textContent = '';
  refresh();
}

function builderLoad(quest, { asCopy = false } = {}) {
  editingId = asCopy ? null : quest.id;
  editingQuest = asCopy ? null : quest;
  $('builderTitle').textContent = asCopy ? 'New quest (copy)' : `Editing: ${quest.title}`;
  $('bPublish').textContent = asCopy ? 'Publish quest' : 'Save changes';
  const dates = asCopy ? (() => {
    const d = defaultDates();
    return { startsAt: d.startsAt, endsAt: d.startsAt + (quest.endsAt - quest.startsAt) };
  })() : {};
  fillForm({ ...quest, ...dates, title: asCopy ? `${quest.title} (copy)` : quest.title });
  $('bDryRunResult').innerHTML = '';
  $('bMessage').textContent = '';
  refresh();
  fitDraft();
  // A spy hunt's markers are on the server: read them back (organisers only)
  if (isSpyHunt(quest.metric)) {
    questClient.admin.stepSecrets(quest.id).then(({ steps, secrets }) => {
      draftMarkers = spyHuntMarkers(steps, secrets).map(m => ({ radiusM: 40, name: '', ...m }));
      refresh();
      fitDraft();
    }).catch(error => showFormMessage($('bMessage'), 'Could not load the hunt\'s markers: ' + error.message, 'error'));
  }
}

// Zoom the map to the quest's flags, markers and area
function fitDraft() {
  const points = [...draftFlags.map(f => [f.lat, f.lng]), ...draftMarkers.map(m => [m.lat, m.lng]), ...draftArea];
  if (points.length) bmap.fitBounds(points, { padding: [40, 40], maxZoom: 16 });
}

$('bReset').addEventListener('click', () => {
  if (confirm('Start over with a blank quest? Unsaved changes will be lost.')) builderNew();
});

// --- Publish / save ---

$('builderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const draft = readDraft();
  const problems = [...QuestRules.validate(draft), ...spyProblems(draft)];
  if (problems.length) return;
  const message = $('bMessage');
  // A spy hunt's markers go to the server, never into the quest (they're defined while it hasn't started)
  const spyStarted = isSpyHunt(draft.metric) && editingQuest && QuestRules.status(editingQuest) !== 'upcoming';
  const defineSpy = async (questId) => {
    if (!isSpyHunt(draft.metric) || spyStarted) return;
    await questClient.admin.defineSteps(questId, spyHuntSteps(draftMarkers, { modes: draft.rules.modes }));
  };

  const { id, ...definition } = draft;
  // Who holds each flag when the quest is published (kept for flags that haven't moved)
  definition.map.flags = definition.map.flags.map((flag) => {
    if (flag.initialHolder !== undefined) return flag;
    const holder = flagHolder(flag, state.territories);
    return { ...flag, initialHolder: holder ? holder.key : null };
  });
  const clean = JSON.parse(JSON.stringify(definition));

  try {
    if (editingId) {
      const started = QuestRules.status(editingQuest) !== 'upcoming';
      if (started && !confirm('This quest has already started. Changes apply to its standings straight away. Save anyway?')) return;
      await questClient.admin.update(editingId, { ...clean, updatedBy: state.adminUser.uid, updatedAt: Date.now() });
      await defineSpy(editingId);
      showFormMessage(message, `Saved "${clean.title}".${spyStarted ? ' The hunt has started, so its markers stay as they were.' : ''}`, 'success');
    } else {
      const ref = { id: await questClient.admin.publish({ ...clean, createdBy: state.adminUser.uid, createdAt: Date.now() }) };
      await defineSpy(ref.id);
      showFormMessage(message, `Published "${clean.title}". Players will see it on their Quests tab.`, 'success');
      editingId = ref.id;
      editingQuest = { id: ref.id, ...clean };
      $('builderTitle').textContent = `Editing: ${clean.title}`;
      $('bPublish').textContent = 'Save changes';
    }
  } catch (error) {
    showFormMessage(message, 'Publish failed: ' + error.message, 'error');
  }
});

// --- Dry run: the draft against the game's current data ---

$('bDryRun').addEventListener('click', async () => {
  const out = $('bDryRunResult');
  const draft = readDraft();
  const now = Date.now();
  const quest = { ...draft, id: editingId || '__dryrun' };
  let note = '';
  if (quest.startsAt > now || !(quest.startsAt > 0)) {
    const length = (quest.endsAt - quest.startsAt) || 7 * BUILDER_DAY;
    quest.startsAt = now - length;
    quest.endsAt = now;
    note = `Not started yet, so run over the last ${QuestRules.formatDuration(length)}. `;
  }
  out.innerHTML = '<div class="quest-meta">Running…</div>';
  try {
    const [game, questRecords] = await Promise.all([
      territoryClient.loadActivityRecords(quest.startsAt),
      editingId ? questClient.loadRecords(editingId) : { questEvents: [], entries: [] }
    ]);
    const records = { ...game, ...questRecords, territories: state.territories };
    const standings = QuestRules.standings(quest, records, now);
    const ended = Math.max(now, quest.endsAt) + QUEST_SETTLE_GRACE_MS + 1;
    const points = QuestRules.pointTotals(QuestRules.awards(quest, standings, ended));
    const name = (key) => {
      const [kind, id] = key.split(':');
      return kind === 'team' ? ((state.teams[id] || {}).name || id) : ((state.players[id] || {}).name || id);
    };
    const pointsFor = key => {
      const [kind, id] = key.split(':');
      return Math.round((kind === 'team' ? points.teams[id] : points.players[id]) || 0);
    };
    const n = QuestRules.normalize(quest);
    if (n.metric === 'markers' || n.metric === 'courseLoops' || QUEST_METRICS[n.metric].uses === 'flags') note += 'Markers and flags are only tracked from when a quest starts, so a new quest has none yet. ';
    if (n.entry.required && !editingId) note += 'Entry quests only count entrants, and nobody has entered a draft. ';
    out.innerHTML = `
      ${note ? `<p class="quest-meta">${escapeHtml(note)}</p>` : ''}
      ${standings.length ? `<ol class="dry-run">${standings.slice(0, 10).map(r => `
        <li>${escapeHtml(name(r.key))}
          <span>${escapeHtml(QuestRules.formatValue(n, r.value))}${r.completed ? ` ✓${r.timeMs != null ? ' ' + QuestRules.formatDuration(r.timeMs) : ''}` : ''}${pointsFor(r.key) ? ` · ${pointsFor(r.key)} pts` : ''}</span>
        </li>`).join('')}</ol>
        <p class="quest-meta">Points are what each would get if the quest ended now.</p>`
      : '<div class="empty">Nobody would score on the current data.</div>'}`;
  } catch (error) {
    out.innerHTML = `<div class="message error">Dry run failed: ${escapeHtml(error.message)}</div>`;
  }
});

// --- Hooks called by admin.js ---

// Kinds of activity a quest can be limited to (the game's categories; none ticked = all)
function renderCategoryChecks(checked = [...document.querySelectorAll('#bCategories input:checked')].map(i => i.value)) {
  $('bCategories').innerHTML = activityCategories(state.settings).map(c => `
    <label class="check"><input type="checkbox" value="${escapeHtml(c.id)}" ${checked.includes(c.id) ? 'checked' : ''}> ${escapeHtml(c.label)} <small>(${c.maxSpeedMph} mph)</small></label>`).join('');
}

function builderDataChanged() {
  renderBackground();
  renderCategoryChecks();
}

function builderShown() {
  bmap.invalidateSize();
}

builderNew();

export { builderDataChanged, builderShown, builderNew, builderLoad };
