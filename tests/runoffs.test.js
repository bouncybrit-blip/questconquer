// Runoffs and activity categories: players from different teams who claim the same ground at the same
// time get a runoff for it; teammates don't. Each activity category has its own speed limit.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { fastestSplit, runoffWinner, runoffEvents, categoryFromStrava, categoryFromGpxType, activityCategories, installTerritoryQuests } from '@questconquer/territory';
import { QuestRules } from '@questconquer/quest-engine';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const H = 3600e3;
const LAT0 = 41.0926, LNG0 = -73.9182, KL = 1 / 110.574, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y * KL, LNG0 + x * KG];

function world() {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, random: () => 0, vault: createLocalVault() });
  return { ...fake, ...server };
}

// A walked square of `size` km from (x0, 0) at `kmh`, finishing at `end`
function record(w, id, userId, options) {
  upload(w, id, userId, options);
  return w.territory.processSession(id);
}

// The route uploaded and finished, not yet processed
function upload(w, id, userId, { x0 = 0, size = 1.2, kmh = 5, end, category = 'run', mode = 'gps' }) {
  // Two real recordings never match exactly (an exact match is a replay): a metre or so apart per player
  const shift = userId.charCodeAt(0) * 1e-5;
  const corners = [[x0, 0], [x0 + size, 0], [x0 + size, size], [x0, size], [x0, 0]];
  const steps = 60;
  const legMs = size / kmh * H;
  const pts = [];
  const ts = [];
  const start = end - 4 * legMs;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i];
    const [bx, by] = corners[i + 1];
    for (let k = 0; k < steps; k++) {
      pts.push(at(ax + (bx - ax) * k / steps + shift, ay + (by - ay) * k / steps));
      ts.push(start + i * legMs + k * legMs / steps);
    }
  }
  pts.push(at(x0 + shift, 0));
  ts.push(end);
  w.write(`sessions/${id}`, { userId, status: 'finished', mode, category, startedAt: ts[0], finishedAt: end, pointCount: pts.length });
  w.write(`sessions/${id}/chunks/000000`, { seq: 0, lat: pts.map(p => p[0]), lng: pts.map(p => p[1]), t: ts });
}

describe('runoffs', () => {
  const w = world();
  const end = Date.now() - 2 * H;

  beforeAll(() => {
    w.write('players/ann', { name: 'Ann', teamId: 'red' });
    w.write('players/ben', { name: 'Ben', teamId: 'blue' });
    w.write('players/cat', { name: 'Cat', teamId: 'red' });
  });

  test('players from different teams finishing together on the same ground: neither gets it, a runoff starts', async () => {
    // Both uploaded before either is processed (the server waits for this)
    upload(w, 'a1', 'ann', { end });
    upload(w, 'b1', 'ben', { end: end + 30e3 });
    await w.territory.processSession('a1');
    await w.territory.processSession('b1');
    expect(w.get('sessions/a1').result).toMatchObject({ result: 'runoff', runoff: { id: 'runoff-a1', kind: 'fastest100m' } });
    expect(w.get('sessions/b1').result).toMatchObject({ result: 'runoff', runoff: { id: 'runoff-a1' } });
    expect(w.docs('territories')).toHaveLength(0);   // unclaimed ground stays unclaimed

    const runoff = w.get('runoffs/runoff-a1');
    expect(runoff).toMatchObject({ status: 'open', playerIds: ['ann', 'ben'], firstClaimant: 'ann', kind: 'fastest100m', teams: { ann: 'red', ben: 'blue' } });
    expect(runoff.area).toBeGreaterThan(1.3);
    expect(runoff.endsAt - runoff.startsAt).toBe(48 * H);
    expect(w.docs('events').filter(e => e.type === 'runoff_started')).toHaveLength(2);
  });

  test('the players\' activities during the runoff count towards its event', async () => {
    const runoff = w.get('runoffs/runoff-a1');
    // Ben runs faster (12 km/h) than Ann (5 km/h), somewhere else, after the runoff started
    w.write('runoffs/runoff-a1', { startsAt: end + 10 * 60e3, endsAt: Date.now() + H }, true);
    await record(w, 'a2', 'ann', { x0: 10, end: Date.now() - 10 * 60e3 });
    await record(w, 'b2', 'ben', { x0: 20, kmh: 12, end: Date.now() - 5 * 60e3 });
    const { results } = w.get('runoffs/runoff-a1');
    expect(results.ben).toBeLessThan(results.ann);
    expect(results.ben).toBeCloseTo(30, 0);   // 100 m at 12 km/h
    expect(runoff.status).toBe('open');
  });

  test('when time is up the winner gets the ground, for their team', async () => {
    w.write('runoffs/runoff-a1', { endsAt: Date.now() - 1000 }, true);
    await w.territory.resolveRunoffs();
    const runoff = w.get('runoffs/runoff-a1');
    expect(runoff).toMatchObject({ status: 'decided', winnerId: 'ben', decidedBy: 'result' });
    const won = w.get(`territories/${runoff.territoryId}`);
    expect(won).toMatchObject({ userId: 'ben', teamId: 'blue', kind: 'runoff' });
    expect(w.docs('events').find(e => e.type === 'runoff_decided')).toMatchObject({ userId: 'ben', runoffId: 'runoff-a1' });
    await w.territory.resolveRunoffs();   // once only
    expect(w.docs('territories').filter(t => t.kind === 'runoff')).toHaveLength(1);
  });

  test('teammates finishing together have no runoff: the team gets it straight away', async () => {
    upload(w, 'a3', 'ann', { x0: 40, end: end - 10 * H });
    upload(w, 'c3', 'cat', { x0: 40, end: end - 10 * H + 20e3 });
    await w.territory.processSession('a3');
    await w.territory.processSession('c3');
    expect(w.get('sessions/a3').result.result).toBe('claimed');
    expect(w.get('runoffs/runoff-a3')).toBeUndefined();
    expect(w.get('runoffs/runoff-c3')).toBeUndefined();
  });

  test('finishing more than a minute apart is not "at the same time"', async () => {
    upload(w, 'a4', 'ann', { x0: 60, end: end - 20 * H });
    upload(w, 'b4', 'ben', { x0: 60, end: end - 20 * H + 3 * 60e3 });
    await w.territory.processSession('a4');
    await w.territory.processSession('b4');
    expect(w.get('sessions/a4').result.result).toBe('claimed');
    expect(w.get('sessions/b4').result.result).not.toBe('runoff');
  });

  test('a tie, or nobody completing the event, gives it to the first claim', () => {
    expect(runoffWinner({ kind: 'fastest100m', results: {}, firstClaimant: 'ann' })).toEqual({ winnerId: 'ann', decidedBy: 'no-result' });
    expect(runoffWinner({ kind: 'largestPerimeter', results: { ann: 3, ben: 3 }, firstClaimant: 'ben' })).toEqual({ winnerId: 'ben', decidedBy: 'tie' });
    expect(runoffWinner({ kind: 'largestPerimeter', results: { ann: 3, ben: 4 }, firstClaimant: 'ann' })).toEqual({ winnerId: 'ben', decidedBy: 'result' });
  });

  test('organisers choose the runoff events; without a list the defaults apply', () => {
    expect(runoffEvents({}).map(e => e.kind)).toEqual(['fastest100m', 'largestSoloClaim', 'largestPerimeter']);
    expect(runoffEvents({ runoffEvents: [{ id: 'x', kind: 'largestPerimeter', hours: 24 }, { id: 'y', kind: 'fastest100m', hours: 48, enabled: false }] }))
      .toEqual([{ id: 'x', kind: 'largestPerimeter', hours: 24, label: 'Largest loop perimeter claimed' }]);
  });

  test('fastest 100 m is found anywhere in a route', () => {
    const points = [at(0, 0), at(0.1, 0), at(0.2, 0), at(0.3, 0)];
    const times = [0, 60e3, 80e3, 140e3];   // the middle 100 m took 20 s
    expect(fastestSplit(points, times)).toBeCloseTo(20, 0);
  });
});

describe('activity categories', () => {
  const w = world();

  beforeAll(() => w.write('players/dee', { name: 'Dee' }));

  test('each category has its own speed limit: 20 km/h is too fast for a walk, fine for a ride', async () => {
    await record(w, 'walk1', 'dee', { kmh: 20, category: 'walk', end: Date.now() - 10 * H });
    expect(w.get('sessions/walk1').result).toMatchObject({ result: 'too_fast' });
    expect(w.get('sessions/walk1').result.reason).toMatch(/limit 8 mph for walk or hike/);
    await record(w, 'ride1', 'dee', { kmh: 20, category: 'cycle', end: Date.now() - 8 * H });
    expect(w.get('sessions/ride1').result.result).toBe('claimed');
    expect(w.docs('activities').find(a => a.category === 'cycle')).toBeTruthy();
  });

  test('organisers can change the limits', async () => {
    w.write('settings/game', { categories: [{ id: 'cycle', label: 'Cycle', maxSpeedMph: 10 }] });
    await record(w, 'ride2', 'dee', { x0: 10, kmh: 20, category: 'cycle', end: Date.now() - 6 * H });
    expect(w.get('sessions/ride2').result.result).toBe('too_fast');
    expect(activityCategories({ categories: [{ id: 'bad id!', label: 'x', maxSpeedMph: 3 }] }).map(c => c.id)).toContain('run');
  });

  test('imports keep the category the other app recorded', () => {
    expect(categoryFromStrava('Ride')).toBe('cycle');
    expect(categoryFromStrava('Hike')).toBe('walk');
    expect(categoryFromStrava('Kayaking')).toBe('paddle');
    expect(categoryFromStrava('Yoga')).toBe(null);
    expect(categoryFromGpxType('running')).toBe('run');
    expect(categoryFromGpxType('cycling')).toBe('cycle');
    expect(categoryFromGpxType('')).toBe(null);
  });
});

describe('quests: categories, capture the flag (holds last) and rules in plain words', () => {
  beforeAll(() => installTerritoryQuests());
  const T0 = Date.UTC(2026, 9, 1, 9);
  const quest = extra => ({ id: 'q', title: 'Q', startsAt: T0, endsAt: T0 + 4 * H, ...extra });

  test('a quest can count only some kinds of activity', () => {
    const q = quest({ metric: 'distance', rules: { modes: ['gps'], categories: ['run'] } });
    const activities = [
      { userId: 'a', counted: true, mode: 'gps', category: 'run', distanceKm: 5, timestamp: T0 + H },
      { userId: 'b', counted: true, mode: 'gps', category: 'cycle', distanceKm: 20, timestamp: T0 + H }
    ];
    expect(QuestRules.standings(q, { activities }, T0 + 2 * H).map(r => r.key)).toEqual(['player:a']);
  });

  test('holds last: whoever holds each flag when the quest ends wins it', () => {
    const q = quest({ metric: 'flagHeldAtEnd', participants: 'teams', map: { flags: [{ lat: 0, lng: 0 }] } });
    const questEvents = [
      { questId: 'q', flagIndex: 0, holderKey: 'team:red', teamId: 'red', userId: 'a', timestamp: T0 + 10 * 60e3 },
      { questId: 'q', flagIndex: 0, holderKey: 'team:blue', teamId: 'blue', userId: 'b', timestamp: T0 + 3 * H }
    ];
    const rows = QuestRules.standings(q, { questEvents }, T0 + 5 * H);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: 'team:blue', value: 1, rank: 1 });
  });

  test('the quest card spells out the rules in plain words', () => {
    const q = quest({ metric: 'distance', rules: { modes: ['gps'], categories: ['run', 'walk'], maxSpeedMph: 12, minActivityKm: 2 }, entry: { required: true }, rewards: { places: [100, 50] } });
    const text = QuestRules.ruleText(q, { categoryLabels: { run: 'Run', walk: 'Walk or hike' } }).join(' ');
    expect(text).toMatch(/only these kinds of activity: run and walk or hike/);
    expect(text).toMatch(/faster than 19\.3 km\/h/);
    expect(text).toMatch(/at least 2 km/);
    expect(text).toMatch(/You need to join it/);
    expect(text).toMatch(/100 for 1st, 50 for 2nd/);
  });
});
