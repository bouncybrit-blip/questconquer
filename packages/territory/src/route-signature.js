/**
 * What a device signs when it finishes an activity, shared by the app (which signs) and the server
 * (which checks). Both build the same text from the same activity: the app from the route it
 * recorded, the server from the route it stored. If anything changed in between (a point, a
 * timestamp, the start or finish time), the signature no longer checks out.
 *
 *   routeText({ sessionId, userId, mode, startedAt, finishedAt, points: [[lat, lng]], times: [ms] })
 *
 * Numbers are written as JavaScript writes them (JSON), which round-trips exactly through Firestore.
 */

const VERSION = 1;

function routeText({ sessionId, userId, mode, startedAt, finishedAt, points, times }) {
  return JSON.stringify({
    v: VERSION,
    sessionId: String(sessionId),
    userId: String(userId),
    mode: mode || null,
    startedAt: startedAt ?? null,
    finishedAt: finishedAt ?? null,
    route: points.map(([lat, lng], i) => [lat, lng, times[i] ?? null])
  });
}

// What a signature check can say about an activity
const SIGNATURE_STATUS = {
  verified: 'Signed by the device that recorded it',
  unsigned: 'Not signed (no device key, or finished automatically)',
  invalid: 'Signature doesn\'t match: the route changed after it was signed',
  unknown_device: 'Signed by a device not registered to this player',
  strava: 'Fetched from Strava by the server (no device)'
};

export { routeText, SIGNATURE_STATUS, VERSION as ROUTE_SIGNATURE_VERSION };
