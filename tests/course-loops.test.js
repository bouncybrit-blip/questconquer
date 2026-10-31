// Loop count quests: a course of markers in order, as many times as you can, in one activity or several.

import { describe, test, expect } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { QuestRules } from '@questconquer/quest-engine';
import { createFakeFirestore } from './support/fake-firestore.js';

const quiet = { info() {}, warn() {}, error() {} };
const H = 3600e3;
const LAT0 = 41.0926, LNG0 = -73.9182, KL = 1 / 110.574, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y * KL, LNG0 + x * KG];   // km east, km north

const A = at(0, 0), B = at(1, 0), C = at(1, 1);
const marker = ([lat, lng]) => ({ lat, lng, radiusM: 30 });
const course = { id: 'q', metric: 'courseLoops', startsAt: 0, endsAt: 1e15, goal: { kind: 'leaderboard' }, map: { markers: [A, B, C].map(marker) } };

// A route through these places, a point every 50 m; times are the point's number
function through(...stops) {
  const points = [];
  for (let s = 0; s + 1 < stops.length; s++) {
    const [a, b] = [stops[s], stops[s + 1]];
    const km = Math.hypot((a[0] - b[0]) / KL, (a[1] - b[1]) / KG);
    const n = Math.max(1, Math.round(km / 0.05));
    for (let i = 0; i < n; i++) points.push([a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n]);
  }
  points.push(stops[stops.length - 1]);
  return points;
}
const loopsOn = (quest, points) => QuestRules.courseLoops(quest, points, points.map((_, i) => i), 'pat', 'red');

describe('counting loops on a route', () => {
  test('every time round counts, each at the moment it gets back to the first marker', () => {
    const loops = loopsOn(course, through(A, B, C, A, B, C, A, B, C, A));
    expect(loops).toHaveLength(3);
    expect(loops[0]).toMatchObject({ questId: 'q', kind: 'loop', userId: 'pat', teamId: 'red' });
    expect(loops[0].timestamp).toBeLessThan(loops[1].timestamp);
  });

  test('out of order or part of the way round doesn\'t count', () => {
    expect(loopsOn(course, through(C, B, A))).toHaveLength(0);
    expect(loopsOn(course, through(A, B))).toHaveLength(0);
    expect(loopsOn(course, through(A, B, C))).toHaveLength(0);   // never came back
    expect(loopsOn(course, through(A, B, A, B, C, A))).toHaveLength(1);
  });

  test('reverse only when the quest allows it; the direction can change between loops', () => {
    const D = at(0, 1);
    const four = { ...course, map: { markers: [A, B, C, D].map(marker) } };
    const either = { ...four, rules: { allowReverse: true } };
    expect(loopsOn(four, through(A, D, C, B, A))).toHaveLength(0);
    expect(loopsOn(either, through(A, B, C, D, A))).toHaveLength(1);
    expect(loopsOn(either, through(A, D, C, B, A))).toHaveLength(1);
    expect(loopsOn(either, through(A, B, C, D, A, D, C, B, A))).toHaveLength(2);
    expect(loopsOn(either, through(A, D, C, B))).toHaveLength(0);       // never came back
    expect(loopsOn(either, through(A, B, D, A))).toHaveLength(0);       // skipped one
    expect(loopsOn(either, through(A, B, A, D, C, B, A))).toHaveLength(1);   // turned back and started again
    expect(QuestRules.ruleChips(either)).toContain('Markers in order, either way round');
  });

  test('GPS drift at the edge of a marker isn\'t a second pass', () => {
    const edge = (metres) => at(metres / 1000, 0);
    const jitter = [edge(0), edge(40), edge(10), edge(40), edge(10)];   // never beyond 1.5 × the 30 m radius
    expect(loopsOn(course, [...jitter, ...through(B, C), ...jitter])).toHaveLength(1);
  });

  test('the line between two points counts, so a sparse route can\'t step over a marker', () => {
    const before = at(-0.5, 0), after = at(1.5, 0);   // A and B are on the line between these two points
    expect(loopsOn(course, [before, after, C, before])).toHaveLength(0);   // never came back through A
    expect(loopsOn(course, [before, after, C, at(0, 1), at(0, -1)])).toHaveLength(1);
    expect(QuestRules.markerHits({ ...course, metric: 'markers' }, [before, after], [0, 2000], 'pat', 'red').map(h => [h.markerIndex, h.timestamp]))
      .toEqual([[0, 500], [1, 1500]]);
  });

  test('a route clicked only at the markers counts every time round', () => {
    expect(loopsOn(course, [A, B, C, A])).toHaveLength(1);
    expect(loopsOn(course, [A, B, C, A, B, C, A])).toHaveLength(2);
  });

  test('the pass that finishes one loop starts the next', () => {
    expect(loopsOn(course, through(A, B, C, A, B, C, A))).toHaveLength(2);
  });

  test('a loop needs at least three separate markers; the card says how many', () => {
    const base = { title: 'Loops', metric: 'courseLoops', startsAt: 1, endsAt: 2, goal: { kind: 'leaderboard' } };
    expect(QuestRules.validate({ ...base, map: { markers: [A, B].map(marker) } })).toContain('A loop needs at least 3 markers');
    expect(QuestRules.validate({ ...base, map: { markers: [A, B, C, A].map(marker) } }).join()).toContain('can\'t overlap');
    expect(QuestRules.validate(course).filter(p => p.includes('marker'))).toEqual([]);
    expect(QuestRules.formatValue(course, 1)).toBe('1 loop');
    expect(QuestRules.formatValue(course, 4)).toBe('4 loops');
    expect(QuestRules.progressText({ ...course, goal: { kind: 'target', target: 5 } }, 2, 5)).toBe('2 of 5 loops');
  });
});

describe('loops across sessions', () => {
  function world() {
    const fake = createFakeFirestore();
    const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), authAdmin: { deleteUser: async () => {} } });
    return { ...fake, ...server };
  }
  // Recorded at a walking pace, ending `ago` before now
  function record(w, id, userId, points, ago) {
    const step = 30e3;
    const start = Date.now() - ago - points.length * step;
    const times = points.map((_, i) => start + i * step);
    w.write(`sessions/${id}`, { userId, status: 'finished', mode: 'gps', category: 'walk', startedAt: times[0], finishedAt: times[times.length - 1], pointCount: points.length });
    w.write(`sessions/${id}/chunks/000000`, { seq: 0, lat: points.map(p => p[0]), lng: points.map(p => p[1]), t: times });
    return w.territory.processSession(id);
  }

  test('three loops on Monday and one on Tuesday make four; a part-loop doesn\'t carry over', async () => {
    const w = world();
    const now = Date.now();
    w.write('players/pat', { name: 'Pat', teamId: null });
    w.write('players/kim', { name: 'Kim', teamId: null });
    const quest = { ...course, id: undefined, title: 'Most loops', startsAt: now - 100 * H, endsAt: now + H, rules: { modes: ['gps'] } };
    delete quest.id;
    w.write('quests/q', quest);

    await record(w, 'mon', 'pat', through(A, B, C, A, B, C, A, B, C, A), 60 * H);
    expect(w.get('sessions/mon').result.loopsCompleted).toBe(3);
    await record(w, 'tue', 'pat', through(A, B, C, A), 30 * H);
    await record(w, 'part1', 'kim', through(A, B), 20 * H);
    await record(w, 'part2', 'kim', through(C, A), 10 * H);

    const events = w.docs('questEvents').filter(e => e.kind === 'loop');
    const standings = QuestRules.standings({ id: 'q', ...quest }, { questEvents: events }, now);
    expect(standings).toHaveLength(1);
    expect(standings[0]).toMatchObject({ key: 'player:pat', value: 4, rank: 1 });
  });

  test('the audit log says what each activity did for each quest running', async () => {
    const w = world();
    const now = Date.now();
    w.write('players/pat', { name: 'Pat', teamId: null });
    const running = { ...course, startsAt: now - 100 * H, endsAt: now + H, rules: { modes: ['gps'] } };
    delete running.id;
    w.write('quests/loops', { ...running, title: 'Loops' });
    w.write('quests/test', { ...running, title: 'Test only', rules: { modes: ['click'] } });
    w.write('quests/joined', { ...running, title: 'Entry', entry: { required: true } });
    w.write('quests/miles', { title: 'Miles', metric: 'distance', startsAt: running.startsAt, endsAt: running.endsAt, goal: { kind: 'leaderboard' } });
    w.write('quests/over', { ...running, title: 'Over', endsAt: now - 90 * H });
    w.write('quests/theirs', { ...running, title: 'Another team', teamId: 'red' });

    await record(w, 'round', 'pat', through(A, B, C, A), H);
    await record(w, 'part', 'pat', through(A, B), H / 2);
    const reports = id => Object.fromEntries(w.docs('events').filter(e => e.type === 'quest_activity' && e.sessionId === id).map(e => [e.title, e]));

    const round = reports('round');
    expect(Object.keys(round).sort()).toEqual(['Entry', 'Loops', 'Miles', 'Test only']);
    expect(round.Loops).toMatchObject({ userId: 'pat', questId: 'loops', questResult: 'counted', value: 1, valueText: '1 loop', markersPassed: [1, 2, 3, 1] });
    expect(round['Test only']).toMatchObject({ questResult: 'not_eligible', markersPassed: null });
    expect(round['Test only'].reason).toMatch(/doesn't count gps/);
    expect(round.Entry).toMatchObject({ questResult: 'not_entered', value: 0 });
    expect(round.Miles.questResult).toBe('counted');
    expect(reports('part').Loops).toMatchObject({ questResult: 'no_progress', value: 0, markersPassed: [1, 2] });
  });
});
