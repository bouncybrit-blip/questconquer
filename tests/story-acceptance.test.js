// Story quest acceptance test: "Who Killed Prince Scumble" (plan, Future plans → Quests).
// Story quests aren't built yet, so the story itself is a list of todos. The checks today's engine
// can already express run against it as 12 separate quests, through the services assembled as in
// Cloud Functions (functions/src/server.js) on an in-memory database.
//
// test.fails marks a known failure: it passes while the engine still gets it wrong. When a fix
// makes one fail, change it to test.

import { describe, test, expect } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { QuestRules } from '@questconquer/quest-engine';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';

const H = 3600e3;
const M = 60e3;
const T0 = Date.UTC(2026, 10, 20, 8);
const LAT0 = 41.0926, LNG0 = -73.9182, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
// Map positions in km east (x) and north (y) of a fixed point
const at = (x, y) => [LAT0 + y / 110.574, LNG0 + x * KG];
const marker = ([x, y], radiusM = 40) => ({ lat: at(x, y)[0], lng: at(x, y)[1], radiusM });
const square = (x, y, side) => [[x, y], [x + side, y], [x + side, y + side], [x, y + side], [x, y]];

// The red team: the captain and four players
const RED = ['cap', 'ann', 'ben', 'cy', 'dee'];
const SECRET_PLACE = [10, 0];
const CHECKPOINTS = [[12, 0], [13, 0], [14, 0], [15, 0]];
const SECURE_LOOP = square(9.375, -0.625, 1.25);   // 5 km around the secret place

// A world with the red team, a rival on blue, and a clock the services read through Date.now
function world(people = RED) {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: { info() {}, warn() {}, error() {} },
    sleep: async () => {}, vault: createLocalVault() });
  let clock = T0;
  let sessions = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  for (const id of people) fake.write(`players/${id}`, { name: id, teamId: 'red', verified: true });
  fake.write('players/riv', { name: 'riv', teamId: 'blue', verified: true });
  fake.write('teams/red', { name: 'Red', score: 0, captainId: people[0] });
  fake.write('teams/blue', { name: 'Blue', score: 0 });
  fake.write('settings/game', { minPerimeterKm: 3 });
  const context = uid => ({ uid, signInProvider: 'google.com', ip: '203.0.113.7', userAgent: 'TestBrowser/1.0' });

  return {
    ...fake,
    restore: () => { Date.now = realNow; },
    setClock: (hours) => { clock = T0 + hours * H; },
    // A team quest that every member enters: one stage of the story
    async quest(id, metric, map, target, extra = {}) {
      fake.write(`quests/${id}`, {
        title: id, metric, participants: 'teams', goal: { kind: 'target', target }, map, entry: { required: true },
        rules: { modes: ['gps'], markerOrder: 'sequential' }, rewards: { places: [], completion: 0 },
        startsAt: T0, endsAt: T0 + 72 * H, ...extra
      });
      for (const uid of people) await server.quests.api.handle('entry.enter', { questId: id }, context(uid));
    },
    enter: (uid, questId) => server.quests.api.handle('entry.enter', { questId }, context(uid)),
    withdraw: (uid, questId) => server.quests.api.handle('entry.withdraw', { questId }, context(uid)),
    // A run at 8 km/h through the given positions, starting `hours` after T0, then processed;
    // recorded live (gps) unless `mode` says it was uploaded (gpx)
    async run(uid, route, hours, mode = 'gps') {
      const start = T0 + hours * H;
      const points = [at(...route[0])];
      const times = [start];
      let [x, y] = route[0];
      let t = start;
      for (const [nx, ny] of route.slice(1)) {
        const length = Math.hypot(nx - x, ny - y);
        const steps = Math.max(1, Math.ceil(length / 0.02));
        for (let i = 1; i <= steps; i++) {
          points.push(at(x + (nx - x) * i / steps, y + (ny - y) * i / steps));
          t += (length / steps) / 8 * H;
          times.push(Math.round(t));
        }
        [x, y] = [nx, ny];
      }
      const id = `s${++sessions}`;
      fake.write(`sessions/${id}`, { userId: uid, userName: uid, teamId: fake.get(`players/${uid}`).teamId, status: 'finished', mode,
        category: 'run', startedAt: start, finishedAt: times.at(-1), lastActivityAt: times.at(-1), pointCount: points.length });
      for (let i = 0, seq = 0; i < points.length; i += 50, seq++) {
        fake.write(`sessions/${id}/chunks/${String(seq).padStart(6, '0')}`, {
          seq, lat: points.slice(i, i + 50).map(p => p[0]), lng: points.slice(i, i + 50).map(p => p[1]), t: times.slice(i, i + 50)
        });
      }
      clock = Math.max(clock, times.at(-1) + 2 * M);
      await server.territory.onSessionWritten(id, { status: 'recording' }, fake.get(`sessions/${id}`));
      return fake.get(`sessions/${id}`).result;
    },
    // The scheduled quest evaluation, `hours` after T0
    async evaluate(hours) {
      clock = T0 + hours * H;
      await server.quests.evaluateAll(clock);
    },
    row: (questId, team = 'red') => (fake.get(`quests/${questId}`).live?.standings || []).find(row => row.key === `team:${team}`),
    completed: (questId, team = 'red') => Boolean((fake.get(`quests/${questId}`).live?.standings || [])
      .find(row => row.key === `team:${team}`)?.completed)
  };
}

// Run a test body in a fresh world, putting the real clock back afterwards
const inWorld = (body, people) => async () => {
  const w = world(people);
  try {
    await body(w);
  } finally {
    w.restore();
  }
};

describe('story quest acceptance: Who Killed Prince Scumble', () => {
  describe('Part 1, all open at once', () => {
    test.todo('capture the flag: done when captured, or already held by the team (patch)');
    test.todo('lead the enemy astray: a loop along the trail (patch)');
    test.todo('capture the spy: the spy tags 3 places at least 500 m apart, outside privacy zones; teammates find each within 8 hours of its tag (thread and patch)');
    test.todo('capture the spy, team of one: the organiser\'s tags instead of the spy\'s');
    test.todo('follow the clues: a 5-checkpoint course (thread and patch)');
  });

  describe('Part 2, once Part 1 is complete', () => {
    test.todo('the captain gets the substitution cipher and can assign it to any enrolled player');
    test.todo('find the secret message: a spy quest of 3 GPS markers, each revealed only at check-in (thread and patch)');
    test.todo('solve the secret message: the answer is checked on the server (thread)');
    test.todo('get to the secret location named in the message (thread and patch)');
    test.todo('secure the location: a loop of at least 5 km around it (patch)');
  });

  describe('Part 3', () => {
    test.todo('move the message: a point-to-point relay of 4 legs, each leg a patch and a thread for its runner, claiming no land');
    test.todo('relay legs count only in order, each run from one checkpoint to the next');
    test.todo('earn the threads: pooled by the team, from activities after the step opens of at least 1 km walking or 3 km running');
    test.todo('enter the final answer for the last patch, which completes the tapestry and wins the quest');
  });

  describe('throughout', () => {
    test.todo('a team of one can finish the whole story');
    test.todo('patches go as decided under Element patches, and one player can earn several from one story');
    test.todo('no later step, answer or place can be read early, by this team or any other');
  });

  describe('today\'s engine, as 12 separate quests', () => {
    test('every stage except the answers can be built as a quest today', inWorld(async () => {
      expect(QuestRules.validate({ title: 'Solve the message', metric: 'answer', startsAt: T0, endsAt: T0 + H }))
        .toContain('Choose what the quest measures');
      const relay = QuestRules.validate({ title: 'Move the message', metric: 'markers', participants: 'teams', goal: { kind: 'target', target: 'all' },
        map: { markers: [SECRET_PLACE, ...CHECKPOINTS].map(p => marker(p)) }, startsAt: T0, endsAt: T0 + H });
      expect(relay).toEqual([]);
    }));

    // Quest engine fixes (plan): a quest's items are only there inside that quest, while it runs
    // and for its entrants, and what's done counts at the time it was done, whenever it's uploaded
    test('nothing done before a step opens counts, even if uploaded later', inWorld(async (w) => {
      await w.quest('secure', 'flagCaptures', { flags: [marker(SECRET_PLACE)] }, 1, { startsAt: T0 + 7 * H });
      w.setClock(8);                       // uploaded after the step opened...
      await w.run('cap', SECURE_LOOP, 5);  // ...but run before it
      await w.evaluate(9);
      expect(w.completed('secure')).toBe(false);
    }));

    test('a flag taken before the step closes counts when uploaded in the 15 minutes after', inWorld(async (w) => {
      await w.quest('secure', 'flagCaptures', { flags: [marker(SECRET_PLACE)] }, 1, { endsAt: T0 + 6 * H });
      w.setClock(6.1);                     // uploaded after the step closed...
      await w.run('cap', SECURE_LOOP, 5);  // ...but run before it
      await w.evaluate(6.5);
      expect(w.completed('secure')).toBe(true);
    }));

    test('land gained before the step closes counts when uploaded in the 15 minutes after', inWorld(async (w) => {
      await w.quest('land', 'areaGained', {}, 1, { endsAt: T0 + 6 * H });
      w.setClock(6.1);
      await w.run('cap', SECURE_LOOP, 5);
      await w.evaluate(6.5);
      expect(w.completed('land')).toBe(true);
    }));

    test('a player who hasn\'t entered can\'t take the step\'s flag from the team', inWorld(async (w) => {
      await w.quest('flag', 'flagCaptures', { flags: [{ ...marker(SECRET_PLACE), initialHolder: 'team:red' }] }, 1);
      await w.run('riv', SECURE_LOOP, 1);                         // blue hasn't entered
      await w.run('cap', square(9.3, -0.7, 1.4), 2);             // red encloses its own flag again
      await w.evaluate(4);
      expect(w.completed('flag')).toBe(false);                   // it never lost it, so that's no capture
      expect(w.docs('questEvents').filter(e => e.questId === 'flag')).toHaveLength(2);   // both on record
    }));

    test('a teammate who hasn\'t entered doesn\'t use up a checkpoint', inWorld(async (w) => {
      await w.quest('clues', 'markers', { markers: [0, 1].map(i => marker([i, 0])) }, 'all');
      await w.withdraw('dee', 'clues');
      await w.run('dee', [[-0.1, 0], [0.1, 0]], 1);              // dee passes the first checkpoint, out of the quest
      await w.run('ann', [[-0.1, 0], [1.1, 0]], 2);              // ann passes both, in order
      await w.evaluate(4);
      expect(w.completed('clues')).toBe(true);
    }), ['cap', 'ann', 'dee']);

    test('a step that counts live GPS only ignores a flag taken by an uploaded run', inWorld(async (w) => {
      await w.quest('live', 'flagCaptures', { flags: [marker(SECRET_PLACE)] }, 1);   // modes: gps only
      await w.quest('any', 'flagCaptures', { flags: [marker(SECRET_PLACE)] }, 1, { rules: { modes: ['gps', 'gpx'] } });
      const result = await w.run('cap', SECURE_LOOP, 1, 'gpx');
      expect(result.result).toBe('claimed');                     // the land is still won
      await w.evaluate(4);
      expect(w.completed('live')).toBe(false);
      expect(w.completed('any')).toBe(true);
    }));

    test('what a player does counts for the team they entered with, and for a new team once they enter again', inWorld(async (w) => {
      await w.quest('trail', 'markers', { markers: [marker([0, 8]), marker([1, 8])] }, 'all', { rules: { modes: ['gps'], markerOrder: 'any' } });
      await w.run('ann', [[-0.1, 8], [0.1, 8]], 1);              // the first marker, for red
      w.write('players/ann', { teamId: 'blue' }, true);          // ann moves to blue
      await w.run('ann', [[0.9, 8], [1.1, 8]], 2);               // the second: for nobody yet
      await w.evaluate(3);
      expect(w.row('trail').value).toBe(1);
      expect(w.row('trail', 'blue')).toBeUndefined();

      await w.enter('ann', 'trail');                             // enters again, with blue
      await w.run('ann', [[-0.2, 8], [1.2, 8]], 4);              // both markers, for blue
      await w.evaluate(6);
      expect(w.completed('trail', 'blue')).toBe(true);
      expect(w.row('trail').value).toBe(1);                      // red keeps what she did for it
      expect(w.get('entries/trail_ann').earlier).toEqual([{ teamId: 'red', from: expect.any(Number), to: expect.any(Number) }]);
    }), ['cap', 'ann']);

    test('a completed step stays complete when its player withdraws', inWorld(async (w) => {
      await w.quest('clues', 'markers', { markers: [0, 1, 2, 3, 4].map(i => marker([i, 0])) }, 'all');
      for (let i = 0; i < 5; i++) await w.run(RED[i], [[i - 0.1, 0], [i + 0.1, 0]], i + 1);
      await w.evaluate(7);
      expect(w.completed('clues')).toBe(true);
      await w.withdraw('cy', 'clues');
      await w.evaluate(8);
      expect(w.completed('clues')).toBe(true);
    }));

    test('a checkpoint course counts a valid route that passed a later checkpoint early', inWorld(async (w) => {
      await w.quest('clues', 'markers', { markers: [0, 1, 2, 3, 4].map(i => marker([i, 0])) }, 'all');
      // Passes checkpoint 3 dead centre first, then 1, 2, 3 (20 m off centre), 4 and 5 in order
      await w.run('dee', [[2, -0.2], [2, 0], [2, -0.2], [0, -0.2], [0, 0], [1, 0], [2, 0.02], [3, 0], [4, 0]], 1);
      await w.evaluate(4);
      expect(w.completed('clues')).toBe(true);
    }));

    test('a step completed by holding land stays complete when the land is lost', inWorld(async (w) => {
      await w.quest('hold', 'areaHeld', {}, 1);
      await w.run('cap', SECURE_LOOP, 1);                        // 1.56 km², red
      await w.evaluate(2);
      expect(w.completed('hold')).toBe(true);
      await w.run('riv', square(9, -1, 2), 3);                   // blue takes all of it
      await w.evaluate(5);
      expect(w.row('hold').value).toBe(0);
      expect(w.completed('hold')).toBe(true);
    }));

    test('entering again after withdrawing keeps what was done before', inWorld(async (w) => {
      await w.quest('trail', 'markers', { markers: [marker([0, 8]), marker([1, 8])] }, 'all', { rules: { modes: ['gps'], markerOrder: 'any' } });
      await w.run('ann', [[-0.1, 8], [0.1, 8]], 1);
      w.setClock(2);
      await w.withdraw('ann', 'trail');
      await w.run('ann', [[0.9, 8], [1.1, 8]], 3);               // while out of the quest: doesn't count
      await w.evaluate(4);
      expect(w.row('trail').value).toBe(1);
      expect(w.completed('trail')).toBe(false);
      await w.enter('ann', 'trail');
      await w.run('ann', [[0.8, 8], [1.2, 8]], 5);
      await w.evaluate(6);
      expect(w.completed('trail')).toBe(true);
      expect(w.get('entries/trail_ann').earlier).toHaveLength(1);
    }), ['cap', 'ann']);

    // Decided 22 Nov (plan, Privacy): markers inside a privacy zone stay public, as hiding them while the
    // land around them is claimed would point to whose zone it is
    test('a marker inside a privacy zone still counts and its event stays public', inWorld(async (w) => {
      w.write('privacyZones/cy', { zones: [{ ...marker([0, 4]), radiusM: 300 }] });
      await w.quest('spy', 'markers', { markers: [marker([0, 4])] }, 'all');
      await w.run('cy', [[0, 4], [1, 4]], 1);
      await w.evaluate(2);
      expect(w.docs('questEvents').filter(e => e.userId === 'cy' && e.kind === 'marker')).toHaveLength(1);
      expect(w.completed('spy')).toBe(true);
    }));
  });
});
