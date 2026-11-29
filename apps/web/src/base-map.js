/**
 * The background map under every map in the game and on the admin page: OpenFreeMap's vector map
 * (no key, no usage limits), drawn by MapLibre inside Leaflet (@maplibre/maplibre-gl-leaflet). Our
 * own layers (land, flags, routes, zip code outlines) are still Leaflet's, drawn on top as before.
 *
 *   addBaseMap(map)   call once, straight after L.map(...)
 *
 * Build-time settings:
 * - VITE_MAP_STYLE: an OpenFreeMap style (liberty, the default; bright; positron) or a style's URL
 * - VITE_TILE_URL (and VITE_TILE_ATTRIBUTION): an image-tile provider instead of the vector map
 * Without WebGL (very old devices), or when the map style can't be loaded, it falls back to
 * OpenStreetMap's image tiles. MapLibre (about 250 KB compressed) loads when the first map is shown.
 */

import L from 'leaflet';

const MAX_ZOOM = 19;
const STYLE = import.meta.env.VITE_MAP_STYLE || 'liberty';
const STYLE_URL = /^https?:\/\//.test(STYLE) ? STYLE : `https://tiles.openfreemap.org/styles/${STYLE}`;
// OpenFreeMap's requested credit
const ATTRIBUTION = '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> '
  + '© <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> '
  + 'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
const OSM_TILES = { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors' };

function hasWebGL() {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

// MapLibre draws in a worker it finds beside its own file; bundled, it isn't there, so it's told
// where Vite put it (the worker file is self-contained, so it ships as it is)
let loading = null;
const loadMaplibre = () => {
  loading = loading || Promise.all([
    import('maplibre-gl'),
    import('maplibre-gl/dist/maplibre-gl-worker.mjs?url'),
    import('@maplibre/maplibre-gl-leaflet'),
    import('maplibre-gl/dist/maplibre-gl.css')
  ]).then(([maplibre, worker, plugin]) => {
    maplibre.setWorkerUrl(new URL(worker.default, location.href).href);
    return plugin.maplibreGL;
  });
  return loading;
};

const imageTiles = (map, { url, attribution }) => L.tileLayer(url, { attribution, maxZoom: MAX_ZOOM }).addTo(map);

export function addBaseMap(map) {
  // Leaflet takes its zoom limit from its layers; the vector layer doesn't set one
  if (map.options.maxZoom === undefined) map.setMaxZoom(MAX_ZOOM);
  if (import.meta.env.VITE_TILE_URL) {
    imageTiles(map, { url: import.meta.env.VITE_TILE_URL, attribution: import.meta.env.VITE_TILE_ATTRIBUTION || OSM_TILES.attribution });
    return;
  }
  if (!hasWebGL()) {
    imageTiles(map, OSM_TILES);
    return;
  }
  let removed = false;
  map.once('unload', () => { removed = true; });
  const fallBack = (why) => {
    console.warn('Vector map unavailable, using image tiles:', why);
    if (!removed) imageTiles(map, OSM_TILES);
  };
  loadMaplibre().then((maplibreGL) => {
    if (removed) return;
    const layer = maplibreGL({ style: STYLE_URL, attributionControl: { customAttribution: ATTRIBUTION } }).addTo(map);
    // Leaflet adds the layer once the map has a view. An error before the style has loaded means it
    // won't (a missing tile later is just a gap)
    map.whenReady(() => {
      const gl = layer.getMaplibreMap();
      if (!gl) return;
      let styled = false;
      gl.once('style.load', () => { styled = true; });
      gl.on('error', (event) => {
        if (styled || removed) return;
        styled = true;   // fall back once
        map.removeLayer(layer);
        fallBack(event.error ? event.error.message : 'style error');
      });
    });
  }).catch(error => fallBack(error.message));
}
