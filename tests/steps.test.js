// Steps quests (quest-engine steps.js, steps-server.js): quests made of steps, the engine under spy
// hunts, story quests and relays. Run through the services as assembled for Cloud Functions, on an
// in-memory database, with a clock the services read through Date.now.

import { describe, test, expect } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { StepRules, normaliseAnswer, spyHuntSteps, spyHuntMarkers } from '@questconquer/quest-engine';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';

const H = 3600e3;
const M = 60e3;
const T0 = Date.UTC(2026, 10, 20, 8);
const LAT0 = 41.0926, LNG0 = -73.9182, KG = 1 / (111.32 * Math.cos(LAT0 * Math.PI / 180));
const at = (x, y) => [LAT0 + y / 110.574, LNG0 + x * KG];
const place = ([x, y], radiusM = 40) => ({ lat: at(x, y)[0], lng: at(x, y)[1], radiusM });
const AUTH_TIME = T0 - 2 * H;

const RED = ['cap', 'ann', 'ben'];
const HIDDEN = [5, 5];   // a place nobody should see until its step opens

// A story: solve the riddle (cap), then find the hidden place (whoever takes it) and the team's
// shared sweep (anyone), and once both are done, the last answer
const STEPS = [
  { id: 'riddle', title: 'Solve the riddle', kind: 'answer' },
  { id: 'find', title: 'Find the hidden place', kind: 'activity', needs: ['riddle'] },
  { id: 'sweep', title: 'Sweep the park', kind: 'activity', needs: ['riddle'], by: 'team' },
  { id: 'last', title: 'Name the culprit', kind: 'answer', needs: ['find', 'sweep'] }
];
const SECRETS = {
  riddle: { answer: 'Prince Scumble', onComplete: { text: 'Look where the old mill stood' } },
  find: { activity: { metric: 'markers', goal: { kind: 'target', target: 'all' }, map: { markers: [place(HIDDEN)] }, rules: { modes: ['gps'] } },
    onOpen: { text: 'The mill is east of the river' }, onComplete: { text: 'A note: "the butler"' } },
  sweep: { activity: { metric: 'markers', goal: { kind: 'target', target: 'all' }, map: { markers: [place([0, 3]), place([1, 3])] }, rules: { modes: ['gps'] } },
    onOpen: { markers: [place([0, 3]), place([1, 3])] } },
  last: { answer: 'the butler' }
};

function world(people = RED) {
  const fake = createFakeFirestore();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: { info() {}, warn() {}, error() {} },
    sleep: async () => {}, vault: createLocalVault() });
  let clock = T0 - H;
  let sessions = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  for (const id of people) fake.write(`players/${id}`, { name: id, teamId: 'red', verified: true });
  fake.write('players/riv', { name: 'riv', teamId: 'blue', verified: true });
  fake.write('teams/red', { name: 'Red', score: 0, captainId: people[0] });
  fake.write('teams/blue', { name: 'Blue', score: 0, captainId: 'riv' });
  fake.write('players/olive', { name: 'Olive' });
  fake.write('admins/olive', {});
  fake.write('organiserSessions/olive', { expiresAt: T0 + 1000 * H, authTime: AUTH_TIME });
  fake.write('settings/game', { minPerimeterKm: 3 });
  const context = uid => ({ uid, signInProvider: 'google.com', ip: '203.0.113.7', userAgent: 'TestBrowser/1.0', token: { authTime: AUTH_TIME } });
  const op = (uid, name, payload) => server.quests.api.handle(name, payload, context(uid));

  return {
    ...fake,
    op,
    restore: () => { Date.now = realNow; },
    setClock: (hours) => { clock = T0 + hours * H; },
    // A team steps quest, with its steps defined by the organiser before it starts, entered by everyone
    async story(id = 'story', { steps = STEPS, secrets = SECRETS, enter = people } = {}) {
      fake.write(`quests/${id}`, { title: 'Who did it', metric: 'steps', participants: 'teams', goal: { kind: 'target', target: 'all' },
        entry: { required: true }, rewards: { places: [], completion: 0 }, startsAt: T0, endsAt: T0 + 72 * H });
      await op('olive', 'steps.define', { questId: id, steps, secrets });
      for (const uid of enter) await op(uid, 'entry.enter', { questId: id });
      clock = Math.max(clock, T0);
    },
    // A GPS run at 8 km/h through the given positions (km east and north), starting `hours` after T0
    async run(uid, route, hours) {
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
      const sid = `s${++sessions}`;
      fake.write(`sessions/${sid}`, { userId: uid, userName: uid, teamId: fake.get(`players/${uid}`).teamId, status: 'finished', mode: 'gps',
        category: 'run', startedAt: start, finishedAt: times.at(-1), lastActivityAt: times.at(-1), pointCount: points.length });
      fake.write(`sessions/${sid}/chunks/000000`, { seq: 0, lat: points.map(p => p[0]), lng: points.map(p => p[1]), t: times });
      clock = Math.max(clock, times.at(-1) + 2 * M);
      await server.territory.onSessionWritten(sid, { status: 'recording' }, fake.get(`sessions/${sid}`));
    },
    async evaluate(hours) {
      clock = T0 + hours * H;
      await server.quests.evaluateAll(clock);
    },
    quest: id => fake.get(`quests/${id}`),
    progress: (id = 'story', key = 'team:red') => fake.get(`questSteps/${id}_${key}`),
    row: (id = 'story', key = 'team:red') => (fake.get(`quests/${id}`).live?.standings || []).find(r => r.key === key)
  };
}

const inWorld = (body, people) => async () => {
  const w = world(people);
  try {
    await body(w);
  } finally {
    w.restore();
  }
};
const errorOf = promise => promise.then(() => null, error => error);

describe('steps: the rules', () => {
  test('answers match ignoring case, accents, spaces and punctuation', () => {
    expect(normaliseAnswer('  PRINCE Scumble! ')).toBe(normaliseAnswer('prince-scumble'));
    expect(normaliseAnswer('Café')).toBe(normaliseAnswer('cafe'));
    expect(normaliseAnswer('東京')).toBe('東京');
    expect(normaliseAnswer('?!')).toBe('');
  });

  test('a set of steps is checked: ids, what each waits for, no circles, an answer or a goal', () => {
    const quest = { id: 'q', participants: 'teams', startsAt: T0, endsAt: T0 + H };
    expect(StepRules.validate(quest, STEPS, SECRETS)).toEqual([]);
    expect(StepRules.validate(quest, [])).toContain('Add at least one step');
    expect(StepRules.validate(quest, [{ id: 'a', title: 'A', kind: 'answer' }], {})).toContain('Step a needs an answer');
    expect(StepRules.validate(quest, [{ id: 'a', title: 'A', kind: 'answer', needs: ['zz'] }], { a: { answer: 'x' } })[0]).toMatch(/isn't there/);
    const circle = [{ id: 'a', title: 'A', kind: 'answer', needs: ['b'] }, { id: 'b', title: 'B', kind: 'answer', needs: ['a'] }];
    expect(StepRules.validate(quest, circle, { a: { answer: 'x' }, b: { answer: 'y' } })[0]).toMatch(/circle/);
    expect(StepRules.validate(quest, [{ id: 'a', title: 'A', kind: 'activity' }], {})).toContain('Step a needs an activity goal');
  });
});

describe('steps quests', () => {
  test('only an organiser defines steps, before the quest starts; the secrets stay on the server', inWorld(async (w) => {
    w.write('quests/story', { title: 'Who did it', metric: 'steps', participants: 'teams', goal: { kind: 'target', target: 'all' },
      entry: { required: true }, startsAt: T0, endsAt: T0 + 72 * H });
    expect((await errorOf(w.op('cap', 'steps.define', { questId: 'story', steps: STEPS, secrets: SECRETS }))).code).toBe('permission-denied');
    const bad = await errorOf(w.op('olive', 'steps.define', { questId: 'story', steps: STEPS, secrets: { ...SECRETS, last: {} } }));
    expect(bad.code).toBe('invalid-argument');
    await w.op('olive', 'steps.define', { questId: 'story', steps: STEPS, secrets: SECRETS });

    const quest = w.get('quests/story');
    expect(quest.steps.map(s => s.id)).toEqual(['riddle', 'find', 'sweep', 'last']);
    const shown = JSON.stringify(quest);
    expect(shown).not.toMatch(/butler|scumble|mill/i);
    expect(shown).not.toContain(String(place(HIDDEN).lat));
    expect(w.get('questSecrets/story').steps.riddle.answer).toBe('princescumble');

    w.setClock(0);
    expect((await errorOf(w.op('olive', 'steps.define', { questId: 'story', steps: STEPS, secrets: SECRETS }))).code).toBe('failed-precondition');
  }));

  test('an answer step: taken first, answered by whoever took it, checked on the server', inWorld(async (w) => {
    await w.story();
    expect((await errorOf(w.op('riv', 'steps.take', { questId: 'story', stepId: 'riddle' }))).message).toMatch(/Enter the quest/);
    expect((await errorOf(w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'x' }))).message).toMatch(/Take this step/);
    expect((await errorOf(w.op('cap', 'steps.take', { questId: 'story', stepId: 'last' }))).message).toMatch(/isn't open/);

    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'riddle' });
    expect((await errorOf(w.op('ann', 'steps.take', { questId: 'story', stepId: 'riddle' }))).message).toMatch(/teammate has that step/);
    expect((await errorOf(w.op('ann', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'x' }))).message).toMatch(/teammate has this step/);
    expect((await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'the duke' })).correct).toBe(false);
    const right = await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: '  prince SCUMBLE. ' });
    expect(right).toMatchObject({ correct: true, opened: ['find', 'sweep'] });

    const progress = w.progress();
    expect(progress.steps.riddle).toMatchObject({ completedBy: 'cap', assignee: 'cap' });
    expect(progress.revealed.riddle.done.text).toBe('Look where the old mill stood');
    expect(progress.revealed.find.open.text).toBe('The mill is east of the river');
    expect(progress.revealed.sweep.open.markers).toHaveLength(2);
    expect(progress.revealed.last).toBeUndefined();
    // The answer never goes in the audit log
    expect(JSON.stringify(w.docs('events'))).not.toMatch(/scumble|duke/i);
  }));

  test('wrong answers are limited: 10 in 10 minutes, then wait', inWorld(async (w) => {
    await w.story();
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'riddle' });
    for (let i = 0; i < 10; i++) await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: `guess ${i}` });
    expect((await errorOf(w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' }))).code).toBe('resource-exhausted');
    w.setClock(0.2);
    expect((await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' })).correct).toBe(true);
  }));

  test('the captain assigns and takes back steps; a player gives one up', inWorld(async (w) => {
    await w.story();
    expect((await errorOf(w.op('ann', 'steps.assign', { questId: 'story', stepId: 'riddle', userId: 'ben' }))).code).toBe('permission-denied');
    expect((await errorOf(w.op('cap', 'steps.assign', { questId: 'story', stepId: 'riddle', userId: 'riv' }))).message).toMatch(/enter the quest/);
    await w.op('cap', 'steps.assign', { questId: 'story', stepId: 'riddle', userId: 'ann' });
    expect(w.progress().steps.riddle.assignee).toBe('ann');
    await w.op('ann', 'steps.release', { questId: 'story', stepId: 'riddle' });
    expect(w.progress().steps.riddle.assignee).toBeNull();
    await w.op('ben', 'steps.take', { questId: 'story', stepId: 'riddle' });
    expect((await errorOf(w.op('ann', 'steps.release', { questId: 'story', stepId: 'riddle' }))).code).toBe('permission-denied');
    await w.op('cap', 'steps.release', { questId: 'story', stepId: 'riddle' });
    expect(w.progress().steps.riddle.assignee).toBeNull();
  }));

  test('alerts: what teammates did, live and since a visit; what the player did themselves isn\'t news', inWorld(async (w) => {
    await w.story();
    await w.evaluate(0.1);
    const quest = { ...w.quest('story'), id: 'story' };
    const kinds = list => list.map(n => [n.kind, n.stepId, n.by ?? null, n.to ?? null]);
    const visit = T0 + 0.2 * H;
    // The riddle opened at the start
    expect(kinds(StepRules.news(quest, w.progress(), { since: T0 - 1, userId: 'ann' }))).toEqual([['opened', 'riddle', null, null]]);

    let before = structuredClone(w.progress());
    w.setClock(0.3);
    await w.op('cap', 'steps.assign', { questId: 'story', stepId: 'riddle', userId: 'ann' });
    expect(kinds(StepRules.news(quest, w.progress(), { before, userId: 'ann' }))).toEqual([['assigned', 'riddle', 'cap', 'ann']]);
    expect(StepRules.news(quest, w.progress(), { before, userId: 'cap' })).toEqual([]);   // the captain did it

    before = structuredClone(w.progress());
    w.setClock(0.4);
    await w.op('ann', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' });
    // Ann answered (she saw it): the steps it opened are news to her; to Ben, her answer is too,
    // then what it opened
    expect(kinds(StepRules.news(quest, w.progress(), { before, userId: 'ann' }))).toEqual([['opened', 'find', null, null], ['opened', 'sweep', null, null]]);
    expect(kinds(StepRules.news(quest, w.progress(), { before, userId: 'ben' }))).toEqual([
      ['completed', 'riddle', 'ann', null], ['opened', 'find', null, null], ['opened', 'sweep', null, null]]);

    w.setClock(0.5);
    await w.op('ben', 'steps.take', { questId: 'story', stepId: 'find' });
    w.setClock(0.6);
    await w.op('cap', 'steps.release', { questId: 'story', stepId: 'find' });
    // Since Ben's last visit: the answer, the steps it opened, and the captain taking his step back
    expect(kinds(StepRules.news(quest, w.progress(), { since: visit, userId: 'ben' }))).toEqual([
      ['completed', 'riddle', 'ann', null], ['opened', 'find', null, null], ['opened', 'sweep', null, null], ['released', 'find', 'cap', 'ben']]);
  }));

  test('alerts: a teammate\'s check-in shows the next marker; a route completes a step, even the player\'s own', inWorld(async (w) => {
    const MARKERS = [place([0, 6]), place([1, 6]), place([2, 6])];
    await w.story('spy', spyHuntSteps(MARKERS));
    await w.evaluate(0.1);
    const quest = { ...w.quest('spy'), id: 'spy' };
    const kinds = list => list.map(n => [n.kind, n.stepId, n.by ?? null]);
    let before = structuredClone(w.progress('spy'));
    await w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm1', lat: MARKERS[0].lat, lng: MARKERS[0].lng });
    expect(kinds(StepRules.news(quest, w.progress('spy'), { before, userId: 'ben' }))).toEqual([['shown', 'm2', 'ann']]);
    expect(StepRules.news(quest, w.progress('spy'), { before, userId: 'ann' })).toEqual([]);   // she checked in
    // Checked in since a visit: shown, while it's still only shown early
    expect(kinds(StepRules.news(quest, w.progress('spy'), { since: T0 + 0.05 * H, userId: 'ben' })).filter(n => n[0] === 'shown')).toEqual([['shown', 'm2', 'ann']]);

    before = structuredClone(w.progress('spy'));
    await w.run('ann', [[-0.1, 6], [1.1, 6]], 1);
    await w.evaluate(2);
    // Her route completes both (news even to her: the check confirms it later); m2 was shown, m3 wasn't
    expect(kinds(StepRules.news(quest, w.progress('spy'), { before, userId: 'ann' }))).toEqual([
      ['completed', 'm1', 'ann'], ['completed', 'm2', 'ann'], ['opened', 'm3', null]]);
  }));

  test('an activity step counts only once it\'s open, and only for whoever took it', inWorld(async (w) => {
    await w.story();
    await w.run('ann', [[4.9, 5], [5.1, 5]], 0.5);              // the hidden place, before the step opens
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'riddle' });
    w.setClock(1);
    await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' });
    await w.evaluate(1.5);
    expect(w.progress().steps.find.completedAt).toBeUndefined();

    await w.run('ben', [[4.8, 5], [5.2, 5]], 2);               // ben hasn't taken it
    await w.op('ann', 'steps.take', { questId: 'story', stepId: 'find' });
    await w.evaluate(3);
    expect(w.progress().steps.find.completedAt).toBeUndefined();

    await w.run('ann', [[4.7, 5], [5.3, 5]], 4);
    await w.evaluate(5);
    expect(w.progress().steps.find).toMatchObject({ completedBy: 'ann' });
    expect(w.progress().revealed.find.done.text).toBe('A note: "the butler"');
    // The game recorded the passes under the step, without its place
    expect(w.docs('questEvents').filter(e => e.questId === 'story~find').length).toBeGreaterThan(0);
  }));

  test('a team step counts for anyone who entered; the last step waits for both, and the quest completes', inWorld(async (w) => {
    await w.story();
    await w.run('ben', [[-0.2, 3], [1.2, 3]], 0.2);            // the sweep before it opens: doesn't count
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'riddle' });
    w.setClock(1);
    await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' });
    await w.evaluate(1.1);
    expect(w.progress().steps.sweep.completedAt).toBeUndefined();
    await w.run('ben', [[-0.1, 3], [1.1, 3]], 1.2);            // the sweep, nobody took it
    await w.evaluate(2);
    expect(w.progress().steps.sweep).toMatchObject({ completedBy: 'ben' });
    expect(w.progress().steps.last).toBeUndefined();           // still waiting for the hidden place

    await w.op('ann', 'steps.take', { questId: 'story', stepId: 'find' });
    await w.run('ann', [[4.7, 5], [5.3, 5]], 3);
    await w.evaluate(4);
    expect(w.progress().steps.last.openedAt).toBeGreaterThan(0);
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'last' });
    expect((await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'last', answer: 'The Butler' })).correct).toBe(true);
    await w.evaluate(5);
    expect(w.row()).toMatchObject({ value: 4, completed: true });
  }));

  test('a team of one can do every step', inWorld(async (w) => {
    await w.story();
    for (const [stepId, answer] of [['riddle', 'prince scumble']]) {
      await w.op('cap', 'steps.take', { questId: 'story', stepId });
      await w.op('cap', 'steps.answer', { questId: 'story', stepId, answer });
    }
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'find' });
    await w.run('cap', [[-0.1, 3], [1.1, 3], [4.7, 5], [5.3, 5]], 1);
    await w.evaluate(2);
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'last' });
    await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'last', answer: 'the butler' });
    await w.evaluate(3);
    expect(w.row()).toMatchObject({ completed: true });
  }, ['cap']));

  test('a completed step stays complete when its player withdraws', inWorld(async (w) => {
    await w.story();
    await w.op('ann', 'steps.take', { questId: 'story', stepId: 'riddle' });
    await w.op('ann', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' });
    await w.evaluate(1);
    expect(w.row().value).toBe(1);
    await w.op('ann', 'entry.withdraw', { questId: 'story' });
    await w.evaluate(2);
    expect(w.row().value).toBe(1);
    expect(w.progress().steps.riddle.completedAt).toBeGreaterThan(0);
  }));

  test('each team has its own progress, and nothing opens before the quest starts', inWorld(async (w) => {
    w.write('quests/story', { title: 'Who did it', metric: 'steps', participants: 'teams', goal: { kind: 'target', target: 'all' },
      entry: { required: true }, startsAt: T0, endsAt: T0 + 72 * H });
    await w.op('olive', 'steps.define', { questId: 'story', steps: STEPS, secrets: SECRETS });
    await w.op('cap', 'entry.enter', { questId: 'story' });
    expect((await errorOf(w.op('cap', 'steps.take', { questId: 'story', stepId: 'riddle' }))).message).toMatch(/hasn't started/);
    w.setClock(0);
    await w.op('riv', 'entry.enter', { questId: 'story' });
    expect(w.progress('story', 'team:blue').steps.riddle.openedAt).toBe(T0);   // entering during the quest opens the first steps at once
    await w.op('cap', 'steps.take', { questId: 'story', stepId: 'riddle' });
    await w.op('cap', 'steps.answer', { questId: 'story', stepId: 'riddle', answer: 'prince scumble' });
    await w.evaluate(1);
    expect(w.progress('story', 'team:blue').steps.riddle.completedAt).toBeUndefined();
    expect(w.progress('story', 'team:blue').revealed.find).toBeUndefined();
  }));
});

describe('spy hunts (version 1, GPS)', () => {
  const MARKERS = [{ ...place([0, 6]), name: 'The bridge', clue: 'Under the arches' }, place([1, 6]), place([2, 6])];

  test('a spy hunt is a chain of steps, each revealing its own marker when it opens', () => {
    const { steps, secrets } = spyHuntSteps(MARKERS);
    expect(steps.map(s => [s.id, s.needs, s.by])).toEqual([['m1', [], 'team'], ['m2', ['m1'], 'team'], ['m3', ['m2'], 'team']]);
    expect(steps[0].title).toBe('The bridge');
    expect(secrets.m2.onOpen.markers).toEqual([{ lat: MARKERS[1].lat, lng: MARKERS[1].lng, radiusM: 40 }]);
    expect(StepRules.validate({ id: 'q', participants: 'teams', startsAt: T0, endsAt: T0 + H }, steps, secrets)).toEqual([]);
    expect(spyHuntMarkers(steps, StepRules.secretsOf(steps, secrets)).map(m => [m.name, m.clue || null]))
      .toEqual([['The bridge', 'Under the arches'], ['', null], ['', null]]);
  });

  test('only the first marker shows; checking in there shows the next at once; the route completes them', inWorld(async (w) => {
    await w.story('spy', spyHuntSteps(MARKERS));
    expect(w.progress('spy')).toBeUndefined();                 // nothing until someone looks or it's evaluated
    await w.evaluate(0.1);
    let progress = w.progress('spy');
    expect(progress.revealed.m1.open).toMatchObject({ text: 'Under the arches', markers: [expect.objectContaining({ lat: MARKERS[0].lat })] });
    expect(progress.revealed.m2).toBeUndefined();

    const there = { lat: MARKERS[0].lat + 0.0002, lng: MARKERS[0].lng };   // about 22 m off
    expect(await w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm1', lat: there.lat + 0.01, lng: there.lng })).toEqual({ here: false, revealed: [] });
    expect(await w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm1', ...there })).toEqual({ here: true, revealed: ['m2'] });
    progress = w.progress('spy');
    expect(progress.revealed.m2).toMatchObject({ early: true, open: { markers: [expect.objectContaining({ lat: MARKERS[1].lat })] } });
    expect(progress.revealed.m3).toBeUndefined();
    expect(progress.steps.m1.completedAt).toBeUndefined();     // not until the route shows it
    expect((await errorOf(w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm3', ...there }))).message).toMatch(/isn't open/);
    // The one shown early can be checked in at too, before any route is saved: the next shows
    const second = { lat: MARKERS[1].lat, lng: MARKERS[1].lng };
    expect(await w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm2', ...there })).toEqual({ here: false, revealed: [] });
    expect(await w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm2', ...second })).toEqual({ here: true, revealed: ['m3'] });
    progress = w.progress('spy');
    expect(progress.revealed.m3).toMatchObject({ early: true });
    expect(progress.steps.m2.completedAt).toBeUndefined();

    await w.run('ann', [[-0.1, 6], [1.1, 6]], 1);              // the first two, in one run
    await w.evaluate(2);
    progress = w.progress('spy');
    expect(progress.steps.m1.completedBy).toBe('ann');
    expect(progress.steps.m2.completedBy).toBe('ann');
    expect(progress.revealed.m2.early).toBeUndefined();
    expect(progress.revealed.m3.open.markers).toHaveLength(1);

    await w.run('ben', [[1.9, 6], [2.1, 6]], 3);
    await w.evaluate(4);
    expect(w.row('spy')).toMatchObject({ value: 3, completed: true });
    // Positions sent to check in are never logged
    expect(JSON.stringify(w.docs('events'))).not.toContain(String(there.lat).slice(0, 8));
  }));

  test('check-ins away from the marker are limited, so a hidden place can\'t be found by trying everywhere', inWorld(async (w) => {
    await w.story('spy', spyHuntSteps(MARKERS));
    for (let i = 0; i < 10; i++) await w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm1', lat: LAT0 + i * 0.01, lng: LNG0 });
    expect((await errorOf(w.op('ann', 'steps.checkIn', { questId: 'spy', stepId: 'm1', lat: MARKERS[0].lat, lng: MARKERS[0].lng }))).code)
      .toBe('resource-exhausted');
  }));

  test('only an organiser reads a hunt\'s markers back', inWorld(async (w) => {
    await w.story('spy', spyHuntSteps(MARKERS));
    expect((await errorOf(w.op('cap', 'steps.secrets', { questId: 'spy' }))).code).toBe('permission-denied');
    const { steps, secrets } = await w.op('olive', 'steps.secrets', { questId: 'spy' });
    expect(spyHuntMarkers(steps, secrets)).toHaveLength(3);
  }));
});
