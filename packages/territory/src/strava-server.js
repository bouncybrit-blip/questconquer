/**
 * Strava import (server): players connect their Strava account and claim territory from runs
 * they recorded there. Imports go through exactly the same path as GPX uploads (a session the
 * server processes with the game's rules: 48 hours, once per activity, speed limit, loops…).
 *
 * The route always comes from Strava, fetched by the server, never from the player's device, so
 * it can't be edited on the way. Strava's client secret lives in Secret Manager; players' Strava
 * tokens are stored only encrypted, with a key derived from that secret (so a database export
 * alone can't use them). One Strava account can be linked to one game account.
 *
 * API strava v1 (signed-in players):
 *   connect.start {}                       → { url }   send the player to Strava to approve read access
 *   connect.finish { code, state, scope }  → { connected }   after Strava sends them back
 *   status {}                              → { connected, connectedAt, scope }
 *   disconnect {}                          → { connected: false }   also revokes access at Strava
 *   activities.list {}                     → { activities: [{ id, name, sportType, startDate, distanceKm,
 *                                             movingTimeS, claimable, reason, imported }] }   recent activities
 *   activities.route { id }                → { name, points, times }   for the player's preview
 *   activities.import { id }               → { sessionId }   claim it (the server re-fetches the route)
 *
 * Storage: stravaLinks/{uid} (encrypted tokens), stravaStates/{nonce} (sign-in round trips). Server only.
 */

import crypto from 'node:crypto';
import { ApiError, defineApi, clean } from '@questconquer/platform';
import { RULES } from './territory-lib.js';
import { categoryFromStrava } from './activity-categories.js';

const STRAVA = 'https://www.strava.com';
const STATE_TTL_MS = 10 * 60 * 1000;
const SCOPE = 'read,activity:read_all';
// Motor-assisted activities can't claim land
const MOTORISED = ['EBikeRide', 'EMountainBikeRide'];
const LIST_SIZE = 30;

/**
 * @param {Object} deps
 *   db: Firestore (admin)
 *   audit: { log(event, context) }
 *   config: () => ({ clientId, clientSecret, origins: [allowed page origins] })   read at call time (secrets)
 *   fetch: fetch-compatible function (replaceable in tests)
 *   now: () => ms
 */
function createStravaService({ db, audit, config, fetch: http = globalThis.fetch, now = () => Date.now() }) {
  const links = () => db.collection('stravaLinks');

  // --- Tokens are encrypted with a key derived from the client secret ---
  function tokenKey() {
    const { clientSecret } = config();
    if (!clientSecret) throw new ApiError('failed-precondition', 'Strava import isn\'t set up yet');
    return Buffer.from(crypto.hkdfSync('sha256', clientSecret, 'questconquer-strava-tokens', 'tokens v1', 32));
  }
  function seal(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
  }
  function open(box) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(), Buffer.from(box.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]).toString('utf8'));
  }
  // A stable, non-reversible ID for the Strava athlete, so one Strava account links to one player
  const athleteHash = athleteId => crypto.createHmac('sha256', tokenKey()).update(String(athleteId)).digest('hex');

  function redirectUri(context) {
    const { origins = [] } = config();
    if (!context.origin || !origins.includes(context.origin)) throw new ApiError('failed-precondition', 'Connect from the game\'s own site');
    return `${context.origin}/?strava=connected`;
  }

  async function tokenRequest(body) {
    const { clientId, clientSecret } = config();
    const res = await http(`${STRAVA}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...body })
    });
    if (!res.ok) {
      // Strava says what it rejected (e.g. AuthorizationCode/code or Application/client_secret); no secrets in it
      let problem = null;
      try {
        const body = await res.json();
        problem = (body.errors || []).map(e => `${e.resource}.${e.field}: ${e.code}`).join('; ') || null;
      } catch (error) { /* no details */ }
      throw new ApiError('failed-precondition', 'Strava refused the connection: please connect again', { reason: 'strava-auth', strava: problem });
    }
    return res.json();
  }

  // A valid access token for this player (refreshed when it's about to expire)
  async function accessToken(userId) {
    const doc = await links().doc(userId).get();
    if (!doc.exists) throw new ApiError('failed-precondition', 'Connect your Strava account first', { reason: 'not-connected' });
    const tokens = open(doc.data().tokens);
    if (tokens.expiresAt * 1000 > now() + 60e3) return tokens.accessToken;
    const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken });
    const updated = { ...tokens, accessToken: fresh.access_token, refreshToken: fresh.refresh_token, expiresAt: fresh.expires_at };
    await doc.ref.update({ tokens: seal(updated), refreshedAt: now() });
    return updated.accessToken;
  }

  async function stravaGet(userId, path) {
    const token = await accessToken(userId);
    const res = await http(`${STRAVA}/api/v3${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) throw new ApiError('failed-precondition', 'Strava access has ended: please connect again', { reason: 'not-connected' });
    if (res.status === 429) throw new ApiError('failed-precondition', 'Strava is busy right now: try again in a few minutes');
    if (res.status === 404) throw new ApiError('not-found', 'That activity isn\'t on Strava any more');
    if (!res.ok) throw new ApiError('internal', `Strava returned an error (${res.status})`);
    return res.json();
  }

  // Can this activity claim land? (The claim engine checks everything again.)
  function claimability(activity, imported) {
    const finished = Date.parse(activity.start_date) + (activity.elapsed_time || 0) * 1000;
    if (imported) return { claimable: false, reason: 'Already imported' };
    if (MOTORISED.includes(activity.sport_type)) return { claimable: false, reason: 'Motor-assisted activities can\'t claim land' };
    if (!activity.start_latlng || !activity.start_latlng.length) return { claimable: false, reason: 'No GPS route' };
    if (now() - finished > RULES.GPX_MAX_AGE_HOURS * 3600e3) return { claimable: false, reason: `Finished more than ${RULES.GPX_MAX_AGE_HOURS} hours ago` };
    return { claimable: true, reason: null };
  }

  async function loadRoute(userId, id) {
    const activityId = String(id || '');
    if (!/^\d{1,20}$/.test(activityId)) throw new ApiError('invalid-argument', 'Which activity?');
    const [activity, streams] = await Promise.all([
      stravaGet(userId, `/activities/${activityId}`),
      stravaGet(userId, `/activities/${activityId}/streams?keys=latlng,time&key_by_type=true`)
    ]);
    const latlng = (streams.latlng && streams.latlng.data) || [];
    const offsets = (streams.time && streams.time.data) || [];
    if (latlng.length < 2 || offsets.length !== latlng.length) throw new ApiError('failed-precondition', 'This activity has no GPS route to claim');
    const start = Date.parse(activity.start_date);
    return {
      activity,
      name: activity.name || 'Strava activity',
      points: latlng.map(([lat, lng]) => [lat, lng]),
      times: offsets.map(t => start + t * 1000)
    };
  }

  async function importedIds(userId) {
    const snap = await db.collection('sessions').where('userId', '==', userId).where('importSource', '==', 'strava').get();
    return new Set(snap.docs.map(doc => String(doc.data().stravaId)));
  }

  const api = defineApi({
    name: 'strava',
    version: 1,
    operations: {
      'connect.start': async (payload, context) => {
        const nonce = crypto.randomBytes(16).toString('hex');
        await db.collection('stravaStates').doc(nonce).set({ uid: context.uid, expiresAt: now() + STATE_TTL_MS });
        const { clientId } = config();
        if (!clientId) throw new ApiError('failed-precondition', 'Strava import isn\'t set up yet');
        const params = new URLSearchParams({
          client_id: String(clientId), redirect_uri: redirectUri(context), response_type: 'code',
          approval_prompt: 'auto', scope: SCOPE, state: nonce
        });
        return { url: `${STRAVA}/oauth/authorize?${params}` };
      },

      'connect.finish': async ({ code, state, scope }, context) => {
        // The state must be one this player started in the last 10 minutes (stops forged sign-ins)
        const stateRef = db.collection('stravaStates').doc(String(state || ''));
        const saved = await stateRef.get();
        if (!saved.exists || saved.data().uid !== context.uid || saved.data().expiresAt < now()) {
          throw new ApiError('failed-precondition', 'That Strava sign-in has expired: connect again');
        }
        await stateRef.delete();
        if (!String(scope || '').includes('activity:read')) {
          throw new ApiError('failed-precondition', 'To import runs, allow access to your activities on Strava\'s page', { reason: 'scope' });
        }
        const grant = await tokenRequest({ code: String(code || ''), grant_type: 'authorization_code' });
        const athleteId = grant.athlete && grant.athlete.id;
        if (!athleteId) throw new ApiError('internal', 'Strava didn\'t say which account this is');
        const hash = athleteHash(athleteId);
        const taken = await links().where('athleteHash', '==', hash).get();
        if (taken.docs.some(doc => doc.id !== context.uid)) {
          throw new ApiError('already-exists', 'That Strava account is already connected to another player');
        }
        await links().doc(context.uid).set({
          athleteHash: hash,
          scope: String(scope),
          connectedAt: now(),
          tokens: seal({ athleteId, accessToken: grant.access_token, refreshToken: grant.refresh_token, expiresAt: grant.expires_at })
        });
        await audit.log({ type: 'strava_connected', userId: context.uid, scope: String(scope) }, context);
        return { connected: true };
      },

      status: async (payload, context) => {
        const doc = await links().doc(context.uid).get();
        if (!doc.exists) return { connected: false };
        return { connected: true, connectedAt: doc.data().connectedAt, scope: doc.data().scope };
      },

      disconnect: async (payload, context) => {
        const doc = await links().doc(context.uid).get();
        if (!doc.exists) return { connected: false };
        try {
          const { accessToken: token } = open(doc.data().tokens);
          await http(`${STRAVA}/oauth/deauthorize`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        } catch (error) {
          // Already revoked on Strava's side: forgetting the tokens is what matters
        }
        await doc.ref.delete();
        await audit.log({ type: 'strava_disconnected', userId: context.uid }, context);
        return { connected: false };
      },

      'activities.list': async (payload, context) => {
        const [list, imported] = await Promise.all([
          stravaGet(context.uid, `/athlete/activities?per_page=${LIST_SIZE}`),
          importedIds(context.uid)
        ]);
        return {
          activities: list.map(a => ({
            id: String(a.id),
            name: a.name,
            sportType: a.sport_type || a.type,
            startDate: Date.parse(a.start_date),
            distanceKm: (a.distance || 0) / 1000,
            movingTimeS: a.moving_time || 0,
            imported: imported.has(String(a.id)),
            ...claimability(a, imported.has(String(a.id)))
          }))
        };
      },

      'activities.route': async ({ id }, context) => {
        const { name, points, times, activity } = await loadRoute(context.uid, id);
        return { name, points, times, sportType: activity.sport_type || activity.type };
      },

      'activities.import': async ({ id }, context) => {
        const { activity, name, points, times } = await loadRoute(context.uid, id);
        const check = claimability(activity, (await importedIds(context.uid)).has(String(activity.id)));
        if (!check.claimable) throw new ApiError('failed-precondition', check.reason);
        const player = (await db.collection('players').doc(context.uid).get()).data() || {};
        // The same path as a GPX upload: chunks first, then a finished session the server processes
        const ref = db.collection('sessions').doc();
        for (let start = 0, seq = 0; start < points.length; start += 500, seq++) {
          const slice = points.slice(start, start + 500);
          await ref.collection('chunks').doc(String(seq).padStart(6, '0')).set({
            seq, lat: slice.map(p => p[0]), lng: slice.map(p => p[1]), t: times.slice(start, start + 500)
          });
        }
        await ref.set(clean({
          userId: context.uid,
          userName: player.name || null,
          teamId: player.teamId || null,
          mode: 'gpx',
          // The category Strava recorded sets the speed limit (unknown sports: the default)
          category: categoryFromStrava(activity.sport_type || activity.type),
          status: 'finished',
          startedAt: times[0],
          finishedAt: times[times.length - 1],
          lastActivityAt: now(),
          pointCount: points.length,
          importSource: 'strava',
          stravaId: String(activity.id),
          gpx: { name, source: 'strava', stravaId: String(activity.id), trackId: `strava-${activity.id}`, sportType: activity.sport_type || null },
          device: 'Strava import'
        }));
        await audit.log({ type: 'strava_import', userId: context.uid, sessionId: ref.id, stravaId: String(activity.id),
          sportType: activity.sport_type || null, points: points.length }, context);
        return { sessionId: ref.id };
      }
    }
  });

  // A deleted account: revoke access at Strava and forget the tokens
  async function forgetPlayer(userId) {
    const doc = await links().doc(userId).get();
    if (!doc.exists) return false;
    try {
      const { accessToken: token } = open(doc.data().tokens);
      await http(`${STRAVA}/oauth/deauthorize`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    } catch (error) {
      // Already revoked, or the secret changed: forgetting the tokens is what matters
    }
    await doc.ref.delete();
    return true;
  }

  // For the organisers' review: connected or not (the tokens never leave the server)
  async function playerFile(userId) {
    const doc = await links().doc(userId).get();
    return doc.exists ? { connected: true, connectedAt: doc.data().connectedAt || null, scope: doc.data().scope || null } : { connected: false };
  }

  return { api, forgetPlayer, playerFile };
}

export { createStravaService };
