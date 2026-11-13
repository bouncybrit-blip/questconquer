/**
 * Territory Conquest Core Game Logic
 * Routes are arrays of [lat, lng] points. Territories are GeoJSON
 * Polygon/MultiPolygon features handled with Turf 6.5.
 */

import * as turf from '@turf/turf';

// The three polygon operations clip() runs. Each is named here, not looked up as turf[op], so the
// website build can tell which parts of Turf are used and leave the rest out.
const CLIP_OPS = { union: turf.union, difference: turf.difference, intersect: turf.intersect };

const RULES = {
  CLOSURE_TOLERANCE_M: 10,   // A loop closes where the route comes back within 10m of itself
  MIN_PERIMETER_KM: 3,       // Loops must measure at least this far around (organisers can change it in the app)
  SIMPLIFY_TOLERANCE_M: 10,  // Douglas-Peucker tolerance
  DRIFT_TOLERANCE_M: 10,     // Border variation accepted as GPS drift
  TIME_LIMIT_HOURS: 8,       // Activity must finish within 8 hours
  MIN_REMNANT_KM2: 0,        // Rival leftovers smaller than this are deleted (0 = keep all; plan question 6)
  MAX_SPEED_MPH: 15,         // No motorised assistance: sustained speed above this voids the activity
  SPEED_WINDOW_S: 60,        // Speed is averaged over this long, so single GPS jumps don't count
  PATH_WIDTH_M: 3,           // Ground covered by walking a path (out-and-backs count as a strip this wide)
  GPX_MAX_AGE_HOURS: 48,     // Activities can be claimed if they finished this recently, however they were recorded
  MAX_CLOCK_AHEAD_MS: 5 * 60 * 1000,   // A route's times can't be further ahead of the server than this
  MAX_ROUTE_POINTS: 50000    // More than an 8-hour activity at one reading a second
};

class TerritoryLib {
  /**
   * Distance between two [lat, lng] points
   * @returns {number} Distance in meters
   */
  static distanceMeters(a, b) {
    return turf.distance(turf.point([a[1], a[0]]), turf.point([b[1], b[0]]), { units: 'meters' });
  }

  /**
   * Check if route is closed (end within 10m of start)
   * @param {Array} startPoint - [lat, lng]
   * @param {Array} endPoint - [lat, lng]
   * @returns {Object} { closed: boolean, distance: meters }
   */
  static checkClosure(startPoint, endPoint) {
    const distance = this.distanceMeters(startPoint, endPoint);
    return { closed: distance <= RULES.CLOSURE_TOLERANCE_M, distance };
  }

  /**
   * Douglas-Peucker simplification with a tolerance in meters.
   * Points are projected to a local flat plane so the tolerance is the same
   * east-west and north-south. Iterative so long GPS routes don't overflow the stack.
   * @param {Array<Array>} points - [lat, lng] points
   * @param {number} toleranceM - Tolerance in meters
   * @returns {Array<Array>} Simplified [lat, lng] points
   */
  static simplifyRoute(points, toleranceM = RULES.SIMPLIFY_TOLERANCE_M) {
    if (points.length <= 2) return points.slice();

    const lat0 = points[0][0] * Math.PI / 180;
    const mPerDegLat = 110540;
    const mPerDegLng = 111320 * Math.cos(lat0);
    const xy = points.map(([lat, lng]) => [lng * mPerDegLng, lat * mPerDegLat]);

    const keep = new Array(points.length).fill(false);
    keep[0] = keep[points.length - 1] = true;
    const stack = [[0, points.length - 1]];

    while (stack.length) {
      const [first, last] = stack.pop();
      let maxDist = 0;
      let index = -1;
      for (let i = first + 1; i < last; i++) {
        const dist = this.pointToSegmentDistance(xy[i], xy[first], xy[last]);
        if (dist > maxDist) {
          maxDist = dist;
          index = i;
        }
      }
      if (maxDist > toleranceM) {
        keep[index] = true;
        stack.push([first, index], [index, last]);
      }
    }

    return points.filter((_, i) => keep[i]);
  }

  /**
   * Perpendicular distance from point to segment in a flat plane
   * @param {Array} point - [x, y]
   * @param {Array} start - [x, y]
   * @param {Array} end - [x, y]
   * @returns {number} Distance in the plane's units
   */
  static pointToSegmentDistance(point, start, end) {
    const px = end[0] - start[0];
    const py = end[1] - start[1];
    const squaredLength = px * px + py * py;

    let t = 0;
    if (squaredLength > 0) {
      t = ((point[0] - start[0]) * px + (point[1] - start[1]) * py) / squaredLength;
      t = Math.max(0, Math.min(1, t));
    }

    const dx = point[0] - (start[0] + t * px);
    const dy = point[1] - (start[1] + t * py);
    return Math.sqrt(dx * dx + dy * dy);
  }

  /**
   * Polygon boolean operations (union / difference / intersect) that survive a
   * known weakness in Turf's polygon clipping: nearly coincident edges can make it
   * throw "Unable to complete output ring". On failure, retry with coordinates
   * rounded to a coarser grid (about 1cm, then 10cm, then 1m).
   */
  static clip(op, a, b) {
    const run = CLIP_OPS[op];
    try {
      return run(a, b);
    } catch (error) {
      for (const precision of [7, 6, 5]) {
        const snap = f => turf.truncate(f, { precision, coordinates: 2 });
        try {
          return run(snap(a), snap(b));
        } catch (retryError) {
          // try a coarser grid
        }
      }
      throw error;
    }
  }

  static union(a, b) { return this.clip('union', a, b); }
  static difference(a, b) { return this.clip('difference', a, b); }
  static intersect(a, b) { return this.clip('intersect', a, b); }

  /**
   * Area of a territory feature
   * @param {Object} feature - GeoJSON Polygon/MultiPolygon feature
   * @returns {number} Area in km²
   */
  static areaKm2(feature) {
    return feature ? turf.area(feature) / 1e6 : 0;
  }

  /**
   * Union a list of polygon features into one feature
   * @param {Array<Object>} features
   * @returns {Object|null} Polygon or MultiPolygon feature
   */
  static unionAll(features) {
    return features.reduce((acc, f) => (acc ? this.union(acc, f) : f), null);
  }

  /**
   * Keep only the outer rings of a territory (fills any holes)
   * @param {Object} feature - Polygon/MultiPolygon feature
   * @returns {Object} Polygon/MultiPolygon feature
   */
  static outerBoundary(feature) {
    const geom = feature.geometry;
    const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
    return this.unionAll(polygons.map(rings => turf.polygon([rings[0]])));
  }

  /**
   * Turn a recorded route into a territory shape. Every loop the route makes
   * counts, wherever it happens in the session: a loop closes where the route
   * crosses itself or comes back within CLOSURE_TOLERANCE_M of an earlier point.
   * The territory is the route traced as a PATH_WIDTH_M strip plus every loop:
   * - out-and-back sections count as a strip of ground
   * - crossovers (streets/trails that intersect) count every enclosed pocket
   * - the session can finish anywhere (a destination, not just the start)
   * Steps: remove duplicate points, Douglas-Peucker simplify (10m), close back
   * to the start if it finished within 10m of it, then cover the route.
   * @param {Array<Array>} points - [lat, lng] route points
   * @returns {Object|null} { feature, area, loops, loopPerimeterKm, selfIntersecting } or null if too few points
   */
  static buildTerritory(points) {
    const cleaned = points.filter((p, i) =>
      i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]
    );
    const simplified = this.simplifyRoute(cleaned);
    if (simplified.length < 2) return null;

    const line = simplified.map(([lat, lng]) => [lng, lat]);
    const first = line[0];
    const last = line[line.length - 1];
    const backAtStart = this.checkClosure(simplified[0], simplified[simplified.length - 1]).closed;
    if (backAtStart && (first[0] !== last[0] || first[1] !== last[1])) line.push([...first]);

    const selfIntersecting = turf.kinks(turf.lineString(line)).features.length > 0;
    const cover = this.coverRoute(line);
    return {
      feature: cover.feature,
      area: this.areaKm2(cover.feature),
      loops: cover.loops,
      loopPerimeterKm: cover.loopPerimeterKm,
      selfIntersecting
    };
  }

  /**
   * Ground covered by a route: the path as a PATH_WIDTH_M strip plus every loop (the path only
   * from the first loop to the last: the stretches before and after them are left out).
   * Loops are found on a wider trace (CLOSURE_TOLERANCE_M), so gaps up to 10m
   * still close a loop; the loops are then grown back out to meet the strip.
   * @param {Array<Array>} line - [lng, lat] coordinates
   * @param {Object|null} base - Existing land the route may close loops against;
   *   when given, only the new ground outside it is returned
   * @returns {Object} { feature, loops: number of enclosed areas,
   *   loopPerimeterKm: distance around the loops, measured around the outside of the path }
   */
  static coverRoute(line, base = null) {
    const route = turf.lineString(line);
    const sealRadius = RULES.CLOSURE_TOLERANCE_M / 2 + 0.25;
    const sealed = turf.buffer(route, sealRadius, { units: 'meters' });
    const loops = this.holes(base ? this.union(base, sealed) : sealed);

    // The path counts only between the first and last place the route meets a loop (or, for an
    // expansion, existing land): the way to the first loop and away from the last isn't claimed,
    // so the land never draws a line to where the activity started or ended (often home)
    const anchor = loops.length > 0 ? (base ? this.union(this.unionAll(loops), base) : this.unionAll(loops)) : base;
    const span = anchor ? this.spanTouching(line, anchor, sealRadius + 1) : line;
    let covered = span.length >= 2 ? turf.buffer(turf.lineString(span), RULES.PATH_WIDTH_M / 2, { units: 'meters' }) : null;
    if (loops.length > 0) {
      const grown = turf.buffer(this.unionAll(loops), sealRadius - RULES.PATH_WIDTH_M / 2 + 0.5, { units: 'meters' });
      covered = covered ? this.union(covered, grown) : grown;
    }
    if (base) covered = covered ? this.union(covered, base) : base;
    covered = this.outerBoundary(covered);
    const feature = base ? this.difference(covered, base) : covered;

    // Perimeter of the loops: grow them back out to the outside edge of the path
    // (out-and-back spurs don't count; only the enclosed areas do)
    let loopPerimeterKm = 0;
    if (loops.length > 0) {
      let loopArea = turf.buffer(this.unionAll(loops), sealRadius + RULES.PATH_WIDTH_M / 2, { units: 'meters' });
      if (base) loopArea = this.difference(loopArea, base);
      if (loopArea) loopPerimeterKm = this.perimeterKm(loopArea);
    }

    return { feature, loops: loops.length, loopPerimeterKm };
  }

  /**
   * The part of a route from its first point within `reachM` of a feature to its last
   * @param {Array<Array>} line - [lng, lat] coordinates
   * @returns {Array<Array>} the coordinates in that span (empty if the route never comes near)
   */
  static spanTouching(line, feature, reachM) {
    const reach = turf.buffer(feature, reachM, { units: 'meters' });
    const inside = c => turf.booleanPointInPolygon(turf.point(c), reach);
    // Where the segment a→b first enters the reach, coming from a
    const entry = (a, b) => {
      if (inside(a)) return a;
      const hits = turf.lineIntersect(turf.lineString([a, b]), reach).features.map(f => f.geometry.coordinates);
      if (!hits.length) return inside(b) ? b : null;
      return hits.reduce((best, c) => (turf.distance(a, c) < turf.distance(a, best) ? c : best));
    };
    let first = -1;
    let start = null;
    for (let i = 0; i < line.length - 1 && first < 0; i++) {
      start = entry(line[i], line[i + 1]);
      if (start) first = i;
    }
    if (first < 0) return [];
    let last = -1;
    let end = null;
    for (let i = line.length - 1; i > first && last < 0; i--) {
      end = entry(line[i], line[i - 1]);
      if (end) last = i;
    }
    if (last < 0) return [start];
    return [start, ...line.slice(first + 1, last), end];
  }

  /**
   * Distance around the outside of a territory (holes not counted)
   * @returns {number} km
   */
  static perimeterKm(feature) {
    const geom = feature.geometry;
    const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
    return polygons.reduce((sum, rings) => sum + turf.length(turf.lineString(rings[0]), { units: 'kilometers' }), 0);
  }

  /**
   * All rings (outer and holes) of a territory as [lng, lat] coordinate arrays
   */
  static rings(feature) {
    const geom = feature.geometry;
    return geom.type === 'Polygon' ? geom.coordinates : geom.coordinates.flat();
  }

  /**
   * Holes of a territory as separate polygon features
   */
  static holes(feature) {
    const geom = feature.geometry;
    const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
    return polygons.flatMap(rings => rings.slice(1).map(ring => turf.polygon([ring])));
  }

  /**
   * Find the territory boundary closest to a point
   * @param {Array} point - [lat, lng]
   * @param {Array<Object>} features - Candidate territory features
   * @returns {Object} { index, distance (m, 0 if inside), snap: [lng, lat] on boundary or null if inside }
   */
  static nearestBoundary(point, features) {
    const pt = turf.point([point[1], point[0]]);
    let best = { index: -1, distance: Infinity, snap: null };

    features.forEach((feature, index) => {
      if (turf.booleanPointInPolygon(pt, feature)) {
        if (best.distance > 0) best = { index, distance: 0, snap: null };
        return;
      }
      for (const ring of this.rings(feature)) {
        const near = turf.nearestPointOnLine(turf.lineString(ring), pt, { units: 'meters' });
        if (near.properties.dist < best.distance) {
          best = { index, distance: near.properties.dist, snap: near.geometry.coordinates };
        }
      }
    });

    return best;
  }

  /**
   * Build an expansion from an open route that starts and ends on existing boundaries.
   * The claim is every area enclosed between the route and those boundaries.
   * @param {Array<Array>} points - [lat, lng] route points
   * @param {Array<Object>} anchors - Territory features the route may close on
   * @returns {Object} { feature, area, walkedKm, startIndex, endIndex } or { error }
   *   walkedKm is the length of the route itself, which must meet the minimum for an expansion
   */
  static buildExpansion(points, anchors) {
    if (anchors.length === 0) return { error: 'there is no boundary to expand from' };

    const tolerance = RULES.CLOSURE_TOLERANCE_M;
    const start = this.nearestBoundary(points[0], anchors);
    const end = this.nearestBoundary(points[points.length - 1], anchors);
    if (start.distance > tolerance) {
      return { error: `start is ${start.distance.toFixed(0)}m from your or a teammate's boundary` };
    }
    if (end.distance > tolerance) {
      return { error: `end is ${end.distance.toFixed(0)}m from your or a teammate's boundary` };
    }

    // Join the route onto the boundaries, then cover it: new ground is the strip
    // outside existing land plus every loop closed by the route or against the boundaries
    const path = this.simplifyRoute(points).map(([lat, lng]) => [lng, lat]);
    if (start.snap) path.unshift(start.snap);
    if (end.snap) path.push(end.snap);
    const base = this.outerBoundary(this.unionAll(anchors));
    const cover = this.coverRoute(path, base);
    if (cover.loops === 0 || !cover.feature) return { error: 'the route does not enclose any new area' };

    const feature = cover.feature;
    const walkedKm = this.routeStats(points).distanceKm;
    return { feature, area: this.areaKm2(feature), walkedKm, startIndex: start.index, endIndex: end.index };
  }

  /**
   * Validate a route and build its territory: it must close at least one loop
   * somewhere, and its loops must measure at least the minimum around
   * @param {Array<Array>} points - [lat, lng] route points
   * @param {number} minLoopKm - the minimum (the activity's category can have its own)
   * @returns {Object} { valid, errors, territory }
   */
  static validateRoute(points, minLoopKm = RULES.MIN_PERIMETER_KM) {
    if (points.length < 3) {
      return { valid: false, errors: ['Need at least 3 points'], territory: null };
    }

    const errors = [];
    const territory = this.buildTerritory(points);
    if (!territory || territory.loops === 0) {
      errors.push(`No loop: your route must cross itself or come back within ${RULES.CLOSURE_TOLERANCE_M}m of where it has been`);
    } else if (territory.loopPerimeterKm < minLoopKm) {
      errors.push(`Loop too short: ${territory.loopPerimeterKm.toFixed(2)} km around (minimum ${minLoopKm} km)`);
    }

    return { valid: errors.length === 0, errors, territory };
  }

  /**
   * Speed check against motorised assistance. Speed is the distance travelled
   * over each stretch of at least SPEED_WINDOW_S seconds (or the whole activity
   * if it is shorter), so a single bad GPS fix doesn't look like a burst of speed.
   * @param {Array<Array>} points - [lat, lng] route points
   * @param {Array<number>} times - Timestamp (ms) of each point
   * @returns {Object} { ok, maxSpeedMph, violation: { startIndex, endIndex, speedMph } | null }
   */
  static checkSpeed(points, times, limitMph = RULES.MAX_SPEED_MPH, windowS = RULES.SPEED_WINDOW_S) {
    const result = { ok: true, maxSpeedMph: 0, violation: null };
    if (points.length < 2) return result;

    const travelled = [0];
    for (let i = 1; i < points.length; i++) {
      travelled.push(travelled[i - 1] + this.distanceMeters(points[i - 1], points[i]));
    }

    const record = (i, j) => {
      const seconds = (times[j] - times[i]) / 1000;
      if (seconds <= 0) return;
      const mph = (travelled[j] - travelled[i]) / seconds * 2.23694;
      result.maxSpeedMph = Math.max(result.maxSpeedMph, mph);
      if (mph > limitMph && (!result.violation || mph > result.violation.speedMph)) {
        result.violation = { startIndex: i, endIndex: j, speedMph: mph };
      }
    };

    const last = points.length - 1;
    if ((times[last] - times[0]) / 1000 < windowS) {
      record(0, last);
    } else {
      let j = 0;
      for (let i = 0; i < last; i++) {
        while (j < last && (times[j] - times[i]) / 1000 < windowS) j++;
        if ((times[j] - times[i]) / 1000 < windowS) break;
        record(i, j);
      }
    }

    result.ok = !result.violation;
    return result;
  }

  /**
   * Current speed: distance over the most recent SPEED_WINDOW_S seconds
   * @returns {number} mph (0 if not enough data)
   */
  static recentSpeedMph(points, times, windowS = RULES.SPEED_WINDOW_S) {
    const last = points.length - 1;
    if (last < 1) return 0;
    let i = last;
    let meters = 0;
    while (i > 0 && (times[last] - times[i]) / 1000 < windowS) {
      meters += this.distanceMeters(points[i - 1], points[i]);
      i--;
    }
    const seconds = (times[last] - times[i]) / 1000;
    return seconds > 0 ? meters / seconds * 2.23694 : 0;
  }

  /**
   * Basic facts about a recorded route, used to diagnose failed activities
   * @param {Array<Array>} points - [lat, lng] route points
   * @param {Array<number>|null} times - Timestamp (ms) of each point, if known
   * @returns {Object} { points, distanceKm, durationS, largestGapS, gapsOver60s, endToStartM }
   */
  static routeStats(points, times = null) {
    let meters = 0;
    for (let i = 1; i < points.length; i++) meters += this.distanceMeters(points[i - 1], points[i]);

    let largestGap = 0;
    let gapsOver60s = 0;
    if (times) {
      for (let i = 1; i < times.length; i++) {
        const gap = (times[i] - times[i - 1]) / 1000;
        largestGap = Math.max(largestGap, gap);
        if (gap > 60) gapsOver60s++;
      }
    }

    return {
      points: points.length,
      distanceKm: meters / 1000,
      durationS: times ? Math.round((times[times.length - 1] - times[0]) / 1000) : null,
      largestGapS: times ? Math.round(largestGap) : null,
      gapsOver60s: times ? gapsOver60s : null,
      endToStartM: points.length >= 2 ? Math.round(this.distanceMeters(points[0], points[points.length - 1])) : null
    };
  }

  /**
   * Check if time limit has been exceeded
   * @param {Date|number} startTime - Start time (Date or timestamp)
   * @param {number} maxHours - Maximum hours allowed (default 8)
   * @returns {Object} { exceeded: boolean, hours: number, remaining: number }
   */
  static checkTimeLimit(startTime, maxHours = RULES.TIME_LIMIT_HOURS) {
    const start = startTime instanceof Date ? startTime.getTime() : startTime;
    const elapsed = (Date.now() - start) / (1000 * 60 * 60);
    const remaining = maxHours - elapsed;

    return {
      exceeded: elapsed > maxHours,
      hours: elapsed,
      remaining: Math.max(0, remaining),
      maxHours
    };
  }

  /**
   * Format time remaining for display
   * @param {number} hours - Hours remaining
   * @returns {string} Formatted time (e.g., "7h 45m 30s")
   */
  static formatTimeRemaining(hours) {
    const totalSeconds = Math.floor(hours * 3600);
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;

    const parts = [];
    if (h > 0) parts.push(`${h}h`);
    if (m > 0 || h > 0) parts.push(`${m}m`);
    parts.push(`${s}s`);

    return parts.join(' ');
  }

  /**
   * Serialize a territory for Firestore (which can't store nested arrays)
   * @param {Object} feature - Polygon/MultiPolygon feature
   * @returns {string} GeoJSON geometry as a JSON string
   */
  static serializeGeometry(feature) {
    return JSON.stringify(feature.geometry);
  }

  /**
   * Read a territory's shape from a Firestore document
   * Supports the current `geometry` field and the legacy `polygon` "lat,lng|lat,lng" string.
   * @param {Object} data - Firestore document data
   * @returns {Object|null} Polygon/MultiPolygon feature
   */
  static deserializeTerritory(data) {
    if (typeof data.geometry === 'string' && data.geometry) {
      return turf.feature(JSON.parse(data.geometry));
    }

    if (typeof data.polygon === 'string' && data.polygon) {
      const ring = data.polygon.split('|').map(coord => {
        const [lat, lng] = coord.split(',').map(Number);
        return [lng, lat];
      });
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) ring.push([...first]);
      return ring.length >= 4 ? turf.polygon([ring]) : null;
    }

    return null;
  }
}

// Shared with the server (functions/), which loads these files as Node modules
export { RULES, TerritoryLib };
