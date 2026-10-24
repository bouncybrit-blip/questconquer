// Strava import: connecting, the activity list, and claiming through the same rules as GPX uploads.
// Strava itself is simulated.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const ORIGIN = 'https://questconquer-dev.web.app';
const H = 3600e3;
const LAT0 = 41.0926, LNG0 = -73.9182, KL = 1 / 110.574, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y * KL, LNG0 + x * KG];

// A 1.2 km square walked at 5 km/h, as Strava streams (latlng and seconds since the start)
function squareStreams() {
  const corners = [[0, 0], [1.2, 0], [1.2, 1.2], [0, 1.2], [0, 0]];
  const latlng = [];
  const time = [];
  let t = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i];
    const [bx, by] = corners[i + 1];
    for (let k = 0; k < 60; k++) {
      latlng.push(at(ax + (bx - ax) * k / 60, ay + (by - ay) * k / 60));
      time.push(Math.round(t));
      t += (1.2 / 60) / 5 * 3600;
    }
  }
  latlng.push(at(0, 0));
  time.push(Math.round(t));
  return { latlng, time };
}

function fakeStrava() {
  const calls = [];
  const startedRecently = new Date(Date.now() - 3 * H).toISOString();
  const activities = {
    111: { id: 111, name: 'Morning loop', sport_type: 'Run', start_date: startedRecently, elapsed_time: 3500, distance: 4800, moving_time: 3400, start_latlng: at(0, 0) },
    222: { id: 222, name: 'Old run', sport_type: 'Run', start_date: new Date(Date.now() - 80 * H).toISOString(), elapsed_time: 3000, distance: 5000, start_latlng: at(0, 0) },
    333: { id: 333, name: 'E-bike commute', sport_type: 'EBikeRide', start_date: startedRecently, elapsed_time: 1800, distance: 9000, start_latlng: at(0, 0) },
    444: { id: 444, name: 'Treadmill', sport_type: 'Run', start_date: startedRecently, elapsed_time: 1800, distance: 5000, start_latlng: [] }
  };
  let tokenNumber = 0;
  const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    const path = url.replace('https://www.strava.com', '');
    if (path === '/oauth/token') {
      const body = JSON.parse(options.body);
      if (body.client_secret !== 'shh-secret') return json({}, 401);
      tokenNumber++;
      return json({ access_token: `access-${tokenNumber}`, refresh_token: `refresh-${tokenNumber}`, expires_at: Math.floor(Date.now() / 1000) + (body.code === 'expiring' ? 10 : 21600),
        athlete: body.grant_type === 'authorization_code' ? { id: body.code === 'other-athlete' ? 7 : 99 } : undefined });
    }
    if (path === '/oauth/deauthorize') return json({});
    if (path.startsWith('/api/v3/athlete/activities')) return json(Object.values(activities));
    const match = path.match(/^\/api\/v3\/activities\/(\d+)(\/streams.*)?$/);
    if (match) {
      const activity = activities[match[1]];
      if (!activity) return json({}, 404);
      if (!match[2]) return json(activity);
      const { latlng, time } = squareStreams();
      return json({ latlng: { data: latlng }, time: { data: time } });
    }
    return json({}, 404);
  };
  return { fetch, calls };
}

function world() {
  const fake = createFakeFirestore();
  const strava = fakeStrava();
  const server = createGameServer({
    db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(),
    strava: { config: () => ({ clientId: '12345', clientSecret: 'shh-secret', origins: [ORIGIN] }), fetch: strava.fetch }
  });
  const op = (uid, name, payload = {}, extra = {}) => server.strava.api.handle(name, payload, { uid, signInProvider: 'password', origin: ORIGIN, ...extra });
  return { ...fake, ...server, op, stravaCalls: strava.calls };
}

const errorOf = promise => promise.then(() => null, error => error);
const stateOf = url => new URL(url).searchParams.get('state');

describe('Strava import', () => {
  const w = world();

  beforeAll(() => {
    w.write('players/pat', { name: 'Pat', teamId: 'red' });
    w.write('players/sam', { name: 'Sam' });
    w.write('teams/red', { name: 'Red', score: 0 });
  });

  test('connecting sends the player to Strava with our client ID, read-only scopes and a one-time state', async () => {
    const { url } = await w.op('pat', 'connect.start');
    const params = new URL(url).searchParams;
    expect(url.startsWith('https://www.strava.com/oauth/authorize?')).toBe(true);
    expect(params.get('client_id')).toBe('12345');
    expect(params.get('redirect_uri')).toBe(`${ORIGIN}/?strava=connected`);
    expect(params.get('scope')).toBe('read,activity:read_all');
    expect((await errorOf(w.op('pat', 'connect.start', {}, { origin: 'https://evil.example' }))).code).toBe('failed-precondition');
  });

  test('finishing needs the player\'s own state and activity access; tokens are stored encrypted', async () => {
    const { url } = await w.op('pat', 'connect.start');
    expect((await errorOf(w.op('sam', 'connect.finish', { code: 'c', state: stateOf(url), scope: 'read,activity:read_all' }))).code).toBe('failed-precondition');
    const again = await w.op('pat', 'connect.start');
    expect((await errorOf(w.op('pat', 'connect.finish', { code: 'c', state: stateOf(again.url), scope: 'read' }))).details).toEqual({ reason: 'scope' });

    const third = await w.op('pat', 'connect.start');
    expect(await w.op('pat', 'connect.finish', { code: 'expiring', state: stateOf(third.url), scope: 'read,activity:read_all' })).toEqual({ connected: true });
    const link = w.get('stravaLinks/pat');
    expect(JSON.stringify(link)).not.toMatch(/access-|refresh-|"99"|athleteId/);
    expect(await w.op('pat', 'status')).toMatchObject({ connected: true });
    expect(w.docs('events').some(e => e.type === 'strava_connected' && e.userId === 'pat')).toBe(true);
  });

  test('one Strava account can be linked to one player', async () => {
    const { url } = await w.op('sam', 'connect.start');
    expect((await errorOf(w.op('sam', 'connect.finish', { code: 'c', state: stateOf(url), scope: 'activity:read_all' }))).code).toBe('already-exists');
  });

  test('the list says which activities can claim land, and why not; an expiring token is refreshed', async () => {
    const list = (await w.op('pat', 'activities.list')).activities;
    const byId = Object.fromEntries(list.map(a => [a.id, a]));
    expect(byId['111']).toMatchObject({ claimable: true, name: 'Morning loop', sportType: 'Run' });
    expect(byId['222'].reason).toMatch(/48 hours/);
    expect(byId['333'].reason).toMatch(/Motor-assisted/);
    expect(byId['444'].reason).toBe('No GPS route');
    expect(w.stravaCalls.some(c => c.url.endsWith('/oauth/token') && JSON.parse(c.options.body).grant_type === 'refresh_token')).toBe(true);
  });

  test('a claim fetches the route from Strava and goes through the same rules as a GPX upload', async () => {
    const { sessionId } = await w.op('pat', 'activities.import', { id: '111' });
    const session = w.get(`sessions/${sessionId}`);
    expect(session).toMatchObject({ userId: 'pat', mode: 'gpx', status: 'finished', importSource: 'strava', stravaId: '111', gpx: { trackId: 'strava-111', source: 'strava' } });
    await w.territory.onSessionWritten(sessionId, null, session);
    expect(w.get(`sessions/${sessionId}`).result.result).toBe('claimed');
    expect(w.docs('territories').filter(t => t.userId === 'pat')).toHaveLength(1);

    // Once only
    expect((await errorOf(w.op('pat', 'activities.import', { id: '111' }))).message).toBe('Already imported');
    expect((await w.op('pat', 'activities.list')).activities.find(a => a.id === '111')).toMatchObject({ imported: true, claimable: false });
    expect((await errorOf(w.op('pat', 'activities.import', { id: '333' }))).message).toMatch(/Motor-assisted/);
  });

  test('disconnecting revokes access at Strava and forgets the tokens', async () => {
    expect(await w.op('pat', 'disconnect')).toEqual({ connected: false });
    expect(w.get('stravaLinks/pat')).toBeUndefined();
    expect(w.stravaCalls.some(c => c.url.endsWith('/oauth/deauthorize'))).toBe(true);
    expect((await errorOf(w.op('pat', 'activities.list'))).details).toEqual({ reason: 'not-connected' });
  });
});
