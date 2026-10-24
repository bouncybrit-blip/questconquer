/**
 * GPX files from other apps and devices (Strava, Garmin, phone trackers…)
 */

class GPX {
  /**
   * Read the track from a GPX file. Uses track points (<trkpt>), falling back
   * to route points (<rtept>); all segments are joined in file order.
   * @param {string} text - GPX XML
   * @returns {Object} { name, type, points: [[lat, lng]], times: [ms] | null }
   *   type is the activity type the file names, if any (e.g. "running"; activity-categories.js)
   *   times is null unless every point has a timestamp
   */
  static parse(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('This is not a valid GPX file');
    }

    let nodes = [...doc.getElementsByTagName('trkpt')];
    if (nodes.length === 0) nodes = [...doc.getElementsByTagName('rtept')];

    const points = [];
    const times = [];
    for (const node of nodes) {
      const lat = parseFloat(node.getAttribute('lat'));
      const lng = parseFloat(node.getAttribute('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const timeEl = node.getElementsByTagName('time')[0];
      const time = timeEl ? Date.parse(timeEl.textContent.trim()) : NaN;
      points.push([lat, lng]);
      times.push(Number.isFinite(time) ? time : null);
    }
    if (points.length < 2) throw new Error('No track found in this GPX file');

    const nameEl = doc.getElementsByTagName('name')[0];
    const typeEl = doc.getElementsByTagName('type')[0];
    return {
      name: nameEl ? nameEl.textContent.trim() : null,
      type: typeEl ? typeEl.textContent.trim() : null,
      points,
      times: times.every(t => t !== null) ? times : null
    };
  }

  /**
   * Identifies an uploaded track so the same file can't be claimed twice
   */
  static trackId(points, times) {
    const first = points[0];
    const last = points[points.length - 1];
    return [points.length, times ? times[0] : '', times ? times[times.length - 1] : '',
      first[0].toFixed(5), first[1].toFixed(5), last[0].toFixed(5), last[1].toFixed(5)].join(':');
  }
}

export { GPX };
