/**
 * Zip codes: cleaning what a player types, and asking the Census Bureau's public map service
 * (TIGERweb, 2020 ZIP Code Tabulation Areas) which zip codes a place touches. Shared by the server
 * (is a quest inside an organiser's areas?) and the admin page (zip code outlines on the map).
 * Nothing about players is sent: only map coordinates and zip codes.
 *
 *   cleanZip('10001-1234') → '10001' (null if it isn't a US zip code)
 *   parseZips('10001, 10002 x') → { zips: ['10001', '10002'], bad: ['x'] }
 *   const lookup = createZipLookup({ fetch });
 *   lookup.touching({ points: [{ lat, lng }], polygons: [GeoJSON geometry] }) → Set of zip codes
 *   lookup.within({ lat, lng, miles }) → [zip codes]
 *   lookup.outlines({ south, west, north, east }) → GeoJSON FeatureCollection ({ properties: { zip } })
 *   lookup.extent(zips) → { south, west, north, east } | null
 * A failed lookup throws an Error with code 'zip-lookup-failed'.
 */

const ZCTA_QUERY_URL = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query';

function cleanZip(text) {
  const match = /^(\d{5})(-?\d{4})?$/.exec(String(text ?? '').trim());
  return match ? match[1] : null;
}

function parseZips(text) {
  const zips = new Set();
  const bad = [];
  for (const part of String(text ?? '').split(/[\s,;]+/).filter(Boolean)) {
    const zip = cleanZip(part);
    if (zip) zips.add(zip);
    else bad.push(part);
  }
  return { zips: [...zips].sort(), bad };
}

// GeoJSON Polygon or MultiPolygon (or a Feature of one) → an Esri polygon's rings
function ringsOf(geometry) {
  const g = geometry && geometry.type === 'Feature' ? geometry.geometry : geometry;
  if (!g) return [];
  if (g.type === 'Polygon') return g.coordinates;
  if (g.type === 'MultiPolygon') return g.coordinates.flat();
  return [];
}

function createZipLookup({ fetch = globalThis.fetch } = {}) {
  async function query(params) {
    const body = new URLSearchParams({ inSR: '4326', outSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: 'ZCTA5', ...params });
    let data;
    try {
      const response = await fetch(ZCTA_QUERY_URL, {
        method: 'POST', body: body.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    } catch (error) {
      throw Object.assign(new Error(`The Census zip code map didn't answer (${error.message}): try again`), { code: 'zip-lookup-failed' });
    }
    if (data.error || data.exceededTransferLimit) {
      throw Object.assign(new Error('The Census zip code map couldn\'t answer that: try a smaller place'), { code: 'zip-lookup-failed' });
    }
    return data;
  }
  const zipsOf = data => (data.features || []).map(f => (f.attributes || f.properties || {}).ZCTA5).filter(Boolean);

  async function touching({ points = [], polygons = [] }) {
    const out = new Set();
    if (points.length) {
      const geometry = { points: points.map(p => [Number(p.lng), Number(p.lat)]), spatialReference: { wkid: 4326 } };
      zipsOf(await query({ geometry: JSON.stringify(geometry), geometryType: 'esriGeometryMultipoint', returnGeometry: 'false', f: 'json' }))
        .forEach(zip => out.add(zip));
    }
    for (const polygon of polygons) {
      const rings = ringsOf(polygon);
      if (!rings.length) continue;
      const geometry = { rings, spatialReference: { wkid: 4326 } };
      zipsOf(await query({ geometry: JSON.stringify(geometry), geometryType: 'esriGeometryPolygon', returnGeometry: 'false', f: 'json' }))
        .forEach(zip => out.add(zip));
    }
    return out;
  }

  async function within({ lat, lng, miles }) {
    const data = await query({
      geometry: `${Number(lng)},${Number(lat)}`, geometryType: 'esriGeometryPoint',
      distance: String(Number(miles)), units: 'esriSRUnit_StatuteMile', returnGeometry: 'false', f: 'json'
    });
    return [...new Set(zipsOf(data))].sort();
  }

  async function outlines({ south, west, north, east }) {
    const data = await query({
      geometry: `${west},${south},${east},${north}`, geometryType: 'esriGeometryEnvelope',
      returnGeometry: 'true', maxAllowableOffset: '0.0003', geometryPrecision: '5', f: 'geojson'
    });
    for (const feature of data.features || []) feature.properties = { zip: (feature.properties || {}).ZCTA5 };
    return { type: 'FeatureCollection', features: (data.features || []).filter(f => f.properties.zip) };
  }

  // The box around some zip codes, or null (for showing an area on the map)
  async function extent(zips) {
    const list = zips.map(cleanZip).filter(Boolean);
    if (!list.length) return null;
    const data = await query({ where: `ZCTA5 IN (${list.map(z => `'${z}'`).join(',')})`, returnExtentOnly: 'true', f: 'json' });
    const e = data.extent;
    return e && Number.isFinite(e.xmin) ? { south: e.ymin, west: e.xmin, north: e.ymax, east: e.xmax } : null;
  }

  return { touching, within, outlines, extent };
}

export { ZCTA_QUERY_URL, cleanZip, parseZips, createZipLookup };
