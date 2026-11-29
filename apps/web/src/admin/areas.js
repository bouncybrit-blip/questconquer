/**
 * Areas on the admin page's Settings tab (settings admins): named sets of zip codes, picked on a map
 * of the Census Bureau's zip code outlines (TIGERweb) or typed in. Areas are used for:
 * - who can sign up (settings/game.signupLimit.areaIds; none chosen: anyone), and
 * - where an organiser can set up quests (Organisers tab: admins/{uid}.areaIds).
 * Players play and claim land anywhere either way.
 */

import L from 'leaflet';
import { createZipLookup, parseZips } from '@questconquer/platform';
import { services, state, $, escapeHtml, showFormMessage } from './context.js';

const { identity, territory: territoryClient } = services;
const lookup = createZipLookup();
const OUTLINE_MIN_ZOOM = 11;   // below this, too many zip codes to draw

let map = null;
let outlineLayer = null;
let editingId = null;
let selected = new Set();
let outlineTimer = null;
const listeners = [];
let editable = false;

// --- The editor ---

function zipStyle(zip) {
  return selected.has(zip)
    ? { color: '#2563eb', weight: 1.5, fillColor: '#3b82f6', fillOpacity: 0.35 }
    : { color: '#64748b', weight: 1, fillOpacity: 0.03 };
}

function showSelection() {
  if (document.activeElement !== $('areaZips')) $('areaZips').value = [...selected].sort().join(' ');
  $('areaZipCount').textContent = `${selected.size} zip code${selected.size === 1 ? '' : 's'}`;
  if (outlineLayer) outlineLayer.eachLayer(layer => layer.setStyle(zipStyle(layer.feature.properties.zip)));
}

async function loadOutlines() {
  if (!map) return;
  const note = $('areaMapNote');
  if (map.getZoom() < OUTLINE_MIN_ZOOM) {
    if (outlineLayer) outlineLayer.remove();
    outlineLayer = null;
    note.textContent = 'Zoom in to see zip codes and click them to add or remove them.';
    return;
  }
  const b = map.getBounds();
  note.textContent = 'Loading zip codes…';
  try {
    const outlines = await lookup.outlines({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() });
    if (outlineLayer) outlineLayer.remove();
    outlineLayer = L.geoJSON(outlines, {
      style: f => zipStyle(f.properties.zip),
      onEachFeature: (feature, layer) => {
        layer.bindTooltip(feature.properties.zip, { sticky: true });
        layer.on('click', () => {
          const zip = feature.properties.zip;
          if (selected.has(zip)) selected.delete(zip);
          else selected.add(zip);
          showSelection();
        });
      }
    }).addTo(map);
    note.textContent = 'Click a zip code to add or remove it. Outlines: US Census Bureau (2020 ZIP Code Tabulation Areas).';
  } catch (error) {
    note.textContent = error.message;
  }
}

function startMap() {
  if (map) return;
  map = L.map('areaMap').setView([40.7484, -73.9857], OUTLINE_MIN_ZOOM);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(map);
  map.on('moveend', () => {
    clearTimeout(outlineTimer);
    outlineTimer = setTimeout(loadOutlines, 300);
  });
  loadOutlines();
}

function editArea(area) {
  editingId = area ? area.id : null;
  selected = new Set(area ? area.zips || [] : []);
  $('areaName').value = area ? area.name : '';
  $('areaEditorTitle').textContent = area ? `Editing: ${area.name}` : 'New area';
  $('areaDelete').hidden = !area;
  showFormMessage($('areaMessage'), '', '');
  $('areaZips').value = '';
  showSelection();
}

// --- The lists ---

function usesOf(area) {
  const uses = [];
  if (((state.settings.signupLimit || {}).areaIds || []).includes(area.id)) uses.push('sign-ups');
  return uses;
}

function renderAreas() {
  $('areaList').innerHTML = state.areas.length ? state.areas.map(area => `
    <li>
      <button type="button" class="link-button" data-edit-area="${escapeHtml(area.id)}">${escapeHtml(area.name)}</button>
      <span class="quest-meta">${(area.zips || []).length} zip codes${usesOf(area).length ? ` · used for ${usesOf(area).join(', ')}` : ''}</span>
    </li>`).join('') : '<li class="quest-meta">No areas yet.</li>';
  if (editingId && !state.areas.some(a => a.id === editingId)) editArea(null);
  renderSignupLimit();
}

function renderSignupLimit() {
  const chosen = (state.settings.signupLimit || {}).areaIds || [];
  const form = $('signupLimitForm');
  if (form.contains(document.activeElement)) return;
  $('signupAnyone').checked = !chosen.length;
  $('signupAreas').checked = chosen.length > 0;
  $('signupAreaBoxes').innerHTML = state.areas.length ? state.areas.map(area => `
    <label class="role-box"><input type="checkbox" data-signup-area="${escapeHtml(area.id)}" ${chosen.includes(area.id) ? 'checked' : ''} /> ${escapeHtml(area.name)}</label>`).join('')
    : '<span class="quest-meta">Make an area below first.</span>';
  const open = new Set(state.areas.filter(a => chosen.includes(a.id)).flatMap(a => a.zips || []));
  $('signupSummary').textContent = chosen.length
    ? `New players can sign up from ${open.size} zip code${open.size === 1 ? '' : 's'}. Everyone already signed up keeps playing, wherever they go.`
    : 'Anyone can sign up, whatever their zip code.';
}

// Other parts of the page (the Organisers tab) want the areas too
export function onAreas(listener) {
  listeners.push(listener);
  listener(state.areas);
}

export function areasShown() {
  if (!editable) return;
  startMap();
  map.invalidateSize();
}

export function areasSettingsChanged() {
  if (editable && state.areas) renderAreas();
}

export function startAreas({ canEdit }) {
  editable = canEdit;
  identity.areas.subscribe((list) => {
    state.areas = list;
    listeners.forEach(listener => listener(list));
    if (canEdit) renderAreas();
  });
  if (!canEdit) return;

  $('areaList').addEventListener('click', (e) => {
    const button = e.target.closest('[data-edit-area]');
    if (!button) return;
    editArea(state.areas.find(a => a.id === button.dataset.editArea));
    // Show where the area is
    lookup.extent([...selected]).then((box) => {
      if (box && map) map.fitBounds([[box.south, box.west], [box.north, box.east]], { maxZoom: 13 });
    }).catch(() => {});
  });
  $('areaNew').addEventListener('click', () => editArea(null));

  $('areaZips').addEventListener('input', () => {
    const { zips } = parseZips($('areaZips').value);
    selected = new Set(zips);
    showSelection();
  });

  $('areaRadiusAdd').addEventListener('click', async () => {
    const miles = Number($('areaRadius').value);
    const message = $('areaMessage');
    if (!(miles > 0 && miles <= 150)) return showFormMessage(message, 'Choose a distance between 1 and 150 miles.', 'error');
    const centre = map.getCenter();
    showFormMessage(message, 'Finding zip codes…', '');
    try {
      const zips = await lookup.within({ lat: centre.lat, lng: centre.lng, miles });
      zips.forEach(zip => selected.add(zip));
      showSelection();
      showFormMessage(message, `Added ${zips.length} zip codes within ${miles} miles of the map's centre.`, 'success');
    } catch (error) {
      showFormMessage(message, error.message, 'error');
    }
  });

  $('areaClear').addEventListener('click', () => {
    if (selected.size && !confirm('Take every zip code out of this area?')) return;
    selected = new Set();
    showSelection();
  });

  $('areaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('areaMessage');
    const { bad } = parseZips($('areaZips').value);
    if (bad.length) return showFormMessage(message, `These aren't zip codes: ${bad.slice(0, 5).join(', ')}`, 'error');
    try {
      const { areaId } = await identity.areas.save({ areaId: editingId, name: $('areaName').value, zips: [...selected] });
      editingId = areaId;
      $('areaEditorTitle').textContent = `Editing: ${$('areaName').value.trim()}`;
      $('areaDelete').hidden = false;
      showFormMessage(message, 'Saved.', 'success');
    } catch (error) {
      showFormMessage(message, error.message, 'error');
    }
  });

  $('areaDelete').addEventListener('click', async () => {
    const area = state.areas.find(a => a.id === editingId);
    if (!area || !confirm(`Delete the area "${area.name}"?`)) return;
    try {
      await identity.areas.remove(area.id);
      editArea(null);
    } catch (error) {
      showFormMessage($('areaMessage'), error.message, 'error');
    }
  });

  $('signupLimitForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('signupLimitMessage');
    const areaIds = $('signupAreas').checked
      ? [...document.querySelectorAll('[data-signup-area]:checked')].map(box => box.dataset.signupArea) : [];
    if ($('signupAreas').checked && !areaIds.length) return showFormMessage(message, 'Tick at least one area, or choose "Anyone".', 'error');
    try {
      await territoryClient.saveSettings({ signupLimit: { areaIds }, updatedBy: state.adminUser.uid, updatedAt: Date.now() });
      showFormMessage(message, 'Saved.', 'success');
      document.activeElement.blur();
      renderSignupLimit();
    } catch (error) {
      showFormMessage(message, error.message, 'error');
    }
  });
  $('signupAreaBoxes').addEventListener('change', () => { $('signupAreas').checked = true; });

  editArea(null);
}
