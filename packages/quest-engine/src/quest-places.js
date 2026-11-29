/**
 * Where a quest is: its flags, markers and quest area, and the places in its steps' secrets
 * (a spy hunt's markers). An organiser limited to areas (identity organiserAreas: sets of zip codes)
 * can only set up quests whose places are all inside those zip codes. Players play anywhere.
 */

import { ApiError } from '@questconquer/platform';

/**
 * @param {Object} quest - a quest definition ({ map: { flags, markers, area } }; area GeoJSON or its text)
 * @param {Object} secrets - steps' secrets ({ [stepId]: { activity: { map }, onOpen, onComplete } })
 * @returns {Object} { points: [{ lat, lng }], polygons: [GeoJSON] }
 */
function placesOf(quest = {}, secrets = {}) {
  const points = [];
  const polygons = [];
  const addMarkers = list => (Array.isArray(list) ? list : []).forEach((p) => {
    if (Number.isFinite(Number(p && p.lat)) && Number.isFinite(Number(p && p.lng))) points.push({ lat: Number(p.lat), lng: Number(p.lng) });
  });
  const addMap = (map) => {
    if (!map) return;
    addMarkers(map.flags);
    addMarkers(map.markers);
    let area = map.area;
    if (typeof area === 'string') {
      try { area = JSON.parse(area); } catch { area = null; }
    }
    if (area) polygons.push(area);
  };
  addMap(quest.map);
  for (const secret of Object.values(secrets || {})) {
    addMap((secret && secret.activity && secret.activity.map) || null);
    for (const reveal of [secret && secret.onOpen, secret && secret.onComplete]) addMarkers(reveal && reveal.markers);
  }
  return { points, polygons };
}

/**
 * @param {Object} deps - identity: { organiserAreas(uid) }, zipLookup: { touching({ points, polygons }) }
 */
function createPlaceCheck({ identity, zipLookup }) {
  /**
   * Throws unless the organiser can work anywhere, or every place of the quest is inside their areas
   */
  async function assertInside(context, quest, secrets = {}) {
    const areas = identity.organiserAreas ? await identity.organiserAreas(context.uid) : null;
    if (!areas) return;
    const names = areas.names.join(', ') || 'your areas';
    const { points, polygons } = placesOf(quest, secrets);
    if (!points.length && !polygons.length) {
      throw new ApiError('failed-precondition', `You set up quests in ${names}: put this one on the map (flags, markers or a quest area) inside them`, { reason: 'outside-areas' });
    }
    let zips;
    try {
      zips = await zipLookup.touching({ points, polygons });
    } catch (error) {
      throw new ApiError('unavailable', error.message || 'The zip code map didn\'t answer: try again');
    }
    const outside = [...zips].filter(zip => !areas.zips.has(zip)).sort();
    if (!zips.size || outside.length) {
      throw new ApiError('failed-precondition',
        `This quest goes outside ${names}${outside.length ? ` (zip code${outside.length === 1 ? '' : 's'} ${outside.slice(0, 6).join(', ')}${outside.length > 6 ? '…' : ''})` : ''}`,
        { reason: 'outside-areas', outside });
    }
  }
  return { assertInside };
}

export { placesOf, createPlaceCheck };
